// Public library API (the CLI is the main interface).
export { ChainStore, readTail } from './core/store.js';
export { verifyChain } from './core/verify.js';
export { makeAnchor, parseAnchors, anchorToTrailer } from './core/anchor.js';
export { registerNotary, getNotary } from './core/notary.js';
export { canonicalize } from './core/canonical.js';
export { hashRecord, SCHEMA_VERSION, VERSION } from './core/record.js';
export { Redactor } from './redact/redactor.js';
export { BUILTIN_RULES } from './redact/rules.js';
export { RecordBuilder } from './core/pipeline.js';
export { Recorder } from './core/recorder.js';
export { Gateway } from './gateway/gateway.js';
export { queryRecords, runQuery } from './query/query.js';
export { buildModel } from './exporters/model.js';
export { loadExporter, runExport } from './exporters/index.js';
export { recordHookEvent } from './adapters/claude-hooks.js';
export { guardDecision } from './adapters/guard.js';
