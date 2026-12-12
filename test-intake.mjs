// node test-intake.mjs: the Discord intake's reactions and fast path (lib/intake.mjs, PORTAL.md "Discord")
// end to end against a local relay, with a stand-in for Discord and for Claude, and HTTP posts standing in
// for the listener (listener/test.mjs tests its debounce). Covers 👀 on a new message in #updates and in a
// team channel, #updates never copied into portal chat, the listener's POST /discord/intake running the
// intake with the short quiet window, the end state on each message (✅, 💬 with a thread, nothing for off
// topic, 👀 kept on a failure), team channels starting from now (no old chat), bot and webhook messages
// left alone, and two runs never sorting the same messages. Every name, id, and key here is made up.
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const fails = [];
const check = (ok, m) => { console.log((ok ? '  ok   ' : '  FAIL ') + m); if (!ok) fails.push(m); };
const until = async (f, ms = 5000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await f()) return true; await sleep(25); } return false; };

const SECRET = 'intake-secret-' + Math.random().toString(36).slice(2);
process.env.SESSION_SECRET = SECRET; process.env.REVIEW_STORE = 'memory';
const auth = await import('./lib/auth.mjs');

const ADMIN = 'admin@example.test';
const ORIGIN = 'https://sam-t-g.github.io';
const BRIDGE_KEY = 'test-bridge-key-' + Math.random().toString(36).slice(2);
const SYNC_KEY = 'test-sync-key-' + Math.random().toString(36).slice(2);
const APP = '700000000000000001', GUILD = '900000000000000000';
// #updates (not bridged), Software's channel (bridged, so its chat is copied too), Circuitry's channel
// (an intake channel only), and Everyone's bridged channel (not an intake channel).
const UPD = '900000000000000001', SOFT = '900000000000000003', CIRC = '900000000000000004', ALL = '900000000000000020';
const CH = { guild: GUILD, updates: UPD, all: '900000000000000002', teams: { software: SOFT, circuitry: CIRC }, bridge: { all: ALL, software: SOFT } };
const UID = { Kai: '800000000000000001', Ana: '800000000000000002' };

// ---------- The Discord stand-in.
const snowAt = (ms, n = 0) => String(((BigInt(ms) - 1420070400000n) << 22n) + BigInt(n));
let seq = 0;
const dc = { history: new Map(), reactions: [], unreactions: [], threads: [], posts: [], failRead: new Set(), fail403React: new Set() };
const hist = (ch) => { if (!dc.history.has(ch)) dc.history.set(ch, []); return dc.history.get(ch); };
const discord = createServer((req, res) => {
  let b = ''; req.on('data', (c) => { b += c; });
  req.on('end', () => {
    const u = new URL(req.url, 'http://x'), send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(obj === undefined ? '' : JSON.stringify(obj)); };
    if (req.headers.authorization !== 'Bot test-bot-token') return send(401, { message: '401: Unauthorized' });
    if (u.pathname === '/api/v10/applications/@me') return send(200, { id: APP, flags: 1 << 19, verify_key: 'ab'.repeat(32) });
    if (/\/commands$/.test(u.pathname) && req.method === 'PUT') return send(200, []);
    if (/^\/api\/v10\/guilds\/\d+\/members\/\d+$/.test(u.pathname)) return send(404, { message: 'Unknown Member', code: 10007 });
    let m = /^\/api\/v10\/channels\/(\d+)\/messages$/.exec(u.pathname);
    if (m && req.method === 'GET') {
      if (dc.failRead.has(m[1])) return send(500, { message: 'oops' });
      const limit = Number(u.searchParams.get('limit') || 50), list = dc.history.get(m[1]) || [];
      const after = BigInt(u.searchParams.get('after') || '0');
      return send(200, list.filter((x) => BigInt(x.id) > after).sort((x, y) => (BigInt(x.id) < BigInt(y.id) ? -1 : 1)).slice(0, limit).reverse());
    }
    if (m && req.method === 'POST') { const j = JSON.parse(b), id = snowAt(Date.now(), ++seq); dc.posts.push({ channel: m[1], id, ...j }); return send(200, { id }); }
    m = /^\/api\/v10\/channels\/(\d+)\/messages\/(\d+)\/threads$/.exec(u.pathname);
    if (m && req.method === 'POST') { const j = JSON.parse(b); dc.threads.push({ channel: m[1], from: m[2], name: j.name }); return send(201, { id: m[2], type: 11, name: j.name }); }
    m = /^\/api\/v10\/channels\/(\d+)\/messages\/(\d+)\/reactions\/([^/]+)\/@me$/.exec(u.pathname);
    if (m) {
      const r = { channel: m[1], id: m[2], emoji: decodeURIComponent(m[3]) };
      if (req.method === 'PUT' && dc.fail403React.has(m[2])) return send(403, { message: 'Missing Permissions', code: 50013 });
      (req.method === 'PUT' ? dc.reactions : dc.unreactions).push(r);
      return send(204);
    }
    m = /^\/api\/v10\/channels\/(\d+)\/webhooks$/.exec(u.pathname);
    if (m && req.method === 'GET') return send(200, []);
    if (m && req.method === 'POST') return send(200, { id: snowAt(Date.now(), ++seq), token: 'hooktoken', channel_id: m[1], application_id: APP });
    m = /^\/api\/v10\/webhooks\/(\d+)\/([^/]+)$/.exec(u.pathname);
    if (m) return send(200, { id: snowAt(Date.now(), ++seq), webhook_id: m[1] });
    send(404, { message: 'Unknown' });
  });
});
// Which reactions a message has now, by the bot.
const has = (id) => {
  const on = new Set();
  for (const r of [...dc.reactions.map((x) => ({ ...x, put: true })), ...dc.unreactions.map((x) => ({ ...x, put: false }))].filter((x) => x.id === id)) on[r.put ? 'add' : 'delete'](r.emoji);
  return on;
};

// ---------- The Claude stand-in: messages whose text has FILE are filed for software, ASK are filed and
// asked about, FAIL make the call fail, and everything else is skipped as off topic.
const claude = { calls: [], hold: null };
const anthropic = createServer((req, res) => {
  let b = ''; req.on('data', (c) => { b += c; });
  req.on('end', async () => {
    const body = JSON.parse(b), text = body.messages[0].content;
    const people = JSON.parse(/<discord_messages>\n([\s\S]*)\n<\/discord_messages>/.exec(text)[1]);
    const msgs = people.flatMap((pe) => pe.messages.map((m) => ({ ...m, uid: pe.uid })));
    claude.calls.push({ msgs, system: body.system });
    if (claude.hold) await claude.hold;
    if (msgs.some((m) => /FAIL/.test(m.text))) { res.writeHead(400, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'bad request for a test' } })); }
    const out = { items: [], skipped: [], questions: [], roster: [] };
    for (const m of msgs) {
      if (/FILE|ASK/.test(m.text)) out.items.push({ team: m.channel === 'circuitry' ? 'circuitry' : 'software', section: 'did', text: m.text, from: [m.id] });
      else out.skipped.push({ id: m.id, reason: 'offtopic' });
      if (/ASK/.test(m.text)) out.questions.push({ about: m.id, uid: m.uid, text: 'What voltage?', thread_name: 'Servo test' });
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ id: 'msg_test', type: 'message', role: 'assistant', model: body.model, content: [{ type: 'text', text: JSON.stringify(out) }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 10, output_tokens: 10 } }));
  });
});
const listen = (s) => new Promise((ok) => s.listen(0, '127.0.0.1', () => ok(s.address().port)));
const dPort = await listen(discord), aPort = await listen(anthropic);

let base, child = null;
const DIR = mkdtempSync(join(tmpdir(), 'relay-intake-'));
async function start(extra = {}) {
  const port = 20000 + Math.floor(Math.random() * 20000);
  child = spawn(process.execPath, [new URL('./server.mjs', import.meta.url).pathname], {
    // The scheduler's quiet window is long here (10 minutes), so a run that files anything shows the
    // listener's call used the short one.
    env: { ...process.env, PORT: String(port), REVIEW_STORE: 'file', STORE_DIR: DIR, SESSION_SECRET: SECRET, ADMINS: ADMIN,
      DISCORD_BOT_SOLAR: 'test-bot-token', DISCORD_CHANNELS_SOLAR: JSON.stringify(CH), DISCORD_SYNC_KEY_SOLAR: SYNC_KEY, DISCORD_BRIDGE_KEY_SOLAR: BRIDGE_KEY,
      DISCORD_API_BASE: `http://127.0.0.1:${dPort}/api/v10`, DISCORD_BATCH_MS: '100', DISCORD_QUIET_MS: '600000', DISCORD_FAST_QUIET_MS: '300',
      ANTHROPIC_API_KEY: 'test-key', ANTHROPIC_BASE_URL: `http://127.0.0.1:${aPort}`, GITHUB_API: 'http://127.0.0.1:9', ...extra },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 60; i++) { try { if ((await fetch(base + '/health')).ok) return; } catch { await sleep(100); } }
  throw new Error('server did not start');
}
async function stop() { if (!child) return; const c = child; child = null; c.kill('SIGTERM'); await new Promise((r) => c.on('exit', r)); }

const H = (tok) => ({ Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json', Origin: ORIGIN });
const call = async (tok, path, b) => { const r = await fetch(base + path, b ? { method: 'POST', headers: H(tok), body: JSON.stringify(b) } : { headers: H(tok) }); return { status: r.status, j: await r.json().catch(() => null) }; };
const ev = async (t, d) => { const r = await fetch(base + '/discord/events', { method: 'POST', headers: { 'X-Bridge-Key': BRIDGE_KEY, 'Content-Type': 'application/json' }, body: JSON.stringify({ t, d }) }); return { status: r.status, j: await r.json().catch(() => null) }; };
const trigger = async (key = BRIDGE_KEY) => { const r = await fetch(base + '/discord/intake', { method: 'POST', headers: { 'X-Bridge-Key': key, 'Content-Type': 'application/json' }, body: '{}' }); return { status: r.status, j: await r.json().catch(() => null) }; };
const sync = () => fetch(base + '/api/p/solar/discord/sync', { method: 'POST', headers: { 'X-Sync-Key': SYNC_KEY } }).then((r) => r.json());
// A Discord message, a second old (past the 300 ms quiet window), added to its channel's history.
const said = (who, channel, content, extra = {}) => {
  const m = { id: snowAt(Date.now(), ++seq), channel_id: channel, guild_id: GUILD, type: 0, content, timestamp: new Date(Date.now() - 1000).toISOString(), edited_timestamp: null, author: { id: UID[who] || '800000000000000777', username: who.toLowerCase(), global_name: who, bot: false }, mentions: [], attachments: [], ...extra };
  hist(channel).push(m);
  return m;
};
const sentToClaude = (id) => claude.calls.some((c) => c.msgs.some((m) => m.id === id));

await start();
try {
  const admin = auth.mintSession(ADMIN, 'Admin');
  // Kai and Ana are known to the bot already, so no first-time welcome turns a ✅ into a 💬.
  for (const [name, uid] of Object.entries(UID)) check((await call(admin, '/api/p/solar', { op: 'discord_person', uid, name, teams: ['software'] })).status === 200, `the bot knows ${name}`);

  // ---------- The prompt treats team channel chat as off topic.
  {
    const { SYSTEM } = await import('./lib/organize.mjs');
    check(/most of their messages are conversation/.test(SYSTEM) && /only when it reports project work/.test(SYSTEM) && /When you can't tell whether a message reports work, skip it as "offtopic"/.test(SYSTEM) && /Keep every number and unit exactly as written/.test(SYSTEM) && /A message in a team's channel is about that team/.test(SYSTEM), 'the prompt files team channel messages only when they report work, defaults them to that team, and still keeps what people wrote');
  }

  // ---------- The listener's config: intake channels apart from bridged ones.
  {
    const cfg = await fetch(base + '/discord/bridge-config', { headers: { 'X-Bridge-Key': BRIDGE_KEY } }).then((r) => r.json());
    check(JSON.stringify(cfg.channels) === JSON.stringify({ [ALL]: 'all', [SOFT]: 'software' }), `the bridged channels are as before, without #updates (${JSON.stringify(cfg.channels)})`);
    check([UPD, SOFT, CIRC].every((id) => cfg.intake.includes(id)) && cfg.intake.length === 3, `the intake channels are #updates and each team channel (${JSON.stringify(cfg.intake)})`);
    check((await trigger('wrong')).status === 401, 'the intake call with the wrong bridge key gets 401');
  }

  // ---------- No backfill: chat in the team channels from before the first run is never sorted.
  const oldSoft = said('Kai', SOFT, 'FILE old chat from last week', { id: snowAt(Date.now() - 5000, ++seq) }), oldCirc = said('Ana', CIRC, 'FILE old circuitry chat', { id: snowAt(Date.now() - 5000, ++seq) });
  const s0 = await sync();
  check(!s0.error && !sentToClaude(oldSoft.id) && !sentToClaude(oldCirc.id), `the first run starts the team channels from now (${JSON.stringify(s0)})`);
  const s0b = await sync();
  check(!sentToClaude(oldSoft.id) && !sentToClaude(oldCirc.id) && s0b.read === 0, 'and the next run doesn\'t read them either');

  // ---------- 👀 right away, in #updates and in a team channel.
  const u1 = said('Kai', UPD, 'FILE wired the LDR divider, 3.3 V at the midpoint');
  const r1 = await ev('MESSAGE_CREATE', u1);
  check(r1.status === 200 && r1.j.intake === 'seen' && has(u1.id).has('👀') && dc.reactions.some((r) => r.id === u1.id && r.channel === UPD && r.emoji === '👀'), `a new #updates message gets 👀 as the relay takes the event (${JSON.stringify(r1.j)})`);
  check(r1.j.result === 'ignored: not a bridged channel', '#updates is not copied into portal chat');
  const chats = [];
  for (const ch of ['all', 'software', 'circuitry', 'cad']) chats.push(...((await call(admin, `/api/p/solar/chat/${ch}?limit=200`)).j.messages || []));
  check(!chats.some((m) => m.discord && m.discord.id === u1.id), 'no portal chat channel has the #updates message');

  const s1 = said('Ana', SOFT, 'ASK servo sweep works');
  const r2 = await ev('MESSAGE_CREATE', s1);
  check(r2.j.result === 'created' && r2.j.intake === 'seen' && has(s1.id).has('👀'), `a new message in a bridged team channel gets 👀 and is still copied into portal chat (${JSON.stringify(r2.j)})`);
  check(((await call(admin, '/api/p/solar/chat/software?limit=200')).j.messages || []).some((m) => m.discord && m.discord.id === s1.id), 'it shows in Software\'s portal chat');
  const c1 = said('Kai', CIRC, 'lol nice');
  const r3 = await ev('MESSAGE_CREATE', c1);
  check(r3.j.intake === 'seen' && has(c1.id).has('👀'), 'a team channel that isn\'t bridged gets 👀 too');
  const r3b = await ev('MESSAGE_UPDATE', { ...c1, content: 'lol nice!', edited_timestamp: new Date().toISOString() });
  check(!('intake' in r3b.j), 'an edit gets no 👀');

  // Bot, webhook, and other app posts are never sorted and get no 👀.
  const bot = said('Bot', SOFT, 'FILE Draft ready to check', { author: { id: APP, username: 'bot', bot: true } });
  const hook = said('Lee', SOFT, 'FILE a portal message coming back', { webhook_id: '600000000000000001', application_id: APP, author: { id: '600000000000000001', username: 'Lee', bot: true } });
  const other = said('CI', UPD, 'FILE build passed', { author: { id: '800000000000000999', username: 'ci', bot: true } });
  for (const m of [bot, hook, other]) await ev('MESSAGE_CREATE', m);
  check([bot, hook, other].every((m) => !has(m.id).size), 'the bot\'s own posts, the portal\'s webhook posts, and other bots get no 👀');

  // ---------- The listener's call: one run, with the short quiet window, sorts the batch.
  const calls0 = claude.calls.length;
  const t1 = await trigger();
  check(t1.status === 200 && !t1.j.error && t1.j.filed === 2, `the listener's call runs the intake now, without waiting out the 10-minute quiet window (${JSON.stringify(t1.j)})`);
  check(claude.calls.length === calls0 + 1 && [u1, s1, c1].every((m) => sentToClaude(m.id)), 'the three new messages from three channels go to Claude in one call');
  check(![bot, hook, other].some((m) => sentToClaude(m.id)), 'bot and webhook messages never go to Claude');
  const sentAs = Object.fromEntries(claude.calls[calls0].msgs.map((m) => [m.id, m.channel]));
  check(sentAs[u1.id] === 'updates' && sentAs[s1.id] === 'software' && sentAs[c1.id] === 'circuitry', `each message tells Claude where it was posted, so a team channel defaults to its team (${JSON.stringify(sentAs)})`);

  // ---------- The end states.
  check(has(u1.id).has('✅') && !has(u1.id).has('👀') && !has(u1.id).has('💬'), 'filed with no question: 👀 comes off, ✅ goes on');
  check(has(s1.id).has('💬') && !has(s1.id).has('👀') && !has(s1.id).has('✅') && dc.threads.some((t) => t.from === s1.id && t.channel === SOFT), 'filed with a question: 👀 comes off, 💬 goes on, and the thread opens on the team channel message');
  check(dc.posts.some((x) => x.channel === s1.id && /What voltage\?/.test(x.content)), 'the question is asked in that thread');
  check(!has(c1.id).size && dc.unreactions.some((r) => r.id === c1.id && r.emoji === '👀'), 'skipped as off topic: 👀 comes off and nothing else goes on');
  check(dc.unreactions.filter((r) => r.emoji === '👀').every((r) => [UPD, SOFT, CIRC].includes(r.channel)), 'each reaction call goes to the message\'s own channel');
  const idx = (await call(admin, '/api/p/solar/index')).j;
  const drafts = Object.values(idx.docs || {}).filter((d) => d.source && d.source.kind === 'discord');
  check(drafts.some((d) => (d.teams || []).includes('software')), 'the filed messages are in Software\'s draft');
  check(!JSON.stringify(idx.meta || {}).includes(SOFT) && !JSON.stringify(idx.meta || {}).includes(CIRC), 'no team channel id is written to the index');

  // A message already sorted never gets 👀 again (the listener sent it twice, or late).
  const before = dc.reactions.length;
  const again = await ev('MESSAGE_CREATE', u1);
  check(again.j.intake === 'already sorted' && dc.reactions.length === before && !has(u1.id).has('👀'), 'a message the intake already sorted gets no 👀 again');
  // An event the listener held so long that a run's cursor passed it: no run will read it, so no 👀.
  const stale = { ...said('Kai', SOFT, 'FILE from before the channel started', { id: snowAt(Date.now() - 3600000, ++seq) }) };
  const rs = await ev('MESSAGE_CREATE', stale);
  check(rs.j.intake === 'before the cursor' && !has(stale.id).size, `a message from before a channel's cursor gets no 👀, since it would never come off (${rs.j.intake})`);

  // ---------- Failures keep 👀, and the next run finishes the message.
  const f1 = said('Kai', UPD, 'FAIL then FILE bracket printed at 40% infill');
  await ev('MESSAGE_CREATE', f1);
  const tf = await trigger();
  check(tf.j.error && has(f1.id).has('👀') && !has(f1.id).has('✅') && !dc.unreactions.some((r) => r.id === f1.id), `Claude failing leaves 👀 on (${tf.j.error})`);
  f1.content = 'FILE bracket printed at 40% infill';
  dc.failRead.add(UPD);
  const tr = await trigger();
  check(/Reading #updates failed/.test(tr.j.error || '') && has(f1.id).has('👀'), 'Discord failing leaves 👀 on too');
  dc.failRead.delete(UPD);
  const tok = await trigger();
  check(!tok.j.error && has(f1.id).has('✅') && !has(f1.id).has('👀'), `the next run files it: ✅ on, 👀 off (${JSON.stringify(tok.j)})`);

  // A team channel that can't be read doesn't stop the others.
  dc.failRead.add(CIRC);
  const k1 = said('Kai', UPD, 'FILE solar panel mounted');
  await ev('MESSAGE_CREATE', k1);
  const tc = await trigger();
  check(/Reading the Circuitry channel failed/.test(tc.j.error || '') && has(k1.id).has('✅'), 'a team channel Discord won\'t read is noted, and #updates is still sorted');
  dc.failRead.delete(CIRC);

  // A 403 on 👀 doesn't fail the event, and the run still sorts the message.
  const p1 = said('Ana', SOFT, 'FILE motor driver swapped');
  dc.fail403React.add(p1.id);
  const r403 = await ev('MESSAGE_CREATE', p1);
  check(r403.status === 200 && r403.j.result === 'created' && r403.j.intake === 'seen, but the reaction failed', 'Discord turning down 👀 (403) still copies the message and answers 200, so the listener doesn\'t send it again');
  dc.fail403React.delete(p1.id);
  await trigger();
  check(has(p1.id).has('✅'), 'and the run still files it');

  // ---------- Two runs never sort the same messages.
  const d1 = said('Kai', UPD, 'FILE encoder reads 1024 counts'), d2 = said('Ana', CIRC, 'FILE soldered the buck converter');
  await ev('MESSAGE_CREATE', d1); await ev('MESSAGE_CREATE', d2);
  let release; claude.hold = new Promise((ok) => { release = ok; });
  const n0 = claude.calls.length;
  const ta = trigger();
  await until(() => claude.calls.length === n0 + 1);
  const tb = trigger();
  const sched = await sync();
  check(sched.busy === true && sched.bridge, `the scheduler's sync during a run skips the intake and still catches up the chat bridge (${JSON.stringify({ busy: sched.busy, bridge: !!sched.bridge })})`);
  claude.hold = null; release();
  const [ra, rb] = await Promise.all([ta, tb]);
  check(ra.j.filed === 2 && !rb.j.busy && rb.j.filed === 0, `a second listener call waits for the first run, then finds nothing new (${JSON.stringify({ a: ra.j.filed, b: rb.j })})`);
  check(claude.calls.length === n0 + 1 && claude.calls.filter((c) => c.msgs.some((m) => m.id === d1.id)).length === 1, 'each message went to Claude once');
  check(dc.reactions.filter((r) => r.id === d1.id && r.emoji === '✅').length === 1 && dc.reactions.filter((r) => r.id === d2.id && r.emoji === '✅').length === 1, 'and got one ✅');

  // ---------- The scheduler still sorts on its own (the listener down), with its own quiet window.
  const late = said('Kai', CIRC, 'FILE tested the MPPT board', { timestamp: new Date(Date.now() - 700000).toISOString() });
  const sl = await sync();
  check(sl.filed === 1 && has(late.id).has('✅') && !has(late.id).has('👀'), `with no listener, the 10-minute sync files a team channel message and reacts ✅ (${JSON.stringify(sl)})`);
} finally {
  await stop();
  discord.close(); anthropic.close();
}
if (fails.length) { console.error(`\n${fails.length} intake check(s) failed`); process.exit(1); }
console.log('\nintake checks passed');
process.exit(0);
