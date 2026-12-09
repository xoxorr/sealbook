import { describe, mergeSays } from './describe.js';

/**
 * A session as the people in it saw it: what was asked, what the agent did (in plain words), what it answered.
 * turns: [{ prompt: {id, ts, text} | null, steps: [{icon, text, status, risky, alerts, ids}], reply: {id, ts, text} | null }]
 */
export function buildChat(model, sessionId, lang = 'ko') {
  const s = model.sessions.get(sessionId);
  if (!s) return null;
  const items = [
    ...s.prompts.map((p) => ({ k: 'p', seq: p.seq, v: p })),
    ...s.calls.map((c) => ({ k: 'c', seq: c.seq, v: c })),
    ...(s.replies || []).map((r) => ({ k: 'r', seq: r.seq, v: r })),
  ].sort((a, b) => a.seq - b.seq);
  const turns = [];
  let cur = null;
  const open = (prompt) => { cur = { prompt, calls: [], replies: [] }; turns.push(cur); };
  for (const it of items) {
    if (it.k === 'p') { open({ id: it.v.id, ts: it.v.ts, text: it.v.text || '' }); continue; }
    if (!cur) open(null);
    if (it.k === 'c') cur.calls.push({ ...it.v, say: describe(it.v) });
    else cur.replies.push({ id: it.v.id, ts: it.v.ts, text: it.v.text });
  }
  return {
    session: sessionId,
    turns: turns.map((t) => ({
      prompt: t.prompt,
      steps: mergeSays(t.calls, lang).map((g) => ({ icon: g.icon, text: g.text, status: g.status, risky: g.risky, alerts: g.alerts.map((a) => ({ id: a.id, severity: a.severity, label: lang === 'ko' ? a.ko : a.en })), ids: g.items.map((c) => c.id) })),
      reply: t.replies.length ? t.replies[t.replies.length - 1] : null,
    })),
  };
}

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const unmask = (s, lang) => String(s || '').replace(/\[REDACTED:([a-z0-9_]+):[0-9a-f]{10}\]/g, (m, r) => (lang === 'ko' ? `[가림:${r}]` : `[masked:${r}]`));
const stTxt = (st, lang) => (st === 'err' ? (lang === 'ko' ? ' — 실패' : ' — failed') : st === 'none' ? (lang === 'ko' ? ' — 결과 없음(막혔거나 중단)' : ' — no result (blocked or interrupted)') : '');

/** Conversation document for export: plain-language reading of every turn. */
export function chatDocument(model, sessionIds, { format = 'md', lang = 'ko' } = {}) {
  const L = lang === 'ko'
    ? { title: 'SealBook 대화 기록 (해석 포함)', note: '사람이 보던 대화 그대로: 요청 → AI가 한 일(쉬운 말로) → AI 답변. 원문과 해시는 "봉인된 기록 원본" 내보내기에 있다. 가린 값은 가린 그대로다.', user: '사용자', did: 'AI가 한 일', reply: 'AI 답변', none: '(이 세션에는 기록된 행동이 없다)', noPrompt: '(요청 정보 없음)' }
    : { title: 'SealBook conversation (with interpretation)', note: 'The conversation as people saw it: request → what the agent did (in plain words) → its answer. Raw records and hashes are in the "sealed log" export. Masked values stay masked.', user: 'User', did: 'What the agent did', reply: 'Agent', none: '(no recorded actions in this session)', noPrompt: '(no request recorded)' };
  const sessions = sessionIds.map((id) => [id, model.sessions.get(id)]).filter(([, s]) => s);
  if (format === 'html') {
    const parts = [`<!doctype html><html lang="${lang}"><meta charset="utf-8"><title>${esc(L.title)}</title><style>body{font:15px/1.6 -apple-system,system-ui,sans-serif;max-width:860px;margin:2rem auto;padding:0 1rem;color:#15221C;background:#FDFAF3}.u{background:#13261F;color:#F7F1E3;border-radius:14px 14px 4px 14px;padding:10px 14px;margin:18px 0 8px auto;max-width:80%;white-space:pre-wrap}.d{background:#fff;border:1px solid #E3D7BC;border-radius:12px;padding:8px 14px;margin:6px 0}.d li{margin:2px 0}.r{background:#F1E8D3;border-radius:14px 14px 14px 4px;padding:10px 14px;margin:8px 0;max-width:85%;white-space:pre-wrap}.bad{color:#A8281E;font-weight:600}.n{color:#8A7A58;font-size:13px}h2{margin-top:2.2rem;border-bottom:1px solid #E3D7BC;padding-bottom:4px}</style>`, `<h1>${esc(L.title)}</h1><p class="n">${esc(L.note)}</p>`];
    for (const [id, s] of sessions) {
      const c = buildChat(model, id, lang);
      parts.push(`<h2>${esc((s.client && (s.client.title || s.client.name)) || id)} <span class="n">${esc(id)} · ${esc((s.start || '').replace('T', ' ').slice(0, 16))}</span></h2>`);
      if (!c.turns.length) parts.push(`<p class="n">${esc(L.none)}</p>`);
      for (const t of c.turns) {
        parts.push(`<div class="u"><b>${esc(L.user)}</b><br>${esc(unmask(t.prompt ? t.prompt.text : L.noPrompt, lang))}</div>`);
        if (t.steps.length) parts.push(`<div class="d"><b>${esc(L.did)}</b><ul>${t.steps.map((st) => `<li class="${st.risky || st.status === 'err' ? 'bad' : ''}">${st.icon} ${esc(unmask(st.text, lang))}${esc(stTxt(st.status, lang))}${st.alerts.length ? ' ⚠ ' + esc(st.alerts.map((a) => a.label).join(', ')) : ''}</li>`).join('')}</ul></div>`);
        if (t.reply) parts.push(`<div class="r"><b>${esc(L.reply)}</b><br>${esc(unmask(t.reply.text, lang))}</div>`);
      }
    }
    return parts.join('\n') + '\n</html>\n';
  }
  const out = [`# ${L.title}`, '', `> ${L.note}`, ''];
  for (const [id, s] of sessions) {
    const c = buildChat(model, id, lang);
    out.push(`## ${(s.client && (s.client.title || s.client.name)) || id}`, '', `\`${id}\` · ${(s.start || '').replace('T', ' ').slice(0, 16)}`, '');
    if (!c.turns.length) out.push(L.none, '');
    for (const t of c.turns) {
      out.push(`**${L.user}:** ${unmask(t.prompt ? t.prompt.text : L.noPrompt, lang).replace(/\n+/g, ' ')}`, '');
      if (t.steps.length) {
        out.push(`**${L.did}:**`, '');
        for (const st of t.steps) out.push(`- ${st.icon} ${unmask(st.text, lang)}${stTxt(st.status, lang)}${st.alerts.length ? ' ⚠ ' + st.alerts.map((a) => a.label).join(', ') : ''}`);
        out.push('');
      }
      if (t.reply) out.push(`**${L.reply}:** ${unmask(t.reply.text, lang)}`, '');
    }
  }
  return out.join('\n');
}
