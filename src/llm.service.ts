import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { spawn, ChildProcess } from 'node:child_process';
import { trace, SpanStatusCode } from '@opentelemetry/api';
import { appMetrics } from './metrics';

export type ChatMessage = { role: 'system' | 'user' | 'assistant'; content: string };
@Injectable()
export class LlmService implements OnModuleInit, OnModuleDestroy {
  private child?: ChildProcess;
  private readonly baseUrl = (process.env.LLM_BASE_URL ?? 'http://127.0.0.1:8080').replace(/\/$/, '');
  private readonly model = process.env.LOCAL_MODEL_NAME ?? 'qwen2.5-1.5b-instruct';

  async onModuleInit() {
    if (process.env.LLM_AUTO_START !== 'true' || !process.env.LLM_SERVER_BINARY) return;
    const modelPath = process.env.LOCAL_MODEL_PATH ?? '';
    if (!modelPath) {
      throw new Error('LLM_AUTO_START=true requires LOCAL_MODEL_PATH');
    }
    const args: string[] = JSON.parse(process.env.LLM_SERVER_ARGS ?? '["-m","{model}","--host","{host}","--port","{port}"]');
    const expanded = args
        .map((arg) => arg
            .replaceAll('{model}', modelPath)
            .replaceAll('{host}', process.env.LLM_HOST ?? '127.0.0.1')
            .replaceAll('{port}', process.env.LLM_PORT ?? '8080')
        );

    this.child = spawn(process.env.LLM_SERVER_BINARY, expanded, {
      stdio: 'inherit',
      windowsHide: true
    });

    this.child.on('error', (error) => console.error('Local model server launch failed:', error.message));
    await this.waitUntilReady(Number(process.env.LLM_STARTUP_TIMEOUT_MS ?? 180000));
  }

  async onModuleDestroy() { this.child?.kill(); }

  async complete(messages: ChatMessage[], opts: { temperature?: number; maxTokens?: number } = {}): Promise<string> {
    const tracer = trace.getTracer('governance-orchestrator');
    return tracer.startActiveSpan('llm.complete', async (span) => {
      const started = Date.now();
      span.setAttribute('llm.system', 'local-openai-compatible');
      span.setAttribute('llm.request.model', this.model);
      span.setAttribute('llm.request.message_count', messages.length);
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), Number(process.env.LLM_TIMEOUT_MS ?? 120000));
      try {
        const response = await fetch(`${this.baseUrl}/chat/completions`, {
          method: 'POST', signal: controller.signal,
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${process.env.LLM_API_KEY ?? 'local'}`
          },
          body: JSON.stringify({
            model: this.model,
            messages,
            top_p: 0,
            stream: false,
            temperature: opts.temperature ?? Number(process.env.LLM_TEMPERATURE ?? 0.2),
            max_tokens: opts.maxTokens ?? Number(process.env.LLM_MAX_TOKENS ?? 1800),
            reasoning: { enabled: false }
          }),
        });
        if (!response.ok) {
          throw new Error(`LLM HTTP ${response.status}: ${(await response.text()).slice(0, 500)}`);
        }
        const data = await response.json() as any;
        console.log(data);
        const content = data.choices?.[0]?.message?.content;
        console.log(data.choices?.[0]?.message);
        console.log(content);
        if (typeof content !== 'string') {
          throw new Error('LLM response had no message content');
        }
        span.setAttribute('llm.response.content_length', content.length);
        return content.trim();
      } catch (error) {
        appMetrics.llmErrors.add(1);
        span.recordException(error as Error);
        span.setStatus({ code: SpanStatusCode.ERROR });
        throw error;
      } finally {
        clearTimeout(timeout);
        appMetrics.llmDuration.record(Date.now() - started, { model: this.model });
        span.end();
      }
    });
  }

  private async waitUntilReady(timeoutMs: number) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`${this.baseUrl}/models`);
        if (res.ok) {
          return;
        }
      } catch {
        /* wait for local runner */
      }
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    throw new Error(`Local model server did not become ready at ${this.baseUrl}`);
  }
}
