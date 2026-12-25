import { Injectable } from '@nestjs/common';
import { trace, SpanStatusCode } from '@opentelemetry/api';
import { appMetrics } from './metrics';

export type ChunkRecord = { id: string; text: string; metadata: Record<string, unknown> };
@Injectable()
export class VectorService {
  private readonly url = (process.env.VECTOR_URL ?? 'http://127.0.0.1:8001').replace(/\/$/, '');

  async health() {
    const res = await fetch(`${this.url}/health`);
    if (!res.ok) {
      throw new Error(`Vector service HTTP ${res.status}`);
    }
    return res.json();
  }

  async upsert(records: ChunkRecord[]) {
    const span = trace
        .getTracer('governance-orchestrator')
        .startSpan('vector.upsert');
    const started = Date.now();
    span.setAttribute('vector.record_count', records.length);
    try {
      const res = await fetch(`${this.url}/upsert`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ records })
      });
      if (!res.ok) {
        throw new Error(`Vector upsert failed (${res.status}): ${(await res.text()).slice(0, 300)}`);
      }
      return res.json();
    } catch (error) {
      span.recordException(error as Error);
      span.setStatus({ code: SpanStatusCode.ERROR });
      throw error;
    } finally {
      appMetrics.vectorDuration.record(Date.now() - started, { operation: 'upsert' });
      span.end();
    }
  }

  async search(query: string, topK = Number(process.env.RETRIEVAL_TOP_K ?? 12), filters: Record<string, unknown> = {}) {
    const span = trace
        .getTracer('governance-orchestrator')
        .startSpan('vector.search');
    const started = Date.now();
    span.setAttribute('vector.top_k', topK);
    try {
      const res = await fetch(`${this.url}/search`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query, top_k: topK, filters })
      });
      if (!res.ok) {
        throw new Error(`Vector search failed (${res.status})`);
      }
      return (await res.json() as {
        matches: Array<{
          id: string;
          text: string;
          score: number;
          [key: string]: unknown }>
      }).matches;
    } catch (error) {
      span.recordException(error as Error);
      span.setStatus({ code: SpanStatusCode.ERROR });
      throw error;
    } finally {
      appMetrics.vectorDuration.record(Date.now() - started, { operation: 'search' });
      span.end();
    }
  }

  async listForDay(day: string) {
    const res = await fetch(`${this.url}/documents?ingested_day=${encodeURIComponent(day)}&limit=100000`);
    if (!res.ok) {
      throw new Error(`Vector listing failed (${res.status})`);
    }
    return await res.json() as {
      chunks: Array<{
        id: string;
        text: string;
        source: string;
        [key: string]: unknown
      }>;
      total: number
    };
  }
}