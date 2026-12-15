import 'reflect-metadata';
import 'dotenv/config';
import { startTelemetry } from './telemetry';
import { NestFactory } from '@nestjs/core';

async function bootstrap() {
  await startTelemetry();
  // Load instrumentation consumers only after the configured SDK has registered providers.
  const { AppModule } = await import('./app.module');
  const app = await NestFactory.create(AppModule);
  app.enableShutdownHooks();
  await app.listen(Number(process.env.PORT ?? 3000), '0.0.0.0');
  console.log(`Governance orchestrator listening on ${await app.getUrl()}`);
}
bootstrap();
