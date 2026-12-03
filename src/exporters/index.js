import path from 'node:path';
import { pathToFileURL } from 'node:url';
import graph from './graph.js';
import obsidian from './obsidian.js';

/**
 * Exporter plugin interface:
 *   export default { name, description, async export(chainFile, outPath, { session }) -> { summary } }
 * Built-ins: graph, obsidian. Anything else is loaded as a module path (`--to ./my-exporter.js`).
 * Use buildModel() from './model.js' to get sessions / calls / prompts / resources / causal links.
 */
const builtins = { graph, obsidian };

export async function loadExporter(name) {
  if (builtins[name]) return builtins[name];
  const mod = await import(pathToFileURL(path.resolve(name)).href);
  const ex = mod.default || mod;
  if (!ex || typeof ex.export !== 'function') throw new Error(`${name}: export() 함수가 있는 플러그인이 아니다`);
  return ex;
}

export async function runExport(name, file, out, opts) {
  const ex = await loadExporter(name);
  return ex.export(file, out, opts || {});
}

export { builtins };
