// Backwards-compatible entry point; the adapter now handles several agents (see hooks.js).
export { recordHookEvent, hook, readStdin, normalizeHook, detectAgent, AGENTS } from './hooks.js';
