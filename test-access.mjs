// node test-access.mjs: /access and the bot's ask to link (lib/access.mjs, PORTAL.md "Getting in through
// Discord") end to end against a local relay, with a stand-in for Discord and for Claude. Covers: /access
// adds a member, already a member, a bad email, outside the server and in a DM, the daily limit, changing
// your email (your own unconfirmed one is replaced; admin-added and signed-in members never are), the
// alert has no email, the deferred reply, the confirm prompt on first sign-in (Yes, No, expiry, agents and
// unsigned calls can't answer), and the ask to link: once in a thread on the message (with the welcome for
// a first-timer, in the same thread as a question), not again within 7 days, at most 3 times, a reminder
// for someone with an /access link waiting, nobody linked asked, and nothing written where members read.
// Every name, id, email, and key here is made up.
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { generateKeyPairSync, sign as edSign } from 'node:crypto';

const fails = [];
let passed = 0;
const check = (ok, m) => { console.log((ok ? '  ok   ' : '  FAIL ') + m); if (ok) passed++; else fails.push(m); };
const until = async (f, ms = 5000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await f()) return true; await sleep(25); } return false; };

const SECRET = 'access-secret-' + Math.random().toString(36).slice(2);
process.env.SESSION_SECRET = SECRET; process.env.REVIEW_STORE = 'memory';
const auth = await import('./lib/auth.mjs');
const { keyOf } = await import('./lib/portaldoc.mjs');
const A = await import('./lib/access.mjs');
const DC = await import('./client/portal/discord.js');

const ADMIN = 'admin@example.test', ORIGIN = 'https://sam-t-g.github.io', SITE = 'https://sam-t-g.github.io/solar-tracker/';
const SYNC_KEY = 'test-sync-key-' + Math.random().toString(36).slice(2);
const APP = '700000000000000001', GUILD = '900000000000000000', UPD = '900000000000000001', ALL = '900000000000000002';
const CH = { guild: GUILD, updates: UPD, all: ALL, teams: {} };
const UID = { Kai: '800000000000000001', Ana: '800000000000000002', Jo: '800000000000000003', Max: '800000000000000004', Rio: '800000000000000005', Tam: '800000000000000006', New: '800000000000000007', Lim: '800000000000000008', Pen: '800000000000000009' };
const ED = generateKeyPairSync('ed25519');
const PUBLIC_HEX = ED.publicKey.export({ format: 'der', type: 'spki' }).subarray(12).toString('hex');

// ---------- The Discord stand-in.
const snowAt = (ms, n = 0) => String(((BigInt(ms) - 1420070400000n) << 22n) + BigInt(n));
let seq = 0;
const dc = { history: [], threads: [], posts: [], edits: [] };
const discord = createServer((req, res) => {
  let b = ''; req.on('data', (c) => { b += c; });
  req.on('end', () => {
    const u = new URL(req.url, 'http://x'), send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(obj === undefined ? '' : JSON.stringify(obj)); };
    let m = /^\/api\/v10\/webhooks\/(\d+)\/([^/]+)\/messages\/@original$/.exec(u.pathname);
    if (m && req.method === 'PATCH') { dc.edits.push({ app: m[1], token: m[2], ...JSON.parse(b) }); return send(200, {}); }
    if (req.headers.authorization !== 'Bot test-bot-token') return send(401, { message: '401: Unauthorized' });
    if (u.pathname === '/api/v10/applications/@me') return send(200, { id: APP, flags: 1 << 19, verify_key: PUBLIC_HEX });
    if (/\/commands$/.test(u.pathname) && req.method === 'PUT') return send(200, []);
    if (/^\/api\/v10\/guilds\/\d+\/members\/\d+$/.test(u.pathname)) return send(404, { message: 'Unknown Member', code: 10007 });
    if (u.pathname === '/api/v10/users/@me/channels') return send(500, { message: 'no DMs in this test' });
    m = /^\/api\/v10\/channels\/(\d+)\/messages$/.exec(u.pathname);
    if (m && req.method === 'GET') {
      const after = BigInt(u.searchParams.get('after') || '0'), list = m[1] === UPD ? dc.history : [];
      return send(200, list.filter((x) => BigInt(x.id) > after).sort((x, y) => (BigInt(x.id) < BigInt(y.id) ? -1 : 1)).reverse());
    }
    if (m && req.method === 'POST') { const id = snowAt(Date.now(), ++seq); dc.posts.push({ channel: m[1], id, ...JSON.parse(b) }); return send(200, { id }); }
    m = /^\/api\/v10\/channels\/(\d+)\/messages\/(\d+)\/threads$/.exec(u.pathname);
    if (m && req.method === 'POST') { const j = JSON.parse(b); dc.threads.push({ channel: m[1], from: m[2], name: j.name }); return send(201, { id: m[2], type: 11, name: j.name }); }
    if (/\/reactions\//.test(u.pathname)) return send(204);
    send(404, { message: 'Unknown' });
  });
});
// ---------- The Claude stand-in: FILE and ASK are filed (ASK also asked about), the rest is off topic.
const anthropic = createServer((req, res) => {
  let b = ''; req.on('data', (c) => { b += c; });
  req.on('end', () => {
    const body = JSON.parse(b), text = body.messages[0].content;
    const people = JSON.parse(/<discord_messages>\n([\s\S]*)\n<\/discord_messages>/.exec(text)[1]);
    const out = { items: [], skipped: [], questions: [], roster: [] };
    for (const pe of people) for (const m of pe.messages) {
      if (/FILE|ASK/.test(m.text)) out.items.push({ team: 'software', section: 'did', text: m.text, from: [m.id] });
      else out.skipped.push({ id: m.id, reason: 'offtopic' });
      if (/ASK/.test(m.text)) out.questions.push({ about: m.id, uid: pe.uid, text: 'What voltage?', thread_name: 'Servo test' });
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ id: 'msg_test', type: 'message', role: 'assistant', model: body.model, content: [{ type: 'text', text: JSON.stringify(out) }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 10, output_tokens: 10 } }));
  });
});
const listen = (s) => new Promise((ok) => s.listen(0, '127.0.0.1', () => ok(s.address().port)));
const dPort = await listen(discord), aPort = await listen(anthropic);

let base, child = null;
const DIR = mkdtempSync(join(tmpdir(), 'relay-access-'));
async function start(extra = {}) {
  const port = 20000 + Math.floor(Math.random() * 20000);
  child = spawn(process.execPath, [new URL('./server.mjs', import.meta.url).pathname], {
    env: { ...process.env, PORT: String(port), REVIEW_STORE: 'file', STORE_DIR: DIR, SESSION_SECRET: SECRET, ADMINS: ADMIN,
      DISCORD_BOT_SOLAR: 'test-bot-token', DISCORD_CHANNELS_SOLAR: JSON.stringify(CH), DISCORD_SYNC_KEY_SOLAR: SYNC_KEY, DISCORD_OAUTH_SECRET_SOLAR: 'test-oauth',
      DISCORD_API_BASE: `http://127.0.0.1:${dPort}/api/v10`, DISCORD_BATCH_MS: '100', DISCORD_QUIET_MS: '0', DISCORD_PUBLIC_KEY: PUBLIC_HEX,
      ANTHROPIC_API_KEY: 'test-key', ANTHROPIC_BASE_URL: `http://127.0.0.1:${aPort}`, GITHUB_API: 'http://127.0.0.1:9', ...extra },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 60; i++) { try { if ((await fetch(base + '/health')).ok) return; } catch { await sleep(100); } }
  throw new Error('server did not start');
}
async function stop() { if (!child) return; const c = child; child = null; c.kill('SIGTERM'); await new Promise((r) => c.on('exit', r)); }

const H = (tok) => ({ ...(tok ? { Authorization: 'Bearer ' + tok } : {}), 'Content-Type': 'application/json', Origin: ORIGIN });
const call = async (tok, path, b) => { const r = await fetch(base + path, b ? { method: 'POST', headers: H(tok), body: JSON.stringify(b) } : { headers: H(tok) }); return { status: r.status, j: await r.json().catch(() => null) }; };
const interact = async (body) => {
  const raw = JSON.stringify(body), ts = Math.floor(Date.now() / 1000), sig = edSign(null, Buffer.from(ts + raw), ED.privateKey).toString('hex');
  const r = await fetch(base + '/discord/interactions', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Signature-Ed25519': sig, 'X-Signature-Timestamp': String(ts) }, body: raw });
  return { status: r.status, j: await r.json().catch(() => null) };
};
const accessCmd = (who, email, { guild = GUILD, nick = null, dm = false } = {}) => {
  const user = { id: UID[who], username: who.toLowerCase(), global_name: who };
  return { type: 2, application_id: APP, token: 'interaction-token-' + who, ...(dm ? { user } : { guild_id: guild, member: { nick, user } }), data: { name: 'access', options: [{ name: 'email', value: email }] } };
};
const access = async (who, email, o) => { const r = await interact(accessCmd(who, email, o)); return r.j && r.j.data ? r.j.data.content : r; };
const members = () => { const f = join(DIR, 'members', 'solar.json'); return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')).people : {}; };
const asksFile = join(DIR, 'discordAsks', 'solar.json');
const asks = () => (existsSync(asksFile) ? JSON.parse(readFileSync(asksFile, 'utf8')) : {});
const setAsk = (uid, rec) => { const all = asks(); all[uid] = rec; writeFileSync(asksFile, JSON.stringify(all)); };
const sync = () => fetch(base + '/api/p/solar/discord/sync', { method: 'POST', headers: { 'X-Sync-Key': SYNC_KEY } }).then((r) => r.json());
const said = (who, content, extra = {}) => {
  const m = { id: snowAt(Date.now(), ++seq), channel_id: UPD, guild_id: GUILD, type: 0, content, timestamp: new Date(Date.now() - 60000).toISOString(), edited_timestamp: null, author: { id: UID[who], username: who.toLowerCase(), global_name: who, bot: false }, mentions: [], attachments: [], embeds: [], ...extra };
  dc.history.push(m);
  return m;
};
const postsIn = (id) => dc.posts.filter((x) => x.channel === id);
const DAYS = (n) => new Date(Date.now() - n * 86400000).toISOString();

await start();
try {
  const admin = auth.mintSession(ADMIN, 'Admin');
  const index = async () => (await call(admin, '/api/p/solar/index')).j;
  const kaiMail = 'kai@example.test', anaMail = 'ana.admin@example.test';
  check((await call(admin, '/api/members/solar', { email: anaMail, name: 'Ana' })).status === 200, 'an admin adds Ana the usual way');

  // ---------- Small pieces.
  check(A.goodEmail('kai.lee+x@example.test') && !A.goodEmail('kai') && !A.goodEmail('a@b') && !A.goodEmail('a b@example.test') && !A.goodEmail('a..b@example.test') && !A.goodEmail('x'.repeat(250) + '@example.test'), 'the email check takes a plain address and refuses obvious junk');
  check(A.due(null) && !A.due({ n: 1, at: DAYS(6) }) && A.due({ n: 1, at: DAYS(8) }) && !A.due({ n: 3, at: DAYS(30) }) && !A.due({ n: 0, at: DAYS(1), how: 'access' }), 'an ask is due when never asked, or under 3 asks and 7 days since the last one (/access counts as asked)');

  // ---------- Where /access works.
  check(/works in the Solar Tracker server/.test(await access('Kai', kaiMail, { guild: '900000000000000099' })) && !members()[kaiMail], 'outside the club server /access is refused and adds nobody');
  check(/works in the Solar Tracker server/.test(await access('Kai', kaiMail, { dm: true })) && !members()[kaiMail], 'in a DM /access is refused and adds nobody');
  check(/isn't an email address/.test(await access('Kai', 'not-an-email')) && /isn't an email address/.test(await access('Kai', 'kai@@example')), 'a bad email is refused');

  // ---------- Success.
  dc.posts.length = 0;
  const ok1 = await interact(accessCmd('Kai', '  KAI@Example.TEST ', { nick: 'Kai L' }));
  const rec = members()[kaiMail];
  check(ok1.j.type === 4 && ok1.j.data.flags === 64 && ok1.j.data.content.startsWith("You're in. ") && ok1.j.data.content.includes(SITE) && ok1.j.data.content.includes(kaiMail) && /press Yes/.test(ok1.j.data.content), '/access says they\'re in, only to them, with the portal address and the email to sign in as');
  check(rec && rec.name === 'Kai L' && rec.role === 'member' && rec.via === 'discord' && rec.discordUid === UID.Kai && rec.by === 'discord:' + UID.Kai && rec.pendingDiscord && rec.pendingDiscord.uid === UID.Kai && !rec.signedIn, 'the email is trimmed and lowercased and added to the member list, named by the server nickname, marked as added through Discord by that account, with a link waiting');
  const listed = (await call(admin, '/api/members/solar')).j.find((x) => x.email === kaiMail);
  check(listed && listed.via === 'discord' && listed.signedIn === false, 'the admin member list shows it came from Discord');
  check(await until(() => dc.posts.some((x) => x.channel === ALL && /Kai L on Discord got portal access with \/access\./.test(x.content))), 'one line goes to the alerts channel naming the Discord person');
  check(!dc.posts.some((x) => /example\.test/i.test(x.content)), 'the alert never has the email');
  let ix = await index();
  check(ix.meta.discordPeople[UID.Kai].access && ix.meta.discordPeople[UID.Kai].access.confirmed === false && !JSON.stringify(ix).includes('example.test') && !ix.meta.discordPeople[UID.Kai].key, 'the roster marks the account as waiting to confirm, with no email anywhere in the index and no link yet');
  check(DC.rosterRows(ix, { teams: [] }).find((r) => r.uid === UID.Kai).access === 'waiting' && /hasn't confirmed yet/.test(DC.ACCESS.waiting), 'the admin roster shows they got access and haven\'t confirmed');

  // ---------- Already a member.
  const already = await access('Ana', anaMail);
  check(already.startsWith(`${anaMail} is already on the member list.`) && members()[anaMail].by === ADMIN && !members()[anaMail].via, 'an email already on the list says so and stays an admin-added member');

  // ---------- Changing your email.
  const kai2 = 'kai.two@example.test';
  dc.posts.length = 0;
  const sw = await access('Kai', kai2);
  check(/^I swapped your earlier \/access email for this one\. You're in\./.test(sw) && !members()[kaiMail] && members()[kai2] && members()[kai2].discordUid === UID.Kai, 'running /access again with a new email replaces your own earlier one nobody signed in with');
  check(await until(() => dc.posts.some((x) => x.channel === ALL && /changed the email on their portal access/.test(x.content))) && !dc.posts.some((x) => /example\.test/.test(x.content)), 'the swap is posted to the alerts channel, without either email');
  // Kai signs in with the second one: from then on /access never removes it.
  const kaiTok = auth.mintSession(kai2, 'Kai');
  const first = await call(kaiTok, '/api/p/solar');
  check(first.status === 200 && members()[kai2].signedIn, 'opening the portal records the first sign-in');
  const kai3 = 'kai.three@example.test';
  await access('Kai', kai3);
  check(members()[kai2] && members()[kai3], 'a member who has signed in is never replaced by a later /access');
  // Ana's admin-added email is never removed by her /access with another one.
  await access('Ana', 'ana.other@example.test');
  check(members()[anaMail] && members()['ana.other@example.test'], 'an admin-added member is never removed by /access');

  // ---------- The daily limit.
  for (let i = 0; i < 5; i++) await access('Lim', `lim${i}@example.test`);
  check(/You've run \/access 5 times today/.test(await access('Lim', 'lim9@example.test')) && !members()['lim9@example.test'], 'a sixth /access in a day is refused');

  // ---------- Confirm on first sign-in.
  check(first.j.me.discordAsk && first.j.me.discordAsk.name === 'Kai' && !JSON.stringify(first.j.me.discordAsk).includes(UID.Kai), 'the page gets the Discord name to ask about (no id)');
  const agentTok = (await call(kaiTok, '/auth/agent-token', { label: 'test agent' })).j.token;
  check((await call(agentTok, '/api/p/solar/discord/access', { yes: true })).status === 403 && (await call(null, '/api/p/solar/discord/access', { yes: true })).status === 401 && !(await index()).meta.discordPeople[UID.Kai].key, 'an agent token or an unsigned call can\'t confirm');
  check(!(await call(agentTok, '/api/p/solar')).j.me.discordAsk, 'an agent isn\'t shown the question');
  const yes = await call(kaiTok, '/api/p/solar/discord/access', { yes: true });
  ix = await index();
  const kr = ix.meta.discordPeople[UID.Kai];
  check(yes.status === 200 && yes.j.linked && kr.key === keyOf(kai2) && kr.linkedBy === 'access' && kr.access.confirmed && !members()[kai2].pendingDiscord && members()[kai2].discordConfirmed, 'Yes links the Discord account to them (linkedBy access) and clears the waiting link');
  check(!(await call(kaiTok, '/api/p/solar')).j.me.discordAsk && (await call(kaiTok, '/api/p/solar/discord/access', { yes: true })).status === 404, 'the question is asked once');
  check(DC.rosterRows(ix, { teams: [] }).find((r) => r.uid === UID.Kai).access === 'confirmed' && DC.HOW.access === 'linked by the person', 'the admin roster shows it confirmed');
  // No: Ana says it isn't her.
  const anaTok = auth.mintSession(anaMail, 'Ana');
  check((await call(anaTok, '/api/p/solar')).j.me.discordAsk, 'an admin-added member who ran /access is asked too');
  const no = await call(anaTok, '/api/p/solar/discord/access', { yes: false });
  ix = await index();
  check(no.status === 200 && no.j.linked === false && !ix.meta.discordPeople[UID.Ana].key && ix.meta.discordPeople[UID.Ana].access.declined && members()[anaMail] && !members()[anaMail].pendingDiscord, 'No drops the waiting link and leaves them a member');
  // Expiry: a link waiting more than 30 days is gone.
  await access('Jo', 'jo@example.test');
  const doc = JSON.parse(readFileSync(join(DIR, 'members', 'solar.json'), 'utf8'));
  doc.people['jo@example.test'].pendingDiscord.at = DAYS(31);
  writeFileSync(join(DIR, 'members', 'solar.json'), JSON.stringify(doc));
  await stop(); await start();
  const joTok = auth.mintSession('jo@example.test', 'Jo');
  check(!(await call(joTok, '/api/p/solar')).j.me.discordAsk && (await call(joTok, '/api/p/solar/discord/access', { yes: true })).status === 404 && !members()['jo@example.test'].pendingDiscord, 'a link waiting more than 30 days expires and can\'t be confirmed');

  // ---------- A slow /access answers "thinking" and edits the reply in.
  await stop(); await start({ DISCORD_DEFER_MS: '0' });
  const d = await interact(accessCmd('Tam', 'tam@example.test'));
  check(d.j.type === 5 && d.j.data.flags === 64, 'a deferred /access answers "thinking", visible only to them');
  check(await until(() => dc.edits.some((x) => x.app === APP && x.token === 'interaction-token-Tam' && x.content.startsWith("You're in."))), 'then the reply is edited in through the interaction webhook');
  await stop(); await start();

  // ---------- Asking unlinked people to link.
  for (const who of ['Rio', 'Max']) await call(admin, '/api/p/solar', { op: 'discord_person', uid: UID[who], name: who, teams: ['software'] });
  dc.posts.length = 0; dc.threads.length = 0;
  const r1 = said('Rio', 'FILE wired the servo');
  const k1 = said('Kai', 'FILE flashed the board');
  const bot = said('Kai', 'FILE build passed', { author: { id: '700000000000000002', username: 'ci', bot: true } });
  const hook = said('Kai', 'FILE from a webhook', { webhook_id: '700000000000000003' });
  const s1 = await sync();
  check(s1.filed >= 2 && !s1.error, `the messages are filed as usual (${JSON.stringify(s1)})`);
  check(dc.threads.some((t) => t.from === r1.id) && postsIn(r1.id).length === 1 && postsIn(r1.id)[0].content.startsWith(`<@${UID.Rio}> To get into the Solar Tracker portal, run /access here`) && /press Connect Discord/.test(postsIn(r1.id)[0].content) && JSON.stringify(postsIn(r1.id)[0].allowed_mentions.users) === JSON.stringify([UID.Rio]), 'an unlinked person is asked once, in a thread on their message, pinging only them');
  check(!dc.posts.some((x) => x.channel === UPD), 'the ask never goes in the channel itself');
  check(!dc.threads.some((t) => [k1.id, bot.id, hook.id].includes(t.from)), 'a linked person, a bot, and a webhook are never asked');
  check(asks()[UID.Rio] && asks()[UID.Rio].n === 1, 'the ask is kept in the relay-only store');
  ix = await index();
  check(!('discordAsks' in ix.meta) && !JSON.stringify(ix.meta.discordPeople[UID.Rio]).match(/"(n|how)"/) && !JSON.stringify(ix).includes(asks()[UID.Rio].at), 'nothing about the ask is written where members can read');
  const r2 = said('Rio', 'FILE tuned the PID');
  await sync();
  check(!dc.threads.some((t) => t.from === r2.id), 'no second ask within 7 days');
  setAsk(UID.Rio, { n: 1, at: DAYS(8), how: 'thread' });
  const r3 = said('Rio', 'FILE swapped the gears');
  await sync();
  check(dc.threads.some((t) => t.from === r3.id) && asks()[UID.Rio].n === 2, 'asked again after 7 days');
  setAsk(UID.Rio, { n: 3, at: DAYS(30), how: 'thread' });
  const r4 = said('Rio', 'FILE checked the wiring');
  await sync();
  check(!dc.threads.some((t) => t.from === r4.id) && asks()[UID.Rio].n === 3, 'after 3 asks the bot stops');
  // A question for them goes in the same thread as the ask.
  const m1 = said('Max', 'ASK servo sweep works');
  await sync();
  check(dc.threads.filter((t) => t.from === m1.id).length === 1 && postsIn(m1.id).length === 1 && /What voltage\?/.test(postsIn(m1.id)[0].content) && /run \/access here/.test(postsIn(m1.id)[0].content), 'a message that gets a question gets the ask in that same thread and post');
  // A first-timer gets one message: the welcome and the ask together.
  const n1 = said('New', 'FILE printed the bracket');
  await sync();
  check(postsIn(n1.id).length === 1 && /Welcome! Which team are you on/.test(postsIn(n1.id)[0].content) && /run \/access here/.test(postsIn(n1.id)[0].content), 'a first-timer gets the welcome and the ask in one message');
  // Someone with an /access link waiting is reminded to sign in and confirm.
  await call(admin, '/api/p/solar', { op: 'discord_person', uid: UID.Pen, name: 'Pen', teams: ['software'] });
  await access('Pen', 'pen@example.test');
  const p1 = said('Pen', 'FILE measured the panel');
  await sync();
  check(!dc.threads.some((t) => t.from === p1.id), 'running /access counts as asked, so they aren\'t asked right after');
  setAsk(UID.Pen, { n: 0, at: DAYS(8), how: 'access' });
  const p2 = said('Pen', 'FILE measured it again');
  await sync();
  check(postsIn(p2.id).length === 1 && /You asked for portal access with \/access\. Sign in at/.test(postsIn(p2.id)[0].content) && !/run \/access here/.test(postsIn(p2.id)[0].content) && !/example\.test/.test(postsIn(p2.id)[0].content), 'someone with an /access link waiting is reminded to sign in and confirm, not told to run /access');
  // Kai, now linked through /access, is never asked.
  const k2 = said('Kai', 'FILE soldered the header');
  await sync();
  check(!dc.threads.some((t) => t.from === k2.id), 'a person linked through /access is never asked');
} catch (e) {
  console.error(e); fails.push('crashed: ' + e.message);
} finally {
  await stop(); discord.close(); anthropic.close();
}
if (fails.length) { console.error(`\n${fails.length} access check(s) failed`); process.exit(1); }
console.log(`\nall ${passed} access checks passed`);
process.exit(0);
