# Governance briefing orchestrator

Configurable local document ingestion and multi-agent nightly briefing in NestJS. It uses one local Qwen model for metadata extraction, analyst agents, meeting synthesis, and independent review. Agent “personas” are separate prompts and concurrent requests to the same local model.

## Defaults

- NestJS app on port `3000`; Redis 7 + BullMQ for jobs and run state.
- FAISS CPU sidecar in Docker, with `sentence-transformers/all-MiniLM-L6-v2` embeddings cached locally.
- Local Qwen 2.5 1.5B through an OpenAI-compatible server on port `8080` (for example llama.cpp `llama-server`).
- Nightly queue job at `23:45` in `Asia/Kolkata`; six analysis agents, three reviewers, 2/3 votes, and up to three revision rounds.
- Reports in `data/reports/YYYY-MM-DD/minutes.md`; timestamp components in paths stop at minutes. Each run has a random short suffix to prevent filename collisions.
- Boss notes are read from `data/boss-notes` (`.md` and `.txt`) and from configured notes files inside dated report folders.

No model weights are bundled. Set `LOCAL_MODEL_PATH` to the GGUF file available on your machine and run a compatible local server. If the llama.cpp binary is available, set `LLM_SERVER_BINARY` and `LLM_AUTO_START=true`; `LLM_SERVER_ARGS` is a JSON array with `{model}`, `{host}`, and `{port}` placeholders. Otherwise start your runner separately and set `LLM_BASE_URL`. Ollama can be used through its OpenAI-compatible endpoint if configured accordingly.

## Start

1. Copy `.env.example` to `.env` and update `LOCAL_MODEL_PATH`, `LLM_BASE_URL`, and the document folders. Configure `APP_TIMEZONE` using an IANA timezone.
2. Put governance files in `data/inbox`; supported defaults are PDF, DOCX, TXT, Markdown, HTML, and JSON. Put feedback in `data/boss-notes` or add `notes.md`/`feedback.md` beside a dated report under `data/reports/YYYY-MM-DD/`; the next run reads those notes.
3. Start Redis, FAISS, and the app: `docker compose up --build -d`.
4. If the local model server is running on the host, it should listen on port `8080`. The container uses `host.docker.internal` by default.
5. Check `http://localhost:3000/health`. Ingestion scans on startup and every five minutes. You can trigger a scan with `POST /ingest`; `POST /run-now` submits a report run for today's local date.

The first FAISS container start downloads the embedding model unless it is already cached. Set `EMBEDDING_MODEL_PATH` to a local sentence-transformers model path and mount its cache if the machine has no network. The Qwen generation model and the embedding model are distinct: Qwen creates metadata and prose, while sentence-transformers produces search vectors.

## Configuration

All operational settings are environment variables; see `.env.example`. Notable groups:

- Files: `DOCUMENTS_DIR`, `REPORTS_DIR`, `NOTES_DIR`, `DRAFTS_DIR`, `BOSS_NOTE_FILENAMES`, `SUPPORTED_EXTENSIONS`.
- Splitting and embedding: `CHUNK_SIZE_CHARS`, `CHUNK_OVERLAP_CHARS`, `VECTOR_URL`, `VECTOR_COLLECTION`, `EMBEDDING_MODEL_PATH`, `VECTOR_DIMENSION`.
- Local model: `LOCAL_MODEL_PATH`, `LOCAL_MODEL_NAME`, `LLM_BASE_URL`, `LLM_API_KEY`, `LLM_SERVER_BINARY`, `LLM_SERVER_ARGS`, `LLM_TIMEOUT_MS`, `LLM_MAX_TOKENS`.
- Workflow: `APP_TIMEZONE`, `NIGHTLY_CRON`, `INGESTION_SCAN_CRON`, `AGENT_COUNT` (clamped to 5–10), `AGENT_CONCURRENCY`, `AGENT_CONTEXT_CHARS`, `AGENT_SYNTHESIS_CONTEXT_CHARS`, `REVIEWER_COUNT`, `REVIEWER_APPROVALS_REQUIRED`, `REVIEW_EVIDENCE_CHARS`, `MAX_REVISION_ROUNDS` (clamped to 0–3), `RETRIEVAL_TOP_K`.
- Observability: `OTEL_ENABLED`, `OTEL_SERVICE_NAME`, `OTEL_EXPORTER` (`otlp-http`, `console`, or `none`), `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_METRIC_EXPORT_INTERVAL_MS`.

## Telemetry

OpenTelemetry is off by default. Set `OTEL_ENABLED=true`. For the bundled Collector profile, set `OTEL_EXPORTER=otlp-http`, enable the `telemetry` compose profile (`docker compose --profile telemetry up --build -d`), and use `OTEL_EXPORTER_OTLP_ENDPOINT=http://otel-collector:4318` for the app container. The sample collector logs spans and exposes metrics at `http://localhost:9464/metrics`. Use `OTEL_EXPORTER=console` for local console output or `none` to disable exports while leaving app execution unchanged. Traces instrument LLM calls and vector upserts/search; app and workflow timings are logged and persisted with run state. Never attach sensitive document text as telemetry attributes.

## Benchmarking

- `npm run benchmark` measures local chunking and orchestration fan-out scheduling overhead without external services.
- `npm run benchmark:live` measures health endpoint latency, ingestion scan latency, FAISS embedding/upsert and search latency, and removes its synthetic vectors afterward. Requires the app and FAISS service to be running.
- `npm run benchmark:live -- --include-run` also executes one real report workflow against today's documents and writes a report; use only when that is intended.
- Run live benchmarks once with telemetry disabled and once enabled against the same corpus to measure exporter overhead. Model latency varies with the GGUF quantization, context size, CPU/GPU, and llama.cpp settings; capture p50/p95 output before tuning concurrency.

The benchmark output is JSON lines with iteration count, p50, p95, max, and mean where applicable. Algorithm-only results do not represent embedding or LLM throughput.

## Data and operating notes

FAISS index and metadata persist in the `faiss-data` Docker volume. Redis persists in `redis-data`; Redis stores queue/run metadata, scratch-board entries, review votes, and draft file paths. Every draft is written beneath `data/drafts/YYYY-MM-DD/<run-id>/`. The final report is placed in the day folder and overwrites that day's `minutes.md` if a rerun is deliberately enabled. Keep the mounted data directories and volumes backed up.

The report workflow uses an explicit coverage list endpoint from the vector sidecar to include every chunk ingested that day. Every analyst processes all chunks in context-sized batches, then the analysts reconvene and add discussion notes to the shared Redis scratch board. Each reviewer checks the complete evidence set in batches. Semantic top-k search remains available for retrieval/API use. Tune batch context settings to fit the local model context window. A small 1.5B model can return malformed metadata/reviewer JSON or miss nuanced regulatory relationships; malformed metadata falls back to filename-based metadata, while malformed review output becomes a rejection. This service creates a reviewable draft workflow; you remain the person deciding whether final minutes are fit for reliance.

## API

- `GET /health` — app and vector status.
- `POST /ingest` — scan the configured directory.
- `POST /run-now` — enqueue-independent manual workflow run for the current local day.
