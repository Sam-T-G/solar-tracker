// node test-metrics.mjs: contribution metrics (lib/metrics.mjs, PORTAL.md "Metrics"). First the module
// on its own (memory store, writes made to fail on purpose), then end to end against a local relay
// (file store in a temp folder): each op's event and counters, live typing, the routes, MCP, the
// SIGTERM flush, and the backfill. Every name, email, and id here is made up.
import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import WebSocket from 'ws';
import * as Y from 'yjs';
import * as syncProtocol from 'y-protocols/sync';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const fails = [];
const check = (ok, m) => { console.log((ok ? '  ok   ' : '  FAIL ') + m); if (!ok) fails.push(m); };
const until = async (f, ms = 4000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await f()) return true; await sleep(25); } return false; };

const SECRET = 'metrics-secret-' + Math.random().toString(36).slice(2);
process.env.SESSION_SECRET = SECRET; process.env.REVIEW_STORE = 'memory';
const M = await import('./lib/metrics.mjs');
const P = await import('./lib/projects.mjs');
const files = await import('./lib/files.mjs');
const auth = await import('./lib/auth.mjs');
const p = P.project('solar'), today = P.today(p);
const ADMIN = 'admin@example.test', ANA = 'ana@example.test', KAI = 'kai@example.test';
const kAna = P.keyOf(ANA), kKai = P.keyOf(KAI);
const who = (email, name, via = 'person', label = '') => ({ email, name, via, label, clubs: ['solar'] });
const SECRET_TEXT = 'the gearbox password is swordfish';

// ---------- The module on its own.
{
  // Only known fields survive: no text, no email, no stray strings in meta.
  const e = M.normalize(p, { who: who(ANA, 'Ana'), op: 'message', channel: 'all', text: SECRET_TEXT, email: ANA, words: 6, teams: ['software', 'nope'], meta: { note: SECRET_TEXT, reply: true, items: { 'What we did': 2 } } });
  check(e.key === kAna && e.via === 'person' && e.actor === null && e.teams.join() === 'software' && e.words === 6 && e.meta.reply === true && e.meta.items['What we did'] === 2, 'normalize keeps the key, via, teams, counts, and meta counts');
  check(!JSON.stringify(e).includes('swordfish') && !JSON.stringify(e).includes('@'), 'normalize drops text, emails, and strings in meta');
  const bot = M.normalize(p, { who: who(`discord-bot@${p.club}.invalid`, 'Discord', 'agent', '#updates'), op: 'discord_update' });
  check(bot.key === null && bot.via === 'discord' && bot.actor === 'Discord', 'the #updates bot counts for teams, not as a person');
  const ag = M.normalize(p, { who: who(KAI, 'Kai', 'agent', 'laptop agent kai@example.test'), op: 'message' });
  check(ag.key === kKai && ag.via === 'agent' && !ag.actor.includes('@'), 'an agent carries its owner\'s key and a label without an email');

  // Typing a word a letter at a time is one word; backspacing it is one word removed.
  let doc = new Y.Doc(), t = doc.getText('b'), prev = '', got = { wa: 0, wr: 0, ca: 0, cr: 0 };
  t.observe((ev) => { const d = M.deltaCounts(prev, t.toString(), ev.delta); prev = t.toString(); for (const k in d) got[k] += d[k]; });
  t.insert(0, 'Wired ');
  for (const ch of 'hello') t.insert(t.length, ch);
  for (let i = 0; i < 5; i++) t.delete(t.length - 1, 1);
  check(got.wa === 2 && got.wr === 1 && got.ca === 11 && got.cr === 5, `typing counts words where they start (${JSON.stringify(got)})`);

  // Recording and flushing, with the event log and the day counters captured.
  const logs = new Map(), real = { ...M.io };
  M.io.putLog = async (path, text) => { logs.set(path, text); };
  M.record(p, [{ who: who(ANA, 'Ana'), op: 'doc_create', kind: 'progress', doc: 'aaaaaaaaaaaa', teams: ['software'], words: 40 },
    { who: who(ANA, 'Ana'), op: 'message', channel: 'software', teams: ['software'], words: 3, meta: { reply: true } },
    { who: who(KAI, 'Kai'), op: 'request_resolve', request: 'bbbbbbbbbbbb', teams: ['circuitry'], ms: 3600000 },
    { who: who(KAI, 'Kai'), op: 'request_resolve', request: 'cccccccccccc', teams: ['circuitry'], ms: 7200000 },
    { who: who(KAI, 'Kai', 'agent', 'helper'), op: 'message', channel: 'all' },
    { who: who(ANA, 'Ana'), op: 'active' }, { who: who(ANA, 'Ana'), op: 'active' }]);
  check(await M.flush(), 'a flush with working storage reports success');
  const flushed = [...logs.values()].join('');
  check([...logs.keys()].every((k) => new RegExp(`^metrics/solar/${today}/\\d{4}-\\d{2}-\\d{2}T[\\d:.]+Z-[0-9a-f]{8}\\.ndjson$`).test(k)), 'event logs are named metrics/<club>/<day>/<iso>-<random>.ndjson');
  check(flushed.trim().split('\n').length === 6, `the second "active" on the same day is not recorded (${flushed.trim().split('\n').length} lines)`);
  let q = await M.query(p, { by: 'person' });
  const ana = q.rows.find((r) => r.key === kAna), kai = q.rows.find((r) => r.key === kKai);
  check(ana && ana.notes === 1 && ana.words === 40 && ana.chat === 1 && ana.replies === 1 && ana.active_days === 1 && ana.docs_touched === 1, 'person counters: notes, words, chat, replies, active, docs touched');
  check(kai && kai.requests_resolved === 2 && kai.resolve_median_ms === 5400000 && kai.agent_actions === 1 && kai.chat === 0, 'resolve times give a median, and an agent\'s message counts as an agent action for its owner, not as chat');
  q = await M.query(p, { by: 'team' });
  const fw = q.rows.find((r) => r.team === 'software'), el = q.rows.find((r) => r.team === 'circuitry');
  check(fw.notes === 1 && fw.chat === 1 && el.requests_resolved === 2 && fw.series.length === 30 && fw.series[29] === 2, 'team counters and a 30-day series');
  q = await M.query(p, { by: 'day', from: today, to: today });
  check(q.rows.length === 1 && q.rows[0].day === today && q.rows[0].notes === 1 && q.rows[0].active_people === 2, 'by day: one row per day');

  // A failed flush keeps everything; the next one writes it once.
  M.io.putLog = async () => { throw new Error('bucket down'); };
  M.io.putDay = async () => { throw new Error('firestore down'); };
  M.record(p, { who: who(ANA, 'Ana'), op: 'doc_comment', doc: 'aaaaaaaaaaaa', teams: ['software'], words: 4 });
  check((await M.flush()) === false, 'a flush that can\'t write reports failure instead of throwing');
  check((await M.eventsOn(p, today)).includes('"doc_comment"'), 'the unsaved event is still in the buffer');
  check((await M.query(p, {})).rows.find((r) => r.key === kAna).comments === 1, 'the unsaved counters still show');
  M.io.putLog = async (path, text) => { logs.set(path, text); }; M.io.putDay = real.putDay;
  check(await M.flush(), 'the next flush goes through');
  check([...logs.values()].join('').split('"doc_comment"').length === 2 && (await M.query(p, {})).rows.find((r) => r.key === kAna).comments === 1, 'the kept event and counters are written once');

  // The buffer is bounded: past 5,000 unsaved events the oldest go.
  M.io.putLog = async () => { throw new Error('bucket down'); };
  const err = console.error; let said = ''; console.error = (...a) => { said += a.join(' ') + '\n'; };
  for (let i = 0; i < 5003; i++) M.record(p, { who: who(ANA, 'Ana'), op: 'message_edit', channel: 'all' });
  await M.flush();
  console.error = err;
  const buffered = (await M.eventsOn(p, today)).trim().split('\n').length;
  check(buffered === 5000 && /dropped the 3 oldest/.test(said), `the buffer keeps the newest 5,000 and logs how many it dropped (${buffered})`);
  Object.assign(M.io, real);
  await M.flush();

  // Mentions: @Name and each member of an @team; never the person who wrote it.
  const ixStub = { people: new Map([[kAna, { teams: ['software'] }], [kKai, { teams: ['circuitry'] }]]) };
  const ev = M.mentions(p, who(ANA, 'Ana'), { people: [], teams: ['software', 'circuitry'], everyone: false }, ixStub, { channel: 'all' });
  check(ev.length === 2 && ev[0].op === 'mention_given' && ev[0].n === 1 && ev[1].key === kKai, '@team counts once per member, and not for the writer');

  // Renamed teams (projects.mjs renamed): an old id counts as its new team, a dropped team (systems) is
  // left out of the event, and days saved before the rename count under the new team. A dropped team's
  // counts leave the team totals but stay in each person's.
  const ren = M.normalize(p, { who: who(ANA, 'Ana'), op: 'message', teams: ['firmware', 'systems', 'electrical', 'software'] });
  check(ren.teams.join() === 'software,circuitry', `an event with old team ids counts for the new teams (${ren.teams.join()})`);
  const lk = (how, op = 'discord_linked') => M.normalize(p, { key: kAna, via: 'discord', actor: 'Discord', op, meta: { how } });
  check(['name', 'button', 'code', 'admin'].every((h) => lk(h).meta.how === h) && !lk('by email').meta && !lk('name', 'message').meta, 'discord_linked keeps meta.how (name, button, code, or admin), and no other string');
  const oldDay = new Date(Date.parse(today + 'T12:00:00Z') - 45 * 86400000).toISOString().slice(0, 10);
  const note = M.countersOf({ op: 'doc_create', kind: 'progress' });
  const realGet = M.io.getDay;
  M.io.getDay = async (id) => (id === `solar--${oldDay}` ? { club: 'solar', day: oldDay, people: { [kKai]: M.addTo(M.addTo({}, note), note) }, teams: { firmware: { ...note }, software: { ...note }, systems: { ...note } }, agents: {} } : realGet(id));
  const byTeam = await M.query(p, { by: 'team', from: oldDay, to: oldDay }), byPerson = await M.query(p, { by: 'person', from: oldDay, to: oldDay });
  M.io.getDay = realGet;
  check(byTeam.rows.map((r) => r.team).join() === 'software,circuitry,cad' && byTeam.rows.find((r) => r.team === 'software').notes === 2 && byTeam.rows.every((r) => r.team === 'software' || r.notes === 0), 'a day saved with firmware and systems counts firmware under Software and drops systems from team totals');
  check(byPerson.rows.find((r) => r.key === kKai).notes === 2, 'the same day keeps both notes in the person\'s own counts');

  // Old event logs are deleted after 400 days; recent ones stay.
  await files.putLog('metrics/solar/2020-01-01/2020-01-01T00:00:00.000Z-00000000.ndjson', '{}\n');
  const removed = await M.cleanup(p);
  check(removed === 1 && !(await files.readLog('metrics/solar/2020-01-01/2020-01-01T00:00:00.000Z-00000000.ndjson')) && (await files.listLogs(`metrics/solar/${today}/`)).length > 0, 'the daily cleanup deletes day folders older than 400 days');
}

// ---------- End to end against a local relay.
const DIR = mkdtempSync(join(tmpdir(), 'relay-metrics-'));
const ORIGIN = 'https://sam-t-g.github.io';
let base, child = null;
async function start(extra = {}) {
  const port = 20000 + Math.floor(Math.random() * 20000);
  child = spawn(process.execPath, [new URL('./server.mjs', import.meta.url).pathname], {
    env: { ...process.env, PORT: String(port), REVIEW_STORE: 'file', STORE_DIR: DIR, SESSION_SECRET: SECRET, ADMINS: ADMIN, METRICS_FLUSH_MS: '600000', METRICS_TYPING_MS: '300',
      DISCORD_BOT_SOLAR: '', DISCORD_WEBHOOK_SOLAR: '', DISCORD_CHANNELS_SOLAR: '', GITHUB_API: 'http://127.0.0.1:9', ANTHROPIC_API_KEY: '', ...extra },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 60; i++) { try { if ((await fetch(base + '/health')).ok) return; } catch { await sleep(100); } }
  throw new Error('server did not start');
}
async function stop() { if (!child) return; const c = child; child = null; c.kill('SIGTERM'); await new Promise((r) => c.on('exit', r)); }
const H = (tok) => ({ Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json', Origin: ORIGIN });
const call = async (tok, path, b) => { const r = await fetch(base + path, b ? { method: 'POST', headers: H(tok), body: JSON.stringify(b) } : { headers: H(tok) }); return { status: r.status, text: await r.text() }; };
const jcall = async (tok, path, b) => { const r = await call(tok, path, b); let j = null; try { j = JSON.parse(r.text); } catch { /* ndjson */ } return { ...r, j }; };
const op = (tok, b) => jcall(tok, '/api/p/solar', b);
const rowOf = (q, k) => (q.j.rows || []).find((r) => r.key === k) || {};
const eventsToday = async (tok) => (await call(tok, `/api/p/solar/metrics/events?date=${today}`)).text.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
const logFiles = () => { const root = join(DIR, 'files', 'metrics', 'solar'), out = []; if (!existsSync(root)) return out; for (const d of readdirSync(root)) for (const f of readdirSync(join(root, d))) out.push(readFileSync(join(root, d, f), 'utf8')); return out; };

function connect(room, tok) {
  const doc = new Y.Doc(), c = { doc, open: false };
  const ws = new WebSocket(`${base.replace(/^http/, 'ws')}/yjs/solar/${room}?token=${encodeURIComponent(tok)}`, { headers: { Origin: ORIGIN } });
  ws.binaryType = 'arraybuffer';
  c.ready = new Promise((ok) => { ws.on('open', () => { c.open = true; ok(true); }); ws.on('error', () => ok(false)); });
  c.synced = new Promise((ok) => { c.onSync = ok; });
  ws.on('open', () => { const e = encoding.createEncoder(); encoding.writeVarUint(e, 0); syncProtocol.writeSyncStep1(e, doc); ws.send(encoding.toUint8Array(e)); });
  ws.on('message', (data) => {
    const d = decoding.createDecoder(new Uint8Array(data)), t = decoding.readVarUint(d);
    if (t === 0) { const e = encoding.createEncoder(); encoding.writeVarUint(e, 0); const kind = syncProtocol.readSyncMessage(d, e, doc, c); if (kind === 1) c.onSync(true); if (encoding.length(e) > 1) ws.send(encoding.toUint8Array(e)); }
  });
  doc.on('update', (u, origin) => { if (origin === c || !c.open) return; const e = encoding.createEncoder(); encoding.writeVarUint(e, 0); syncProtocol.writeUpdate(e, u); ws.send(encoding.toUint8Array(e)); });
  c.close = () => ws.close();
  return c;
}

await start();
try {
  const pat = auth.mintSession(ADMIN, 'Pat'), ana = auth.mintSession(ANA, 'Ana'), kai = auth.mintSession(KAI, 'Kai');
  for (const [email, name] of [[ANA, 'Ana'], [KAI, 'Kai']]) await call(pat, '/api/members/solar', { email, name });
  await op(pat, { op: 'profile', name: 'Pat', teams: ['cad'] });
  await op(ana, { op: 'profile', name: 'Ana', teams: ['software'] });
  await op(kai, { op: 'profile', name: 'Kai', teams: ['circuitry', 'cad'] });
  await op(kai, { op: 'profile', teams: ['circuitry'] });
  await op(ana, { op: 'seen' }); await op(ana, { op: 'seen' });

  // Every kind of change.
  const doc = (await op(ana, { op: 'doc_create', kind: 'progress', title: 'LDR bench', teams: ['software'], body: 'Wired the divider and logged readings.' })).j.result;
  await op(ana, { op: 'doc_write', id: doc.id, text: 'Wired the divider and logged readings at noon today.' });
  await op(kai, { op: 'doc_comment', id: doc.id, text: `@Ana looks right. ${SECRET_TEXT}` });
  const dec = (await op(ana, { op: 'doc_create', kind: 'decision', title: 'One axis or two', teams: ['cad'] })).j.result;
  await op(ana, { op: 'doc_update', id: dec.id, status: 'decided' });
  await op(ana, { op: 'publish', id: dec.id });
  await op(pat, { op: 'published', id: dec.id, path: 'docs/decisions/0001-one-axis.md', commit: 'abc1234' });
  const test = (await op(kai, { op: 'doc_create', kind: 'test', title: 'Servo sweep', teams: ['circuitry'] })).j.result;
  await op(kai, { op: 'doc_update', id: test.id, status: 'fail' });
  await op(kai, { op: 'doc_update', id: test.id, archived: true });
  const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(200, 7)]);
  const up = await fetch(`${base}/api/p/solar/file?doc=${doc.id}&name=bench.png`, { method: 'POST', headers: { Authorization: 'Bearer ' + kai, Origin: ORIGIN }, body: PNG });
  const fileId = (await up.json()).result.id;
  await op(kai, { op: 'file_remove', id: doc.id, file: fileId });
  const req = (await op(ana, { op: 'request_create', to: 'circuitry', from: 'software', title: 'Pin for the LDR', text: SECRET_TEXT })).j.result;
  await op(kai, { op: 'request_claim', id: req.id });
  await op(kai, { op: 'request_reply', id: req.id, text: 'On it @software' });
  await op(kai, { op: 'request_resolve', id: req.id, note: 'A0' });
  await op(ana, { op: 'request_reopen', id: req.id });
  await op(kai, { op: 'team_status', team: 'circuitry', now: 'Wiring the second divider', blocked: 'Waiting on resistors' });
  await sleep(30);
  await op(kai, { op: 'team_status', team: 'circuitry', blocked: '' });
  const msg = (await op(ana, { op: 'message', channel: 'all', text: `@Kai ${SECRET_TEXT}` })).j.result;
  await op(kai, { op: 'message', channel: 'all', text: 'Thanks', replyTo: { id: msg.id, month: msg.month } });
  await op(kai, { op: 'react', channel: 'all', month: msg.month, id: msg.id, emoji: '👍' });
  await op(ana, { op: 'message_edit', channel: 'all', month: msg.month, id: msg.id, text: 'edited text here' });
  const gone = (await op(ana, { op: 'message', channel: 'all', text: 'to delete' })).j.result;
  await op(ana, { op: 'message_delete', channel: 'all', month: gone.month, id: gone.id });

  // An agent acting for Kai counts as Kai's agent, not as Kai's chat.
  const tok = (await jcall(kai, '/auth/agent-token', { label: 'test agent' })).j.token;
  await op(tok, { op: 'message', channel: 'circuitry', text: 'Agent note' });

  // Live typing: Kai's connection types into the doc in bursts, and the event is Kai's.
  const live = connect('p-doc-' + doc.id, kai); await live.ready; await live.synced;
  const body = live.doc.getText('body');
  for (const ch of ' Then moved the lamp') { body.insert(body.length, ch); await sleep(5); }
  check(await until(async () => (await eventsToday(pat)).some((e) => e.op === 'doc_write' && e.meta && e.meta.live)), 'live typing is recorded once the burst ends');
  const typed = (await eventsToday(pat)).filter((e) => e.op === 'doc_write' && e.meta && e.meta.live);
  check(typed.length === 1 && typed[0].key === kKai && typed[0].via === 'person' && typed[0].words === 4 && typed[0].chars === 20 && typed[0].doc === doc.id && typed[0].teams.join() === 'software', `one event per burst, with Kai's verified key, 4 words and 20 characters (${JSON.stringify(typed[0])})`);
  live.close();

  const evs = await eventsToday(pat), ops = new Set(evs.map((e) => e.op));
  const want = ['profile', 'team_join', 'team_leave', 'active', 'doc_create', 'doc_write', 'doc_comment', 'decision_decided', 'publish_ready', 'published', 'test_fail', 'archived', 'file_add', 'file_remove',
    'request_create', 'request_claim', 'request_reply', 'request_resolve', 'request_reopen', 'team_status', 'blocked_set', 'blocked_clear', 'message', 'message_edit', 'message_delete', 'react', 'react_received', 'mention_given', 'mention_received'];
  check(want.every((o) => ops.has(o)), `every op records its event (missing: ${want.filter((o) => !ops.has(o)).join(', ') || 'none'})`);
  check(evs.filter((e) => e.op === 'active' && e.key === kAna).length === 1, 'seen records one active event per person per day');
  const claim = evs.find((e) => e.op === 'request_claim'), res = evs.find((e) => e.op === 'request_resolve'), clr = evs.find((e) => e.op === 'blocked_clear');
  check(claim.ms >= 0 && res.ms >= claim.ms && res.meta.claimMs >= 0 && clr.ms >= 20, 'claim, resolve, and blocked times are recorded');
  check(evs.filter((e) => e.op === 'mention_received').map((e) => e.key).sort().join() === [kAna, kAna, kKai].sort().join(), '@Name and @team mentions count for each person named');
  const ag = evs.find((e) => e.via === 'agent');
  check(ag && ag.key === kKai && ag.actor === 'test agent', 'an agent\'s event carries its owner\'s key and its label');

  // The counts.
  const q = await jcall(ana, '/api/p/solar/metrics?by=person');
  const A = rowOf(q, kAna), K = rowOf(q, kKai);
  check(q.status === 200 && A.notes === 2 && A.chat === 2 && A.decided === 1 && A.requests_created === 1 && A.requests_reopened === 1 && A.mentions_given === 1 && A.reactions_received === 1, `Ana's counts (${JSON.stringify({ notes: A.notes, chat: A.chat })})`);
  check(K.notes === 1 && K.comments === 1 && K.requests_claimed === 1 && K.requests_resolved === 1 && K.tests_failed === 1 && K.photos === 1 && K.blocked_cleared === 1 && K.replies === 1 && K.agent_actions === 1 && K.chat === 1 && K.words >= 4, `Kai's counts (${JSON.stringify({ chat: K.chat, agent: K.agent_actions, words: K.words })})`);
  check(A.name === 'Ana' && A.active_days === 1 && A.series.length === 30 && A.last_active, 'rows carry the name, active days, a series, and last active');
  const qt = await jcall(kai, '/api/p/solar/metrics?by=team');
  const fw = qt.j.rows.find((r) => r.team === 'software'), el = qt.j.rows.find((r) => r.team === 'circuitry');
  check(fw.notes === 1 && el.requests_resolved === 1 && el.active_people === 1 && fw.active_people === 1, 'team rows: notes, requests resolved, and active people');
  const qd = await jcall(ana, `/api/p/solar/metrics?by=day&from=${today}&to=${today}&person=${kKai}`);
  check(qd.j.rows.length === 1 && qd.j.rows[0].active_people === 1 && qd.j.rows[0].comments === 1, 'by day for one person');

  // Who may read what.
  check((await jcall(tok, '/api/p/solar/metrics?by=team')).status === 200, 'an agent can read the counts');
  check((await call(ana, `/api/p/solar/metrics/events?date=${today}`)).status === 403, 'a member cannot read raw events');
  const patTok = (await jcall(pat, '/auth/agent-token', { label: 'admin agent' })).j.token;
  check((await call(patTok, `/api/p/solar/metrics/events?date=${today}`)).status === 403, 'an admin\'s agent cannot read raw events either');
  const rawR = await fetch(`${base}/api/p/solar/metrics/events?date=${today}`, { headers: H(pat) });
  check(rawR.status === 200 && /ndjson/.test(rawR.headers.get('content-type')), 'an admin reads the day\'s raw events as NDJSON');
  check((await op(ana, { op: 'metrics_backfill' })).status === 400 && (await op(tok, { op: 'metrics_backfill' })).status === 400, 'only an admin can run the backfill');

  // MCP.
  const mcp = new Client({ name: 'test', version: '1.0.0' });
  await mcp.connect(new StreamableHTTPClientTransport(new URL(base + '/portal/mcp'), { requestInit: { headers: { Authorization: 'Bearer ' + tok } } }));
  const mt = JSON.parse((await mcp.callTool({ name: 'get_metrics', arguments: { project: 'solar', by: 'person' } })).content[0].text);
  check(rowOf({ j: mt }, kAna).notes === 2, 'MCP get_metrics returns the same counts');
  await mcp.close();

  // SIGTERM saves the buffer (the flush interval here is 10 minutes, so nothing was written before).
  check(logFiles().length === 0, 'nothing was flushed before shutdown');
  await stop();
  const saved = logFiles().join('');
  check(saved.includes('"doc_comment"') && saved.includes('"request_resolve"'), 'SIGTERM writes the buffered events');
  check(!saved.includes('swordfish') && !saved.includes('example.test') && !saved.includes('Thanks') && !saved.includes('@'), 'no message text or email is in the flushed log');
  check(saved.trim().split('\n').every((l) => { try { const e = JSON.parse(l); return e.at && e.op && Array.isArray(e.teams); } catch { return false; } }), 'every line is one JSON event');

  // After a restart the counts come from the stored day counters.
  await start();
  const q2 = await jcall(ana, '/api/p/solar/metrics?by=person');
  check(rowOf(q2, kAna).notes === 2 && rowOf(q2, kKai).requests_resolved === 1, 'counts survive a restart');

  // Backfill: drop every metric, as if the portal had been used before metrics existed, then rebuild.
  await stop();
  rmSync(join(DIR, 'metrics'), { recursive: true, force: true }); rmSync(join(DIR, 'files', 'metrics'), { recursive: true, force: true });
  await start();
  check(rowOf(await jcall(ana, '/api/p/solar/metrics?by=person'), kAna).notes === 0, 'with the metrics gone, nothing is counted');
  const b1 = await op(pat, { op: 'metrics_backfill' });
  check(b1.status === 200 && b1.j.result.days === 1 && b1.j.result.events > 10, `an admin runs the backfill (${JSON.stringify(b1.j && b1.j.result)})`);
  const after1 = await jcall(ana, '/api/p/solar/metrics?by=person');
  const A1 = rowOf(after1, kAna), K1 = rowOf(after1, kKai);
  check(A1.notes === 2 && A1.chat === 1 && A1.decided === 1 && K1.comments === 1 && K1.requests_claimed === 0 && K1.chat === 1 && A1.reactions_received === 1, `backfilled counts come from the rooms (${JSON.stringify({ notes: A1.notes, chat: A1.chat, comments: K1.comments })})`);
  check(after1.j.backfilled.includes(today), 'backfilled days are marked');
  await op(pat, { op: 'metrics_backfill' });
  const after2 = await jcall(ana, '/api/p/solar/metrics?by=person');
  check(JSON.stringify(after2.j.rows) === JSON.stringify(after1.j.rows), 'a second backfill gives the same counts');
  await op(ana, { op: 'message', channel: 'all', text: 'after the backfill' });
  check(rowOf(await jcall(ana, '/api/p/solar/metrics?by=person'), kAna).chat === 2, 'live events add on top of backfilled ones');
  const term = await jcall(ana, `/api/p/solar/metrics?by=team&from=first`);
  check(term.j.from === today && term.j.first === today, '"from=first" starts at the first recorded day');

  // The client bundle has the Activity page.
  const js = readFileSync(new URL('./client/dist/portal.js', import.meta.url), 'utf8');
  check(js.includes('Copy as CSV') && js.includes('Your activity this week'), 'the client build includes the Activity page and the Profile line');
} catch (e) {
  console.error(e); fails.push('crashed: ' + e.message);
} finally {
  await stop();
}
if (fails.length) { console.error(`\n${fails.length} metrics check(s) failed`); process.exit(1); }
console.log('\nall metrics checks passed');
process.exit(0);
