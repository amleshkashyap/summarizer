import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { ScheduleModule } from '@nestjs/schedule';
import { AppController } from './app.controller';
import { RedisService } from './redis.service';
import { LlmService } from './llm.service';
import { VectorService } from './vector.service';
import { IngestionService } from './ingestion.service';
import { OrchestratorService } from './orchestrator.service';
import { NightlySchedule } from './nightly.schedule';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, envFilePath: ['.env'] }),
    ScheduleModule.forRoot()
  ],

  controllers: [AppController],
  providers: [
    RedisService,
    LlmService,
    VectorService,
    IngestionService,
    OrchestratorService,
    NightlySchedule
  ],
})
export class AppModule {}
