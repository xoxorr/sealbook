import { queryRecords, summarize, recordDetail } from '../query/query.js';

export function humanQuery(cmd, p, opts) {
  const file = opts.file || p.log;
  const session = opts.session || 'all';
  const limit = Number(opts.limit) || 30;
  if (cmd === 'show') {
    const id = opts._[0];
    if (!id) { process.stderr.write('사용법: sealbook show <id|#seq>\n'); return 2; }
    const r = queryRecords(file, { op: 'get', id, max_chars: Number(opts.max_chars) || 20000 }, {});
    if (!r.record) { process.stdout.write('찾지 못했다: ' + id + '\n'); return 1; }
    process.stdout.write(recordDetail(r.record, r.maxChars) + '\n');
    for (const c of r.children) process.stdout.write('\n↳ 연결된 기록\n' + recordDetail(c, r.maxChars) + '\n');
    return 0;
  }
  const args = { op: cmd === 'search' ? 'search' : 'timeline', q: opts._.join(' '), session, limit, cursor: opts.cursor, since: opts.since };
  if (args.op === 'search' && !args.q) { process.stderr.write('사용법: sealbook search <검색어>\n'); return 2; }
  const r = queryRecords(file, args, { cfg: { max_limit: 1000 } });
  const rows = r.items.slice().reverse(); // oldest first for reading
  for (const it of rows) process.stdout.write(summarize(it.rec, it.resp) + (it.snip ? `\n      ${it.snip}` : '') + '\n');
  if (!rows.length) process.stdout.write('(결과 없음)\n');
  if (r.next !== null && r.next !== undefined) process.stdout.write(`… 더 있음: --cursor ${r.next}\n`);
  return 0;
}
