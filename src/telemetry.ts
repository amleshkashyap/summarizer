import { NodeSDK } from '@opentelemetry/sdk-node';
import { Resource } from '@opentelemetry/resources';
import { SemanticResourceAttributes } from '@opentelemetry/semantic-conventions';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-http';
import { PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import { ConsoleMetricExporter } from '@opentelemetry/sdk-metrics';
import { ConsoleSpanExporter } from '@opentelemetry/sdk-trace-base';

let sdk: NodeSDK | undefined;
export async function startTelemetry(): Promise<void> {
  if (process.env.OTEL_ENABLED !== 'true') {
    return;
  }

  const exporter = process.env.OTEL_EXPORTER ?? 'otlp-http';
  const endpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT ?? 'http://127.0.0.1:4318';
  const traceExporter = exporter === 'none' ? undefined : exporter === 'console' ? new ConsoleSpanExporter() : new OTLPTraceExporter({ url: `${endpoint.replace(/\/$/, '')}/v1/traces` });
  const metricExporter = exporter === 'none' ? undefined : exporter === 'console' ? new ConsoleMetricExporter() : new OTLPMetricExporter({ url: `${endpoint.replace(/\/$/, '')}/v1/metrics` });

  sdk = new NodeSDK({
    resource: new Resource({ [SemanticResourceAttributes.SERVICE_NAME]: process.env.OTEL_SERVICE_NAME ?? 'governance-briefing-orchestrator' }),
    traceExporter,
    metricReader: metricExporter ? new PeriodicExportingMetricReader({ exporter: metricExporter, exportIntervalMillis: Number(process.env.OTEL_METRIC_EXPORT_INTERVAL_MS ?? 15000) }) : undefined,
  });

  await sdk.start();
  process.once('SIGTERM', () => void sdk?.shutdown());
  process.once('SIGINT', () => void sdk?.shutdown());
}
