#!/usr/bin/env node
// Hooks run inside the agent's UI: anything they print to stderr can show up as a warning on every prompt.
// For hook/guard, silence Node's own warnings (deprecations, experimental notices) before anything loads.
const cmd = process.argv[2];
if (cmd === 'hook' || cmd === 'guard') {
  process.noDeprecation = true;
  process.emitWarning = () => {};
}
const { main } = await import('../src/cli/main.js');
main(process.argv.slice(2)).then(
  (code) => { if (typeof code === 'number' && code !== 0) process.exitCode = code; },
  (err) => { process.stderr.write(`sealbook: ${err && err.message || err}\n`); process.exitCode = 1; },
);
