import { Controller, Get, Post } from '@nestjs/common';
import { IngestionService } from './ingestion.service';
import { OrchestratorService } from './orchestrator.service';
import { VectorService } from './vector.service';

@Controller()
export class AppController {
  constructor(
      private readonly ingestion: IngestionService,
      private readonly orchestrator: OrchestratorService,
      private readonly vector: VectorService
  ) {}

  @Get('/health')
  async health() {
    const vector = await this.vector
        .health()
        .catch((error) => ({ ok: false, error: String(error) }));
    return {
      ok: true,
      service: 'governance-briefing-orchestrator',
      vector
    };
  }

  @Post('/ingest') async ingest() {
    return this.ingestion.scan();
  }

  @Post('/run-now') async runNow() {
    return this.orchestrator.run();
  }
}
