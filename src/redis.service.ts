import { Injectable, OnModuleDestroy } from '@nestjs/common';
import Redis from 'ioredis';

@Injectable()
export class RedisService implements OnModuleDestroy {
  readonly client = new Redis(process.env.REDIS_URL ?? 'redis://127.0.0.1:6379', { maxRetriesPerRequest: null, lazyConnect: true });

  constructor() {
    void this.client
        .connect()
        .catch((err) => console.error('Redis connection failed:', err.message));
  }

  async onModuleDestroy() {
    await this.client
        .quit()
        .catch(() => undefined);
  }
}
