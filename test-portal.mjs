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
const { keyOf } = await import('./lib/portaldoc.mjs');
const ADMIN = 'sam@example.test', LEE = 'lee@example.test', KAI = 'kai@example.test', GDG_ONLY = 'gdg@example.test', OUTSIDER = 'nobody@example.test';
const ORIGIN = 'https://sam-t-g.github.io';
const DIR = mkdtempSync(join(tmpdir(), 'relay-portal-'));

// Stand-ins: a Discord webhook that records posts, and a GitHub API that answers with ETags.
const posts = [];
const discord = createServer((req, res) => { let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => { posts.push(JSON.parse(b)); res.writeHead(204); res.end(); }); });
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
const discordPort = await listen(discord), githubPort = await listen(github);

let base, child = null;
async function start() {
  const port = 20000 + Math.floor(Math.random() * 20000);
  child = spawn(process.execPath, [new URL('./server.mjs', import.meta.url).pathname], {
    env: { ...process.env, PORT: String(port), REVIEW_STORE: 'file', STORE_DIR: DIR, SESSION_SECRET: SECRET, ADMINS: ADMIN, PORTAL_DOC_MAX_BYTES: '20000', DISCORD_WEBHOOK_SOLAR: `http://127.0.0.1:${discordPort}/hook`, GITHUB_API: `http://127.0.0.1:${githubPort}` },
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
} catch (e) {
  console.error(e); fails.push('crashed: ' + e.message);
} finally {
  await stop(); discord.close(); github.close();
}
if (fails.length) { console.error(`\n${fails.length} portal check(s) failed`); process.exit(1); }
console.log('\nall portal checks passed');
process.exit(0);
