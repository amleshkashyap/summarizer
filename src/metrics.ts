import { metrics } from '@opentelemetry/api';

const meter = metrics.getMeter('governance-briefing-orchestrator', '0.1.0');
export const appMetrics = {
  ingestionDuration: meter.createHistogram(
      'document_ingestion_duration_ms',
      {
        unit: 'ms',
        description: 'Duration of directory scan and ingestion work'
      }
  ),

  ingestedDocuments: meter.createCounter(
      'documents_ingested_total',
      {
        description: 'Documents ingested by extension and result'
      }
  ),

  llmDuration: meter.createHistogram(
      'llm_request_duration_ms',
      {
        unit: 'ms',
        description: 'Local LLM request duration'
      }
  ),

  llmErrors: meter.createCounter(
      'llm_request_errors_total',
      {
        description: 'Local LLM request failures'
      }
  ),

  vectorDuration: meter.createHistogram(
      'vector_operation_duration_ms',
      {
        unit: 'ms',
        description: 'FAISS vector operation duration'
      }
  ),

  workflowDuration: meter.createHistogram(
      'nightly_workflow_duration_ms',
      {
        unit: 'ms',
        description: 'Nightly end-to-end workflow duration'
      }
  ),

  reviewRounds: meter.createHistogram(
      'review_rounds',
      {
        description: 'Number of review rounds in completed workflows'
      }
  ),

  agentCount: meter.createHistogram(
      'analysis_agent_count',
      {
        description: 'Analysis agent count per workflow'
      }
  ),
};
