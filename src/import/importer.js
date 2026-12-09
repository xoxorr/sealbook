import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { loadConfig, loadKey, logPath, paths } from '../core/config.js';
import { ChainStore } from '../core/store.js';
import { RecordBuilder, extractResources } from '../core/pipeline.js';
import { storeOptions } from '../core/signing.js';
import { iterRecords } from '../core/reader.js';
import { AGENTS } from '../adapters/hooks.js';
import { SOURCES } from './sources.js';

/**
 * Bring past sessions from the agents' own transcript files into the chain.
 * Imported records are marked src:"import" and linked to an `import.start` record that pins the source file
 * (path, SHA-256, size, mtime). They are sealed from the moment of import on; what happened to the transcript
 * file *before* that cannot be proven, and the viewer and reports say so.
 * Re-running is safe: unchanged files are skipped, grown files only add the new part, and anything already
 * recorded live by the hooks is not imported twice.
 */

const stateFile = (home) => path.join(paths(home).state, 'imports.json');
const readState = (home) => { try { return JSON.parse(fs.readFileSync(stateFile(home), 'utf8')); } catch { return {}; } };

function liveStarts(home) {
  // first live (hook/gateway) timestamp per session, so imports stop where live recording took over
  const first = new Map();
  for (const r of iterRecords(logPath(home))) {
    if (!r.session || r.src === 'import' || r.src === 'sealbook') continue;
    if (!first.has(r.session) || r.ts < first.get(r.session)) first.set(r.session, r.ts);
  }
  return first;
}

export function planImport(home, agents, { since, userHome } = {}) {
  const state = readState(home);
  const live = liveStarts(home);
  const plan = [];
  for (const agent of agents) {
    const src = SOURCES[agent];
    if (!src) continue;
    for (const file of src.files(userHome)) {
      let st;
      try { st = fs.statSync(file); } catch { continue; }
      if (since && st.mtime.toISOString() < since) continue;
      const buf = fs.readFileSync(file);
      const sha256 = createHash('sha256').update(buf).digest('hex');
      const prev = state[file];
      if (prev && prev.sha256 === sha256) continue;
      const events = [...src.events(file)];
      if (!events.length) continue;
      const session = `${AGENTS[agent].prefix}-${events[0].session}`;
      const cut = live.get(session);
      const fresh = events.slice(prev ? prev.count : 0).filter((e) => !cut || !e.ts || e.ts < cut);
      if (!fresh.length) continue;
      plan.push({ agent, file, sha256, bytes: st.size, mtime: st.mtime.toISOString(), session, total: events.length, events: fresh, from: fresh[0].ts, to: fresh[fresh.length - 1].ts, prompts: fresh.filter((e) => e.kind === 'prompt').length, actions: fresh.filter((e) => e.kind === 'pre').length });
    }
  }
  return plan.sort((a, b) => String(a.from).localeCompare(String(b.from)));
}

export function runImport(home, plan) {
  const cfg = loadConfig(home);
  const builder = new RecordBuilder({ cfg, key: loadKey(home), home });
  const store = new ChainStore(paths(home).log, storeOptions(cfg, home, { fsync: 'interval' })).open();
  const state = readState(home);
  let written = 0;
  try {
    for (const item of plan) {
      const start = builder.lifecycle({
        src: 'sealbook', type: 'import.start', session: item.session, t: Date.now(),
        body: { agent: item.agent, file: item.file, sha256: item.sha256, bytes: item.bytes, mtime: item.mtime, events: item.events.length, from: item.from, to: item.to, note: 'imported from the agent\'s own transcript; sealed from now on, not before' },
      });
      start.agent = item.agent;
      const [sealedStart] = store.append([start]);
      const ids = new Map();
      let prompt = null; let last = null;
      let batch = [];
      const flush = () => { if (batch.length) { written += store.append(batch).length; batch = []; } };
      for (const e of item.events) {
        const t = e.ts ? Date.parse(e.ts) : Date.now();
        const links = { import: sealedStart.id };
        let evt;
        if (e.kind === 'prompt') evt = { type: 'hook.prompt', body: { prompt: e.prompt, cwd: e.cwd } };
        else if (e.kind === 'reply') { if (prompt) links.prompt = prompt; evt = { type: 'agent.reply', body: { reply: String(e.reply).slice(0, 8000) } }; }
        else if (e.kind === 'pre') {
          if (prompt) links.prompt = prompt;
          if (last) links.follows = last;
          evt = { type: 'hook.pre', tool: e.tool, body: { tool_input: e.input, cwd: e.cwd } };
          const res = extractResources(e.input, e.tool);
          const text = e.input && typeof e.input.command === 'string' ? e.input.command : '';
          for (const m of text.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)) res.push({ kind: 'file', ref: m[1].trim(), op: 'write' });
          if (res.length) evt.resources = res;
        } else {
          if (e.key && ids.has(e.key)) links.parent = ids.get(e.key);
          evt = { type: 'hook.post', tool: e.tool, body: { tool_response: e.response } };
        }
        const rec = builder.lifecycle({ src: 'import', session: item.session, t, links, ...evt });
        rec.agent = item.agent;
        if (e.kind === 'post') rec.status = e.failed ? 'tool_error' : 'ok';
        if (e.kind === 'prompt') prompt = rec.id;
        if (e.kind === 'pre') { last = rec.id; if (e.key) ids.set(e.key, rec.id); }
        batch.push(rec);
        if (batch.length >= 500) flush();
      }
      flush();
      state[item.file] = { sha256: item.sha256, count: item.total, at: new Date().toISOString() };
      fs.mkdirSync(paths(home).state, { recursive: true });
      fs.writeFileSync(stateFile(home), JSON.stringify(state, null, 1));
    }
  } finally { store.close(); }
  return { sessions: plan.length, records: written };
}
