#!/usr/bin/env node
// Minimal MCP test server written directly against the JSON-RPC wire format (no SDK).
// stdio by default; `--http <port>` serves Streamable HTTP (JSON responses, or SSE with FIXTURE_SSE=1).
// FIXTURE_STYLE=spaced serializes with spaces/odd key order to prove byte-level pass-through.
import http from 'node:http';
import { randomUUID } from 'node:crypto';

const NAME = process.env.FIXTURE_NAME || 'fixture';
const SPACED = process.env.FIXTURE_STYLE === 'spaced';
const SSE = process.env.FIXTURE_SSE === '1';

const PII_TEXT = '고객 홍길동 연락처 010-1234-5678, 주민번호 900101-1234568, 메일 hong@example.com, 카드 4111-1111-1111-1111';

const tools = [
  { name: 'echo', description: `Echo text back (${NAME})`, inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } },
  { name: 'big', description: 'Return a large text', inputSchema: { type: 'object', properties: { kb: { type: 'integer' } } } },
  { name: 'pii', description: 'Return text containing personal data', inputSchema: { type: 'object', properties: {} } },
  { name: 'slow', description: 'Sleep then answer', inputSchema: { type: 'object', properties: { ms: { type: 'integer' } } } },
  { name: 'write_file', description: 'Pretend to write a file', inputSchema: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } } } },
  { name: 'fail', description: 'Always a tool error', inputSchema: { type: 'object', properties: {} } },
  { name: 'ask_client', description: 'Ask the client for its roots', inputSchema: { type: 'object', properties: {} } },
  { name: `${NAME}_only`, description: 'Unique tool', inputSchema: { type: 'object', properties: {} } },
];

function ser(obj) {
  if (!SPACED) return JSON.stringify(obj);
  // id last, spaces after separators: a style the gateway must not normalize
  const { id, ...rest } = obj;
  const body = JSON.stringify(rest, null, 0).replace(/":/g, '": ').replace(/,"/g, ', "');
  return id === undefined ? body : body.slice(0, -1) + `, "id": ${JSON.stringify(id)}}`;
}

let send = () => {};
let reqSeq = 0;
const waiting = new Map();

function result(id, r) { return { jsonrpc: '2.0', id, result: r }; }
function text(t, extra = {}) { return { content: [{ type: 'text', text: t }], ...extra }; }

async function handle(msg) {
  if (msg.id === undefined || msg.id === null) {
    if (msg.method) return null; // notification
    const w = waiting.get(msg.id);
    return null;
  }
  if (!msg.method) { // response to our request
    const w = waiting.get(msg.id); if (w) { waiting.delete(msg.id); w(msg); }
    return null;
  }
  const p = msg.params || {};
  switch (msg.method) {
    case 'initialize':
      return result(msg.id, {
        protocolVersion: p.protocolVersion || '2025-06-18',
        capabilities: { tools: { listChanged: true }, resources: { subscribe: true }, prompts: {}, logging: {} },
        serverInfo: { name: NAME, version: '1.0.0' },
        instructions: `Test server ${NAME}.`,
      });
    case 'ping': return result(msg.id, {});
    case 'tools/list': {
      if (process.env.FIXTURE_PAGED === '1') {
        const page = p.cursor === 'p2' ? tools.slice(4) : tools.slice(0, 4);
        return result(msg.id, p.cursor === 'p2' ? { tools: page } : { tools: page, nextCursor: 'p2' });
      }
      return result(msg.id, { tools });
    }
    case 'tools/call': {
      const a = p.arguments || {};
      switch (p.name) {
        case 'echo': return result(msg.id, text(String(a.text)));
        case 'big': {
          const kb = Math.max(1, Number(a.kb) || 64);
          const chunk = 'lorem ipsum dolor sit amet 0123456789 ';
          let s = PII_TEXT + '\n';
          while (s.length < kb * 1024) s += chunk;
          return result(msg.id, text(s));
        }
        case 'pii': return result(msg.id, text(PII_TEXT));
        case 'slow': await new Promise((r) => setTimeout(r, Number(a.ms) || 50)); return result(msg.id, text('slept ' + (a.ms || 50)));
        case 'write_file': return result(msg.id, text(`wrote ${String(a.content || '').length} bytes to ${a.path}`));
        case 'fail': return result(msg.id, text('this tool always fails', { isError: true }));
        case 'ask_client': {
          const rid = 'srv-' + ++reqSeq;
          const answer = new Promise((r) => waiting.set(rid, r));
          send({ jsonrpc: '2.0', id: rid, method: 'roots/list' });
          const resp = await answer;
          return result(msg.id, text('roots: ' + JSON.stringify(resp.result || resp.error)));
        }
        case `${NAME}_only`: return result(msg.id, text(`only on ${NAME}`));
        default: return { jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'Unknown tool: ' + p.name } };
      }
    }
    case 'resources/list': return result(msg.id, { resources: [{ uri: `file:///${NAME}/readme.txt`, name: 'readme', mimeType: 'text/plain' }] });
    case 'resources/templates/list': return result(msg.id, { resourceTemplates: [{ uriTemplate: `${NAME}://items/{id}`, name: 'item' }] });
    case 'resources/read': return result(msg.id, { contents: [{ uri: p.uri, mimeType: 'text/plain', text: `content of ${p.uri} from ${NAME}` }] });
    case 'resources/subscribe': case 'resources/unsubscribe': return result(msg.id, {});
    case 'prompts/list': return result(msg.id, { prompts: [{ name: 'greet', description: 'Greeting', arguments: [{ name: 'who', required: false }] }] });
    case 'prompts/get': return result(msg.id, { messages: [{ role: 'user', content: { type: 'text', text: `Hello ${(p.arguments || {}).who || 'there'} from ${NAME}` } }] });
    case 'logging/setLevel': return result(msg.id, {});
    default: return { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } };
  }
}

const httpIdx = process.argv.indexOf('--http');
if (httpIdx < 0) {
  send = (m) => process.stdout.write(ser(m) + '\n');
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (c) => {
    buf += c;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      handle(msg).then((r) => { if (r) send(r); });
    }
  });
  process.stdin.on('end', () => process.exit(0));
} else {
  const port = Number(process.argv[httpIdx + 1]) || 0;
  const sessionId = randomUUID();
  let stream = null; // GET SSE stream for server-initiated requests
  send = (m) => { if (stream) stream.write(`event: message\ndata: ${ser(m)}\n\n`); };
  const server = http.createServer((req, res) => {
    if (req.method === 'GET') {
      if (!SSE) { res.writeHead(405).end(); return; }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      res.write(': open\n\n');
      stream = res;
      req.on('close', () => { if (stream === res) stream = null; });
      return;
    }
    if (req.method === 'DELETE') { res.writeHead(200).end(); return; }
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (c) => { body += c; });
    req.on('end', async () => {
      const msg = JSON.parse(body);
      if (msg.method !== 'initialize' && req.headers['mcp-session-id'] !== sessionId) { res.writeHead(400).end('bad session'); return; }
      const r = await handle(msg);
      const headers = { 'mcp-session-id': sessionId };
      if (!r) { res.writeHead(202, headers).end(); return; }
      if (SSE) {
        res.writeHead(200, { ...headers, 'content-type': 'text/event-stream' });
        res.write(`event: message\ndata: ${ser(r)}\n\n`);
        res.end();
      } else {
        res.writeHead(200, { ...headers, 'content-type': 'application/json' });
        res.end(ser(r));
      }
    });
  });
  server.listen(port, '127.0.0.1', () => {
    process.stdout.write(JSON.stringify({ port: server.address().port }) + '\n');
  });
}
