#!/usr/bin/env node
// Gateway overhead benchmark.
// Compares round trips client -> fixture server directly vs. client -> sealbook -> fixture server,
// and also reads sealbook's own in-process hop timings (SEALBOOK_TRACE), which exclude backend time entirely.
// Usage: node bench/latency.js [--n 2000] [--out bench/results/latency.json]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { StdioClient, tmpHome, writeConfig, FIXTURE, BIN } from '../test/helpers.js';

const args = Object.fromEntries(process.argv.slice(2).reduce((a, v, i, arr) => (v.startsWith('--') ? [...a, [v.slice(2), arr[i + 1]]] : a), []));
const N = Number(args.n) || 2000;
const WARM = 200;

const pct = (a, q) => a[Math.min(a.length - 1, Math.floor(q * a.length))];
const stats = (arr) => { const a = arr.slice().sort((x, y) => x - y); return { n: a.length, p50: +pct(a, 0.5).toFixed(4), p90: +pct(a, 0.9).toFixed(4), p99: +pct(a, 0.99).toFixed(4), max: +a[a.length - 1].toFixed(4) }; };

async function run(client, n, params) {
  await client.initialize();
  for (let i = 0; i < WARM; i++) await client.request('tools/call', params);
  const ms = [];
  for (let i = 0; i < n; i++) {
    const t0 = process.hrtime.bigint();
    await client.request('tools/call', params);
    ms.push(Number(process.hrtime.bigint() - t0) / 1e6);
  }
  return ms;
}

async function concurrent(client, total, width, params) {
  const t0 = process.hrtime.bigint();
  let i = 0;
  await Promise.all(Array.from({ length: width }, async () => { while (i++ < total) await client.request('tools/call', params); }));
  return Number(process.hrtime.bigint() - t0) / 1e6;
}

function gw(home, extra = [], env = {}) {
  return new StdioClient(process.execPath, [BIN, 'serve', '--home', home, ...extra], { env });
}

async function scenario(name, params, n) {
  const out = { name };
  const d = new StdioClient(process.execPath, [FIXTURE]);
  out.direct = stats(await run(d, n, params));
  await d.close();
  for (const mode of ['batched', 'sync']) {
    const home = tmpHome();
    writeConfig(home, { servers: { fx: { command: process.execPath, args: [FIXTURE] } }, durability: mode });
    const traceFile = path.join(home, 'trace.json');
    const g = gw(home, [], { SEALBOOK_TRACE: '1', SEALBOOK_TRACE_FILE: traceFile });
    const rt = stats(await run(g, n, params));
    await g.close();
    const trace = JSON.parse(fs.readFileSync(traceFile, 'utf8'));
    out[mode] = {
      roundtrip: rt,
      overhead_vs_direct_ms: { p50: +(rt.p50 - out.direct.p50).toFixed(4), p99: +(rt.p99 - out.direct.p99).toFixed(4) },
      in_process_hops_us: trace, // c2s: client line in -> written to backend; s2c: backend line in -> written to client
      log_bytes: fs.statSync(path.join(home, 'log', 'chain.jsonl')).size,
    };
  }
  return out;
}

const results = {
  date: new Date().toISOString(), node: process.version, platform: `${os.platform()} ${os.release()} ${os.arch()}`, cpu: os.cpus()[0].model, n: N,
  scenarios: [],
};
results.scenarios.push(await scenario('small (echo)', { name: 'echo', arguments: { text: 'hello' } }, N));
results.scenarios.push(await scenario('large (256 KB result)', { name: 'big', arguments: { kb: 256 } }, Math.max(200, Math.floor(N / 10))));

// throughput with concurrency
{
  const params = { name: 'echo', arguments: { text: 'x' } };
  const d = new StdioClient(process.execPath, [FIXTURE]); await d.initialize();
  const direct = await concurrent(d, 5000, 32, params); await d.close();
  const home = tmpHome();
  writeConfig(home, { servers: { fx: { command: process.execPath, args: [FIXTURE] } } });
  const g = gw(home); await g.initialize();
  const via = await concurrent(g, 5000, 32, params); await g.close();
  results.throughput = { calls: 5000, concurrency: 32, direct_ms: Math.round(direct), gateway_ms: Math.round(via), direct_per_s: Math.round(5000 / direct * 1000), gateway_per_s: Math.round(5000 / via * 1000) };
}

const outFile = args.out || path.join(path.dirname(fileURLToPath(import.meta.url)), 'results', 'latency.json');
fs.mkdirSync(path.dirname(outFile), { recursive: true });
fs.writeFileSync(outFile, JSON.stringify(results, null, 2));

const L = [`# sealbook latency (${results.date}, ${results.node}, ${results.cpu})`, ''];
for (const s of results.scenarios) {
  L.push(`## ${s.name}`);
  L.push(`direct round trip: p50 ${s.direct.p50} ms, p99 ${s.direct.p99} ms`);
  for (const m of ['batched', 'sync']) {
    const x = s[m];
    L.push(`${m}: round trip p50 ${x.roundtrip.p50} ms / p99 ${x.roundtrip.p99} ms; added vs direct p50 ${x.overhead_vs_direct_ms.p50} ms / p99 ${x.overhead_vs_direct_ms.p99} ms; in-process c2s p50 ${x.in_process_hops_us.c2s.p50_us} µs p99 ${x.in_process_hops_us.c2s.p99_us} µs, s2c p50 ${x.in_process_hops_us.s2c.p50_us} µs p99 ${x.in_process_hops_us.s2c.p99_us} µs`);
  }
  L.push('');
}
L.push(`throughput (5000 calls, 32 concurrent): direct ${results.throughput.direct_per_s}/s, gateway ${results.throughput.gateway_per_s}/s`);
console.log(L.join('\n'));
