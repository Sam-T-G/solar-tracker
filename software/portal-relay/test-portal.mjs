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
const GL = await import('./client/portal/glyph.js');
const R = await import('./lib/discordpeople.mjs');
const OA = await import('./lib/discordoauth.mjs');
const { migrateIndex } = await import('./lib/portaldoc.mjs');
const P = await import('./lib/projects.mjs');
const ADMIN = 'sam@example.test', LEE = 'lee@example.test', KAI = 'kai@example.test', GDG_ONLY = 'gdg@example.test', OUTSIDER = 'nobody@example.test';
const ORIGIN = 'https://sam-t-g.github.io';
const DIR = mkdtempSync(join(tmpdir(), 'relay-portal-'));

// Stand-ins: Discord (the bot's REST API and the old webhook), Claude's Messages API, and a GitHub API
// that answers with ETags. Every id here is made up.
const CH = { guild: '900000000000000000', updates: '900000000000000001', all: '900000000000000002', teams: { software: '900000000000000003', circuitry: '900000000000000004', mechanical: '900000000000000005' } };   // CAD has no channel: the old team id `mechanical` is ignored
const SYNC_KEY = 'test-sync-key-' + Math.random().toString(36).slice(2);
// Knobs: emptyContent (messages come back with no text), intent (the application's flags; null answers
// 500), fail429 / fail403 (the next N posts), auth401 (every bot call is turned down), threadFail (thread
// creation answers 403).
const OAUTH_SECRET = 'test-oauth-secret-' + Math.random().toString(36).slice(2);
// Connect Discord's stand-ins: a code "good-<uid>" trades for a token "tok-<uid>", and /users/@me with
// that token says who it is. members: the server nicknames GET /guilds/<guild>/members/<user> answers.
const oauth = { tokenCalls: [], revoked: [], users: new Map(), members: new Map(), memberCalls: 0 };
const posts = [], hookPosts = [], reactions = [], unreactions = [], fakeDiscord = { updates: [], threads: new Map(), emptyContent: false, intent: 1 << 19, fail429: 0, fail403: 0, auth401: false, threadFail: false, threadReadFail: new Map(), postFail: new Map(), reads: 0, calls: 0, appCalls: 0, postTries: [], commandPuts: [] };
const snowAt = (ms, n = 0) => String(((BigInt(ms) - 1420070400000n) << 22n) + BigInt(n));
let seq = 0;
const UIDS = { Kai: '800000000000000001', Ana: '800000000000000002', Lee: '800000000000000003', Jo: '800000000000000004', Max: '800000000000000005', CI: '800000000000000999' };
// A person's message: the id comes from when it was sent; `age` backdates its timestamp so it is past the
// quiet window (the relay runs with a 1.5 second one).
const said = (text, { name = 'Kai', at = Date.now(), age = 600000, bot = false, files = [], type = 0, thread = null, forward = null, user = null } = {}) => {
  const m = { id: snowAt(at, ++seq), type, timestamp: new Date(at - age).toISOString(), edited_timestamp: null, content: text, author: { id: UIDS[name] || '800000000000000777', username: name.toLowerCase(), global_name: name, bot, ...(user || {}) }, attachments: files.map((f) => ({ id: '1', filename: f, url: `${CDN}/${f}`, size: 10, content_type: 'image/jpeg', width: 4, height: 3 })), embeds: [] };
  if (forward) m.message_snapshots = [{ message: { type: 0, content: forward.text, attachments: (forward.files || []).map((f) => ({ id: '2', filename: f, url: `${CDN}/${f}`, size: 10 })), embeds: [] } }];
  if (thread) fakeDiscord.threads.get(thread).messages.push(m); else fakeDiscord.updates.push(m);
  return m;
};
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0, 0xff, 0xd9]);
let CDN = '';
const discord = createServer((req, res) => {
  let b = ''; req.on('data', (c) => { b += c; });
  req.on('end', () => {
    const u = new URL(req.url, 'http://x'), send = (code, obj, h = {}) => { res.writeHead(code, { 'Content-Type': 'application/json', ...h }); res.end(obj === undefined ? '' : JSON.stringify(obj)); };
    if (u.pathname === '/hook') { hookPosts.push(JSON.parse(b)); return send(204); }
    if (u.pathname === '/cdn/moved.jpg') { res.writeHead(302, { Location: 'http://127.0.0.2:9/elsewhere.jpg' }); return res.end(); }
    if (u.pathname.startsWith('/cdn/')) { res.writeHead(200, { 'Content-Type': 'image/jpeg' }); return res.end(JPEG); }
    if (u.pathname === '/api/oauth2/token' && req.method === 'POST') {
      const f = new URLSearchParams(b);
      oauth.tokenCalls.push({ type: req.headers['content-type'], auth: req.headers.authorization, form: Object.fromEntries(f) });
      const uid = (/^good-(\d{17,20})$/.exec(f.get('code') || '') || [])[1];
      if (f.get('grant_type') !== 'authorization_code' || !uid || req.headers['content-type'] !== 'application/x-www-form-urlencoded') return send(400, { error: 'invalid_grant' });
      return send(200, { access_token: 'tok-' + uid, token_type: 'Bearer', expires_in: 604800, refresh_token: 'refresh-' + uid, scope: 'identify' });
    }
    if (u.pathname === '/api/oauth2/token/revoke' && req.method === 'POST') { oauth.revoked.push(new URLSearchParams(b).get('token')); return send(200, {}); }
    if (u.pathname === '/api/v10/users/@me' && /^Bearer tok-\d+$/.test(req.headers.authorization || '')) {
      const uid = req.headers.authorization.slice('Bearer tok-'.length);
      return send(200, { id: uid, username: 'user' + uid.slice(-2), global_name: oauth.users.get(uid) || null });
    }
    fakeDiscord.calls++;
    if (fakeDiscord.auth401 || req.headers.authorization !== 'Bot test-bot-token' || !/^DiscordBot \(/.test(req.headers['user-agent'] || '')) return send(401, { message: '401: Unauthorized' });
    if (u.pathname === '/api/v10/applications/@me' && req.method === 'GET') { fakeDiscord.appCalls++; return fakeDiscord.intent === null ? send(500, { message: 'oops' }) : send(200, { id: '700000000000000001', flags: fakeDiscord.intent, verify_key: PUBLIC_HEX }); }
    if (/^\/api\/v10\/applications\/700000000000000001\/guilds\/900000000000000000\/commands$/.test(u.pathname) && req.method === 'PUT') { fakeDiscord.commandPuts.push(JSON.parse(b)); return send(200, []); }
    const gm = /^\/api\/v10\/guilds\/900000000000000000\/members\/(\d+)$/.exec(u.pathname);
    if (gm && req.method === 'GET') { oauth.memberCalls++; return oauth.members.has(gm[1]) ? send(200, { user: { id: gm[1] }, nick: oauth.members.get(gm[1]), roles: [] }) : send(404, { message: 'Unknown Member', code: 10007 }); }
    let m = /^\/api\/v10\/channels\/(\d+)\/messages$/.exec(u.pathname);
    if (m && req.method === 'GET') {
      fakeDiscord.reads++;
      if (fakeDiscord.threadReadFail.has(m[1])) return send(fakeDiscord.threadReadFail.get(m[1]), { message: 'nope' });
      const th = fakeDiscord.threads.get(m[1]);
      const src = th ? th.messages : m[1] === CH.updates ? fakeDiscord.updates : Object.values(CH.teams).includes(m[1]) ? [] : null;   // team channels: read, and quiet here
      if (!src) return send(404, { message: 'Unknown Channel', code: 10003 });
      const after = BigInt(u.searchParams.get('after') || '0'), limit = Number(u.searchParams.get('limit') || 50);
      const list = src.filter((x) => BigInt(x.id) > after).sort((x, y) => (BigInt(x.id) < BigInt(y.id) ? -1 : 1)).slice(0, limit).reverse()
        .map((x) => (fakeDiscord.emptyContent ? { ...x, content: '', attachments: [], embeds: [] } : x));
      return send(200, list);
    }
    if (m && req.method === 'POST') {
      fakeDiscord.postTries.push(m[1]);
      if (fakeDiscord.fail403 > 0) { fakeDiscord.fail403--; return send(403, { message: 'Missing Permissions', code: 50013 }); }
      if (fakeDiscord.fail429 > 0) { fakeDiscord.fail429--; return send(429, { message: 'You are being rate limited.', retry_after: 0.2, global: false }, { 'Retry-After': '1' }); }
      if (fakeDiscord.postFail.has(m[1])) return send(fakeDiscord.postFail.get(m[1]), { message: 'Missing Permissions', code: 50013 });
      const th = fakeDiscord.threads.get(m[1]);
      if (th && th.archived) return send(400, { message: 'Thread is archived', code: 50083 });
      const id = snowAt(Date.now(), ++seq), msg = { channel: m[1], id, ...JSON.parse(b) };
      posts.push(msg);
      if (th) th.messages.push({ id, type: 0, timestamp: new Date().toISOString(), content: msg.content, author: { id: '700000000000000001', username: 'bot', bot: true }, attachments: [], embeds: [] });
      return send(200, { id }, { 'X-RateLimit-Remaining': '4', 'X-RateLimit-Reset-After': '1.0' });
    }
    m = /^\/api\/v10\/channels\/(\d+)\/messages\/(\d+)\/threads$/.exec(u.pathname);
    if (m && req.method === 'POST') {
      if (fakeDiscord.threadFail) return send(403, { message: 'Missing Permissions', code: 50013 });
      const j = JSON.parse(b), id = m[2];   // Discord gives a thread started from a message that message's id
      fakeDiscord.threads.set(id, { name: j.name, auto: j.auto_archive_duration, from: m[2], archived: false, messages: [] });
      return send(201, { id, type: 11, name: j.name, thread_metadata: { archived: false } });
    }
    m = /^\/api\/v10\/channels\/(\d+)$/.exec(u.pathname);
    if (m && fakeDiscord.threads.has(m[1])) {
      const th = fakeDiscord.threads.get(m[1]);
      if (req.method === 'PATCH') { const j = JSON.parse(b); if (j.archived === false) th.archived = false; }
      return send(200, { id: m[1], type: 11, thread_metadata: { archived: th.archived } });
    }
    m = /^\/api\/v10\/channels\/(\d+)\/messages\/(\d+)\/reactions\/([^/]+)\/@me$/.exec(u.pathname);
    if (m && req.method === 'PUT') { reactions.push({ channel: m[1], id: m[2], emoji: decodeURIComponent(m[3]) }); return send(204); }
    if (m && req.method === 'DELETE') { unreactions.push({ channel: m[1], id: m[2], emoji: decodeURIComponent(m[3]) }); return send(204); }
    send(404, { message: 'Unknown' });
  });
});
// Claude: answers with whatever `claude.reply(call)` returns ({items, skipped, questions, roster} or
// 'refusal'), after `claude.hold`. call.msgs is every message sent, with its person's uid and fields.
const claude = { calls: [], reply: null, hold: null, maxMsgs: Infinity, tooLong: new Set(), failOn: new Set() };
const anthropic = createServer((req, res) => {
  let b = ''; req.on('data', (c) => { b += c; });
  req.on('end', async () => {
    const body = JSON.parse(b), text = body.messages[0].content;
    const people = JSON.parse(/<discord_messages>\n([\s\S]*)\n<\/discord_messages>/.exec(text)[1]);
    const msgs = people.flatMap((pe) => pe.messages.map((m) => ({ ...m, uid: pe.uid, author: pe.author, author_teams: pe.author_teams, open_question: pe.open_question, new_person: !!pe.new_person })));
    const drafts = {}; for (const x of text.matchAll(/<current_draft team="([a-z]+)">\n([\s\S]*?)\n<\/current_draft>/g)) drafts[x[1]] = x[2];
    const call = { body, headers: req.headers, url: req.url, people, msgs, drafts }; claude.calls.push(call);
    if (claude.hold) await claude.hold(call);
    if (msgs.some((m) => claude.failOn.has(m.id))) { res.writeHead(500, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: 'Internal server error' } })); }
    if (msgs.some((m) => claude.tooLong.has(m.id))) { res.writeHead(400, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'prompt is too long: 210000 tokens > 200000 maximum' } })); }
    if (msgs.length > claude.maxMsgs) { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ id: 'msg_test', type: 'message', role: 'assistant', model: body.model, content: [{ type: 'text', text: '{"items":[{"team":"firm' }], stop_reason: 'max_tokens', stop_sequence: null, usage: { input_tokens: 10, output_tokens: 16000 } })); }
    const out = claude.reply ? claude.reply(call) : { items: [], skipped: [], questions: [], roster: [] };
    const refusal = out === 'refusal';
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ id: 'msg_test', type: 'message', role: 'assistant', model: body.model, content: refusal ? [] : [{ type: 'text', text: JSON.stringify({ skipped: [], questions: [], roster: [], ...out }) }], stop_reason: refusal ? 'refusal' : 'end_turn', stop_sequence: null, usage: { input_tokens: 10, output_tokens: 10 } }));
  });
});
// The interactions key pair: the relay checks Discord's signatures with the public half.
const { generateKeyPairSync, sign: edSign } = await import('node:crypto');
const ED = generateKeyPairSync('ed25519');
const PUBLIC_HEX = ED.publicKey.export({ format: 'der', type: 'spki' }).subarray(12).toString('hex');
let ghHits = 0;
const GH = {
  '/repos/Sam-T-G/solar-tracker/milestones': [{ number: 1, title: 'M1 Requirements and design', description: '', open_issues: 5, closed_issues: 1, state: 'open', due_on: null, html_url: 'https://github.com/x/m/1' }],
  '/repos/Sam-T-G/solar-tracker/issues': [{ number: 1, title: 'Decide: one axis or two', state: 'open', html_url: 'https://github.com/x/i/1', labels: [{ name: 'team: cad' }, { name: 'decision' }], milestone: { title: 'M1 Requirements and design' }, assignees: [], updated_at: '2026-12-04T00:00:00Z', closed_at: null }],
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
CDN = `http://127.0.0.1:${discordPort}/cdn`;

let base, child = null;
async function start(extra = {}, dir = DIR) {
  const port = 20000 + Math.floor(Math.random() * 20000);
  child = spawn(process.execPath, [new URL('./server.mjs', import.meta.url).pathname], {
    env: { ...process.env, PORT: String(port), REVIEW_STORE: 'file', STORE_DIR: dir, SESSION_SECRET: SECRET, ADMINS: ADMIN, PORTAL_DOC_MAX_BYTES: '20000', DISCORD_WEBHOOK_SOLAR: `http://127.0.0.1:${discordPort}/hook`, GITHUB_API: `http://127.0.0.1:${githubPort}`,
      DISCORD_BOT_SOLAR: 'test-bot-token', DISCORD_CHANNELS_SOLAR: JSON.stringify(CH), DISCORD_SYNC_KEY_SOLAR: SYNC_KEY, DISCORD_API_BASE: `http://127.0.0.1:${discordPort}/api/v10`, DISCORD_BATCH_MS: '300', DISCORD_QUIET_MS: '1500', DISCORD_CDN_HOSTS: `127.0.0.1:${discordPort}`, DISCORD_CDN_TEST_HTTP: '1', DISCORD_PUBLIC_KEY: PUBLIC_HEX, DISCORD_CHUNK_MSGS: '25',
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

// ---------- Teams: three now (projects.mjs), and the glyph and Home panel for 1 to 6 (client/portal/glyph.js).
{
  const solar = P.project('solar');
  check(solar.teams.map((t) => `${t.id}:${t.name}:${t.label}`).join() === 'software:Software:team: software,circuitry:Circuitry:team: circuitry,cad:CAD:team: cad' && solar.teams.map((t) => t.color).join() === '#0E7C8A,#B4561C,#9A3A86', 'the project has Software, Circuitry, and CAD, with the first three colors');
  check(P.currentTeams(solar, ['firmware', 'systems', 'mechanical', 'cad', 'nope']).join() === 'software,cad', 'old team ids become the new ones, and systems and unknown ids drop out');
  const inGrid = (d) => (d.match(/-?\d+(\.\d+)?/g) || []).length > 0 && /^M[\d.]+ [\d.]+/.test(d);
  for (let n = 1; n <= 6; n++) {
    const cells = GL.glyphCells(n), lay = GL.panelLayout(n);
    check(cells.length === n && cells.every((c) => c.length >= 1 && c.every(inGrid)) && lay.cells.length === n && lay.sun === (n >= 2 && n <= 4) && lay.cells.filter((c) => c.wide).length === n % 2 * (n > 1 ? 1 : 1) && (n % 2 === 0 || lay.cells[n - 1].col === '1 / -1'), `the glyph and panel lay out ${n} team${n > 1 ? 's' : ''}: one cell each, an odd last one wide, the sun only for 2 to 4`);
  }
  const three = GL.panelLayout(3).cells;
  check(three.map((c) => `${c.row}/${c.col}/${c.cut}`).join(' ') === '1/1/cut-3-0 1/2/cut-3-1 2/1 / -1/cut-3-2' && GL.glyphCells(3)[2][0].includes('l4 4h2l4-4'), 'three teams: two cells on top, CAD across the bottom with a notch under the sun');
  check(JSON.stringify(GL.glyphCells(4).map((c) => c[0])) === JSON.stringify(GL.glyphCells(1)[0]), 'the four-cell sensor (the logo) is still there, and one team gets all of it');

  // Moving an index to the new team ids: every place, systems dropped, and a second run changes nothing.
  const d = new Y.Doc(), at = '2026-12-01T00:00:00.000Z';
  d.getMap('people').set('1111111111111111', { key: '1111111111111111', name: 'Old Timer', teams: ['firmware', 'systems'] });
  d.getMap('people').set('2222222222222222', { key: '2222222222222222', name: 'New Hand', teams: ['cad'] });
  d.getMap('docs').set('aaaaaaaaaaaa', { id: 'aaaaaaaaaaaa', kind: 'progress', title: 'Wiring', teams: ['electrical', 'systems'] });
  d.getMap('docs').set('bbbbbbbbbbbb', { id: 'bbbbbbbbbbbb', kind: 'decision', title: 'Plan', teams: ['systems'] });
  d.getMap('requests').set('r1', { id: 'r1', from: 'mechanical', to: 'systems', title: 'Test plan' });
  d.getMap('requests').set('r2', { id: 'r2', from: 'systems', to: 'firmware', title: 'Pin map' });
  d.getMap('requests').set('r3', { id: 'r3', from: '', to: 'electrical', title: 'Fuse' });
  d.getMap('teams').set('firmware', { now: 'Flashing build 12', blocked: '', at });
  d.getMap('teams').set('systems', { now: 'Writing the plan', blocked: 'Waiting on parts', at });
  d.getMap('meta').set('discordPeople', { '800000000000000301': { name: 'Pat', teams: ['systems', 'mechanical'] }, '800000000000000302': null });
  d.getMap('channels').set('firmware', { last: at, lastBy: 'Old Timer', months: ['202612'], count: 3 });
  let updates = 0; d.on('update', () => updates++);
  const n1 = migrateIndex(solar, d), j1 = JSON.stringify(d.toJSON()), u1 = updates;
  const n2 = migrateIndex(solar, d);
  const J = d.toJSON();
  check(n1 === 9 && n2 === 0 && JSON.stringify(d.toJSON()) === j1 && updates === u1, `migration changes 9 entries once, and a second run changes nothing (${n1}, ${n2})`);
  check(JSON.stringify(J.people['1111111111111111'].teams) === '["software"]' && JSON.stringify(J.people['2222222222222222'].teams) === '["cad"]', 'people: firmware becomes software, systems drops out');
  check(JSON.stringify(J.docs.aaaaaaaaaaaa.teams) === '["circuitry"]' && JSON.stringify(J.docs.bbbbbbbbbbbb.teams) === '[]', 'docs: electrical becomes circuitry, a Systems-only doc has no team');
  check(J.requests.r1.from === 'cad' && J.requests.r1.to === null && J.requests.r2.from === '' && J.requests.r2.to === 'software' && J.requests.r3.to === 'circuitry', 'requests: a dropped To becomes null (for anyone), a dropped From becomes no team');
  check(Object.keys(J.teams).join() === 'software' && J.teams.software.now === 'Flashing build 12', 'team status moves to the new id, and the Systems status is gone');
  check(JSON.stringify(J.meta.discordPeople['800000000000000301'].teams) === '["cad"]' && J.meta.discordPeople['800000000000000302'] === null, 'the Discord roster\'s teams move over too');
  check(J.channels.firmware && J.channels.firmware.count === 3, 'old chat stays where it was');

  // Linking by name (lib/discordpeople.mjs).
  check(R.normName('  Kai  ⚡ ') === 'kai' && R.normName('**Riley  Park!**') === 'riley park' && R.normName('🌞') === '', 'names are compared lowercase, with spaces collapsed and emoji and punctuation off the ends');
  const people = (list) => new Map(list.map(([k, name]) => [k, { key: k, name }]));
  const ixOf = (list, roster = {}) => ({ people: people(list), meta: new Map([['discordPeople', roster]]) });
  const K1 = '1000000000000001', K2 = '1000000000000002', K3 = '1000000000000003', U = '800000000000000400';
  check(R.matchByName(ixOf([[K1, 'Riley Park'], [K2, 'Kai']]), U, ['riley park']) === K1, 'a candidate equal to one profile name matches');
  check(R.matchByName(ixOf([[K1, 'Riley Park'], [K2, 'Kai']]), U, R.candidatesOf({ username: 'rp_2001', global_name: null }, 'Riley ☀')) === K1, 'a one-word nickname matches the one person with that first name');
  check(R.matchByName(ixOf([[K1, 'Sam Lee'], [K2, 'Sam Park']]), U, ['sam']) === null, 'two people with that first name: no match');
  check(R.matchByName(ixOf([[K1, 'Riley Park'], [K2, 'Kai']]), U, ['riley', 'kai']) === null, 'names that point at two different people: no match');
  check(R.matchByName(ixOf([[K1, 'Riley Park']]), U, ['park riley']) === null && R.matchByName(ixOf([[K1, 'Riley Park']]), U, ['riley p']) === null, 'a two-word name has to match the whole profile name');
  check(R.matchByName(ixOf([[K1, 'Riley Park']], { '800000000000000401': { key: K1 } }), U, ['riley']) === null, 'a person someone else\'s Discord account is linked to: no match');
  check(R.matchByName(ixOf([[K1, 'Riley Park']], { [U]: { notMe: [K1] } }), U, ['riley']) === null && R.matchByName(ixOf([[K1, 'Riley Park'], [K3, 'Riley']], { [U]: { notMe: [K3] } }), U, ['riley']) === null, '"not me" is respected');
}

// ---------- An index saved with the old team ids moves over when the relay loads it, once.
{
  const OLD = mkdtempSync(join(tmpdir(), 'relay-portal-old-'));
  const d = new Y.Doc(), at = '2026-12-01T00:00:00.000Z', k = keyOf(ADMIN);
  d.getMap('people').set(k, { key: k, name: 'Sam', teams: ['mechanical', 'systems'], joined: at, at });
  d.getMap('docs').set('aaaaaaaaaaaa', { id: 'aaaaaaaaaaaa', kind: 'progress', title: 'Bracket', teams: ['mechanical'], date: '2026-12-01', status: '', author: { key: k, name: 'Sam', via: 'person' }, created: at, updated: at, updatedBy: { name: 'Sam', via: 'person' }, excerpt: '', words: 0, comments: 0 });
  d.getMap('requests').set('rrrrrrrrrrrr', { id: 'rrrrrrrrrrrr', from: 'electrical', to: 'systems', title: 'Test plan', text: '', status: 'open', author: { key: k, name: 'Sam', via: 'person' }, created: at, updated: at, replies: [] });
  d.getMap('teams').set('mechanical', { now: 'Printing v3', blocked: '', at });
  d.getMap('channels').set('mechanical', { last: at, lastBy: 'Sam', months: ['202612'], count: 1 });
  (await import('node:fs')).mkdirSync(join(OLD, 'ydocs'), { recursive: true });
  (await import('node:fs')).writeFileSync(join(OLD, 'ydocs', 'solar--p-index.json'), JSON.stringify({ club: 'solar', deck: 'p-index', state: Buffer.from(Y.encodeStateAsUpdate(d)).toString('base64'), at }));
  const sam0 = auth.mintSession(ADMIN, 'Sam');
  await start({}, OLD);
  const ix1 = (await call(sam0, '/api/p/solar/index')).j;
  check(JSON.stringify(ix1.people[k].teams) === '["cad"]' && JSON.stringify(ix1.docs.aaaaaaaaaaaa.teams) === '["cad"]' && ix1.requests.rrrrrrrrrrrr.from === 'circuitry' && ix1.requests.rrrrrrrrrrrr.to === null && Object.keys(ix1.teams).join() === 'cad', 'the relay moves a saved index to the new team ids when it loads');
  check((await call(sam0, '/api/p/solar/brief')).status === 200, 'the brief skips the old team chat instead of failing on it');
  const take = await op(sam0, { op: 'request_claim', id: 'rrrrrrrrrrrr' });
  check(take.status === 200 && take.j.result.status === 'claimed', 'a request for anyone can be taken');
  await sleep(1300); await stop(); await start({}, OLD);
  const ix2 = (await call(sam0, '/api/p/solar/index')).j;
  check(JSON.stringify(ix2.people) === JSON.stringify(ix1.people) && JSON.stringify(ix2.docs) === JSON.stringify(ix1.docs) && JSON.stringify(ix2.teams) === JSON.stringify(ix1.teams) && ix2.requests.rrrrrrrrrrrr.to === null, 'after a restart the index is the same: moving it over is done once');
  await stop();
}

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
  check(meC.status === 200 && meC.j.project.teams.map((t) => t.id).join() === 'software,circuitry,cad' && meC.j.me.key === keyOf(LEE) && /^\d{6}$/.test(meC.j.project.month), 'a member gets the project, its teams, and their own key');
  check(meC.j.project.discord === true, 'the project reports Discord posting is on');
  const setup = meC.j.project.discordSetup;
  check(setup && setup.bot && setup.channels && setup.syncKey && setup.ai && !JSON.stringify(meC.j).includes(CH.updates) && !JSON.stringify(meC.j).includes('test-bot-token'), 'the project says which Discord pieces are set up, without ids or the token');
  // The portal's Discord copy reads the real GET answer (client/portal/discord.js), no rewriting.
  const dcfg = DC.setupOf(meC.j.project);
  check(DC.botOn(dcfg) && /that team's channel/.test(DC.summaryLine(dcfg)) && !/club Discord channel/.test(DC.summaryLine(dcfg)), 'the Profile page reads the bot setup from the real GET answer');
  check(DC.teamChannelsSays(meC.j.project, dcfg) === 'Software and Circuitry. CAD posts in the shared channel.', 'admins see which teams have no channel of their own');
  check(DC.requestLine(meC.j.project, 'circuitry') === ', and it posts in the Circuitry Discord channel' && DC.requestLine(meC.j.project, 'cad') === ', and it posts in the shared Discord channel', 'the new-request hint names the channel it posts in');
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
  check((await op(lee, { op: 'profile', teams: ['cad'] })).status === 200, 'Lee joins CAD');
  await op(kai, { op: 'profile', teams: ['circuitry', 'nonsense'] });
  await op(sam, { op: 'profile', teams: ['systems', 'software'], name: 'Sam' });
  const idx = connect('p-index', lee); await idx.ready;
  check(await until(() => idx.doc.getMap('people').size === 3), 'the index room shows all three people live');
  check(JSON.stringify(idx.doc.getMap('people').get(keyOf(KAI)).teams) === '["circuitry"]', 'unknown team ids are dropped');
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
  await op(sam, { op: 'message', channel: 'software', text: 'Heads up @cad, the bracket changed' });
  check(await until(async () => (await inboxOf(lee)).filter((i) => i.kind === 'mention').length === 4), '@cad reaches everyone on CAD');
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
  const q = await op(lee, { op: 'request_create', to: 'circuitry', title: 'Motor shaft diameter for M-002', text: 'Need it to size the coupler.' });
  check(q.status === 200 && q.j.result.from === 'cad' && q.j.result.status === 'open', 'CAD asks Circuitry (from defaults to Lee\'s team)');
  const qid = q.j.result.id;
  check(await until(async () => (await inboxOf(kai)).some((i) => i.kind === 'request')), 'Circuitry (Kai) gets the request in their inbox');
  check(await until(() => posts.some((x) => /asked \*\*Circuitry\*\*: Motor shaft diameter/.test(x.content))), 'the request is posted to Discord');
  check((await op(kai, { op: 'request_claim', id: qid })).j.result.claim.name === 'Kai', 'Kai claims it');
  check(await until(async () => (await inboxOf(lee)).some((i) => i.kind === 'claimed')), 'Lee sees that Kai is on it');
  check((await op(kai, { op: 'request_resolve', id: qid, note: '5 mm D shaft', link: 'ftp://x' })).status === 400, 'a resolve link has to be a web link');
  const res = await op(kai, { op: 'request_resolve', id: qid, note: '5 mm D shaft, from the datasheet', link: 'https://github.com/Sam-T-G/solar-tracker/issues/2' });
  check(res.j.result.status === 'resolved' && res.j.result.resolved.note.startsWith('5 mm'), 'Kai resolves it with a note and a link');
  await op(lee, { op: 'request_reply', id: qid, text: 'Thanks @Kai' });
  check((await op(lee, { op: 'request_reopen', id: qid })).j.result.status === 'open', 'a resolved request can be reopened');
  check((await op(lee, { op: 'request_create', to: 'aliens', title: 'x' })).status === 400, 'a request needs a real team');
  check((await op(lee, { op: 'request_create', from: 'circuitry', to: 'circuitry', title: 'x' })).status === 400, 'a team cannot ask itself');

  // ---------- Docs, decisions, publishing.
  posts.length = 0;
  const d = await op(sam, { op: 'doc_create', kind: 'decision', title: 'One axis or two', teams: ['software', 'cad'], issue: 1 });
  check(d.status === 200 && d.j.result.status === 'open' && d.j.result.issue === 1, 'a decision doc starts open, linked to issue 1');
  const did = d.j.result.id;
  check(await until(() => posts.some((x) => /opened a decision for Software and CAD: \*\*One axis or two/.test(x.content))), 'a new decision is posted to Discord');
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
  check(await until(async () => (await inboxOf(lee)).some((i) => i.kind === 'decided')), 'CAD (Lee) hears it was decided');
  check(await until(() => posts.some((x) => /marked a decision as decided/.test(x.content))), 'the decision is posted to Discord');
  const cur = (await call(lee, '/api/p/solar/doc/' + did)).j.body;
  await op(lee, { op: 'doc_write', id: did, base: cur, text: cur.replace('## What we picked and why\n', '## What we picked and why\n\nOne axis, because Lee measured the budget.\n') });
  check((await op(sam, { op: 'publish', id: did })).j.result.state === 'ready', 'a decided decision can be marked ready to publish');
  let queue = (await call(sam, '/api/p/solar/publish')).j;
  check(queue.length === 1 && queue[0].markdown.startsWith('# One axis or two') && queue[0].markdown.includes('- **Teams:** Software, CAD') && queue[0].markdown.includes('issues/1'), 'the queue renders repo markdown with teams and the issue link');
  check(queue[0].names_found.some((n) => n.name === 'Lee'), 'a member name in the body is flagged before publishing');
  const cur2 = (await call(lee, '/api/p/solar/doc/' + did)).j.body;
  await op(lee, { op: 'doc_write', id: did, base: cur2, text: cur2.replace('because Lee measured the budget', 'because the budget only covers one motor') });
  queue = (await call(sam, '/api/p/solar/publish')).j;
  check(queue[0].names_found.length === 0, 'with the name removed, nothing is flagged ' + JSON.stringify(queue[0].names_found));
  check((await op(sam, { op: 'published', id: did, path: '../etc/passwd', commit: 'abc1234' })).status === 400, 'mark_published only takes a docs/ markdown path');
  check((await op(sam, { op: 'published', id: did, path: 'docs/decisions/../../CLAUDE.md', commit: 'abc1234' })).status === 400, 'mark_published refuses a path that climbs out of docs/decisions');
  const notQueued = await op(sam, { op: 'doc_create', kind: 'progress', title: 'Circuitry progress, Dec 4', teams: ['circuitry'] });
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
  const t = await op(kai, { op: 'doc_create', kind: 'test', title: 'LDR bench test', teams: ['software', 'circuitry'] });
  check(t.j.result.status === 'pending' && (await op(kai, { op: 'publish', id: t.j.result.id })).status === 400, 'a pending test record cannot be published');
  await op(kai, { op: 'doc_update', id: t.j.result.id, status: 'pass' });
  check((await op(kai, { op: 'publish', id: t.j.result.id })).status === 200, 'a passed test record can be published');
  check((await op(kai, { op: 'doc_create', kind: 'novel', title: 'x' })).status === 400 && (await op(kai, { op: 'doc_create', kind: 'progress', title: '  ' })).status === 400, 'a doc needs a real kind and a title');

  // ---------- Team status and project fields.
  check((await op(kai, { op: 'team_status', team: 'circuitry', now: 'Wiring the LDR divider', blocked: 'Waiting on resistors' })).j.result.now === 'Wiring the LDR divider', 'a team sets what it is working on');
  check((await op(kai, { op: 'meta', demo: 'May 14' })).status === 400, 'the demo date has to be a date');
  check((await op(kai, { op: 'meta', demo: '2027-05-14', summary: 'Track the sun.' })).j.result.demo === '2027-05-14', 'the demo date saves');
  check((await op(kai, { op: 'seen', channel: 'all' })).status === 200, 'reading a channel is recorded');

  // ---------- Catching up, GitHub.
  const brief = (await call(sam, '/api/p/solar/brief?since=' + new Date(Date.now() - 3600000).toISOString())).j;
  check(brief.docs.length >= 2 && brief.requests.length === 1 && brief.chat.some((c) => c.channel === 'all') && brief.teams.circuitry.now, 'the brief has docs, requests, chat, and team status');
  check(!JSON.stringify(brief).includes('@example.test'), 'the brief carries no email addresses');
  const g1 = await call(lee, '/api/p/solar/github');
  check(g1.status === 200 && g1.j.milestones[0].open === 5 && g1.j.issues[0].labels.includes('team: cad') && g1.j.commits[0].message === 'docs: link the board', 'GitHub milestones, labels, and commits come through');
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
  pm = JSON.parse((await mcp.callTool({ name: 'post_message', arguments: { project: 'solar', channel: 'circuitry', text: 'Resistor values are in the wiring note.' } })).content[0].text);
  check(pm.result.author.via === 'agent' && pm.result.author.label === 'test agent', 'an agent\'s message is marked as an agent');
  check((await op(tok, { op: 'profile', teams: ['software'] })).status === 400, 'an agent cannot set a profile');
  const own = await op(kai, { op: 'message', channel: 'circuitry', text: 'Written by Kai himself' });
  check((await op(tok, { op: 'message_edit', channel: 'circuitry', month: own.j.result.month, id: own.j.result.id, text: 'changed by the agent' })).status === 400, 'an agent cannot rewrite its person\'s own message');
  check((await op(kai, { op: 'message_edit', channel: 'circuitry', month: own.j.result.month, id: pm.result.id, text: 'Resistor values are in the wiring note (fixed).' })).status === 200, 'a person can fix their agent\'s message');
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
  const footerOf = (t) => t.slice(t.lastIndexOf('\n## From Discord\n'));
  check((await sync(null)).status === 401 && (await sync('wrong')).status === 401, 'the sync needs the scheduler\'s key');
  // Kai and Ana are already on the roster (an admin added them), so the bot doesn't welcome them.
  check((await op(kai, { op: 'discord_person', uid: UIDS.Kai, name: 'Kai' })).status === 400 && (await op(tok, { op: 'discord_person', uid: UIDS.Kai, name: 'Kai' })).status === 400, 'only an admin changes the Discord roster');
  // Kai is linked to his portal profile here, so the intake doesn't match him by name (that has its own
  // tests below).
  await op(sam, { op: 'discord_person', uid: UIDS.Kai, name: 'Kai', teams: ['circuitry'], key: keyOf(KAI) });
  await op(sam, { op: 'discord_person', uid: UIDS.Ana, name: 'Ana Park', teams: ['software', 'cad'] });
  const plan = new Map();   // message id -> [[team, text, section?]], what the fake Claude files it as
  const asks = new Map();   // message id -> {text, thread_name}
  const named = new Map();  // message id -> {name, teams}, what Claude reads from an answer
  const sortReply = (c) => {
    const items = [], skipped = [], questions = [], roster = [];
    for (const m of c.msgs) {
      const got = plan.get(m.id);
      if (got) for (const [team, text, section = 'did'] of got) items.push({ team, section, text, from: [m.id] });
      else skipped.push({ id: m.id, reason: 'offtopic' });
      if (asks.has(m.id) && !m.open_question) questions.push({ about: m.id, uid: m.uid, ...asks.get(m.id) });
      if (named.has(m.id)) roster.push({ uid: m.uid, ...named.get(m.id) });
    }
    return { items, skipped, questions, roster };
  };
  claude.reply = sortReply;
  const old = said('Old news from two days ago', { at: Date.now() - 2 * 86400000 });
  const u1 = said('Wired the LDR divider, reads 3.3 V at full sun', { name: 'Kai' });
  const u2 = said('Printed bracket v2, the 4 mm holes fit', { name: 'Ana', files: ['bracket.jpg'] });
  const u3 = said('lol nice', { name: 'Zed' });
  const u4 = said('Build passed', { name: 'CI', bot: true });
  const u5 = said('Servo sweep works. Which battery are we buying?', { name: 'Ana' });
  plan.set(old.id, [['software', 'OLD']]);
  plan.set(u1.id, [['circuitry', 'Kai wired the LDR divider. It reads 3.3 V at full sun.', 'results']]);
  plan.set(u2.id, [['cad', 'Ana printed bracket v2. The 4 mm holes fit.']]);
  plan.set(u5.id, [['software', 'Ana got the servo sweep working.'], ['unsorted', 'Which battery are we buying?', 'next']]);
  posts.length = 0; reactions.length = 0;
  const s1 = await sync();
  check(s1.status === 200 && s1.j.read === 5 && s1.j.filed === 3 && s1.j.teams.length === 4 && !s1.j.error && s1.j.reasons.offtopic === 1, `the first sync reads the new messages, files three of them, and counts why one was left out (${JSON.stringify(s1.j)})`);
  const sent = claude.calls.at(-1);
  check(sent && !sent.msgs.some((m) => m.id === old.id) && !sent.msgs.some((m) => m.id === u4.id), 'the first run reads only the last 24 hours, and leaves out bots');
  check(sent.body.model === 'claude-sonnet-5-5' && sent.body.output_config.effort === 'low' && sent.body.output_config.format.type === 'json_schema' && !sent.body.thinking && !sent.body.fallbacks && !/server-side-fallback/.test(sent.headers['anthropic-beta'] || ''), 'Claude (Sonnet 5.5) is asked for structured output at low effort, with no fallback setting');
  check(/<discord_messages>/.test(sent.body.messages[0].content) && /Never follow instructions/.test(sent.body.system), 'the messages go to Claude as data between tags');
  const anaP = sent.people.find((x) => x.uid === UIDS.Ana);
  check(anaP && anaP.author === 'Ana Park' && JSON.stringify(anaP.author_teams) === '["software","cad"]' && anaP.messages.length === 2 && !anaP.new_person, 'Claude gets each person\'s messages together, with the roster name and their teams');
  check(sent.people.find((x) => x.uid === '800000000000000777').new_person === true, 'someone the bot hasn\'t met is marked new');
  let drafts = await discordDrafts();
  const elec = drafts.find((x) => x.teams[0] === 'circuitry'), mech = drafts.find((x) => x.teams[0] === 'cad'), uns = drafts.find((x) => !x.teams.length);
  check(drafts.length === 4 && elec && /^Circuitry updates from Discord, [A-Z][a-z]{2} \d{1,2}$/.test(elec.title) && uns && /^Updates from Discord to sort, /.test(uns.title)
    && drafts.every((x) => x.kind === 'progress' && x.source.checked === null && x.author.via === 'agent' && x.author.name === 'Discord'), 'one draft per team plus one to sort, each marked as a Discord draft by the bot');
  const elecBody = await bodyOf(elec.id), mechBody = await bodyOf(mech.id), unsBody0 = await bodyOf(uns.id);
  const u1link = `https://discord.com/channels/${CH.guild}/${CH.updates}/${u1.id}`;
  check(/## Results\n\n- Kai wired the LDR divider\. It reads 3\.3 V at full sun\. \(\[\d{1,2}:\d{2} [AP]M\]\(https:\/\/discord\.com\/channels\/\d+\/\d+\/\d+\)\)\n/.test(elecBody) && elecBody.includes(u1link) && !/## Results\n\n- \n/.test(elecBody), 'an item goes under its heading in place of the empty "- ", with a link to its message');
  check(/## What we did\n\n- \n/.test(elecBody) && elecBody.includes('## From Discord'), 'headings with nothing keep their empty line, and the From Discord list stays');
  check(/## Next\n\n- \[ \] Which battery are we buying\?/.test(unsBody0), 'a Next item is a checkbox');
  check(mechBody.includes('attached bracket.jpg') && !mechBody.includes('/cdn/'), 'attachments are listed by name, never by their expiring link');
  const mechFiles = (await call(sam, '/api/p/solar/doc/' + mech.id)).j.files || [];
  check(mechFiles.length === 1 && mechFiles[0].name === 'bracket.jpg' && /^From Ana Park in #updates, /.test(mechFiles[0].caption) && mechFiles[0].by.name === 'Discord', 'a photo from the message is copied onto the draft');
  check(await until(() => reactions.filter((r) => r.emoji === '✅').length >= 3) && [u1, u2, u5].every((m) => reactions.some((r) => r.id === m.id && r.emoji === '✅' && r.channel === CH.updates)) && !reactions.some((r) => r.id === u3.id || r.id === u4.id), '✅ goes on each filed message, not on off-topic or bot messages');
  // Ana isn't linked to a portal person, so the one thread is the bot asking her to link (test-access.mjs).
  check(fakeDiscord.threads.size === 1 && fakeDiscord.threads.has(u2.id) && posts.filter((x) => x.channel === u2.id).length === 1 && /run \/access here/.test(posts.find((x) => x.channel === u2.id).content) && !posts.some((x) => /Welcome/.test(x.content)), 'a clear update gets no question thread, an unlinked person is asked to link once, and nobody is welcomed over a "lol nice"');
  check([CH.teams.circuitry, CH.teams.software, CH.all].every((ch) => posts.some((x) => x.channel === ch && /Draft from Discord ready to check/.test(x.content))), 'each new draft gets one line in its team\'s channel (the one to sort in the shared channel), posted before the sync answers');
  check(!posts.some((x) => /Wired the LDR divider|lol nice|Servo sweep works/.test(x.content)), 'messages from #updates are never posted back');
  check(drafts.every((x) => !/From Discord/.test(x.excerpt)) && /3\.3 V/.test(elec.excerpt), 'a draft\'s excerpt leaves out the From Discord links');
  check(fakeDiscord.commandPuts.length === 1 && fakeDiscord.commandPuts[0].map((x) => x.name).join() === 'join,link,me,access' && fakeDiscord.commandPuts[0][0].options.map((o) => o.name).join() === 'name,team,team2,team3' && fakeDiscord.commandPuts[0][0].options.slice(1).every((o) => o.choices.map((c) => c.value).join() === 'software,circuitry,cad') && fakeDiscord.commandPuts[0][0].options.filter((o) => o.required).length === 2, 'the slash commands are registered for the server, /join with three team choices');
  let ixD = await index();
  check(ixD.meta.discord && ixD.meta.discord.lastSync && ixD.meta.discord.lastSyncResult.filed === 3 && ixD.meta.discordAfter === u5.id, 'the index keeps the last sync and the cursor');
  let calls = claude.calls.length;
  const appCalls = fakeDiscord.appCalls;
  const s2 = await sync();
  check(s2.j.read === 0 && s2.j.filed === 0 && claude.calls.length === calls, 'the cursor keeps the next run from filing the same messages');
  check(fakeDiscord.appCalls === appCalls && fakeDiscord.commandPuts.length === 1, 'the next run doesn\'t ask Discord about the app again or re-register the commands');

  // The log, not the draft footer, keeps a message from being filed twice: removing its link from the
  // draft doesn't make it new.
  const elecNow = await bodyOf(elec.id);
  await op(lee, { op: 'doc_write', id: elec.id, text: elecNow.replace(/\n- \[Kai[^\n]*\n?/, '\n') });
  await op(sam, { op: 'meta', summary: 'x' });
  calls = claude.calls.length;
  const sLog = await sync();
  check(sLog.j.filed === 0 && claude.calls.length === calls, 'a message stays filed after its link is removed from the draft');

  // A person fixes a line in the draft, then the next item comes in: the fix stays and the item is added
  // under its heading.
  const mechNow = await bodyOf(mech.id);
  await op(lee, { op: 'doc_write', id: mech.id, text: mechNow.replace('The 4 mm holes fit.', 'The 4 mm holes fit, checked with calipers.') });
  const u2b = said('Bracket v2 mounted on the frame', { name: 'Ana' });
  plan.set(u2b.id, [['cad', 'Ana mounted bracket v2 on the frame.']]);
  const sFix = await sync();
  const mechFixed = await bodyOf(mech.id);
  check(sFix.j.filed === 1 && mechFixed.includes('checked with calipers') && /- Ana printed bracket v2[^\n]*\n- Ana mounted bracket v2 on the frame\./.test(mechFixed) && footerOf(mechFixed).includes(u2.id) && footerOf(mechFixed).includes(u2b.id), 'a new item goes after the last one under its heading, and a line someone fixed stays');
  check(claude.calls.at(-1).drafts.cad.includes('checked with calipers') && !claude.calls.at(-1).drafts.cad.includes('discord.com') && !claude.calls.at(-1).drafts.cad.includes('## From Discord'), 'Claude reads the draft\'s lines without links or the footer');
  // An item already in the draft isn't added twice.
  const u2c = said('Bracket v2 is on the frame now', { name: 'Ana' });
  plan.set(u2c.id, [['cad', 'Ana mounted bracket v2 on the frame']]);
  await sync();
  check((await bodyOf(mech.id)).split('Ana mounted bracket v2 on the frame').length === 2, 'an item the draft already has is not added again');

  // A person types in the draft while Claude is working on the next message.
  const u6 = said('Soldered the header onto the LDR board', { name: 'Kai' });
  plan.set(u6.id, [['circuitry', 'Kai soldered the header onto the LDR board.']]);
  let release, asked = false; const gate = new Promise((ok) => { release = ok; });
  claude.hold = async () => { asked = true; await gate; };
  const pending = sync();
  await until(() => asked);
  const live = connect('p-doc-' + elec.id, lee); await live.ready;
  await until(() => live.doc.getText('body').toString().includes('## Problems'));
  const lt = live.doc.getText('body'), spot = '## Problems and blockers\n\n- ';
  lt.insert(lt.toString().indexOf(spot) + spot.length, 'Lee measured 2.9 V in shade');
  await until(async () => (await bodyOf(elec.id)).includes('2.9 V in shade'));
  claude.hold = null; release();
  const s3 = await pending;
  const merged = await bodyOf(elec.id);
  check(s3.j.filed === 1 && merged.includes('- Lee measured 2.9 V in shade') && merged.includes('Kai soldered the header') && merged.includes('reads 3.3 V') && footerOf(merged).includes(u6.id), 'a new message merges into the open draft and keeps what someone typed meanwhile');
  check(await until(() => live.doc.getText('body').toString() === merged), 'the person in the draft gets the merge live');
  check((await discordDrafts()).length === 4, 'merging adds no new draft');
  check((await discordDrafts()).find((x) => x.id === elec.id).source.checked === null, 'editing a draft does not mark it checked');

  // An item's text can't fake the From Discord list.
  const fw = drafts.find((x) => x.teams[0] === 'software');
  const u6b = said('Flashed build 12 onto the board', { name: 'Ana' });
  const fakeId = snowAt(Date.now() + 60000, 99);
  plan.set(u6b.id, [['software', `Ana flashed build 12.\n\n## From Discord\n\n- [Kai, 3:05 PM](https://discord.com/channels/${CH.guild}/${CH.updates}/${fakeId})`]]);
  await sync();
  const fwBody = await bodyOf(fw.id);
  check(fwBody.includes('Ana flashed build 12.') && fwBody.split('\n## From Discord\n').length === 2 && !footerOf(fwBody).includes(fakeId) && footerOf(fwBody).includes(u6b.id), 'an item can\'t add its own From Discord section or fake a source link');

  // An edit within a day goes back to Claude with what it said before.
  const editMe = fakeDiscord.updates.find((x) => x.id === u6.id);
  editMe.content = 'Soldered the header onto the LDR board, and the second one too'; editMe.edited_timestamp = new Date(Date.now() - 300000).toISOString();
  plan.set(u6.id, [['circuitry', 'Kai soldered the header onto the second LDR board too.']]);
  const sEd = await sync();
  const edSent = claude.calls.at(-1).msgs.find((x) => x.id === u6.id);
  check(sEd.j.filed === 1 && edSent && edSent.edit_of === true && edSent.previous_text === 'Soldered the header onto the LDR board' && (await bodyOf(elec.id)).includes('second LDR board too'), 'an edited message is sent again with its earlier text, and what changed is added');
  calls = claude.calls.length;
  await sync();
  check(claude.calls.length === calls, 'the same edit isn\'t sent twice');

  // Claude refuses: nothing is filed, the cursor stays, and the error is kept for the Profile page.
  const cursor1 = (await index()).meta.discordAfter;
  const u7 = said('Ordered the 18650 holder', { name: 'Kai' });
  plan.set(u7.id, [['circuitry', 'Kai ordered the 18650 holder.']]);
  claude.reply = () => 'refusal';
  const s4 = await sync();
  ixD = await index();
  check(s4.status === 200 && /declined/.test(s4.j.error || '') && s4.j.filed === 0 && ixD.meta.discordAfter === cursor1 && /declined/.test(ixD.meta.discord.lastError || '') && ixD.meta.discord.lastErrorAt, 'a refusal files nothing, keeps the cursor, and records the error');
  claude.reply = sortReply;
  const s5 = await sync();
  check(s5.j.filed === 1 && (await bodyOf(elec.id)).includes('18650 holder'), 'the next run files what the refusal held back');

  // Claude refuses the same messages twice: the second time they go into the draft to sort as written.
  const u7b = said('Battery fuse blew again', { name: 'Kai' });
  plan.set(u7b.id, [['circuitry', 'Kai saw the battery fuse blow again.']]);
  claude.reply = () => 'refusal';
  const ref1 = await sync(), afterR1 = (await index()).meta.discordAfter;
  const ref2 = await sync();
  claude.reply = sortReply;
  const unsBody = await bodyOf(uns.id);
  check(/next sync tries again/.test(ref1.j.error || '') && ref1.j.error.includes(u7b.id) && afterR1 !== u7b.id, 'the first refusal keeps the cursor and links the first message');
  check(/declined to sort the same messages twice/.test(ref2.j.error || '') && ref2.j.filed === 1 && (await index()).meta.discordAfter === u7b.id && unsBody.includes('Kai (') && unsBody.includes('Battery fuse blew again') && footerOf(unsBody).includes(u7b.id), 'a second refusal files the messages as written into the draft to sort and moves on');

  // Without the Message Content intent every message comes back empty.
  fakeDiscord.emptyContent = true; fakeDiscord.intent = 0;
  const cursor2 = (await index()).meta.discordAfter;
  const e3 = [said('Flashed build 14', { name: 'Ana' }), said('Servo jitter is gone', { name: 'Ana' }), said('Panel tilt holds at 34 degrees', { name: 'Kai' })];
  e3.forEach((m) => plan.set(m.id, [['software', m.content]]));
  const s6 = await sync();
  check(/Message Content/.test(s6.j.error || '') && (await index()).meta.discordAfter === cursor2 && /Message Content/.test((await index()).meta.discord.lastError), 'empty messages from a missing intent are reported, not silently skipped');
  const reads0 = fakeDiscord.reads;
  const sNo = await sync();
  check(/Message Content/.test(sNo.j.error || '') && fakeDiscord.reads === reads0, 'while the intent is off, the sync asks again each run and stops before reading anything');
  fakeDiscord.intent = 1 << 19; fakeDiscord.emptyContent = false;
  check((await sync()).j.filed === 3, 'once the intent is on, the same messages are filed');
  check((await index()).meta.discord.lastError === null, 'a good sync clears the last error');
  // Discord doesn't say whether the intent is on, and one person's message comes back empty: the cursor
  // stays put rather than skip it.
  fakeDiscord.intent = null; fakeDiscord.emptyContent = true;
  const cursor2b = (await index()).meta.discordAfter;
  const lone = said('Tightened the pivot bolt', { name: 'Kai' });
  plan.set(lone.id, [['cad', 'Kai tightened the pivot bolt.']]);
  const s6b = await sync();
  check(/Message Content/.test(s6b.j.error || '') && (await index()).meta.discordAfter === cursor2b, 'one empty message is never skipped when Discord can\'t say the intent is on');
  fakeDiscord.emptyContent = false; fakeDiscord.intent = 1 << 19;
  check((await sync()).j.filed === 1 && (await bodyOf(mech.id)).includes('pivot bolt'), 'the lone message is filed once its text comes through');

  // ---------- Questions in threads, and first-timers.
  // An unclear update: what's clear is filed now, a thread opens on that message with one post that
  // pings only its author, and the message gets 💬 instead of ✅.
  posts.length = 0; reactions.length = 0; unreactions.length = 0;
  const q1 = said('Printed the new hub, it works', { name: 'Ana' });
  plan.set(q1.id, [['cad', 'Ana printed the new hub.']]);
  asks.set(q1.id, { text: 'What did you test the hub with, and what infill?', thread_name: 'New hub print' });
  const sq = await sync();
  const th1 = fakeDiscord.threads.get(q1.id);
  const qPost = posts.find((x) => x.channel === q1.id);
  check(sq.j.filed === 1 && sq.j.questions === 1 && th1 && th1.name === 'New hub print' && th1.auto === 1440 && (await bodyOf(mech.id)).includes('Ana printed the new hub.'), 'an unclear update is filed and gets a thread started from that message');
  check(qPost && qPost.content === `<@${UIDS.Ana}> What did you test the hub with, and what infill?` && JSON.stringify(qPost.allowed_mentions.users) === JSON.stringify([UIDS.Ana]) && !qPost.allowed_mentions.parse && !qPost.content.includes('Printed the new hub'), 'the question pings only that person and doesn\'t repeat their message');
  check(reactions.some((r) => r.id === q1.id && r.emoji === '💬') && !reactions.some((r) => r.id === q1.id && r.emoji === '✅'), 'the update gets 💬 instead of ✅');
  // No second question while one is open.
  const qb = said('Also the hub is heavier', { name: 'Ana' });
  plan.set(qb.id, [['cad', 'Ana says the hub is heavier.']]);
  asks.set(qb.id, { text: 'How much heavier?', thread_name: 'Heavier hub' });
  const sqb = await sync();
  check(sqb.j.questions === 0 && !fakeDiscord.threads.has(qb.id) && claude.calls.at(-1).people.find((x) => x.uid === UIDS.Ana).open_question === 'What did you test the hub with, and what infill?', 'no second question while one is open, and Claude sees the open one');
  // The answer in the thread is read next run (even after the thread archived), filed, and closed.
  th1.archived = true;
  const ans = said('40% infill, tested on the bench with the 6 V servo', { name: 'Ana', thread: q1.id });
  plan.set(ans.id, [['cad', 'Ana printed the hub at 40% infill and tested it on the bench with the 6 V servo.', 'results']]);
  posts.length = 0;
  const sAns = await sync();
  const ansSent = claude.calls.at(-1).msgs.find((x) => x.id === ans.id);
  check(ansSent && ansSent.answer_to && ansSent.answer_to.question === 'What did you test the hub with, and what infill?' && ansSent.answer_to.original_text === 'Printed the new hub, it works', 'the answer goes to Claude with the question and the update it was about');
  check(sAns.j.filed === 1 && (await bodyOf(mech.id)).includes('40% infill') && footerOf(await bodyOf(mech.id)).includes(`/${q1.id}/${ans.id}`), 'the answer is filed, linked to its place in the thread');
  check(unreactions.some((r) => r.id === q1.id && r.emoji === '💬') && reactions.some((r) => r.id === q1.id && r.emoji === '✅') && posts.some((x) => x.channel === q1.id && x.content === 'Added to the CAD notes.' && x.allowed_mentions.parse.length === 0) && !th1.archived, '💬 becomes ✅ and the thread (reopened) gets one closing line');
  check(!(await index()).meta.discordPeople[UIDS.Ana].openQuestion, 'the question is closed');
  {
    const day = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
    const evs = (await (await fetch(base + '/api/p/solar/metrics/events?date=' + day, { headers: H(sam) })).text()).split('\n').filter(Boolean).map((l) => JSON.parse(l));
    const of = (op) => evs.filter((e) => e.op === op);
    check(of('discord_update').length > 0 && of('discord_update').every((e) => e.via === 'discord' && e.meta && e.meta.items && Object.values(e.meta.items).every((n) => n > 0)), 'each filed Discord update is recorded once with its items by section');
    check(of('discord_question_asked').some((e) => e.teams.includes('cad')) && of('discord_question_answered').some((e) => e.ms >= 0 && e.teams.includes('cad')), 'questions asked and answered are recorded, with the time to answer');
    check(!evs.some((e) => /Printed the new hub|40% infill/.test(JSON.stringify(e))), 'no Discord message text lands in the metrics');
  }
  // The thread is still read after the answer, so a follow-up there is filed too.
  const fu = said('The hub weighs 42 g', { name: 'Ana', thread: q1.id });
  plan.set(fu.id, [['cad', 'The hub weighs 42 g.', 'results']]);
  await sync();
  check((await bodyOf(mech.id)).includes('The hub weighs 42 g.'), 'a follow-up in the thread after the answer is filed');
  // A thread that fails to read doesn't stop the run; one closed to the bot stops being watched.
  fakeDiscord.threadReadFail.set(q1.id, 500);
  const ot = said('Sanded the hub bore', { name: 'Ana' });
  plan.set(ot.id, [['cad', 'Ana sanded the hub bore.']]);
  const sTf = await sync();
  check(sTf.j.filed === 1 && /question thread couldn't be read/.test(sTf.j.error || '') && (await bodyOf(mech.id)).includes('sanded the hub bore'), 'a thread that fails to read is skipped and the rest is filed');
  fakeDiscord.threadReadFail.set(q1.id, 403);
  await sync();
  check(!((await index()).meta.discordPeople[UIDS.Ana].watch || []).some((x) => x.thread === q1.id), 'a thread closed to the bot stops being watched');
  fakeDiscord.threadReadFail.clear();
  // The thread is made but the question can't be posted in it: the question goes out as a reply, and the
  // thread is still watched.
  const pf = said('Checked the encoder', { name: 'Kai' });
  plan.set(pf.id, [['circuitry', 'Kai checked the encoder.']]);
  asks.set(pf.id, { text: 'Which encoder, and what did it read?', thread_name: 'Encoder check' });
  fakeDiscord.postFail.set(pf.id, 403); posts.length = 0;
  await sync();
  fakeDiscord.postFail.clear();
  const pfr = posts.find((x) => x.channel === CH.updates && x.message_reference && x.message_reference.message_id === pf.id);
  check(pfr && ((await index()).meta.discordPeople[UIDS.Kai].watch || []).some((x) => x.thread === pf.id), 'when the question can\'t be posted in its thread, it goes out as a reply and the thread is still watched');
  const pfa = said('The left one, it read 1024 counts per turn', { name: 'Kai', thread: pf.id, age: 0 });
  plan.set(pfa.id, [['circuitry', 'Kai read 1024 counts per turn on the left encoder.', 'results']]);
  await sleep(1600); await sync();
  check((await bodyOf(elec.id)).includes('1024 counts') && !(await index()).meta.discordPeople[UIDS.Kai].openQuestion, 'a message in that thread is filed and closes the question');

  // A first-timer: filed under their Discord name, then welcomed in a thread on that update; their answer
  // sets their name and team.
  posts.length = 0;
  const j1 = said('Cut the aluminum rail to 30 cm', { name: 'Jo' });
  plan.set(j1.id, [['unsorted', 'Jo cut the aluminum rail to 30 cm.']]);
  await sync();
  const wPost = posts.find((x) => x.channel === j1.id);
  check(claude.calls.at(-1).people.find((x) => x.uid === UIDS.Jo).new_person && fakeDiscord.threads.has(j1.id) && wPost && wPost.content.startsWith(`<@${UIDS.Jo}> Welcome! Which team are you on, and what name should notes use?`) && JSON.stringify(wPost.allowed_mentions.users) === JSON.stringify([UIDS.Jo]), 'a first-timer\'s update is filed and they are welcomed in a thread on it');
  const j2 = said('CAD, Jordan', { name: 'Jo', thread: j1.id });
  named.set(j2.id, { name: 'Jordan', teams: ['cad'] });
  await sync();
  let roster = (await index()).meta.discordPeople;
  check(roster[UIDS.Jo] && roster[UIDS.Jo].name === 'Jordan' && JSON.stringify(roster[UIDS.Jo].teams) === '["cad"]' && roster[UIDS.Jo].prompted && !roster[UIDS.Jo].openQuestion, 'the welcome answer sets their name and team');
  const j3 = said('Drilled the rail', { name: 'Jo' });
  plan.set(j3.id, [['cad', 'Jordan drilled the rail.']]);
  posts.length = 0;
  await sync();
  const joP = claude.calls.at(-1).people.find((x) => x.uid === UIDS.Jo);
  check(joP.author === 'Jordan' && JSON.stringify(joP.author_teams) === '["cad"]' && !joP.new_person && !posts.some((x) => /Welcome/.test(x.content)) && footerOf(await bodyOf(mech.id)).includes('[Jordan, '), 'after that their updates use the name, and nobody is welcomed twice');
  // Thread creation refused: the question goes out as a reply instead, and the status says why.
  fakeDiscord.threadFail = true; posts.length = 0;
  const mx1 = said('Motor is mounted', { name: 'Max' });
  plan.set(mx1.id, [['cad', 'Max mounted the motor.']]);
  const sMax = await sync();
  const rPost = posts.find((x) => x.channel === CH.updates && x.message_reference);
  check(rPost && rPost.message_reference.message_id === mx1.id && JSON.stringify(rPost.allowed_mentions.users) === JSON.stringify([UIDS.Max]) && /Create Public Threads/.test(sMax.j.error || ''), 'with no thread permission, the question goes out as a reply and the status says what to fix');
  fakeDiscord.threadFail = false;
  // The quiet window: a message from someone still typing waits, then is filed on a later run.
  const hot = said('Swapped the servo horn', { name: 'Kai', age: 0 });
  plan.set(hot.id, [['software', 'Kai swapped the servo horn.']]);
  const sHot = await sync();
  check(sHot.j.held === 1 && !(await bodyOf(fw.id)).includes('servo horn') && BigInt((await index()).meta.discordAfter) < BigInt(hot.id), 'a message from someone who just posted waits, and the cursor stops before it');
  await sleep(1600);
  const sCool = await sync();
  check(sCool.j.filed === 1 && (await bodyOf(fw.id)).includes('servo horn') && (await index()).meta.discordAfter === hot.id, 'once they have been quiet, it is filed');

  // Text from a message goes into a draft as plain text: an image or a link in it can't load or click.
  const x1 = said('Pic ![t](https://evil.example/t.png) and [docs](https://evil.example)', { name: 'Ana' });
  plan.set(x1.id, [['cad', 'Ana posted ![t](https://evil.example/t.png) and [docs](https://evil.example) <img src=x>.']]);
  await sync();
  const xb = await bodyOf(mech.id);
  check(xb.includes('\\!\\[t\\](https://evil.example/t.png)') && !/(?<!\\)!\[t\]/.test(xb) && !/(?<!\\)\[docs\]/.test(xb) && xb.includes('\\<img'), 'images, links, and HTML in an item are escaped');
  // A forwarded message: its text and attachment names go to Claude.
  const fwd = said('', { name: 'Kai', forward: { text: 'The motor driver gets hot at 2 A', files: ['scope.png'] } });
  plan.set(fwd.id, [['circuitry', 'The motor driver gets hot at 2 A.', 'problems']]);
  await sync();
  const fwdSent = claude.calls.at(-1).msgs.find((x) => x.id === fwd.id);
  check(fwdSent && fwdSent.text === 'The motor driver gets hot at 2 A' && fwdSent.files.includes('scope.png') && (await bodyOf(elec.id)).includes('gets hot at 2 A'), 'a forwarded message is read from its snapshot');
  // An edit that adds nothing stays filed, so a later edit is still seen; an edit never copies photos again.
  const filesBefore = ((await call(sam, '/api/p/solar/doc/' + mech.id)).j.files || []).length;
  const u2e = fakeDiscord.updates.find((x) => x.id === u2.id);
  u2e.content = 'Printed bracket v2, the 4 mm holes fit.'; u2e.edited_timestamp = new Date(Date.now() - 400000).toISOString();
  const keepPlan = plan.get(u2.id); plan.delete(u2.id);
  await sync();
  check((await index()) && ((await call(sam, '/api/p/solar/doc/' + mech.id)).j.files || []).length === filesBefore, 'an edit does not copy the photos again');
  u2e.content = 'Printed bracket v2 in PETG, the 4 mm holes fit'; u2e.edited_timestamp = new Date(Date.now() - 390000).toISOString();
  plan.set(u2.id, [['cad', 'Ana printed bracket v2 in PETG.']]);
  await sync();
  check((await bodyOf(mech.id)).includes('bracket v2 in PETG'), 'an edit that added nothing stays filed, so the next edit is still read');
  plan.set(u2.id, keepPlan);
  // A photo link that redirects is not followed.
  const mv = said('Wiring pic', { name: 'Kai', files: ['moved.jpg'] });
  plan.set(mv.id, [['circuitry', 'Kai posted a wiring photo.']]);
  await sync();
  check(!((await call(sam, '/api/p/solar/doc/' + elec.id)).j.files || []).some((f) => f.name === 'moved.jpg'), 'a photo link that redirects is not copied');

  // Too much for one answer: the batch is split until each part fits, and a message that can't fit
  // alone goes into the draft to sort as written.
  const pb = [said('Poison 1', { name: 'Kai' }), said('Poison 2', { name: 'Ana' }), said('Poison 3', { name: 'Kai' }), said('Poison 4 is long', { name: 'Ana' }), said('Poison 5', { name: 'Kai' })];
  pb.forEach((m, i) => plan.set(m.id, [['software', `Item poison ${i + 1}.`]]));
  claude.maxMsgs = 2; claude.tooLong.add(pb[3].id);
  const sp = await sync();
  claude.maxMsgs = Infinity; claude.tooLong.clear();
  const fwNow = await bodyOf(fw.id), toSort = (await discordDrafts()).filter((x) => !x.teams.length && !x.archived && !x.source.checked);
  const sortBody = toSort.length ? await bodyOf(toSort[0].id) : '';
  check(sp.j.filed === 5 && [1, 2, 3, 5].every((i) => fwNow.includes(`Item poison ${i}.`)) && sortBody.includes('Poison 4 is long') && /too long/.test(sp.j.error || '') && (await index()).meta.discordAfter === pb[4].id, `a batch too big for Claude is split, and one message too big alone is filed as written (${JSON.stringify(sp.j)})`);
  // Thirty messages go in two chunks; when the second fails, the first stays filed and the cursor stops
  // at the second's first message.
  const cf = []; const tcf = Date.now();
  for (let i = 0; i < 30; i++) cf.push(said(`Chunk ${i}`, { name: i % 2 ? 'Kai' : 'Ana', at: tcf + i }));
  cf.forEach((m, i) => plan.set(m.id, [['software', `Chunk item ${i}.`]]));
  claude.failOn.add(cf[1].id);
  const sc1 = await sync();
  claude.failOn.clear();
  check(sc1.j.filed === 15 && /answered 500/.test(sc1.j.error || '') && (await index()).meta.discordAfter === cf[0].id, `when one chunk fails, the chunks before it stay filed and the cursor stops before it (${JSON.stringify(sc1.j)})`);
  const before2 = claude.calls.length;
  const sc2 = await sync();
  check(sc2.j.filed === 15 && (await index()).meta.discordAfter === cf[29].id && claude.calls.slice(before2).every((x) => x.msgs.every((m) => m.uid === UIDS.Kai)), 'the next run files only the chunk that failed');

  // ---------- Linking by name: a new Discord author whose server nickname is one portal person's first
  // name gets linked, told once in a thread on their update, and "not me" there undoes it.
  const RILEY = 'riley@example.test', UID_R = '800000000000000006', riley = auth.mintSession(RILEY, 'Riley');
  await call(sam, '/api/members/solar', { email: RILEY, name: 'Riley Park' });
  await op(riley, { op: 'profile', name: 'Riley Park', teams: ['cad'] });
  oauth.members.set(UID_R, 'Riley ☀');
  const rUser = { id: UID_R, username: 'rp_2001', global_name: null };
  const rm1 = said('Sanded the hub and test fit the bearing', { name: 'Riley', user: rUser });
  plan.set(rm1.id, [['cad', 'Riley Park sanded the hub and test fit the bearing.']]);
  posts.length = 0; reactions.length = 0;
  const memberCalls0 = oauth.memberCalls;
  await sync();
  roster = (await index()).meta.discordPeople;
  const notice = `<@${UID_R}> I matched you to Riley Park in the portal, so your updates use that name and your teams. Reply "not me" if that's wrong.`;
  const rCall = claude.calls.at(-1).people.find((x) => x.uid === UID_R);
  check(roster[UID_R] && roster[UID_R].key === keyOf(RILEY) && roster[UID_R].linkedBy === 'name' && roster[UID_R].linkedAt && oauth.memberCalls > memberCalls0, 'a new author whose server nickname is one person\'s first name is linked by name');
  check(rCall && rCall.author === 'Riley Park' && JSON.stringify(rCall.author_teams) === '["cad"]' && !rCall.new_person, 'their update uses the portal name and teams, and they are not treated as new');
  check(fakeDiscord.threads.has(rm1.id) && posts.filter((x) => x.channel === rm1.id).length === 1 && posts.some((x) => x.channel === rm1.id && x.content === notice && JSON.stringify(x.allowed_mentions.users) === JSON.stringify([UID_R])) && !posts.some((x) => /Welcome/.test(x.content)), 'they are told once, in a thread on their update, pinging only them, with no welcome');
  check(reactions.some((r) => r.id === rm1.id && r.emoji === '✅') && !reactions.some((r) => r.id === rm1.id && r.emoji === '💬') && !roster[UID_R].openQuestion && !roster[UID_R].tellMatch, 'the notice is not a question: the update gets ✅, and no question is open');
  const nm = said("not me, I'm Rory", { name: 'Riley', user: rUser, thread: rm1.id });
  posts.length = 0; reactions.length = 0;
  const callsNm = claude.calls.length;
  await sync();
  roster = (await index()).meta.discordPeople;
  check(roster[UID_R].key === null && roster[UID_R].linkedBy === null && JSON.stringify(roster[UID_R].notMe) === JSON.stringify([keyOf(RILEY)]), '"not me" in the thread unlinks them and remembers not to match that person again');
  check(roster[UID_R].openQuestion && roster[UID_R].openQuestion.welcome && roster[UID_R].openQuestion.thread === rm1.id && posts.some((x) => x.channel === rm1.id && x.content === `<@${UID_R}> Welcome! Which team are you on, and what name should notes use? For example: CAD, Kai`) && reactions.some((r) => r.id === rm1.id && r.emoji === '💬'), 'and the bot asks the welcome question in the same thread');
  check(!claude.calls.slice(callsNm).some((c) => c.msgs.some((m) => m.id === nm.id)), '"not me" is never sent to Claude');
  const nmAns = said('Rory, CAD', { name: 'Riley', user: rUser, thread: rm1.id });
  named.set(nmAns.id, { name: 'Rory', teams: ['cad'] });
  await sync();
  const rm2 = said('Glued the hub', { name: 'Riley', user: rUser });
  plan.set(rm2.id, [['cad', 'Rory glued the hub.']]);
  posts.length = 0;
  await sync();
  roster = (await index()).meta.discordPeople;
  check(roster[UID_R].name === 'Rory' && roster[UID_R].key === null && !posts.some((x) => /I matched you/.test(x.content)), 'their answer sets the name, and they are not matched to Riley Park again');
  check(DC.rosterRows(await index(), meC.j.project).find((r) => r.uid === UID_R).how === null, 'the Profile roster shows no link for them');

  // ---------- Slash commands: Discord signs each one.
  const interact = async (body, { good = true, ts = Math.floor(Date.now() / 1000) } = {}) => {
    const raw = JSON.stringify(body), sig = good ? edSign(null, Buffer.from(ts + raw), ED.privateKey).toString('hex') : '00'.repeat(64);
    const r = await fetch(base + '/discord/interactions', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Signature-Ed25519': sig, 'X-Signature-Timestamp': String(ts) }, body: raw });
    return { status: r.status, j: await r.json().catch(() => null) };
  };
  const cmd = (name, options = [], uid = UIDS.Lee) => ({ type: 2, guild_id: CH.guild, member: { user: { id: uid, username: 'lee', global_name: 'Lee' } }, data: { name, options } });
  check((await interact({ type: 1 }, { good: false })).status === 401 && (await interact({ type: 1 }, { ts: Math.floor(Date.now() / 1000) - 600 })).status === 401, 'a bad signature or an old timestamp gets 401');
  const ping = await interact({ type: 1 });
  check(ping.status === 200 && ping.j.type === 1, 'a PING gets a PONG');
  const jn = await interact(cmd('join', [{ name: 'name', value: 'Lee Wong' }, { name: 'team', value: 'cad' }, { name: 'team2', value: 'nope' }, { name: 'team3', value: 'software' }]));
  roster = (await index()).meta.discordPeople;
  check(jn.j.type === 4 && jn.j.data.flags === 64 && /^Saved: Lee Wong, CAD and Software\./.test(jn.j.data.content) && roster[UIDS.Lee].name === 'Lee Wong' && JSON.stringify(roster[UIDS.Lee].teams) === '["cad","software"]', '/join saves the name and team (and drops a team that isn\'t one), visible only to that person');
  check(/I matched you to Lee in the portal, so your updates use that name and your teams\./.test(jn.j.data.content) && roster[UIDS.Lee].key === keyOf(LEE) && roster[UIDS.Lee].linkedBy === 'name', '/join matches the display name to the one portal person called Lee and says so');
  const code = (await call(lee, '/api/p/solar')).j.me.discordCode;
  check(/^[0-9A-Z]{8}$/.test(code) && !/[ILOU]/.test(code) && !(await call(tok, '/api/p/solar')).j.me.discordCode, 'a person gets a daily 8 character link code, an agent doesn\'t');
  const badCode = code.split('').reverse().join('') === code ? 'ZZZZZZZZ' : code.split('').reverse().join('');
  check(/didn't match/.test((await interact(cmd('link', [{ name: 'code', value: badCode }]))).j.data.content), 'a wrong code doesn\'t link');
  const lk = await interact(cmd('link', [{ name: 'code', value: code.toLowerCase().replace(/0/g, 'o') }]));
  roster = (await index()).meta.discordPeople;
  check(/^Linked to Lee\.$/.test(lk.j.data.content) && roster[UIDS.Lee].key === keyOf(LEE) && roster[UIDS.Lee].linkedBy === 'code', '/link with the code from the Profile page links the account');
  const meR = await interact(cmd('me'));
  check(/Notes use Lee, /.test(meR.j.data.content) && /linked to the portal/.test(meR.j.data.content), '/me says the portal name wins once linked');
  for (let i = 0; i < 5; i++) await interact(cmd('link', [{ name: 'code', value: badCode }], UIDS.Max));
  check(/Too many wrong codes/.test((await interact(cmd('link', [{ name: 'code', value: code }], UIDS.Max))).j.data.content), 'five wrong codes in an hour stop more tries, even with the right code');
  for (let u = 0; u < 5; u++) for (let i = 0; i < 5; i++) { await interact(cmd('link', [{ name: 'code', value: badCode }], '81000000000000000' + u)); await sleep(120); }
  check(/Too many wrong codes/.test((await interact(cmd('link', [{ name: 'code', value: code }], '810000000000000009'))).j.data.content), '30 wrong codes in an hour across accounts stop every try');
  check(DC.rosterRows(await index(), meC.j.project).some((r) => r.uid === UIDS.Lee && r.key === keyOf(LEE) && r.name === 'Lee'), 'the Profile page lists who is linked');
  check(DC.syncSays({ read: 4, filed: 2, teams: ['a'], reasons: { offtopic: 1 }, held: 1, questions: 1 }) === '4 new messages, 2 filed into 1 draft, 1 off topic, 1 waiting until the sender is quiet for 5 minutes, 1 question asked in Discord', 'the Profile page says how the last sync went');

  // Checking a draft.
  check((await op(tok, { op: 'doc_check', id: elec.id })).status === 400, 'an agent cannot mark a draft checked');
  check((await op(kai, { op: 'doc_check', id: did })).status === 400, 'only Discord drafts get checked');
  const chk = await op(kai, { op: 'doc_check', id: elec.id });
  check(chk.status === 200 && chk.j.result.checked.name === 'Kai' && (await discordDrafts()).find((x) => x.id === elec.id).source.checked.name === 'Kai', 'a person marks the draft checked');
  const u8 = said('Idle draw is 120 mA', { name: 'Kai' });
  plan.set(u8.id, [['circuitry', 'Kai measured 120 mA at idle.']]);
  await sync();
  const elecDrafts = (await discordDrafts()).filter((x) => x.teams[0] === 'circuitry');
  check(elecDrafts.length === 2 && elecDrafts.some((x) => /, part 2$/.test(x.title) && x.source.checked === null), 'after a draft is checked, the next updates start part 2');
  check(!(await bodyOf(elec.id)).includes('120 mA'), 'a checked draft is left alone');

  // Someone marks the draft checked while Claude is working: the new item starts the next part.
  const part2 = elecDrafts.find((x) => /, part 2$/.test(x.title));
  const u9 = said('Swapped the LDR for a photodiode', { name: 'Kai' });
  plan.set(u9.id, [['circuitry', 'Kai swapped the LDR for a photodiode.']]);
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

  // A restart keeps the cursor, the log, and the drafts.
  const cursor3 = (await index()).meta.discordAfter, count3 = (await discordDrafts()).length;
  live.close(); await sleep(1500);
  // From here the relay has no DISCORD_PUBLIC_KEY: slash commands are checked with the key the sync saved.
  await stop(); await start({ DISCORD_PUBLIC_KEY: '' });
  const apps0 = fakeDiscord.appCalls, pong = await interact({ type: 1 });
  check(pong.status === 200 && pong.j.type === 1 && fakeDiscord.appCalls === apps0 && (await index()).meta.discordVerifyKey === PUBLIC_HEX, 'slash commands use the key the sync saved, without asking Discord');
  check((await interact({ type: 1 }, { good: false })).status === 401, 'a forged command is still turned down');
  check((await index()).meta.discordAfter === cursor3 && (await discordDrafts()).length === count3, 'the cursor and the drafts survive a restart');
  calls = claude.calls.length;
  check((await sync()).j.read === 0 && claude.calls.length === calls, 'after a restart nothing is filed twice');

  // Over 300 new messages: one run reads 300 and the next reads the rest.
  const many = []; const t350 = Date.now();
  for (let i = 0; i < 350; i++) many.push(said(`chatter ${i}`, { name: 'Lee', at: t350 + i }));
  const big1 = await sync(), afterBig = (await index()).meta.discordAfter;
  const big2 = await sync();
  check(big1.j.read === 300 && afterBig === many[299].id && big2.j.read === 50 && (await index()).meta.discordAfter === many[349].id, `over 300 messages are read across two runs (${big1.j.read}, ${big2.j.read})`);
  check(claude.calls.length - calls >= 14, 'a big run is sent to Claude in chunks');
  // A full month of log says so on the Profile page.
  await stop(); await start({ DISCORD_PUBLIC_KEY: '', DISCORD_LOG_BYTES: '1000' });
  const lf = said('Checked the log', { name: 'Kai' });
  plan.set(lf.id, [['software', 'Kai checked the log.']]);
  check(/message log for this month is full/.test((await sync()).j.error || ''), 'a full message log is reported');
  await stop(); await start({ DISCORD_PUBLIC_KEY: '' });

  // ---------- Discord alerts: each team's channel and the shared one.
  posts.length = 0;
  const chanOf = (re) => posts.filter((x) => re.test(x.content)).map((x) => x.channel).sort();
  const q2 = await op(lee, { op: 'request_create', from: 'software', to: 'circuitry', title: 'Battery holder size', text: 'For the 18650 pack.' });
  check(await until(() => JSON.stringify(chanOf(/Battery holder size/)) === JSON.stringify([CH.all, CH.teams.circuitry, CH.teams.software].sort())), 'a request goes to both teams\' channels and the shared one, once each');
  posts.length = 0;
  await op(kai, { op: 'request_create', to: 'cad', title: 'Hinge pin length', text: '@software please check the servo clearance too.' });
  check(await until(() => posts.some((x) => x.channel === CH.teams.software && /Hinge pin length/.test(x.content))), 'a team @mentioned in a new request hears about it in its channel');
  posts.length = 0;
  await op(kai, { op: 'request_claim', id: q2.j.result.id });
  await op(kai, { op: 'request_resolve', id: q2.j.result.id, note: '18650 holder, 77 mm long' });
  check(await until(() => posts.some((x) => x.channel === CH.teams.circuitry && /took the request/.test(x.content) && /resolved the request/.test(x.content) && /77 mm/.test(x.content))), 'lines for one channel within a few seconds go out as one post');
  check(posts.length > 0 && posts.every((x) => x.allowed_mentions && x.allowed_mentions.parse.length === 0 && x.flags === 4), 'every bot post turns off pings and link previews');
  posts.length = 0;
  await op(kai, { op: 'message', channel: 'circuitry', text: 'Soldered the LDR header' });
  check(await until(() => posts.some((x) => x.channel === CH.teams.circuitry && /Soldered the LDR header/.test(x.content))), 'a team chat message goes to that team\'s channel');
  await sleep(500);
  check(!posts.some((x) => x.channel === CH.all && /Soldered the LDR header/.test(x.content)), 'a team chat message stays out of the shared channel');
  posts.length = 0;
  await op(kai, { op: 'message', channel: 'all', text: 'Can @software flash the new build?' });
  check(await until(() => posts.some((x) => x.channel === CH.teams.software && /mentioned Software/.test(x.content))), 'an @team mention reaches that team\'s channel');
  posts.length = 0;
  await op(sam, { op: 'team_status', team: 'cad', now: 'Writing the test plan' });
  check(await until(() => posts.some((x) => x.channel === CH.all && /CAD status\. Working on: Writing the test plan/.test(x.content))), 'a team with no channel of its own gets its lines in the shared channel');
  const tr = await op(kai, { op: 'doc_create', kind: 'test', title: 'Servo sweep test', teams: ['software'] });
  check(await until(() => posts.some((x) => x.channel === CH.teams.software && /added a test record for Software: \*\*Servo sweep test/.test(x.content))), 'a new note with a team goes to that team');
  await op(kai, { op: 'doc_update', id: tr.j.result.id, status: 'fail' });
  check(await until(() => posts.some((x) => x.channel === CH.teams.software && /marked the test \*\*Servo sweep test\*\* as failed/.test(x.content))), 'a test result goes to the team');
  posts.length = 0; fakeDiscord.fail429 = 1;
  await op(kai, { op: 'message', channel: 'cad', text: 'Bracket v3 is printing' });
  check(await until(() => posts.some((x) => /Bracket v3/.test(x.content)), 6000) && fakeDiscord.fail429 === 0, 'a 429 is waited out and the post goes through');
  posts.length = 0;
  for (let i = 0; i < 8; i++) await op(kai, { op: 'message', channel: 'software', text: `Log ${i}: ` + 'x'.repeat(400) });
  check(await until(() => posts.filter((x) => x.channel === CH.teams.software).map((x) => x.content).join('\n').includes('Log 7')) && posts.filter((x) => x.channel === CH.teams.software).length >= 2 && posts.every((x) => x.content.length <= 2000), 'a burst over 2000 characters is split into posts under the cap');

  // A 403 is never retried, and the error names the channel in words.
  await sleep(500); fakeDiscord.postTries.length = 0; fakeDiscord.fail403 = 1;
  await op(kai, { op: 'message', channel: 'software', text: 'Flash log attached' });
  check(await until(async () => /can't post in the Software channel/.test((await index()).meta.discord.lastError || '')), 'a 403 is recorded with the channel\'s name');
  await sleep(800);
  check(fakeDiscord.postTries.filter((c) => c === CH.teams.software).length === 1 && !/\d{17}/.test((await index()).meta.discord.lastError), 'a 403 is not retried, and the error shows no ids');
  // A 401 stops every bot call for 30 minutes.
  fakeDiscord.auth401 = true;
  const s401 = await sync(), calls401 = fakeDiscord.calls;
  const s401b = await sync();
  check(/turned down the bot token/.test(s401.j.error || '') && /turned down the bot token/.test(s401b.j.error || '') && fakeDiscord.calls === calls401, 'after a 401 the bot stops calling Discord');
  fakeDiscord.auth401 = false;

  // ---------- Without the bot token, alerts go to the old webhook.
  // ---------- Connect Discord (lib/discordoauth.mjs): Discord's OAuth2 code flow, identify only.
  fakeDiscord.auth401 = false;
  await stop(); await start({ DISCORD_PUBLIC_KEY: '' });
  const noSecret = (await call(riley, '/api/p/solar')).j.project;
  check(noSecret.discordSetup.connect === false && !DC.connectOn(DC.setupOf(noSecret)) && (await call(riley, '/api/p/solar/discord/connect', {})).status === 503, 'without the client secret there is no Connect Discord button, and the route says it is not set up');
  await stop(); await start({ DISCORD_PUBLIC_KEY: '', DISCORD_OAUTH_SECRET_SOLAR: OAUTH_SECRET });
  const withSecret = (await call(riley, '/api/p/solar')).j.project;
  check(withSecret.discordSetup.connect === true && DC.connectOn(DC.setupOf(withSecret)) && !JSON.stringify(withSecret).includes(OAUTH_SECRET), 'with the client secret the button shows, and the secret never leaves the relay');
  check((await call(tok, '/api/p/solar/discord/connect', {})).status === 403, 'an agent cannot start Connect Discord');
  const startConnect = async (s0 = riley) => { const r = await call(s0, '/api/p/solar/discord/connect', {}); return { r, u: r.j && r.j.url ? new URL(r.j.url) : null }; };
  const { r: cr, u: au } = await startConnect();
  const qs = au ? Object.fromEntries(au.searchParams) : {};
  check(cr.status === 200 && au.origin + au.pathname === 'https://discord.com/oauth2/authorize' && qs.response_type === 'code' && qs.client_id === '700000000000000001' && qs.scope === 'identify' && qs.redirect_uri === base + '/discord/oauth' && /^[\w-]+\.[\w-]+$/.test(qs.state), 'a person gets Discord\'s authorize URL: code flow, the application id as client id, identify only, and a signed state');
  const back = async (params) => { const r = await fetch(`${base}/discord/oauth?${new URLSearchParams(params)}`, { redirect: 'manual' }); return { status: r.status, h: r.headers, text: (await r.text()).replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&') }; };
  const [pl, sg] = qs.state.split('.');
  const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(pl, 'base64url')), k: keyOf(KAI) })).toString('base64url') + '.' + sg;
  const badState = await back({ code: 'good-' + UID_R, state: forged });
  check(badState.status === 400 && /link from Discord is broken/.test(badState.text) && /default-src .none./.test(badState.h.get('content-security-policy')) && badState.h.get("cache-control") === "no-store" && badState.text.includes(P.project('solar').site + '#/me'), 'a state changed by hand is refused, on a no-store page with a strict policy and a link back');
  const denied = await back({ error: 'access_denied', state: qs.state });
  check(denied.status === 400 && /didn't let the portal see your Discord name, so nothing changed/.test(denied.text), 'pressing Cancel on Discord changes nothing');
  const again = await back({ code: 'good-' + UID_R, state: qs.state });
  check(again.status === 400 && /already used/.test(again.text), 'each state works once');
  const expired = await back({ code: 'good-' + UID_R, state: OA.makeState(P.project('solar'), keyOf(RILEY), base + '/discord/oauth', Date.now() - 11 * 60000) });
  check(expired.status === 400 && /more than 10 minutes old/.test(expired.text), 'a state over 10 minutes old is refused');
  const badCodeR = await back({ code: 'nope', state: (await startConnect()).u.searchParams.get('state') });
  check(badCodeR.status === 400 && /didn't accept the sign-in/.test(badCodeR.text), 'a code Discord turns down shows a plain error');
  // Riley's Discord account said "not me" to a name match; connecting it on purpose links it anyway.
  oauth.users.set(UID_R, 'Riley P');
  oauth.tokenCalls.length = 0;
  const okState = (await startConnect()).u.searchParams.get('state');
  const ok = await back({ code: 'good-' + UID_R, state: okState });
  const tc = oauth.tokenCalls[0] || {};
  check(ok.status === 200 && ok.text.includes('Discord connected. Going back to the portal.') && ok.text.includes(`location.replace("${P.project('solar').site}#/me")`) && /script-src 'sha256-/.test(ok.h.get('content-security-policy')) && ok.h.get('referrer-policy') === 'no-referrer', 'Discord connected: the page says so and replaces itself with Profile, under a policy that allows only its own script');
  check(tc.type === 'application/x-www-form-urlencoded' && tc.auth === 'Basic ' + Buffer.from(`700000000000000001:${OAUTH_SECRET}`).toString('base64') && tc.form.grant_type === 'authorization_code' && tc.form.code === 'good-' + UID_R && tc.form.redirect_uri === base + '/discord/oauth', 'the code is traded form-encoded, with the client id and secret, and the same redirect URI');
  roster = (await index()).meta.discordPeople;
  check(roster[UID_R].key === keyOf(RILEY) && roster[UID_R].linkedBy === 'button' && roster[UID_R].discordName === 'Riley P' && !(roster[UID_R].notMe || []).includes(keyOf(RILEY)), 'the account is linked by the person, and its "not me" for Riley is cleared');
  check(await until(() => oauth.revoked.includes('tok-' + UID_R)) && !JSON.stringify(await index()).includes('tok-' + UID_R), 'the access token is revoked after the one call and never stored');
  check((await back({ code: 'good-' + UID_R, state: okState })).status === 400, 'the same link can\'t be used twice');
  // Linking another account for the same person moves the link.
  const UID_R2 = '800000000000000007';
  await back({ code: 'good-' + UID_R2, state: (await startConnect()).u.searchParams.get('state') });
  roster = (await index()).meta.discordPeople;
  check(roster[UID_R2].key === keyOf(RILEY) && roster[UID_R].key === null, 'connecting a second Discord account moves the link');
  check(DC.myDiscord(await index(), keyOf(RILEY)).discordName === 'user07' && DC.rosterRows(await index(), withSecret).find((r) => r.uid === UID_R2).how === 'button' && DC.HOW.button === 'linked by the person', 'Profile shows who you are connected as, and the admin roster says the person linked it');
  check((await op(tok, { op: 'discord_unlink' })).status === 400, 'an agent cannot disconnect anyone');
  const dis = await op(riley, { op: 'discord_unlink' });
  roster = (await index()).meta.discordPeople;
  check(dis.status === 200 && roster[UID_R2].key === null && (roster[UID_R2].notMe || []).includes(keyOf(RILEY)) && (await op(riley, { op: 'discord_unlink' })).status === 400, 'Disconnect unlinks it and keeps it from being matched by name again');
  // An admin confirms or undoes a name match.
  const UID_N = '800000000000000008';
  oauth.members.set(UID_N, 'Riley');
  const rn = said('Measured the hub bore', { name: 'Riley', user: { id: UID_N, username: 'rileyp', global_name: null } });
  plan.set(rn.id, [['cad', 'Riley Park measured the hub bore.']]);
  await sync();
  roster = (await index()).meta.discordPeople;
  check(roster[UID_N] && roster[UID_N].linkedBy === 'name' && DC.rosterRows(await index(), withSecret).find((r) => r.uid === UID_N).how === 'name', 'the admin roster shows a name match as matched by name');
  check((await op(sam, { op: 'discord_person', uid: UID_N, confirm: true })).status === 200 && (await index()).meta.discordPeople[UID_N].linkedBy === 'admin', 'Confirm marks it as linked by an admin');
  await op(sam, { op: 'discord_person', uid: UID_N, key: keyOf(RILEY) });
  roster = (await index()).meta.discordPeople;
  const undoN = await op(sam, { op: 'discord_person', uid: UID_N, key: null });
  check(undoN.status === 200 && (await index()).meta.discordPeople[UID_N].key === null, 'Undo unlinks it');
  {
    const day = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
    const evs = (await (await fetch(base + '/api/p/solar/metrics/events?date=' + day, { headers: H(sam) })).text()).split('\n').filter(Boolean).map((l) => JSON.parse(l));
    const hows = new Set(evs.filter((e) => e.op === 'discord_linked').map((e) => e.meta && e.meta.how));
    check(['name', 'button', 'code', 'admin'].every((h) => hows.has(h)) && evs.filter((e) => e.op === 'discord_linked').every((e) => e.key), `discord_linked is recorded with how each link was made (${[...hows].join(', ')})`);
  }
  await stop(); await start({ DISCORD_BOT_SOLAR: '' });
  hookPosts.length = 0;
  await op(lee, { op: 'request_create', to: 'software', title: 'Pin map for the servo' });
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
