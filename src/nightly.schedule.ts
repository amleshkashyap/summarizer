import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { Queue, Worker, Job } from 'bullmq';
import Redis from 'ioredis';
import { OrchestratorService } from './orchestrator.service';
import { localDay } from './date.util';

@Injectable()
export class NightlySchedule {
  private readonly logger = new Logger(NightlySchedule.name);
  private readonly connection = new Redis(process.env.REDIS_URL ?? 'redis://127.0.0.1:6379', { maxRetriesPerRequest: null, lazyConnect: true });
  private readonly queue = new Queue(process.env.QUEUE_NAME ?? 'governance-nightly', { connection: this.connection });
  private worker?: Worker;
  constructor(private readonly orchestrator: OrchestratorService) {}

  async onModuleInit() {
    await this.connection
        .connect()
        .catch((err) => this.logger.error(`Queue Redis connect failed: ${err.message}`));

    this.worker = new Worker(
        process.env.QUEUE_NAME ?? 'governance-nightly',
        async (job: Job<{ day?: string }>) => this.orchestrator.run(job.data.day), { connection: this.connection, concurrency: 1 }
    );

    this.worker.on('failed', (job, err) => this.logger.error(`Nightly job ${job?.id} failed: ${err.message}`));

    if (process.env.RUN_ON_START === 'true') {
      await this.enqueue(localDay());
    }
  }

  @Cron(process.env.NIGHTLY_CRON ?? '45 23 * * *', { timeZone: process.env.APP_TIMEZONE ?? 'Asia/Kolkata' })
  async enqueueNightly() {
    await this.enqueue(localDay());
  }

  async enqueue(day: string) {
    await this.queue.add(
        'daily-briefing',
        { day },
        {
          jobId: `briefing-${day}`,
          attempts: 3,
          backoff: {
            type: 'exponential',
            delay: 30000
          },
          removeOnComplete: 30,
          removeOnFail: 100
        }
    );
    this.logger.log(`Queued nightly briefing for ${day}`);
  }

  async onModuleDestroy() {
    await this.worker?.close();
    await this.queue.close();
    await this.connection.quit().catch(() => undefined);
  }
}
