import { performance } from 'node:perf_hooks';

const args = new Set(process.argv.slice(2));
const live = args.has('--live');
const includeRun = args.has('--include-run');
const baseUrl = (process.env.APP_URL ?? 'http://127.0.0.1:3000').replace(/\/$/, '');
const vectorUrl = (process.env.VECTOR_URL ?? 'http://127.0.0.1:8001').replace(/\/$/, '');

function percentile(values, p) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)];
}

async function measure(name, fn, iterations = 20) {
  const samples = [];
  for (let i = 0; i < iterations; i++) {
    const start = performance.now();
    await fn(i);
    samples.push(performance.now() - start);
  }
  const result = { name, iterations, p50_ms: Number(percentile(samples, 0.5).toFixed(4)), p95_ms: Number(percentile(samples, 0.95).toFixed(4)), p50_us: Math.round(percentile(samples, 0.5) * 1000), p95_us: Math.round(percentile(samples, 0.95) * 1000), max_ms: Number(Math.max(...samples).toFixed(4)), mean_ms: Number((samples.reduce((a, b) => a + b, 0) / samples.length).toFixed(4)) };
  console.log(JSON.stringify(result));
  return result;
}

function chunk(text, size, overlap) {
  const result = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(text.length, start + size);
    if (end < text.length) { const boundary = text.lastIndexOf('\n', end); if (boundary > start + size * 0.65) end = boundary; }
    result.push(text.slice(start, end).trim());
    if (end >= text.length) break;
    start = Math.max(start + 1, end - overlap);
  }
  return result.filter(Boolean);
}

const synthetic = Array.from({ length: 200 }, (_, i) => `Policy ${i}: Board oversight must review control ${i % 13}. The accountable owner is the compliance committee. Effective date 2026-01-01.\n`).join('');
const chunks = chunk(synthetic, 6000, 500);
console.log(JSON.stringify({ benchmark: 'governance-orchestrator', mode: live ? 'live' : 'local-algorithm', node: process.version, timestamp: new Date().toISOString(), note: live ? 'Live calls include service, disk, embedding, and model latency.' : 'Algorithm-only; use --live for the running FAISS/Redis/NestJS services.' }));
await measure('chunking_200_policy_records', () => chunk(synthetic, 6000, 500), 100);

// Benchmark bounded fan-out/fan-in scheduling independently of model compute.
await measure('agent_fanout_fanin_scheduler_10_agents', async () => {
  const items = Array.from({ length: 10 }, (_, i) => i);
  let next = 0;
  await Promise.all(Array.from({ length: 6 }, async () => { while (next < items.length) { const i = next++; await Promise.resolve(i); } }));
}, 100);

if (!live) {
  console.log(JSON.stringify({ note: 'Local algorithm benchmarks do not claim model or vector performance. Start services and run npm run benchmark:live for live measurements.' }));
  process.exit(0);
}

async function request(url, options) {
  const response = await fetch(url, options);
  if (!response.ok) throw new Error(`${url} returned ${response.status}: ${(await response.text()).slice(0, 300)}`);
  return response.json();
}
console.log(JSON.stringify({ phase: 'connectivity', app: await request(`${baseUrl}/health`), vector: await request(`${vectorUrl}/health`) }));
await measure('nest_health_http', () => request(`${baseUrl}/health`), 30);
await measure('ingestion_directory_scan', () => request(`${baseUrl}/ingest`, { method: 'POST' }), 5);

const benchmarkId = `bench-${Date.now()}`;
const records = Array.from({ length: 50 }, (_, i) => ({ id: `${benchmarkId}-${i}`, text: `Synthetic benchmark document ${i}: governance policy board risk control ${i % 7}.`, metadata: { source: benchmarkId, ingested_day: '2099-01-01', benchmark: true, index: i } }));
const insertStart = performance.now();
const insertResult = await request(`${vectorUrl}/upsert`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ records }) });
console.log(JSON.stringify({ name: 'faiss_upsert_50', duration_ms: Number((performance.now() - insertStart).toFixed(2)), result: insertResult }));
await measure('faiss_embed_and_search_top_10', () => request(`${vectorUrl}/search`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query: 'board governance policy risk oversight', top_k: 10, filters: { benchmark: true } }) }), 25);
for (const record of records) await fetch(`${vectorUrl}/records/${encodeURIComponent(record.id)}`, { method: 'DELETE' });

if (includeRun) {
  const result = await measure('full_nightly_multiagent_run', () => request(`${baseUrl}/run-now`, { method: 'POST' }), 1);
  console.log(JSON.stringify({ full_run: result, warning: 'This executes the real daily report workflow and writes a report.' }));
}

console.log(JSON.stringify({ note: 'For telemetry overhead, run the live suite once with OTEL_ENABLED=false and once with OTEL_ENABLED=true against the same corpus/model; compare p50/p95 and model token latency.' }));
