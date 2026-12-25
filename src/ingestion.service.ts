import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import { extname, join, relative } from 'node:path';
import { RedisService } from './redis.service';
import { LlmService } from './llm.service';
import { VectorService, ChunkRecord } from './vector.service';
import { localDay } from './date.util';
import { Cron } from '@nestjs/schedule';
import { appMetrics } from './metrics';

type ExtractedDoc = { title: string; summary: string; document_type: string; jurisdiction: string; effective_date: string | null; topics: string[]; authorities: string[]; obligations: string[] };
@Injectable()
export class IngestionService implements OnModuleInit {
  private readonly logger = new Logger(IngestionService.name);
  private readonly root = process.env.DOCUMENTS_DIR ?? './data/inbox';
  private readonly allowed = new Set((process.env.SUPPORTED_EXTENSIONS ?? '.pdf,.docx,.txt,.md,.html,.json').split(',').map((x) => x.trim().toLowerCase()));

  constructor(
      private readonly redis: RedisService,
      private readonly llm: LlmService,
      private readonly vector: VectorService
  ) {}

  onModuleInit() {
    void this.scan()
        .catch((err) => this.logger.error(`Initial ingestion scan failed: ${err.message}`));
  }

  @Cron(process.env.INGESTION_SCAN_CRON ?? '*/5 * * * *', { timeZone: process.env.APP_TIMEZONE ?? 'Asia/Kolkata' })
  async scheduledScan() {
    await this.scan();
  }

  async scan() {
    const started = Date.now();
    const files = await this.walk(this.root);
    let ingested = 0, skipped = 0, failed = 0;
    for (const file of files) {
      if (!this.allowed.has(extname(file).toLowerCase())) {
        continue;
      }
      try {
        if (await this.ingestFile(file)) {
          ingested++;
        } else {
          skipped++;
        }
      } catch (err) {
        failed++;
        this.logger.error(`Could not ingest ${file}: ${(err as Error).message}`);
      }
    }
    appMetrics.ingestionDuration.record(Date.now() - started);
    appMetrics.ingestedDocuments.add(
        ingested, { result: 'ingested' }
    );

    appMetrics.ingestedDocuments.add(
        skipped, { result: 'unchanged' }
    );

    appMetrics.ingestedDocuments.add(
        failed,
        { result: 'failed' }
    );

    return {
      scanned: files.length,
      ingested,
      skipped,
      failed
    };
  }

  private async walk(dir: string): Promise<string[]> {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return [];
      }
      throw error;
    }

    const paths = await Promise.all(entries.map(async (entry) => {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        return this.walk(path);
      }
      return entry.isFile() ? [path] : [];
    }));
    return paths.flat();
  }

  private async ingestFile(path: string): Promise<boolean> {
    const raw = await this.extract(path);
    const text = raw
        .replace(/\u0000/g, '')
        .replace(/[ \t]+\n/g, '\n')
        .trim();

    if (!text) {
      return false;
    }

    const hash = createHash('sha256')
        .update(text)
        .digest('hex');

    const rel = relative(this.root, path).replaceAll('\\', '/');
    const key = `doc:sha256:${rel}`;

    if (await this.redis.client.get(key) === hash) {
      return false;
    }

    const metadata = await this.describe(rel, text);
    const day = localDay();

    const chunks = this.chunk(
        text,
        Number(process.env.CHUNK_SIZE_CHARS ?? 6000),
        Number(process.env.CHUNK_OVERLAP_CHARS ?? 500)
    );

    const records: ChunkRecord[] = chunks.map((chunk, index) => ({
      id: `${hash}:${index}`,
      text: chunk,
      metadata: {
        ...metadata,
        source: rel,
        source_hash: hash,
        chunk_index: index,
        chunk_count: chunks.length,
        ingested_day: day,
        ingested_at: new Date().toISOString()
      },
    }));

    await this.vector.upsert(records);
    await this.redis.client.set(key, hash);
    await this.redis.client.sadd(`documents:${day}`, rel);
    this.logger.log(`Ingested ${rel}: ${chunks.length} chunk(s)`);
    return true;
  }

  private async extract(path: string): Promise<string> {
    const ext = extname(path).toLowerCase();

    if (ext === '.pdf') {
      const pdf = await import('pdf-parse');
      return (await pdf.default(await readFile(path))).text;
    }

    if (ext === '.docx') {
      const mammoth = await import('mammoth');
      return (await mammoth.extractRawText({ path })).value;
    }

    const body = await readFile(path, 'utf8');

    if (ext === '.html') {
      return body
          .replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ')
          .replace(/<[^>]+>/g, ' ')
          .replace(/&nbsp;/g, ' ')
          .replace(/&amp;/g, '&');
    }
    return body;
  }

  private async describe(source: string, text: string): Promise<ExtractedDoc> {
    const fallback: ExtractedDoc = {
      title: source.split('/').at(-1) ?? source,
      summary: '',
      document_type: 'unknown',
      jurisdiction: 'unknown',
      effective_date: null,
      topics: [],
      authorities: [],
      obligations: []
    };

    try {
      const response = await this.llm.complete([
        {
          role: 'system',
          content: 'Extract factual metadata from this governance or regulatory document. Return ONLY valid JSON with fields title, summary, document_type, jurisdiction, effective_date (ISO date or null), topics (string array), authorities (string array), obligations (string array). Use unknown or empty values when absent; do not infer.'
        },
        {
          role: 'user',
          content: `File: ${source}\nDocument text (first 18,000 characters):\n${text.slice(0, 18000)}`
        },
      ], {
        maxTokens: 900
      });
      const parsed = JSON.parse(response
          .replace(/^```(?:json)?\s*/i, '')
          .replace(/\s*```$/, '')
      );
      return { ...fallback, ...parsed };
    } catch (error) {
      this.logger.warn(`Metadata extraction fallback for ${source}: ${(error as Error).message}`);
      return fallback;
    }
  }

  private chunk(text: string, size: number, overlap: number): string[] {
    const chunks: string[] = [];
    let start = 0;

    while (start < text.length) {
      let end = Math.min(text.length, start + size);
      if (end < text.length) {
        const boundary = text.lastIndexOf('\n', end);
        if (boundary > start + size * 0.65) {
          end = boundary;
        }
      }
      chunks.push(text.slice(start, end).trim());
      if (end >= text.length) {
        break;
      }
      start = Math.max(start + 1, end - Math.max(0, overlap));
    }
    return chunks.filter(Boolean);
  }
}