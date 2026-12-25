import { Injectable, Logger } from '@nestjs/common';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { RedisService } from './redis.service';
import { LlmService } from './llm.service';
import { VectorService } from './vector.service';
import { localDay, minuteStamp } from './date.util';
import { appMetrics } from './metrics';

type Finding = {
  agent: string;
  text: string
};

type Review = {
  reviewer: string;
  approved: boolean;
  score: number;
  concerns: string[];
  required_edits: string[]
};

@Injectable()
export class OrchestratorService {
  private readonly logger = new Logger(OrchestratorService.name);
  constructor(
      private readonly redis: RedisService,
      private readonly llm: LlmService,
      private readonly vector: VectorService
  ) {}

  async run(day = localDay()) {
    const started = performance.now();
    const runId = `${day}-${minuteStamp()}-${randomUUID().slice(0, 8)}`;
    const dailyKey = `nightly:${day}:lock`;
    if (await this.redis.client.get(`nightly:${day}:status`) === 'complete') {
      return {
        status: 'already-completed',
        day
      };
    }
    if (await this.redis.client.set(dailyKey, runId, 'EX', 60 * 60 * 3, 'NX') !== 'OK') {
      return {
        status: 'already-running',
        day,
        runId: await this.redis.client.get(dailyKey)
      };
    }
    try {
      const chunks = (await this.vector.listForDay(day)).chunks;
      if (!chunks.length) {
        await this.redis.client.set(`nightly:${day}:status`, 'no-documents');
        await this.redis.client.del(dailyKey);
        return {
          status: 'no-documents',
          day
        };
      }
      const notes = await this.readNotes(day);
      const documents = this.deduplicate(chunks);
      const agentCount = Math.min(3, Math.max(5, Number(process.env.AGENT_COUNT ?? 6)));
      const concurrency = Math.max(1, Number(process.env.AGENT_CONCURRENCY ?? agentCount));
      const focus = [
        'Summarize the key decisions, requirements, and changes, with source citations.',
        'Find overlaps, conflicts, and dependencies across the documents.',
        'Identify obligations, owners, dates, controls, and implementation gaps.',
        'Assess governance implications, accountability, and escalation points.',
        'Look for risks, exceptions, ambiguities, and potentially material omissions.',
        'Compare the documents with prior guidance in the boss notes and identify what needs attention.',
        'Find unusual or strategically interesting observations across the material.',
        'Check evidence quality, caveats, and claims that need verification.',
        'Identify actions the boss may need to approve, delegate, or monitor.',
        'Produce an independent synthesis focused on the most material points.',
      ];
      const board: Finding[] = [];
      await this.mapLimit(
          Array.from({ length: agentCount }, (_, i) => i),
          concurrency,
          async (i) => {
            const finding = await this.analyzeAllDocuments(
                i,
                agentCount,
                focus[i % focus.length],
                documents,
                notes
            );
            board.push({
              agent: `Analyst ${i + 1}`,
              text: finding
            });
            await this.redis.client.rpush(
                `scratch:${runId}`,
                JSON.stringify(board.at(-1))
            );
          }
      );

      // The analysts reconvene on the shared scratch board and react to colleagues' findings.
      const firstRound = [...board];
      await this.mapLimit(
          Array.from({ length: agentCount }, (_, i) => i),
          concurrency,
          async (i) => {
            const discussion = await this.llm.complete([
                {
                  role: 'system',
                  content: `You are Analyst ${i + 1}, returning for the group's discussion. Read every colleague's scratch-board contribution. Identify concrete overlaps, disagreements, surprising connections, and observations that change your view. Cite source filenames and chunk numbers. Do not repeat points without adding synthesis.`
                },
                {
                  role: 'user',
                  content: `Shared scratch board:\n${firstRound.map((f) => `## ${f.agent}\n${f.text}`).join('\n\n')}`
                },
            ], {
              maxTokens: Number(process.env.DISCUSSION_MAX_TOKENS ?? 1500)
            });
            const item = {
              agent: `Analyst ${i + 1} (discussion)`,
              text: discussion
            };
            board.push(item);
            await this.redis.client.rpush(`scratch:${runId}`, JSON.stringify(item));
          }
      );

      const maxRounds = Math.max(
          0,
          Math.min(
              3,
              Number(process.env.MAX_REVISION_ROUNDS ?? 3)
          )
      );

      const reviewerCount = Math.max(1, Number(process.env.REVIEWER_COUNT ?? 3));

      const approvalsRequired = Math.min(
          reviewerCount,
          Math.max(
              1,
              Number(process.env.REVIEWER_APPROVALS_REQUIRED ?? 2)
          )
      );

      let draft = await this.createMinutes(day, documents, board, notes);

      let finalReviews: Review[] = [];

      const draftsDir = join(process.env.DRAFTS_DIR ?? './data/drafts', day, runId);

      await mkdir(draftsDir, { recursive: true });
      for (let round = 0; round <= maxRounds; round++) {
        const file = join(
            draftsDir,
            `draft-${String(round + 1).padStart(2, '0')}.md`
        );
        await writeFile(file, draft, 'utf8');
        await this.redis.client.hset(`run:${runId}:drafts`, String(round + 1), file);

        await this.redis.client.rpush(`run:${runId}:events`, JSON.stringify({ type: 'draft', round, path: file }));

        finalReviews = await Promise.all(Array.from(
            { length: reviewerCount },
            async (_, i) => this.review(
                i + 1,
                draft,
                notes,
                documents
            )
        ));

        await this.redis.client.rpush(
            `run:${runId}:reviews`,
            JSON.stringify({
              round,
              reviews: finalReviews
            })
        );

        const approvals = finalReviews.filter((review) => review.approved).length;

        if (approvals >= approvalsRequired) {
          break;
        }

        if (round === maxRounds) {
          draft = await this.applyFinalEdits(draft, finalReviews);
          const finalPath = join(draftsDir, 'draft-final-after-review.md');
          await writeFile(finalPath, draft, 'utf8');
          await this.redis.client.hset(`run:${runId}:drafts`, 'final-after-review', finalPath);
          break;
        }
        draft = await this.revise(draft, board, finalReviews, round + 1);
      }

      const finalDir = join(process.env.REPORTS_DIR ?? './data/reports', day);
      await mkdir(finalDir, { recursive: true });

      const finalPath = join(finalDir, 'minutes.md');
      await writeFile(finalPath, draft, 'utf8');

      const elapsedMs = Math.round(performance.now() - started);
      appMetrics.workflowDuration.record(elapsedMs, { outcome: 'complete' });
      appMetrics.agentCount.record(agentCount);
      appMetrics.reviewRounds.record(
          Math.max(1, finalReviews.length ? Number(await this.redis.client.llen(`run:${runId}:reviews`)) : 0)
      );

      await this.redis.client.hset(
          `run:${runId}`,
          {
            day,
            status: 'complete',
            finalPath,
            elapsedMs: String(elapsedMs),
            docs: String(documents.length),
            agents: String(agentCount),
            finishedAt: new Date().toISOString()
          }
      );

      await this.redis.client.set(`nightly:${day}:status`, 'complete');
      await this.redis.client.del(dailyKey);

      await this.redis.client.rpush(
          `run:${runId}:events`,
          JSON.stringify({
            type: 'complete',
            finalPath,
            elapsedMs
          })
      );
      this.logger.log(`Report ready for ${day}: ${finalPath} (${elapsedMs} ms)`);

      return {
        status: 'complete',
        day,
        runId,
        finalPath,
        documents: documents.length,
        agents: agentCount,
        approvals: finalReviews.filter((r) => r.approved).length,
        reviewerCount,
        elapsedMs
      };
    } catch (error) {
      await this.redis.client.del(dailyKey);
      await this.redis.client.set(`nightly:${day}:status`, 'failed');
      throw error;
    }
  }

  private deduplicate(chunks: Array<{
    id: string;
    text: string;
    source: string;
    [key: string]: unknown
  }>) {
    return chunks.map((c) => ({
      source: c.source ?? 'unknown',
      index: c.chunk_index ?? 0,
      text: c.text
    }));
  }

  private makeBatches(
      docs: Array<{ source: string; index: unknown; text: string }>,
      limit: number
  ) {
    const batches: string[] = [];
    let batch = '';
    for (const doc of docs) {
      const label = `\n--- [${doc.source}, chunk ${doc.index}] ---\n`;
      // Chunks are normally below the limit; split oversized chunks to preserve complete coverage.
      for (let offset = 0; offset < doc.text.length; offset += Math.max(1, limit - label.length)) {
        const piece = `${label}${doc.text.slice(offset, offset + Math.max(1, limit - label.length))}\n`;
        if (batch && batch.length + piece.length > limit) {
          batches.push(batch);
          batch = '';
        }
        batch += piece;
      }
    }

    if (batch) {
      batches.push(batch);
    }
    return batches;
  }

  private async analyzeAllDocuments(
      agentIndex: number,
      agentCount: number,
      focus: string,
      docs: Array<{ source: string; index: unknown; text: string }>,
      notes: string
  ) {
    const batches = this.makeBatches(docs, Number(process.env.AGENT_CONTEXT_CHARS ?? 25000));
    const partials: string[] = [];

    for (let i = 0; i < batches.length; i++) {
      partials.push(await this.llm.complete([
        {
          role: 'system',
          content: `You are analysis agent ${agentIndex + 1} of ${agentCount} in a governance document review. Read this complete batch of today's source material. Ground each claim with [filename, chunk N]. Separate facts from interpretation, highlight uncertainty, and do not invent. Be concise.`
        },
        {
          role: 'user',
          content: `Batch ${i + 1} of ${batches.length}:\n${batches[i]}\n\nBoss's prior notes and guidance:\n${notes || '(No notes yet)'}\n\nYour assigned lens: ${focus}\nReturn observations, overlaps, notable evidence, and questions for the group.`
        },
      ], { maxTokens: Number(process.env.AGENT_BATCH_FINDING_MAX_TOKENS ?? 700) }));
    }

    if (partials.length === 1) {
      return partials[0];
    }

    let current = partials;
    const synthesisBudget = Number(process.env.AGENT_SYNTHESIS_CONTEXT_CHARS ?? 18000);
    while (current.length > 1) {
      const groups: string[][] = [];
      let group: string[] = [], chars = 0;
      for (const item of current) {
        if (group.length && chars + item.length > synthesisBudget) {
          groups.push(group);
          group = []; chars = 0;
        }
        group.push(item);
        chars += item.length;
      }
      if (group.length) groups.push(group);
      if (groups.length >= current.length) {
        groups.length = 0;
        for (let i = 0; i < current.length; i += 2) {
          groups.push(current.slice(i, i + 2));
        }
      }
      current = await Promise.all(groups.map((items) => this.llm.complete([
        {
          role: 'system',
          content: 'Synthesize these findings while retaining source citations, material caveats, and any disagreement.'
        },
        {
          role: 'user',
          content: `Analysis agent ${agentIndex + 1}, focus: ${focus}. Findings from reviewed document batches:\n${items.join('\n\n--- Batch findings ---\n\n')}`
        },
      ], { maxTokens: Number(process.env.AGENT_SYNTHESIS_MAX_TOKENS ?? 2200) })));
    }
    return current[0];
  }

  private async readNotes(day: string) {
    const dir = process.env.NOTES_DIR ?? './data/boss-notes';
    await mkdir(dir, { recursive: true });
    const notePaths: string[] = [];

    const globalFiles = (await readdir(dir, { withFileTypes: true })).filter((entry) => entry.isFile() && /\.(md|txt)$/i.test(entry.name));

    notePaths.push(...globalFiles.map((file) => join(dir, file.name)));

    const reportsDir = process.env.REPORTS_DIR ?? './data/reports';

    const noteNames = new Set((process.env.BOSS_NOTE_FILENAMES ?? 'notes.md,feedback.md,boss-notes.md,notes.txt,feedback.txt')
        .split(',')
        .map((name) => name.trim().toLowerCase()))
    ;

    try {
      const dayDirs = (await readdir(
          reportsDir,
          { withFileTypes: true }
      )).filter((entry) => entry.isDirectory());

      for (const dayDir of dayDirs) {
        const candidates = (await readdir(
            join(reportsDir, dayDir.name),
            { withFileTypes: true }
        )).filter((entry) => entry.isFile() && noteNames.has(entry.name.toLowerCase()));

        notePaths.push(...candidates.map((file) => join(reportsDir, dayDir.name, file.name)));
      }
    } catch { /* report folder may not exist on the first run */ }

    const notes = await Promise.all(notePaths
        .map(async (path) => `\n### ${path}\n${(await readFile(path, 'utf8')).slice(0, 12000)}`)
    );

    return `Current report day: ${day}\n${notes.join('\n')}`.slice(0, Number(process.env.BOSS_NOTES_CONTEXT_CHARS ?? 20000));
  }

  private async createMinutes(
      day: string,
      documents: Array<{ source: string; index: unknown; text: string }>,
      board: Finding[],
      notes: string
  ) {
    const group = board
        .map((item) => `## ${item.agent}\n${item.text}`)
        .join('\n\n');

    return this.llm.complete([
      {
        role: 'system',
        content: 'You are the meeting chair. Produce polished, decision-ready minutes in Markdown. Synthesize overlaps and disagreements. Every factual assertion must cite its source as [filename, chunk N] or attribute the analyst. Include executive summary, material observations, cross-document overlaps/conflicts, decisions or approvals needed, actions (owner/date if stated), risks and open questions, and evidence/caveats. Do not invent facts.'
      },
      {
        role: 'user',
        content: `Date: ${day}\nDocuments reviewed: ${[...new Set(documents.map((d) => d.source))].join(', ')}\nBoss guidance:\n${notes || '(none)'}\n\nScratch board discussion:\n${group}`
      },
    ], {
      maxTokens: Number(process.env.MINUTES_MAX_TOKENS ?? 3000)
    });
  }

  private async review(
      n: number,
      draft: string,
      notes: string,
      docs: Array<{ source: string; index: unknown; text: string }>
  ): Promise<Review> {
    const contextBudget = Math.max(
        6000,
        Number(process.env.REVIEW_EVIDENCE_CHARS ?? 16000) - draft.length
    );

    const batches = this.makeBatches(docs, contextBudget);
    const results: Review[] = [];
    for (let i = 0; i < batches.length; i++) {
      const response = await this.llm.complete([
        {
          role: 'system',
          content: `You are independent reviewer ${n}. Review whether this draft is suitable for the boss. Evaluate the draft against this complete evidence batch, checking factual support, citations, uncertainty, and material omissions. Return ONLY JSON: {"approved":boolean,"score":0-100,"concerns":string[],"required_edits":string[]}. Approve this evidence batch only if no material issue remains.`
        },
        {
          role: 'user',
          content: `Evidence review batch ${i + 1}/${batches.length}. Boss notes:\n${notes || '(none)'}\n\nEvidence:\n${batches[i]}\n\nDraft:\n${draft}`
        },
      ], {
        maxTokens: 1000
      });

      try {
        results.push(
            JSON.parse(response
                .replace(/^```(?:json)?\s*/i, '')
                .replace(/\s*```$/, '')
            )
        );
      } catch {
        results.push({
          reviewer: `Reviewer ${n}`,
          approved: false,
          score: 0,
          concerns: ['Reviewer returned malformed JSON'],
          required_edits: [response.slice(0, 1000)]
        });
      }
    }
    return {
      reviewer: `Reviewer ${n}`,
      approved: results.length > 0 && results.every((r) => r.approved),
      score: results.length ? Math.round(results.reduce((sum, r) => sum + Number(r.score || 0), 0) / results.length) : 0,
      concerns: results.flatMap((r) => r.concerns ?? []),
      required_edits: results.flatMap((r) => r.required_edits ?? [])
    };
  }

  private async revise(
      draft: string,
      board: Finding[],
      reviews: Review[],
      round: number
  ) {
    return this.llm.complete([
      {
        role: 'system',
        content: 'You are the original analyst group revising meeting minutes after review. Address all actionable reviewer feedback, preserve sourced facts, and return the complete corrected Markdown draft only.'
      },
      {
        role: 'user',
        content: `Revision round ${round}. Draft:\n${draft}\n\nReviewer feedback:\n${JSON.stringify(reviews, null, 2)}\n\nAnalyst findings:\n${board.map((b) => `${b.agent}: ${b.text}`).join('\n\n')}`
      },
    ], {
      maxTokens: Number(process.env.MINUTES_MAX_TOKENS ?? 3000)
    });
  }

  private async applyFinalEdits(
      draft: string,
      reviews: Review[]
  ) {
    return this.llm.complete([
      {
        role: 'system',
        content: 'Apply the reviewers\' requested edits to the complete draft. Resolve factual issues conservatively, preserve traceable citations, and return the full final Markdown document. Add a short review caveat only if a material concern cannot be resolved from the available sources.'
      },
      {
        role: 'user',
        content: `Draft:\n${draft}\n\nLast reviewer edits:\n${JSON.stringify(reviews, null, 2)}`
      },
    ], {
      maxTokens: Number(process.env.MINUTES_MAX_TOKENS ?? 3000)
    });
  }

  private async mapLimit<T, R>(
      items: T[],
      limit: number,
      fn: (item: T) => Promise<R>
  ): Promise<R[]> {
    const results: R[] = new Array(items.length); let next = 0;
    const workers = Array.from(
        { length: Math.min(limit, items.length) },
        async () => {
          while (true) {
            const index = next++;
            if (index >= items.length) {
              return;
            }
            results[index] = await fn(items[index]);
          }
        }
    );
    await Promise.all(workers);
    return results;
  }
}
