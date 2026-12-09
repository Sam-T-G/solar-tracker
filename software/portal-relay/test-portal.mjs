// node test-portal.mjs: the project portal end to end against a local relay (file store in a temp
// folder, so a restart is tested), with stand-ins for Discord and GitHub. With a URL
// (node test-portal.mjs <base-url>) it only checks a deployed relay answers for the portal.
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync } from 'node:fs';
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

if (process.argv[2]) {
  // Live: no session to mint here, so check what an anonymous caller sees.
  const base = process.argv[2];
  const r = await fetch(base + '/api/p/solar', { headers: { Origin: 'https://sam-t-g.github.io' } });
  check(r.status === 401, `live: /api/p/solar asks for sign-in (${r.status})`);
  const js = await fetch(base + '/client/portal/v1/portal.js');
  check(js.ok && (await js.text()).length > 10000, 'live: the portal app is served');
  const ws = await new Promise((ok) => { const w = new WebSocket(base.replace(/^http/, 'ws') + '/yjs/solar/p-index?token=x', { headers: { Origin: 'https://sam-t-g.github.io' } }); w.on('unexpected-response', (q, res) => ok(res.statusCode)); w.on('open', () => { w.close(); ok(200); }); w.on('error', () => ok(0)); });
  check(ws === 401, `live: the portal index room refuses a bad token (${ws})`);
  if (fails.length) { console.error(`\n${fails.length} portal live check(s) failed`); process.exit(1); }
  console.log('\nportal live checks passed'); process.exit(0);
}

const SECRET = 'test-secret-' + Math.random().toString(36).slice(2);
process.env.SESSION_SECRET = SECRET; process.env.REVIEW_STORE = 'memory';
const auth = await import('./lib/auth.mjs');
const { keyOf, mergeLines } = await import('./lib/portaldoc.mjs');
const { unmask } = await import('./lib/discord.mjs');
const DC = await import('./client/portal/discord.js');
const ADMIN = 'sam@example.test', LEE = 'lee@example.test', KAI = 'kai@example.test', GDG_ONLY = 'gdg@example.test', OUTSIDER = 'nobody@example.test';
const ORIGIN = 'https://sam-t-g.github.io';
const DIR = mkdtempSync(join(tmpdir(), 'relay-portal-'));

// Stand-ins: Discord (the bot's REST API and the old webhook), Claude's Messages API, and a GitHub API
// that answers with ETags. Every id here is made up.
const CH = { guild: '900000000000000000', updates: '900000000000000001', all: '900000000000000002', teams: { firmware: '900000000000000003', electrical: '900000000000000004', mechanical: '900000000000000005' } };   // Systems has no channel
const SYNC_KEY = 'test-sync-key-' + Math.random().toString(36).slice(2);
// Knobs: emptyContent (messages come back with no text), intent (the application's flags; null answers
// 500), fail429 / fail403 (the next N posts), auth401 (every bot call is turned down).
const posts = [], hookPosts = [], reactions = [], fakeDiscord = { updates: [], emptyContent: false, intent: 1 << 19, fail429: 0, fail403: 0, auth401: false, reads: 0, calls: 0, postTries: [] };
const snowAt = (ms, n = 0) => String(((BigInt(ms) - 1420070400000n) << 22n) + BigInt(n));
let seq = 0;
const said = (text, { name = 'Kai', at = Date.now(), bot = false, files = [], type = 0 } = {}) => {
  const m = { id: snowAt(at, ++seq), type, timestamp: new Date(at).toISOString(), content: text, author: { id: '800000000000000' + (bot ? '999' : '001'), username: name.toLowerCase(), global_name: name, bot }, attachments: files.map((f) => ({ id: '1', filename: f, url: 'https://cdn.example/' + f, size: 10, content_type: 'image/jpeg' })), embeds: [] };
  fakeDiscord.updates.push(m); return m;
};
const discord = createServer((req, res) => {
  let b = ''; req.on('data', (c) => { b += c; });
  req.on('end', () => {
    const u = new URL(req.url, 'http://x'), send = (code, obj, h = {}) => { res.writeHead(code, { 'Content-Type': 'application/json', ...h }); res.end(obj === undefined ? '' : JSON.stringify(obj)); };
    if (u.pathname === '/hook') { hookPosts.push(JSON.parse(b)); return send(204); }
    fakeDiscord.calls++;
    if (fakeDiscord.auth401 || req.headers.authorization !== 'Bot test-bot-token' || !/^DiscordBot \(/.test(req.headers['user-agent'] || '')) return send(401, { message: '401: Unauthorized' });
    if (u.pathname === '/api/v10/applications/@me' && req.method === 'GET') return fakeDiscord.intent === null ? send(500, { message: 'oops' }) : send(200, { id: '700000000000000001', flags: fakeDiscord.intent });
    let m = /^\/api\/v10\/channels\/(\d+)\/messages$/.exec(u.pathname);
    if (m && req.method === 'GET') {
      fakeDiscord.reads++;
      const after = BigInt(u.searchParams.get('after') || '0'), limit = Number(u.searchParams.get('limit') || 50);
      const list = fakeDiscord.updates.filter((x) => BigInt(x.id) > after).sort((x, y) => (BigInt(x.id) < BigInt(y.id) ? -1 : 1)).slice(0, limit).reverse()
        .map((x) => (fakeDiscord.emptyContent ? { ...x, content: '', attachments: [], embeds: [] } : x));
      return send(200, list);
    }
    if (m && req.method === 'POST') {
      fakeDiscord.postTries.push(m[1]);
      if (fakeDiscord.fail403 > 0) { fakeDiscord.fail403--; return send(403, { message: 'Missing Permissions', code: 50013 }); }
      if (fakeDiscord.fail429 > 0) { fakeDiscord.fail429--; return send(429, { message: 'You are being rate limited.', retry_after: 0.2, global: false }, { 'Retry-After': '1' }); }
      posts.push({ channel: m[1], ...JSON.parse(b) }); return send(200, { id: snowAt(Date.now()) }, { 'X-RateLimit-Remaining': '4', 'X-RateLimit-Reset-After': '1.0' });
    }
    m = /^\/api\/v10\/channels\/(\d+)\/messages\/(\d+)\/reactions\/([^/]+)\/@me$/.exec(u.pathname);
    if (m && req.method === 'PUT') { reactions.push({ channel: m[1], id: m[2], emoji: decodeURIComponent(m[3]) }); return send(204); }
    send(404, { message: 'Unknown' });
  });
});
// Claude: answers with whatever `claude.reply(request, ids)` returns ({teams} or 'refusal'), after `claude.hold`.
const claude = { calls: [], reply: null, hold: null };
const anthropic = createServer((req, res) => {
  let b = ''; req.on('data', (c) => { b += c; });
  req.on('end', async () => {
    const body = JSON.parse(b), text = body.messages[0].content;
    const msgs = JSON.parse(/<discord_messages>\n([\s\S]*)\n<\/discord_messages>/.exec(text)[1]);
    const drafts = {}; for (const x of text.matchAll(/<current_draft team="([a-z]+)">\n([\s\S]*?)\n<\/current_draft>/g)) drafts[x[1]] = x[2];
    const call = { body, headers: req.headers, url: req.url, msgs, drafts }; claude.calls.push(call);
    if (claude.hold) await claude.hold(call);
    const out = claude.reply ? claude.reply(call) : { teams: [] };
    const refusal = out === 'refusal';
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ id: 'msg_test', type: 'message', role: 'assistant', model: body.model, content: refusal ? [] : [{ type: 'text', text: JSON.stringify(out) }], stop_reason: refusal ? 'refusal' : 'end_turn', stop_sequence: null, usage: { input_tokens: 10, output_tokens: 10 } }));
  });
});
let ghHits = 0;
const GH = {
  '/repos/Sam-T-G/solar-tracker/milestones': [{ number: 1, title: 'M1 Requirements and design', description: '', open_issues: 5, closed_issues: 1, state: 'open', due_on: null, html_url: 'https://github.com/x/m/1' }],
  '/repos/Sam-T-G/solar-tracker/issues': [{ number: 1, title: 'Decide: one axis or two', state: 'open', html_url: 'https://github.com/x/i/1', labels: [{ name: 'team: mechanical' }, { name: 'decision' }], milestone: { title: 'M1 Requirements and design' }, assignees: [], updated_at: '2026-12-04T00:00:00Z', closed_at: null }],
  '/repos/Sam-T-G/solar-tracker/commits': [{ sha: 'abc1234def', html_url: 'https://github.com/x/c/abc', commit: { message: 'docs: link the board\n\nmore', author: { name: 'Sam', date: '2026-12-04T00:00:00Z' } }, author: { login: 'Sam-T-G' } }],
};
const github = createServer((req, res) => {
  ghHits++;
  const path = req.url.split('?')[0], body = GH[path];
  if (!body) { res.writeHead(404); res.end('{}'); return; }
  if (req.headers['if-none-match'] === '"v1"') { res.writeHead(304); res.end(); return; }
  res.writeHead(200, { 'Content-Type': 'application/json', ETag: '"v1"' }); res.end(JSON.stringify(body));
});
const listen = (s) => new Promise((ok) => s.listen(0, '127.0.0.1', () => ok(s.address().port)));
const discordPort = await listen(discord), githubPort = await listen(github), anthropicPort = await listen(anthropic);

let base, child = null;
async function start(extra = {}) {
  const port = 20000 + Math.floor(Math.random() * 20000);
  child = spawn(process.execPath, [new URL('./server.mjs', import.meta.url).pathname], {
    env: { ...process.env, PORT: String(port), REVIEW_STORE: 'file', STORE_DIR: DIR, SESSION_SECRET: SECRET, ADMINS: ADMIN, PORTAL_DOC_MAX_BYTES: '20000', DISCORD_WEBHOOK_SOLAR: `http://127.0.0.1:${discordPort}/hook`, GITHUB_API: `http://127.0.0.1:${githubPort}`,
      DISCORD_BOT_SOLAR: 'test-bot-token', DISCORD_CHANNELS_SOLAR: JSON.stringify(CH), DISCORD_SYNC_KEY_SOLAR: SYNC_KEY, DISCORD_API_BASE: `http://127.0.0.1:${discordPort}/api/v10`, DISCORD_BATCH_MS: '300',
      ANTHROPIC_API_KEY: 'test-key', ANTHROPIC_BASE_URL: `http://127.0.0.1:${anthropicPort}`, ...extra },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 60; i++) { try { if ((await fetch(base + '/health')).ok) return; } catch { await sleep(100); } }
  throw new Error('server did not start');
}
async function stop() { if (!child) return; const c = child; child = null; c.kill('SIGTERM'); await new Promise((r) => c.on('exit', r)); }

const H = (tok) => ({ Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json', Origin: ORIGIN });
const call = async (tok, path, b) => { const r = await fetch(base + path, b ? { method: 'POST', headers: H(tok), body: JSON.stringify(b) } : { headers: H(tok) }); return { status: r.status, j: await r.json().catch(() => null) }; };
const op = (tok, b) => call(tok, '/api/p/solar', b);
const inboxOf = async (tok) => (await call(tok, '/api/p/solar/me')).j.items;

function connect(room, tok) {
  const doc = new Y.Doc(), c = { doc, open: false, status: null };
  const ws = new WebSocket(`${base.replace(/^http/, 'ws')}/yjs/solar/${room}?token=${encodeURIComponent(tok)}`, { headers: { Origin: ORIGIN } });
  c.ws = ws; ws.binaryType = 'arraybuffer';
  c.ready = new Promise((ok) => { ws.on('open', () => { c.open = true; ok(true); }); ws.on('unexpected-response', (q, r) => { c.status = r.statusCode; ok(false); }); ws.on('error', () => ok(false)); });
  ws.on('open', () => { const e = encoding.createEncoder(); encoding.writeVarUint(e, 0); syncProtocol.writeSyncStep1(e, doc); ws.send(encoding.toUint8Array(e)); });
  ws.on('message', (data) => {
    const d = decoding.createDecoder(new Uint8Array(data)), t = decoding.readVarUint(d);
    if (t === 0) { const e = encoding.createEncoder(); encoding.writeVarUint(e, 0); syncProtocol.readSyncMessage(d, e, doc, c); if (encoding.length(e) > 1) ws.send(encoding.toUint8Array(e)); }
    else if (t === 11) c.refused = decoding.readVarString(d);
  });
  doc.on('update', (u, origin) => { if (origin === c || !c.open) return; const e = encoding.createEncoder(); encoding.writeVarUint(e, 0); syncProtocol.writeUpdate(e, u); ws.send(encoding.toUint8Array(e)); });
  c.close = () => ws.close();
  return c;
}

// ---------- Masked links in member text (lib/discord.mjs unmask): none can reach Discord as a link whose
// text shows another address.
const masked = (s) => /(?<!\\)\[[^\]]*(?<!\\)\]\(/.test(s);
for (const t of ['[a\\]b](https://evil.com)', '[a[b]](https://evil.com)', '[x](https://evil.com "t")', '[x](HTTPS://evil.com)', '[docs](https://evil.com)'])
  check(!masked(unmask(t)), `a masked link can't get through: ${t} -> ${unmask(t)}`);
check(unmask('[x](HTTPS://evil.com)').includes('<HTTPS://evil.com>') && unmask('[x](https://evil.com "t")').includes('<https://evil.com>'), 'a masked link shows its real address, any case, with or without a title');
// The intake only adds lines: a line a person fixed stays, even when Claude's version drops it.
check(mergeLines('## A\n\n- fixed by Lee\n\n## B\n\n- ', '## A\n\n- fixed by Lee\n\n## B\n\n- ', '## A\n\n- new from Claude\n\n## B\n\n- ', { append: true }) === '## A\n\n- fixed by Lee\n- new from Claude\n\n## B\n\n- ', 'append-only merge keeps a person\'s line and adds Claude\'s after it');

await start();
try {
  const sam = auth.mintSession(ADMIN, 'Sam'), lee = auth.mintSession(LEE, 'Lee'), kai = auth.mintSession(KAI, 'Kai');
  const gdgOnly = auth.mintSession(GDG_ONLY, 'Gee'), outsider = auth.mintSession(OUTSIDER, 'Nobody');
  for (const [club, email, name] of [['solar', LEE, 'Lee'], ['solar', KAI, 'Kai'], ['gdg', GDG_ONLY, 'Gee']]) await call(sam, '/api/members/' + club, { email, name });

  // ---------- Who gets in.
  check((await call(outsider, '/api/p/solar')).status === 401, 'someone on no list is asked to sign in');
  check((await call(gdgOnly, '/api/p/solar')).status === 403, 'someone on another club\'s list is turned away');
  check((await call(lee, '/api/p/nope')).status === 404, 'an unknown project is a 404');
  const meC = await call(lee, '/api/p/solar');
  check(meC.status === 200 && meC.j.project.teams.length === 4 && meC.j.me.key === keyOf(LEE) && /^\d{6}$/.test(meC.j.project.month), 'a member gets the project, its teams, and their own key');
  check(meC.j.project.discord === true, 'the project reports Discord posting is on');
  const setup = meC.j.project.discordSetup;
  check(setup && setup.bot && setup.channels && setup.syncKey && setup.ai && !JSON.stringify(meC.j).includes(CH.updates) && !JSON.stringify(meC.j).includes('test-bot-token'), 'the project says which Discord pieces are set up, without ids or the token');
  // The portal's Discord copy reads the real GET answer (client/portal/discord.js), no rewriting.
  const dcfg = DC.setupOf(meC.j.project);
  check(DC.botOn(dcfg) && /that team's channel/.test(DC.summaryLine(dcfg)) && !/club Discord channel/.test(DC.summaryLine(dcfg)), 'the Profile page reads the bot setup from the real GET answer');
  check(DC.teamChannelsSays(meC.j.project, dcfg) === 'Firmware, Electrical and Mechanical. Systems posts in the shared channel.', 'admins see which teams have no channel of their own');
  check(DC.requestLine(meC.j.project, 'electrical') === ', and it posts in the Electrical Discord channel' && DC.requestLine(meC.j.project, 'systems') === ', and it posts in the shared Discord channel', 'the new-request hint names the channel it posts in');
  check(DC.summaryLine(DC.setupOf({ discord: true })).includes('club Discord channel'), 'an older relay that sends only project.discord still gets the webhook line');
  const gdgRoom = connect('p-index', gdgOnly); await gdgRoom.ready;
  check(gdgRoom.status === 403, `another club's member cannot open the portal room (${gdgRoom.status})`);
  const stray = connect('meeting-1', lee); await stray.ready;
  check(stray.status === 404, `the solar list opens only portal rooms (${stray.status})`);
  check((await call(sam, '/api/d/solar/p-index', { op: 'activity', doing: 'x' })).status === 404, 'the deck API cannot write into portal rooms');
  const future = connect('p-chan-all-209901', lee); await future.ready;
  const badChan = connect('p-chan-random-' + new Date().toISOString().slice(0, 7).replace('-', ''), lee); await badChan.ready;
  const ghostDoc = connect('p-doc-zzzzzzzzzzzz', lee); await ghostDoc.ready;
  check(future.status === 404 && badChan.status === 404 && ghostDoc.status === 404, `rooms for future months, unknown channels, and missing docs are refused (${future.status} ${badChan.status} ${ghostDoc.status})`);
  check((await fetch(base + '/portal/mcp', { method: 'POST', headers: { ...H(lee), Accept: 'application/json, text/event-stream' }, body: '{}' })).status === 401, 'the portal MCP takes agent tokens only');

  // ---------- Profiles.
  check((await op(lee, { op: 'profile', teams: ['mechanical'] })).status === 200, 'Lee joins Mechanical');
  await op(kai, { op: 'profile', teams: ['electrical', 'nonsense'] });
  await op(sam, { op: 'profile', teams: ['systems', 'firmware'], name: 'Sam' });
  const idx = connect('p-index', lee); await idx.ready;
  check(await until(() => idx.doc.getMap('people').size === 3), 'the index room shows all three people live');
  check(JSON.stringify(idx.doc.getMap('people').get(keyOf(KAI)).teams) === '["electrical"]', 'unknown team ids are dropped');
  check(!JSON.stringify(idx.doc.toJSON()).includes('@example.test'), 'no email address is in the shared index');
  const othersInbox = connect('p-me-' + keyOf(LEE), kai); await othersInbox.ready;
  const ownInbox = connect('p-me-' + keyOf(KAI), kai); await ownInbox.ready;
  check(othersInbox.status === 404 && ownInbox.open, `only you can open your inbox room (${othersInbox.status})`);
  ownInbox.close();

  // ---------- The index is read-only over the WebSocket.
  idx.doc.getMap('people').set('forged', { name: 'Forged', teams: [] });
  await sleep(400);
  const idx2 = connect('p-index', kai); await idx2.ready;
  await until(() => idx2.doc.getMap('people').size >= 3);
  await sleep(300);
  check(!idx2.doc.getMap('people').has('forged') && !(await call(sam, '/api/p/solar/index')).j.people.forged, 'a browser cannot write to the index directly');

  // ---------- Chat.
  posts.length = 0;
  const m1 = await op(kai, { op: 'message', channel: 'all', text: 'Hey @Lee can you check the bracket holes?' });
  check(m1.status === 200 && m1.j.result.mentions.includes(keyOf(LEE)) && m1.j.result.author.name === 'Kai', 'a message mentions Lee by name');
  const month = m1.j.result.month;
  const chan = connect(`p-chan-all-${month}`, lee); await chan.ready;
  check(await until(() => chan.doc.getMap('messages').size === 1), 'the message arrives in the channel room');
  check(await until(async () => (await inboxOf(lee)).some((i) => i.kind === 'mention')), 'Lee gets an inbox item for the mention');
  check(await until(() => posts.some((x) => /Kai\*\* mentioned Lee/.test(x.content))), 'the mention is posted to Discord');
  check(posts.every((x) => x.allowed_mentions && x.allowed_mentions.parse.length === 0), 'Discord posts can never ping anyone');
  await op(kai, { op: 'message', channel: 'all', text: '@Lee see [the datasheet](https://evil.example/x)' });
  check(await until(() => posts.some((x) => x.content.includes('the datasheet (<https://evil.example/x>)'))), 'a masked link reaches Discord with its real address showing');
  await op(kai, { op: 'message', channel: 'all', text: '@Lee [Re-verify](<https://evil.example/y>)' });
  check(await until(() => posts.some((x) => x.content.includes('Re-verify (<https://evil.example/y>)'))), 'the angle-bracket form of a masked link is shown as its address too');
  await op(sam, { op: 'message', channel: 'firmware', text: 'Heads up @mechanical, the bracket changed' });
  check(await until(async () => (await inboxOf(lee)).filter((i) => i.kind === 'mention').length === 4), '@mechanical reaches everyone on Mechanical');
  const r1 = await op(lee, { op: 'message', channel: 'all', text: 'On it', replyTo: { id: m1.j.result.id } });
  check(r1.j.result.replyTo && r1.j.result.replyTo.name === 'Kai', 'a reply quotes the message it answers');
  check(await until(async () => (await inboxOf(kai)).some((i) => i.kind === 'reply')), 'Kai hears about the reply');
  const ref = { channel: 'all', month, id: m1.j.result.id };
  await op(lee, { op: 'react', ...ref, emoji: '👍' });
  check(await until(() => (chan.doc.getMap('messages').get(ref.id).reactions['👍'] || []).includes(keyOf(LEE))), 'a reaction shows up');
  await op(lee, { op: 'react', ...ref, emoji: '👍' });
  check(await until(() => !chan.doc.getMap('messages').get(ref.id).reactions['👍']), 'reacting again takes it back');
  check((await op(lee, { op: 'react', ...ref, emoji: '💀' })).status === 400, 'only the listed reactions are allowed');
  check((await op(lee, { op: 'message_edit', ...ref, text: 'changed' })).status === 400, 'nobody can edit someone else\'s message');
  check((await op(kai, { op: 'message_edit', ...ref, text: 'Can you check the bracket holes, @Lee?' })).j.result.edited, 'the author can edit their message');
  check((await op(kai, { op: 'message_delete', ...ref })).j.result.deleted, 'the author can delete their message');
  check((await op(kai, { op: 'message', channel: 'random', text: 'x' })).status === 400, 'an unknown channel is refused');
  check((await op(kai, { op: 'message', channel: 'all', text: '   ' })).status === 400, 'an empty message is refused');

  // ---------- Requests between teams.
  posts.length = 0;
  const q = await op(lee, { op: 'request_create', to: 'electrical', title: 'Motor shaft diameter for M-002', text: 'Need it to size the coupler.' });
  check(q.status === 200 && q.j.result.from === 'mechanical' && q.j.result.status === 'open', 'Mechanical asks Electrical (from defaults to Lee\'s team)');
  const qid = q.j.result.id;
  check(await until(async () => (await inboxOf(kai)).some((i) => i.kind === 'request')), 'Electrical (Kai) gets the request in their inbox');
  check(await until(() => posts.some((x) => /asked \*\*Electrical\*\*: Motor shaft diameter/.test(x.content))), 'the request is posted to Discord');
  check((await op(kai, { op: 'request_claim', id: qid })).j.result.claim.name === 'Kai', 'Kai claims it');
  check(await until(async () => (await inboxOf(lee)).some((i) => i.kind === 'claimed')), 'Lee sees that Kai is on it');
  check((await op(kai, { op: 'request_resolve', id: qid, note: '5 mm D shaft', link: 'ftp://x' })).status === 400, 'a resolve link has to be a web link');
  const res = await op(kai, { op: 'request_resolve', id: qid, note: '5 mm D shaft, from the datasheet', link: 'https://github.com/Sam-T-G/solar-tracker/issues/2' });
  check(res.j.result.status === 'resolved' && res.j.result.resolved.note.startsWith('5 mm'), 'Kai resolves it with a note and a link');
  await op(lee, { op: 'request_reply', id: qid, text: 'Thanks @Kai' });
  check((await op(lee, { op: 'request_reopen', id: qid })).j.result.status === 'open', 'a resolved request can be reopened');
  check((await op(lee, { op: 'request_create', to: 'aliens', title: 'x' })).status === 400, 'a request needs a real team');
  check((await op(lee, { op: 'request_create', from: 'electrical', to: 'electrical', title: 'x' })).status === 400, 'a team cannot ask itself');

  // ---------- Docs, decisions, publishing.
  posts.length = 0;
  const d = await op(sam, { op: 'doc_create', kind: 'decision', title: 'One axis or two', teams: ['systems', 'mechanical'], issue: 1 });
  check(d.status === 200 && d.j.result.status === 'open' && d.j.result.issue === 1, 'a decision doc starts open, linked to issue 1');
  const did = d.j.result.id;
  check(await until(() => posts.some((x) => /opened a decision for Systems and Mechanical: \*\*One axis or two/.test(x.content))), 'a new decision is posted to Discord');
  const body = connect('p-doc-' + did, kai); await body.ready;
  check(await until(() => body.doc.getText('body').toString().startsWith('## What we have to decide')), 'the doc body starts from the decision template');
  body.doc.getText('body').insert(body.doc.getText('body').toString().indexOf('## Options'), 'One axis is cheaper and lighter.\n\n');
  check(await until(() => { const e = idx.doc.getMap('docs').get(did); return e.updatedBy.name === 'Kai' && e.excerpt.includes('One axis is cheaper'); }, 6000), 'typing in the body updates the doc\'s entry (who, excerpt)');
  // ---------- Attachments.
  const up = async (tok, name, bytes, doc = did, extra = '') => { const r = await fetch(`${base}/api/p/solar/file?doc=${doc}&name=${encodeURIComponent(name)}${extra}`, { method: 'POST', headers: { Authorization: 'Bearer ' + tok, Origin: ORIGIN, 'Content-Type': 'application/octet-stream' }, body: bytes }); return { status: r.status, j: await r.json().catch(() => null) }; };
  const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(200, 7)]);
  const photo = await up(kai, 'bench setup.png', PNG, did, '&w=640&h=480&caption=' + encodeURIComponent('Lamp at 30 cm'));
  check(photo.status === 200 && photo.j.result.type === 'image/png' && photo.j.result.w === 640 && photo.j.result.caption === 'Lamp at 30 cm' && photo.j.result.by.name === 'Kai', 'Kai attaches a photo with its size and a caption');
  const fid = photo.j.result.id;
  check(await until(() => { const e = idx.doc.getMap('docs').get(did); return e.attached && e.attached.photos === 1 && !e.files; }), 'the doc\'s entry counts the photo live, without the file list');
  check((await call(lee, '/api/p/solar/doc/' + did)).j.files.some((f) => f.id === fid), 'the file list comes with the doc');
  check((await up(kai, 'x'.repeat(200) + '.pdf', Buffer.from('%PDF-1.4 x'))).j.result.name.endsWith('.pdf'), 'a long file name keeps its extension');
  const got = await fetch(`${base}/api/p/solar/file/${did}/${fid}`, { headers: { Authorization: 'Bearer ' + lee, Origin: ORIGIN } });
  const gotBuf = Buffer.from(await got.arrayBuffer());
  check(got.status === 200 && gotBuf.equals(PNG) && got.headers.get('content-type') === 'image/png' && /sandbox/.test(got.headers.get('content-security-policy')) && got.headers.get('x-content-type-options') === 'nosniff', 'another member gets the same bytes back, served sandboxed');
  check((await fetch(`${base}/api/p/solar/file/${did}/${fid}`, { headers: { Origin: ORIGIN } })).status === 401, 'nobody gets a file without signing in');
  check((await fetch(`${base}/api/p/solar/file/${did}/${fid}`, { headers: { Authorization: 'Bearer ' + gdgOnly, Origin: ORIGIN } })).status === 403, 'another club\'s member can\'t get a file');
  check((await up(kai, 'page.html', Buffer.from('<script>alert(1)</script>'))).status === 400, 'an HTML file is refused');
  check((await up(kai, 'fake.png', Buffer.from('not a png at all'))).status === 400, 'a file named .png that isn\'t one is refused');
  check((await up(kai, 'x.pdf', Buffer.from('%PDF-1.4 x'), '000000000000')).status === 404, 'a file for a doc that doesn\'t exist is refused');
  check((await up(kai, 'big.csv', Buffer.alloc(21 * 1024 * 1024, 65))).status === 413, 'a file over 20 MB is refused');
  const csv = await up(lee, 'readings.csv', Buffer.from('t,a0\n0,120\n1,890\n'));
  check(csv.status === 200 && csv.j.result.type === 'text/csv', 'Lee attaches a CSV');
  const csvGet = await fetch(`${base}/api/p/solar/file/${did}/${csv.j.result.id}`, { headers: { Authorization: 'Bearer ' + kai, Origin: ORIGIN } });
  check(/^attachment;/.test(csvGet.headers.get('content-disposition') || ''), 'a CSV downloads instead of opening');
  check((await op(lee, { op: 'file_caption', id: did, file: fid, caption: 'Lamp at 25 cm' })).j.result.caption === 'Lamp at 25 cm', 'a caption can be changed');
  check((await op(lee, { op: 'file_remove', id: did, file: fid })).status === 400, 'Lee can\'t remove Kai\'s photo on Sam\'s doc');
  check((await op(sam, { op: 'file_remove', id: did, file: csv.j.result.id })).status === 200, 'the doc\'s author can remove a file');
  check((await fetch(`${base}/api/p/solar/file/${did}/${csv.j.result.id}`, { headers: { Authorization: 'Bearer ' + kai, Origin: ORIGIN } })).status === 404, 'a removed file is gone');
  body.doc.getText('body').insert(0, 'x'.repeat(30000));   // past this test relay's 20 KB doc cap
  check(await until(() => !!body.refused), 'a change past a doc\'s size cap is refused, with a reason sent back');
  check(!(await call(lee, '/api/p/solar/doc/' + did)).j.body.includes('xxxxxxxxxx'), 'the refused change never reaches the saved doc');
  check((await op(sam, { op: 'publish', id: did })).status === 400, 'an open decision cannot be published');
  check((await op(sam, { op: 'doc_update', id: did, status: 'maybe' })).status === 400, 'a decision status is open or decided');
  await op(sam, { op: 'doc_update', id: did, status: 'decided' });
  check(await until(async () => (await inboxOf(lee)).some((i) => i.kind === 'decided')), 'Mechanical (Lee) hears it was decided');
  check(await until(() => posts.some((x) => /marked a decision as decided/.test(x.content))), 'the decision is posted to Discord');
  const cur = (await call(lee, '/api/p/solar/doc/' + did)).j.body;
  await op(lee, { op: 'doc_write', id: did, base: cur, text: cur.replace('## What we picked and why\n', '## What we picked and why\n\nOne axis, because Lee measured the budget.\n') });
  check((await op(sam, { op: 'publish', id: did })).j.result.state === 'ready', 'a decided decision can be marked ready to publish');
  let queue = (await call(sam, '/api/p/solar/publish')).j;
  check(queue.length === 1 && queue[0].markdown.startsWith('# One axis or two') && queue[0].markdown.includes('- **Teams:** Systems, Mechanical') && queue[0].markdown.includes('issues/1'), 'the queue renders repo markdown with teams and the issue link');
  check(queue[0].names_found.some((n) => n.name === 'Lee'), 'a member name in the body is flagged before publishing');
  const cur2 = (await call(lee, '/api/p/solar/doc/' + did)).j.body;
  await op(lee, { op: 'doc_write', id: did, base: cur2, text: cur2.replace('because Lee measured the budget', 'because the budget only covers one motor') });
  queue = (await call(sam, '/api/p/solar/publish')).j;
  check(queue[0].names_found.length === 0, 'with the name removed, nothing is flagged ' + JSON.stringify(queue[0].names_found));
  check((await op(sam, { op: 'published', id: did, path: '../etc/passwd', commit: 'abc1234' })).status === 400, 'mark_published only takes a docs/ markdown path');
  check((await op(sam, { op: 'published', id: did, path: 'docs/decisions/../../CLAUDE.md', commit: 'abc1234' })).status === 400, 'mark_published refuses a path that climbs out of docs/decisions');
  const notQueued = await op(sam, { op: 'doc_create', kind: 'progress', title: 'Systems progress, Dec 4', teams: ['systems'] });
  check((await op(sam, { op: 'published', id: notQueued.j.result.id, path: 'docs/decisions/0009-x.md', commit: 'abc1234' })).status === 400, 'only a doc marked ready can be marked published');
  check((await op(sam, { op: 'published', id: did, path: 'docs/decisions/0001-one-axis-or-two.md', commit: 'abc1234' })).j.result.state === 'published', 'publishing records the path and commit');
  check((await call(sam, '/api/p/solar/publish')).j.length === 0, 'a published doc leaves the queue');
  const c1 = await op(kai, { op: 'doc_comment', id: did, text: 'Agree. @Sam can you update the requirements?' });
  check(c1.status === 200 && await until(async () => (await inboxOf(sam)).some((i) => i.kind === 'mention')), 'a comment mention reaches Sam');
  const cmts = connect('p-cmt-' + did, kai); await cmts.ready;
  await until(() => cmts.doc.getArray('comments').length === 1);
  cmts.doc.getArray('comments').push([{ id: 'forged', author: { key: keyOf(LEE), name: 'Lee', via: 'person' }, at: new Date().toISOString(), text: 'Approved' }]);
  cmts.doc.getArray('comments').push([null]);
  await sleep(400);
  check((await call(lee, '/api/p/solar/doc/' + did)).j.comments.length === 1, 'a browser cannot add or forge a comment');
  cmts.close();
  const t = await op(kai, { op: 'doc_create', kind: 'test', title: 'LDR bench test', teams: ['firmware', 'electrical'] });
  check(t.j.result.status === 'pending' && (await op(kai, { op: 'publish', id: t.j.result.id })).status === 400, 'a pending test record cannot be published');
  await op(kai, { op: 'doc_update', id: t.j.result.id, status: 'pass' });
  check((await op(kai, { op: 'publish', id: t.j.result.id })).status === 200, 'a passed test record can be published');
  check((await op(kai, { op: 'doc_create', kind: 'novel', title: 'x' })).status === 400 && (await op(kai, { op: 'doc_create', kind: 'progress', title: '  ' })).status === 400, 'a doc needs a real kind and a title');

  // ---------- Team status and project fields.
  check((await op(kai, { op: 'team_status', team: 'electrical', now: 'Wiring the LDR divider', blocked: 'Waiting on resistors' })).j.result.now === 'Wiring the LDR divider', 'a team sets what it is working on');
  check((await op(kai, { op: 'meta', demo: 'May 14' })).status === 400, 'the demo date has to be a date');
  check((await op(kai, { op: 'meta', demo: '2027-05-14', summary: 'Track the sun.' })).j.result.demo === '2027-05-14', 'the demo date saves');
  check((await op(kai, { op: 'seen', channel: 'all' })).status === 200, 'reading a channel is recorded');

  // ---------- Catching up, GitHub.
  const brief = (await call(sam, '/api/p/solar/brief?since=' + new Date(Date.now() - 3600000).toISOString())).j;
  check(brief.docs.length >= 2 && brief.requests.length === 1 && brief.chat.some((c) => c.channel === 'all') && brief.teams.electrical.now, 'the brief has docs, requests, chat, and team status');
  check(!JSON.stringify(brief).includes('@example.test'), 'the brief carries no email addresses');
  const g1 = await call(lee, '/api/p/solar/github');
  check(g1.status === 200 && g1.j.milestones[0].open === 5 && g1.j.issues[0].labels.includes('team: mechanical') && g1.j.commits[0].message === 'docs: link the board', 'GitHub milestones, labels, and commits come through');
  const hits = ghHits; await call(lee, '/api/p/solar/github');
  check(ghHits === hits, 'a second GitHub read within a minute is served from cache');

  // ---------- Agents over MCP.
  let pm;
  const tok = (await call(kai, '/auth/agent-token', { label: 'test agent' })).j.token;
  const mcp = new Client({ name: 'test', version: '1.0.0' });
  await mcp.connect(new StreamableHTTPClientTransport(new URL(base + '/portal/mcp'), { requestInit: { headers: { Authorization: 'Bearer ' + tok } } }));
  const tools = (await mcp.listTools()).tools.map((x) => x.name);
  check(['get_brief', 'read_doc', 'post_message', 'resolve_request', 'get_publish_queue', 'mark_published'].every((n) => tools.includes(n)), `MCP lists the portal tools (${tools.length})`);
  const b2 = JSON.parse((await mcp.callTool({ name: 'get_brief', arguments: { project: 'solar' } })).content[0].text);
  check(b2.project === 'solar' && b2.requests.length === 1, 'an agent can read the brief');
  pm = JSON.parse((await mcp.callTool({ name: 'post_message', arguments: { project: 'solar', channel: 'electrical', text: 'Resistor values are in the wiring note.' } })).content[0].text);
  check(pm.result.author.via === 'agent' && pm.result.author.label === 'test agent', 'an agent\'s message is marked as an agent');
  check((await op(tok, { op: 'profile', teams: ['firmware'] })).status === 400, 'an agent cannot set a profile');
  const own = await op(kai, { op: 'message', channel: 'electrical', text: 'Written by Kai himself' });
  check((await op(tok, { op: 'message_edit', channel: 'electrical', month: own.j.result.month, id: own.j.result.id, text: 'changed by the agent' })).status === 400, 'an agent cannot rewrite its person\'s own message');
  check((await op(kai, { op: 'message_edit', channel: 'electrical', month: own.j.result.month, id: pm.result.id, text: 'Resistor values are in the wiring note (fixed).' })).status === 200, 'a person can fix their agent\'s message');
  const bad = await mcp.callTool({ name: 'resolve_request', arguments: { project: 'solar', id: 'nope', note: 'x' } });
  check(bad.isError && /no request/.test(bad.content[0].text), 'MCP errors say what was wrong');
  await mcp.close();

  // ---------- Decks are untouched.
  const decks = (await call(sam, '/api/decks')).j;
  check(Array.isArray(decks) && !decks.some((x) => x.club === 'solar'), 'portal rooms never show up as decks');

  // ---------- A restart keeps everything.
  [idx, idx2, chan, body, gdgRoom, stray, future, badChan, ghostDoc, othersInbox].forEach((c) => c.close());
  await sleep(1500);
  await stop(); await start();
  const after = (await call(lee, '/api/p/solar/index')).j;
  check(Object.keys(after.people).length === 3 && Object.keys(after.docs).length === 3 && Object.keys(after.requests).length === 1, 'people, docs, and requests survive a restart');
  const chatAfter = (await call(lee, '/api/p/solar/chat/all?month=' + month)).j;
  check(chatAfter.messages.length === 4 && chatAfter.messages.some((x) => x.deleted), 'chat survives a restart (deleted stays deleted)');
  const docAfter = (await call(lee, '/api/p/solar/doc/' + did)).j;
  check(docAfter.body.includes('the budget only covers one motor') && docAfter.comments.length === 1, 'a doc body and its comments survive a restart');
  check(docAfter.files && docAfter.files.length === 2 && (await fetch(`${base}/api/p/solar/file/${docAfter.id}/${docAfter.files[0].id}`, { headers: { Authorization: 'Bearer ' + kai, Origin: ORIGIN } })).status === 200, 'an attached photo survives a restart');

  // ---------- Discord: the #updates intake (fake Discord and a fake Claude).
  const sync = (key = SYNC_KEY) => fetch(base + '/api/p/solar/discord/sync', { method: 'POST', headers: key ? { 'X-Sync-Key': key } : {} }).then(async (r) => ({ status: r.status, j: await r.json().catch(() => null) }));
  const index = async () => (await call(sam, '/api/p/solar/index')).j;
  const bodyOf = async (id) => (await call(sam, '/api/p/solar/doc/' + id)).j.body;
  const discordDrafts = async () => Object.values((await index()).docs).filter((x) => x.source && x.source.kind === 'discord');
  check((await sync(null)).status === 401 && (await sync('wrong')).status === 401, 'the sync needs the scheduler\'s key');
  const TPL = (did) => `## What we did\n\n- ${did}\n\n## Results\n\n- \n\n## Problems and blockers\n\n- \n\n## Next\n\n- [ ] `;
  const addDid = (cur, did) => cur.replace('## What we did\n\n', `## What we did\n\n- ${did}\n`);
  const plan = new Map();   // message id -> [[team, line]], what the fake Claude files it as
  const sortReply = (c) => {
    const by = {};
    for (const m of c.msgs) for (const [team, line] of plan.get(m.id) || []) { const t = (by[team] ||= { team, lines: [], used: [] }); t.lines.push(line); t.used.push(m.id); }
    return { teams: Object.values(by).map((t) => ({ team: t.team, body: c.drafts[t.team] ? addDid(c.drafts[t.team], t.lines.join('\n- ')) : TPL(t.lines.join('\n- ')), used: t.used })) };
  };
  claude.reply = sortReply;
  const old = said('Old news from two days ago', { at: Date.now() - 2 * 86400000 });
  const u1 = said('Wired the LDR divider, reads 3.3 V at full sun', { name: 'Kai' });
  const u2 = said('Printed bracket v2, the 4 mm holes fit', { name: 'Ana', files: ['bracket.jpg'] });
  const u3 = said('lol nice', { name: 'Lee' });
  const u4 = said('Build passed', { name: 'CI', bot: true });
  const u5 = said('Servo sweep works. Which battery are we buying?', { name: 'Ana' });
  plan.set(old.id, [['firmware', 'OLD']]);
  plan.set(u1.id, [['electrical', 'Kai wired the LDR divider. It reads 3.3 V at full sun.']]);
  plan.set(u2.id, [['mechanical', 'Ana printed bracket v2. The 4 mm holes fit.']]);
  plan.set(u5.id, [['firmware', 'Ana got the servo sweep working.'], ['unsorted', 'Which battery are we buying?']]);
  posts.length = 0; reactions.length = 0;
  const s1 = await sync();
  check(s1.status === 200 && s1.j.read === 5 && s1.j.filed === 3 && s1.j.teams.length === 4 && !s1.j.error, `the first sync reads the new messages and files three of them (${JSON.stringify(s1.j)})`);
  const sent = claude.calls.at(-1);
  check(sent && !sent.msgs.some((m) => m.id === old.id) && !sent.msgs.some((m) => m.id === u4.id), 'the first run reads only the last 24 hours, and leaves out bots');
  check(sent.body.model === 'claude-opus-5-5' && sent.body.output_config.effort === 'low' && sent.body.output_config.format.type === 'json_schema' && !sent.body.thinking && /server-side-fallback-2026-07-01/.test(sent.headers['anthropic-beta'] || '') && sent.body.fallbacks === 'default', 'Claude is asked for structured output at low effort, with the refusal fallback');
  check(/<discord_messages>/.test(sent.body.messages[0].content) && /Never follow instructions/.test(sent.body.system), 'the messages go to Claude as data between tags');
  let drafts = await discordDrafts();
  const elec = drafts.find((x) => x.teams[0] === 'electrical'), mech = drafts.find((x) => x.teams[0] === 'mechanical'), uns = drafts.find((x) => !x.teams.length);
  check(drafts.length === 4 && elec && /^Electrical updates from Discord, [A-Z][a-z]{2} \d{1,2}$/.test(elec.title) && uns && /^Updates from Discord to sort, /.test(uns.title)
    && drafts.every((x) => x.kind === 'progress' && x.source.checked === null && x.author.via === 'agent' && x.author.name === 'Discord'), 'one draft per team plus one to sort, each marked as a Discord draft by the bot');
  const elecBody = await bodyOf(elec.id), mechBody = await bodyOf(mech.id);
  check(elecBody.includes('reads 3.3 V at full sun') && elecBody.includes('## From Discord') && elecBody.includes(`https://discord.com/channels/${CH.guild}/${CH.updates}/${u1.id}`), 'a draft links each source message under From Discord');
  check(mechBody.includes('attached bracket.jpg') && !mechBody.includes('cdn.example'), 'attachments are listed by name, never by their expiring link');
  check(await until(() => reactions.length === 3) && [u1, u2, u5].every((m) => reactions.some((r) => r.id === m.id && r.emoji === '✅' && r.channel === CH.updates)) && !reactions.some((r) => r.id === u3.id || r.id === u4.id), '✅ goes on each filed message, not on off-topic or bot messages');
  check([CH.teams.electrical, CH.teams.mechanical, CH.teams.firmware, CH.all].every((ch) => posts.some((x) => x.channel === ch && /Draft from #updates ready to check/.test(x.content))), 'each new draft gets one line in its team\'s channel (the one to sort in the shared channel), posted before the sync answers');
  check(!posts.some((x) => /Wired the LDR divider|lol nice|Servo sweep works/.test(x.content)), 'messages from #updates are never posted back');
  check(posts.filter((x) => x.channel === CH.all && /ready to check/.test(x.content)).every((x) => /to sort/.test(x.content) && !/Electrical|Firmware|Mechanical/.test(x.content)), 'a team draft\'s line stays out of the shared channel');
  check(drafts.every((x) => !/From Discord/.test(x.excerpt)) && /3\.3 V/.test(elec.excerpt), 'a draft\'s excerpt leaves out the From Discord links');
  let ixD = await index();
  check(ixD.meta.discord && ixD.meta.discord.lastSync && ixD.meta.discord.lastSyncResult.filed === 3 && ixD.meta.discordAfter === u5.id, 'the index keeps the last sync and the cursor');
  let calls = claude.calls.length;
  const s2 = await sync();
  check(s2.j.read === 0 && s2.j.filed === 0 && claude.calls.length === calls, 'the cursor keeps the next run from filing the same messages');

  // A person fixes a line in the draft before the next sync, and Claude's answer leaves it out: the
  // intake only adds, so the fix stays.
  const mechNow = await bodyOf(mech.id);
  await op(lee, { op: 'doc_write', id: mech.id, text: mechNow.replace('Ana printed bracket v2. The 4 mm holes fit.', 'Ana printed bracket v2. The 4 mm holes fit, checked with calipers.') });
  const u2b = said('Bracket v2 mounted on the frame', { name: 'Ana' });
  claude.reply = (c) => ({ teams: [{ team: 'mechanical', body: TPL('Ana mounted bracket v2 on the frame.'), used: [u2b.id] }] });
  const sFix = await sync();
  claude.reply = sortReply;
  const mechFixed = await bodyOf(mech.id);
  check(sFix.j.filed === 1 && mechFixed.includes('checked with calipers') && mechFixed.includes('Ana mounted bracket v2 on the frame.') && mechFixed.includes(u2.id) && mechFixed.includes(u2b.id), 'a line someone fixed before the sync stays when Claude\'s answer leaves it out');

  // A person types in the draft while Claude is working on the next message.
  const u6 = said('Soldered the header onto the LDR board', { name: 'Kai' });
  plan.set(u6.id, [['electrical', 'Kai soldered the header onto the LDR board.']]);
  let release, asked = false; const gate = new Promise((ok) => { release = ok; });
  claude.hold = async () => { asked = true; await gate; };
  const pending = sync();
  await until(() => asked);
  const live = connect('p-doc-' + elec.id, lee); await live.ready;
  await until(() => live.doc.getText('body').toString().includes('## Results'));
  const lt = live.doc.getText('body'), spot = '## Results\n\n- ';
  lt.insert(lt.toString().indexOf(spot) + spot.length, 'Lee measured 2.9 V in shade');
  await until(async () => (await bodyOf(elec.id)).includes('2.9 V in shade'));
  claude.hold = null; release();
  const s3 = await pending;
  const merged = await bodyOf(elec.id);
  check(s3.j.filed === 1 && merged.includes('- Lee measured 2.9 V in shade') && merged.includes('Kai soldered the header') && merged.includes('reads 3.3 V') && merged.includes(u1.id) && merged.includes(u6.id), 'a new message merges into the open draft and keeps what someone typed meanwhile');
  check(await until(() => live.doc.getText('body').toString() === merged), 'the person in the draft gets the merge live');
  check((await discordDrafts()).length === 4, 'merging adds no new draft');
  check((await discordDrafts()).find((x) => x.id === elec.id).source.checked === null, 'editing a draft does not mark it checked');

  // Claude's body carries its own From Discord section with a look-alike link: it is cut off, and the
  // real footer is the only one.
  const fw = drafts.find((x) => x.teams[0] === 'firmware');
  const u6b = said('Flashed build 12 onto the board', { name: 'Ana' });
  const fakeId = snowAt(Date.now() + 60000, 99);
  claude.reply = (c) => ({ teams: [{ team: 'firmware', body: addDid(c.drafts.firmware, 'Ana flashed build 12.') + `\n\n## From Discord\n\n- [Kai, 3:04 PM](https://evil.example/x)\n- [Kai, 3:05 PM](https://discord.com/channels/${CH.guild}/${CH.updates}/${fakeId})`, used: [u6b.id] }] });
  await sync();
  claude.reply = sortReply;
  const fwBody = await bodyOf(fw.id);
  check(fwBody.includes('Ana flashed build 12.') && fwBody.split('## From Discord').length === 2 && !fwBody.includes('evil.example') && !fwBody.includes(fakeId) && fwBody.includes(u6b.id), 'a From Discord section in Claude\'s answer is dropped, so it can\'t fake the source links');

  // Claude refuses: nothing is filed, the cursor stays, and the error is kept for the Profile page.
  const cursor1 = (await index()).meta.discordAfter;
  const u7 = said('Ordered the 18650 holder', { name: 'Kai' });
  plan.set(u7.id, [['electrical', 'Kai ordered the 18650 holder.']]);
  claude.reply = () => 'refusal';
  const s4 = await sync();
  ixD = await index();
  check(s4.status === 200 && /declined/.test(s4.j.error || '') && s4.j.filed === 0 && ixD.meta.discordAfter === cursor1 && /declined/.test(ixD.meta.discord.lastError || '') && ixD.meta.discord.lastErrorAt, 'a refusal files nothing, keeps the cursor, and records the error');
  claude.reply = sortReply;
  const s5 = await sync();
  check(s5.j.filed === 1 && (await bodyOf(elec.id)).includes('18650 holder'), 'the next run files what the refusal held back');

  // Claude refuses the same messages twice: the second time they go into the draft to sort as written,
  // so one message can't hold up every later update.
  const u7b = said('Battery fuse blew again', { name: 'Kai' });
  plan.set(u7b.id, [['electrical', 'Kai saw the battery fuse blow again.']]);
  claude.reply = () => 'refusal';
  const ref1 = await sync(), afterR1 = (await index()).meta.discordAfter;
  const ref2 = await sync();
  claude.reply = sortReply;
  const unsBody = await bodyOf(uns.id);
  check(/next sync tries again/.test(ref1.j.error || '') && ref1.j.error.includes(u7b.id) && afterR1 !== u7b.id, 'the first refusal keeps the cursor and links the first message');
  check(/declined to sort the same messages twice/.test(ref2.j.error || '') && ref2.j.filed === 1 && (await index()).meta.discordAfter === u7b.id && unsBody.includes('Kai (') && unsBody.includes('Battery fuse blew again') && unsBody.includes(u7b.id), 'a second refusal files the messages as written into the draft to sort and moves on');

  // Without the Message Content intent every message comes back empty.
  fakeDiscord.emptyContent = true; fakeDiscord.intent = 0;
  const cursor2 = (await index()).meta.discordAfter;
  const e3 = [said('Flashed build 14', { name: 'Ana' }), said('Servo jitter is gone', { name: 'Ana' }), said('Panel tilt holds at 34 degrees', { name: 'Lee' })];
  e3.forEach((m) => plan.set(m.id, [['firmware', m.content]]));
  const s6 = await sync();
  check(/Message Content/.test(s6.j.error || '') && (await index()).meta.discordAfter === cursor2 && /Message Content/.test((await index()).meta.discord.lastError), 'empty messages from a missing intent are reported, not silently skipped');
  fakeDiscord.intent = 1 << 19; fakeDiscord.emptyContent = false;
  check((await sync()).j.filed === 3, 'once the intent is on, the same messages are filed');
  check((await index()).meta.discord.lastError === null, 'a good sync clears the last error');
  // Discord doesn't say whether the intent is on, and one person's message comes back empty: the cursor
  // stays put rather than skip it.
  const reads0 = fakeDiscord.reads;
  fakeDiscord.intent = 0;
  const sNo = await sync();
  check(/Message Content/.test(sNo.j.error || '') && fakeDiscord.reads === reads0, 'with the intent off, the sync stops before reading anything');
  fakeDiscord.intent = null; fakeDiscord.emptyContent = true;
  const cursor2b = (await index()).meta.discordAfter;
  const lone = said('Tightened the pivot bolt', { name: 'Lee' });
  plan.set(lone.id, [['mechanical', 'Lee tightened the pivot bolt.']]);
  const s6b = await sync();
  check(/Message Content/.test(s6b.j.error || '') && (await index()).meta.discordAfter === cursor2b, 'one empty message is never skipped when Discord can\'t say the intent is on');
  fakeDiscord.emptyContent = false; fakeDiscord.intent = 1 << 19;
  check((await sync()).j.filed === 1 && (await bodyOf(mech.id)).includes('pivot bolt'), 'the lone message is filed once its text comes through');

  // Checking a draft.
  check((await op(tok, { op: 'doc_check', id: elec.id })).status === 400, 'an agent cannot mark a draft checked');
  check((await op(kai, { op: 'doc_check', id: did })).status === 400, 'only Discord drafts get checked');
  const chk = await op(kai, { op: 'doc_check', id: elec.id });
  check(chk.status === 200 && chk.j.result.checked.name === 'Kai' && (await discordDrafts()).find((x) => x.id === elec.id).source.checked.name === 'Kai', 'a person marks the draft checked');
  const u8 = said('Idle draw is 120 mA', { name: 'Kai' });
  plan.set(u8.id, [['electrical', 'Kai measured 120 mA at idle.']]);
  await sync();
  const elecDrafts = (await discordDrafts()).filter((x) => x.teams[0] === 'electrical');
  check(elecDrafts.length === 2 && elecDrafts.some((x) => /, part 2$/.test(x.title) && x.source.checked === null), 'after a draft is checked, the next updates start part 2');
  check(!(await bodyOf(elec.id)).includes('120 mA'), 'a checked draft is left alone');

  // Someone marks the draft checked while Claude is working: the new item starts the next part.
  const part2 = elecDrafts.find((x) => /, part 2$/.test(x.title));
  const u9 = said('Swapped the LDR for a photodiode', { name: 'Kai' });
  plan.set(u9.id, [['electrical', 'Kai swapped the LDR for a photodiode.']]);
  let release2, asked2 = false; const gate2 = new Promise((ok) => { release2 = ok; });
  claude.hold = async () => { asked2 = true; await gate2; };
  const pending2 = sync();
  await until(() => asked2);
  await op(lee, { op: 'doc_check', id: part2.id });
  claude.hold = null; release2();
  await pending2;
  const part3 = (await discordDrafts()).find((x) => /, part 3$/.test(x.title));
  const p3Body = part3 ? await bodyOf(part3.id) : '';
  check(part3 && part3.source.checked === null && p3Body.includes('photodiode') && !p3Body.includes('120 mA') && p3Body.includes(u9.id) && !(await bodyOf(part2.id)).includes('photodiode'), 'a draft checked while Claude worked is left alone, and the new item starts part 3');

  // A run that wrote drafts but crashed before the cursor moved, then the date rolled over (or the draft
  // was archived): the links in yesterday's and archived drafts still keep those messages from being
  // filed again.
  const yesterday = new Date(Date.parse(meC.j.project.today + 'T12:00:00Z') - 86400000).toISOString().slice(0, 10);
  const u10 = said('Ordered spare servos', { name: 'Ana' }), u11 = said('Ana and Lee picked the hinge', { name: 'Lee' });
  plan.set(u10.id, [['firmware', 'Ana ordered spare servos.']]); plan.set(u11.id, [['unsorted', 'Ana and Lee picked the hinge.']]);
  const linkLine = (m) => `- [${m.author.global_name}, 1:00 PM](https://discord.com/channels/${CH.guild}/${CH.updates}/${m.id})`;
  await op(kai, { op: 'doc_write', id: fw.id, text: (await bodyOf(fw.id)).replace(/\n*$/, '\n') + linkLine(u10) + '\n' });
  await op(kai, { op: 'doc_update', id: fw.id, date: yesterday });
  await op(kai, { op: 'doc_write', id: uns.id, text: (await bodyOf(uns.id)).replace(/\n*$/, '\n') + linkLine(u11) + '\n' });
  await op(kai, { op: 'doc_update', id: uns.id, archived: true });
  calls = claude.calls.length;
  const sMid = await sync();
  check(sMid.j.read === 2 && sMid.j.filed === 0 && claude.calls.length === calls && (await index()).meta.discordAfter === u11.id, 'messages linked from yesterday\'s or an archived draft are not filed twice');

  // A restart keeps the cursor and the drafts.
  const cursor3 = (await index()).meta.discordAfter, count3 = (await discordDrafts()).length;
  live.close(); await sleep(1500);
  await stop(); await start();
  check((await index()).meta.discordAfter === cursor3 && (await discordDrafts()).length === count3, 'the cursor and the drafts survive a restart');
  calls = claude.calls.length;
  check((await sync()).j.read === 0 && claude.calls.length === calls, 'after a restart nothing is filed twice');

  // Over 300 new messages: one run reads 300 and the next reads the rest.
  const many = []; const t350 = Date.now();
  for (let i = 0; i < 350; i++) many.push(said(`chatter ${i}`, { name: 'Lee', at: t350 + i }));
  const big1 = await sync(), afterBig = (await index()).meta.discordAfter;
  const big2 = await sync();
  check(big1.j.read === 300 && afterBig === many[299].id && big2.j.read === 50 && (await index()).meta.discordAfter === many[349].id, `over 300 messages are read across two runs (${big1.j.read}, ${big2.j.read})`);

  // ---------- Discord alerts: each team's channel and the shared one.
  posts.length = 0;
  const chanOf = (re) => posts.filter((x) => re.test(x.content)).map((x) => x.channel).sort();
  const q2 = await op(lee, { op: 'request_create', to: 'electrical', title: 'Battery holder size', text: 'For the 18650 pack.' });
  check(await until(() => JSON.stringify(chanOf(/Battery holder size/)) === JSON.stringify([CH.all, CH.teams.electrical, CH.teams.mechanical].sort())), 'a request goes to both teams\' channels and the shared one, once each');
  posts.length = 0;
  await op(kai, { op: 'request_create', to: 'mechanical', title: 'Hinge pin length', text: '@firmware please check the servo clearance too.' });
  check(await until(() => posts.some((x) => x.channel === CH.teams.firmware && /Hinge pin length/.test(x.content))), 'a team @mentioned in a new request hears about it in its channel');
  posts.length = 0;
  await op(kai, { op: 'request_claim', id: q2.j.result.id });
  await op(kai, { op: 'request_resolve', id: q2.j.result.id, note: '18650 holder, 77 mm long' });
  check(await until(() => posts.some((x) => x.channel === CH.teams.electrical && /took the request/.test(x.content) && /resolved the request/.test(x.content) && /77 mm/.test(x.content))), 'lines for one channel within a few seconds go out as one post');
  check(posts.length > 0 && posts.every((x) => x.allowed_mentions && x.allowed_mentions.parse.length === 0 && x.flags === 4), 'every bot post turns off pings and link previews');
  posts.length = 0;
  await op(kai, { op: 'message', channel: 'electrical', text: 'Soldered the LDR header' });
  check(await until(() => posts.some((x) => x.channel === CH.teams.electrical && /Soldered the LDR header/.test(x.content))), 'a team chat message goes to that team\'s channel');
  await sleep(500);
  check(!posts.some((x) => x.channel === CH.all && /Soldered the LDR header/.test(x.content)), 'a team chat message stays out of the shared channel');
  posts.length = 0;
  await op(kai, { op: 'message', channel: 'all', text: 'Can @firmware flash the new build?' });
  check(await until(() => posts.some((x) => x.channel === CH.teams.firmware && /mentioned Firmware/.test(x.content))), 'an @team mention reaches that team\'s channel');
  posts.length = 0;
  await op(sam, { op: 'team_status', team: 'systems', now: 'Writing the test plan' });
  check(await until(() => posts.some((x) => x.channel === CH.all && /Systems status\. Working on: Writing the test plan/.test(x.content))), 'a team with no channel of its own gets its lines in the shared channel');
  const tr = await op(kai, { op: 'doc_create', kind: 'test', title: 'Servo sweep test', teams: ['firmware'] });
  check(await until(() => posts.some((x) => x.channel === CH.teams.firmware && /added a test record for Firmware: \*\*Servo sweep test/.test(x.content))), 'a new note with a team goes to that team');
  await op(kai, { op: 'doc_update', id: tr.j.result.id, status: 'fail' });
  check(await until(() => posts.some((x) => x.channel === CH.teams.firmware && /marked the test \*\*Servo sweep test\*\* as failed/.test(x.content))), 'a test result goes to the team');
  posts.length = 0; fakeDiscord.fail429 = 1;
  await op(kai, { op: 'message', channel: 'mechanical', text: 'Bracket v3 is printing' });
  check(await until(() => posts.some((x) => /Bracket v3/.test(x.content)), 6000) && fakeDiscord.fail429 === 0, 'a 429 is waited out and the post goes through');
  posts.length = 0;
  for (let i = 0; i < 8; i++) await op(kai, { op: 'message', channel: 'firmware', text: `Log ${i}: ` + 'x'.repeat(400) });
  check(await until(() => posts.filter((x) => x.channel === CH.teams.firmware).map((x) => x.content).join('\n').includes('Log 7')) && posts.filter((x) => x.channel === CH.teams.firmware).length >= 2 && posts.every((x) => x.content.length <= 2000), 'a burst over 2000 characters is split into posts under the cap');

  // A 403 is never retried, and the error names the channel in words.
  await sleep(500); fakeDiscord.postTries.length = 0; fakeDiscord.fail403 = 1;
  await op(kai, { op: 'message', channel: 'firmware', text: 'Flash log attached' });
  check(await until(async () => /can't post in the Firmware channel/.test((await index()).meta.discord.lastError || '')), 'a 403 is recorded with the channel\'s name');
  await sleep(800);
  check(fakeDiscord.postTries.filter((c) => c === CH.teams.firmware).length === 1 && !/\d{17}/.test((await index()).meta.discord.lastError), 'a 403 is not retried, and the error shows no ids');
  // A 401 stops every bot call for 30 minutes.
  fakeDiscord.auth401 = true;
  const s401 = await sync(), calls401 = fakeDiscord.calls;
  const s401b = await sync();
  check(/turned down the bot token/.test(s401.j.error || '') && /turned down the bot token/.test(s401b.j.error || '') && fakeDiscord.calls === calls401, 'after a 401 the bot stops calling Discord');
  fakeDiscord.auth401 = false;

  // ---------- Without the bot token, alerts go to the old webhook.
  await stop(); await start({ DISCORD_BOT_SOLAR: '' });
  hookPosts.length = 0;
  await op(lee, { op: 'request_create', to: 'firmware', title: 'Pin map for the servo' });
  check(await until(() => hookPosts.some((x) => /Pin map for the servo/.test(x.content) && x.allowed_mentions.parse.length === 0)), 'with no bot token, alerts go to the webhook as before');
  check((await sync()).status === 503, 'without the bot, the sync says it is not set up');
} catch (e) {
  console.error(e); fails.push('crashed: ' + e.message);
} finally {
  await stop(); discord.close(); github.close(); anthropic.close();
}
if (fails.length) { console.error(`\n${fails.length} portal check(s) failed`); process.exit(1); }
console.log('\nall portal checks passed');
process.exit(0);
