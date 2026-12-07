// node test-v2.mjs [base-url]: review v2 end to end. With no URL it starts server.mjs locally (file
// store in a temp folder, so a restart can be tested). With a URL it checks a deployed relay, using
// REVIEW_V2_TOKEN (an agent token for an admin) for the parts it can reach without minting sessions.
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import WebSocket from 'ws';
import * as Y from 'yjs';
import * as syncProtocol from 'y-protocols/sync';
import * as awarenessProtocol from 'y-protocols/awareness';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const live = !!process.argv[2];
const SECRET = live ? process.env.SESSION_SECRET : 'test-secret-' + Math.random().toString(36).slice(2);
if (live && !SECRET) { console.error('test-v2 live needs SESSION_SECRET (deploy.sh passes it)'); process.exit(2); }
const ADMIN = live ? process.env.ADMIN_EMAIL : 'admin@example.test', MEMBER = 'lee@example.test', OUTSIDER = 'nobody@example.test';
const LIVE_TOKEN = process.env.STORE_ACCESS_TOKEN; delete process.env.STORE_ACCESS_TOKEN;   // only for the cleanup below
const DIR = mkdtempSync(join(tmpdir(), 'relay-v2-'));
process.env.SESSION_SECRET = SECRET; process.env.REVIEW_STORE = 'memory';
const auth = await import('./lib/auth.mjs');
const ORIGIN = 'https://sam-t-g.github.io';

let base = process.argv[2], child = null;
async function start() {
  const port = 20000 + Math.floor(Math.random() * 20000);
  child = spawn(process.execPath, [new URL('./server.mjs', import.meta.url).pathname], {
    env: { ...process.env, PORT: String(port), REVIEW_STORE: 'file', STORE_DIR: DIR, SESSION_SECRET: SECRET, ADMINS: ADMIN }, stdio: ['ignore', 'ignore', 'inherit'],
  });
  base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 60; i++) { try { if ((await fetch(base + '/health')).ok) return; } catch { await sleep(100); } }
  throw new Error('server did not start');
}
async function stop() { if (!child) return; const c = child; child = null; c.kill('SIGTERM'); await new Promise((r) => c.on('exit', r)); }
if (!live) await start();
const fails = [], testDecks = new Set();
const check = (ok, m) => { console.log((ok ? '  ok   ' : '  FAIL ') + m); if (!ok) fails.push(m); };
const until = async (f, ms = 3000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await f()) return true; await sleep(25); } return false; };
const H = (tok) => ({ Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json', Origin: ORIGIN });
const call = async (tok, path, b) => { const r = await fetch(base + path, b ? { method: 'POST', headers: H(tok), body: JSON.stringify(b) } : { headers: H(tok) }); return { status: r.status, j: await r.json().catch(() => null) }; };

// A minimal Yjs client: the same wire protocol the browser client speaks.
function connect(club, deck, tok, origin = ORIGIN) {
  const doc = new Y.Doc(), aw = new awarenessProtocol.Awareness(doc), c = { doc, aw, who: {}, open: false, status: null };
  const ws = new WebSocket(`${base.replace(/^http/, 'ws')}/yjs/${club}/${deck}?token=${encodeURIComponent(tok)}`, { headers: { Origin: origin } });
  c.ws = ws; ws.binaryType = 'arraybuffer';
  c.ready = new Promise((ok) => { ws.on('open', () => { c.open = true; ok(true); }); ws.on('unexpected-response', (q, r) => { c.status = r.statusCode; ok(false); }); ws.on('error', () => ok(false)); });
  ws.on('open', () => {
    const e = encoding.createEncoder(); encoding.writeVarUint(e, 0); syncProtocol.writeSyncStep1(e, doc); ws.send(encoding.toUint8Array(e));
  });
  ws.on('message', (data) => {
    const d = decoding.createDecoder(new Uint8Array(data)), t = decoding.readVarUint(d);
    if (t === 0) { const e = encoding.createEncoder(); encoding.writeVarUint(e, 0); syncProtocol.readSyncMessage(d, e, doc, c); if (encoding.length(e) > 1) ws.send(encoding.toUint8Array(e)); }
    else if (t === 1) awarenessProtocol.applyAwarenessUpdate(aw, decoding.readVarUint8Array(d), c);
    else if (t === 10) c.who = JSON.parse(decoding.readVarString(d));
  });
  doc.on('update', (u, origin) => { if (origin === c || !c.open) return; const e = encoding.createEncoder(); encoding.writeVarUint(e, 0); syncProtocol.writeUpdate(e, u); ws.send(encoding.toUint8Array(e)); });
  aw.on('update', ({ added, updated, removed }, origin) => { if (origin === c || !c.open) return; const e = encoding.createEncoder(); encoding.writeVarUint(e, 1); encoding.writeVarUint8Array(e, awarenessProtocol.encodeAwarenessUpdate(aw, added.concat(updated, removed))); ws.send(encoding.toUint8Array(e)); });
  c.close = () => ws.close();
  return c;
}
const ann = (doc, id) => doc.getMap('annotations').get(id);

// ---------- Merging an agent's edit into text people changed meanwhile (pure, no server).
const { mergeText } = await import('./lib/deckdoc.mjs');
for (const [name, b0, cur, next, want] of [
  ['agent edits the middle, a person appended', 'The credit overlaps.', 'The credit overlaps. (B)', 'The photo credit overlaps.', 'The photo credit overlaps. (B)'],
  ['agent appends, a person prepended', 'abc', 'X abc', 'abc def', 'X abc def'],
  ['agent deletes a word, a person edits the end', 'one two three', 'one two three!', 'one three', 'one three!'],
  ['nothing changed meanwhile', 'hello', 'hello', 'hello world', 'hello world'],
  ['both changed the same words: the agent\'s version wins', 'a b c', 'a B c', 'a Z c', 'a Z c'],
  ['a person deleted words around the agent\'s change', 'one two three', 'three', 'one two 3', '3'],
]) { const d = new Y.Doc(), t = d.getText('t'); t.insert(0, cur); mergeText(t, b0, next); check(t.toString() === want, `merge: ${name} ("${t.toString()}")`); }

try {
  check((await (await fetch(base + '/health')).text()) === 'ok', 'health');
  const admin = auth.mintSession(ADMIN, 'Sam');
  // ---------- Who may do what.
  check((await call('', '/api/me')).status === 401, 'no token: refused');
  check((await call('s1.forged.token', '/api/me')).status === 401, 'a forged session is refused');
  const me = await call(admin, '/api/me');
  check(me.status === 200 && me.j.clubs.length === auth.CLUBS.length && me.j.via === 'person', `an admin session works and belongs to every club (${me.j && me.j.clubs})`);
  check((await call(auth.mintSession(OUTSIDER, 'X'), '/api/me')).status === 401, 'a real session for someone on no list is refused');
  let r = await call(admin, '/api/members/gdg', { email: MEMBER, name: 'Lee' });
  check(r.status === 200 && r.j.some((p) => p.email === MEMBER), 'an admin adds a member to GDG');
  const lee = auth.mintSession(MEMBER, 'Lee');
  check((await call(lee, '/api/members/gdg', { email: 'x@y.z' })).status === 403, 'a member cannot change the list');
  check((await call(lee, '/api/d/acm/some-deck')).status === 403, 'a GDG member cannot read ACM decks');
  r = await call(admin, '/auth/agent-token', { label: 'Sam laptop' });
  const agent = r.j && r.j.token;
  check(r.status === 200 && /^a1_/.test(agent), 'a signed-in person mints an agent token');
  check((await call(agent, '/auth/agent-token', { label: 'x' })).status === 403, 'an agent cannot mint more agent tokens');
  const ag = await call(agent, '/api/me');
  check(ag.status === 200 && ag.j.via === 'agent' && ag.j.name === 'Sam', 'the agent token acts as Sam, marked agent');

  // ---------- Live rooms.
  const deck = 'test-deck-' + Date.now().toString(36); testDecks.add(deck);
  const bad = connect('gdg', deck, lee, 'https://example.com'); await bad.ready;
  check(!bad.open && bad.status === 403, `a page the relay does not serve cannot join (${bad.status})`);
  const none = connect('gdg', deck, 'nope'); await none.ready;
  check(!none.open && none.status === 401, `no valid token, no room (${none.status})`);
  const A = connect('gdg', deck, admin), B = connect('gdg', deck, lee);
  check((await A.ready) && (await B.ready), 'two people join the same deck');
  await sleep(200);
  // A makes an annotation the way the browser will: directly in the shared document.
  let id = 'a1';
  A.doc.transact(() => {
    const m = new Y.Map(); A.doc.getMap('annotations').set(id, m);
    m.set('id', id); m.set('slide', 'spot-the-letters'); m.set('kind', 'comment'); m.set('status', 'open');
    m.set('author', { name: 'Sam', email: ADMIN, via: 'person' }); m.set('created', new Date().toISOString());
    const t = new Y.Text(); m.set('body', t); t.insert(0, 'The credit overlaps.'); m.set('replies', new Y.Array());
  });
  const t0 = Date.now();
  check(await until(() => ann(B.doc, id) && ann(B.doc, id).get('body').toString() === 'The credit overlaps.'), `B sees A's annotation (${Date.now() - t0} ms)`);
  // Both type into the same note at once: the edits merge.
  ann(A.doc, id).get('body').insert(0, 'Slide 12: ');
  ann(B.doc, id).get('body').insert(ann(B.doc, id).get('body').length, ' Shorten the lines.');
  const merged = 'Slide 12: The credit overlaps. Shorten the lines.';
  check(await until(() => ann(A.doc, id).get('body').toString() === merged && ann(B.doc, id).get('body').toString() === merged), 'two people typing in one note at once: both edits survive, same text on both');
  // Presence: identity comes from the relay, not from what a client claims.
  A.aw.setLocalState({ user: { name: 'Someone Else', color: '#f00' }, slide: 'spot-the-letters', typing: true });
  check(await until(() => { const s = B.aw.getStates().get(A.doc.clientID); return s && s.slide === 'spot-the-letters'; }), 'B sees which slide A is on');
  check(await until(() => B.who[A.doc.clientID] && B.who[A.doc.clientID].name === 'Sam'), `the relay names A as signed in ("${(B.who[A.doc.clientID] || {}).name}"), whatever A claims`);
  // A page back from the back-forward cache clears its presence on pagehide and sets it again on
  // pageshow, with the same client id: the relay names it again.
  A.aw.setLocalState(null);
  check(await until(() => !B.who[A.doc.clientID]), 'a cleared presence drops out of the relay\'s names');
  A.aw.setLocalState({ slide: 'spot-the-letters' });
  check(await until(() => B.who[A.doc.clientID] && B.who[A.doc.clientID].name === 'Sam'), `a presence set again after it was cleared is named again ("${(B.who[A.doc.clientID] || {}).name}")`);
  // Another connection can't take that client id over by sending a presence for it.
  const hijack = new awarenessProtocol.Awareness(new Y.Doc()); hijack.clientID = A.doc.clientID;
  hijack.setLocalState({ slide: 'x' }); hijack.meta.set(A.doc.clientID, { clock: 999, lastUpdated: Date.now() });
  { const e = encoding.createEncoder(); encoding.writeVarUint(e, 1); encoding.writeVarUint8Array(e, awarenessProtocol.encodeAwarenessUpdate(hijack, [A.doc.clientID])); B.ws.send(encoding.toUint8Array(e)); }
  await sleep(300);
  check(B.who[A.doc.clientID] && B.who[A.doc.clientID].name === 'Sam', `a presence sent for someone else's client id doesn't rename them ("${(B.who[A.doc.clientID] || {}).name}")`);

  // ---------- Agents: the HTTP API, merged into the same live document.
  r = await call(agent, `/api/d/gdg/${deck}`, { op: 'annotate', slide: 'spot-the-letters', n: 12, label: 'Spot the letters', kind: 'suggestion', text: 'Shorter headline', suggestion: 'Which letter is it?', target: { selectors: [{ type: 'TextQuote', exact: 'Which letter is each line?' }] } });
  const sid = r.j && r.j.id;
  check(r.status === 200 && sid, 'an agent adds a suggestion over the API');
  check(await until(() => ann(B.doc, sid) && ann(B.doc, sid).get('suggestion').toString() === 'Which letter is it?' && ann(B.doc, sid).get('author').via === 'agent'), 'people see it live, marked agent');
  // The agent rewrites the note while a person is typing at its end.
  const read = ann(A.doc, id).get('body').toString();   // what the agent read
  ann(B.doc, id).get('body').insert(ann(B.doc, id).get('body').length, ' (B)');
  await until(() => false, 300);                      // B's words reach the relay first
  r = await call(agent, `/api/d/gdg/${deck}`, { op: 'edit', id, base: read, text: 'Slide 12: The photo credit overlaps. Shorten the lines.' });
  check(await until(() => ann(A.doc, id).get('body').toString() === 'Slide 12: The photo credit overlaps. Shorten the lines. (B)'), `an agent's edit and a person's typing merge ("${ann(A.doc, id).get('body').toString()}")`);
  r = await call(agent, `/api/d/gdg/${deck}`, { op: 'claim', id });
  check(r.status === 200 && await until(() => ann(A.doc, id).get('status') === 'claimed'), 'claim: people see the agent working on it');
  check((await call(lee, `/api/d/gdg/${deck}`, { op: 'claim', id })).status === 400, 'someone else cannot claim it while the agent holds it');
  r = await call(agent, `/api/d/gdg/${deck}`, { op: 'resolve', id, note: 'Shortened the lines.', commit: '3af73bd' });
  check(r.status === 200 && await until(() => (ann(B.doc, id).get('resolved') || {}).commit === '3af73bd'), 'resolve with a commit id reaches everyone');
  check((await call(agent, `/api/d/gdg/${deck}`, { op: 'resolve', id, commit: 'not a sha' })).status === 400, 'a malformed commit id is refused');
  check((await call(lee, `/api/d/gdg/${deck}`, { op: 'delete', id: sid })).status === 400, 'only the author can delete');
  check((await call(agent, `/api/d/gdg/${deck}`, { op: 'annotate', slide: 'Bad Slide', text: 'x' })).status === 400, 'a malformed slide id is refused');
  r = await call(agent, `/api/d/gdg/${deck}`, { op: 'speaker', slide: 'spot-the-letters', label: 'Spot the letters', name: 'Lee' });
  check(r.status === 200 && await until(() => (A.doc.getMap('speakers').get('spot-the-letters') || {}).name === 'Lee'), 'an agent assigns a speaker, live');
  r = await call(agent, `/api/d/gdg/${deck}`, { op: 'activity', doing: 'Editing slide 12', slide: 'spot-the-letters' });
  check(await until(() => [...A.doc.getMap('activity').values()].some((v) => v.doing === 'Editing slide 12' && v.via === 'agent')), 'an agent\'s live status shows');
  const view = await call(lee, `/api/d/gdg/${deck}`);
  check(view.status === 200 && view.j.annotations.length === 2 && view.j.presence.length === 2, `reading the deck: ${view.j && view.j.annotations.length} annotations, ${view.j && view.j.presence.length} people here`);

  // ---------- Watch: an agent hears changes as they settle.
  const ctl = new AbortController(), heard = [];
  fetch(`${base}/api/d/gdg/${deck}/watch`, { headers: H(agent), signal: ctl.signal }).then(async (res) => {
    const dec = new TextDecoder(); let buf = '';
    for await (const ch of res.body) { buf += dec.decode(ch, { stream: true }); let k; while ((k = buf.indexOf('\n\n')) >= 0) { const blk = buf.slice(0, k); buf = buf.slice(k + 2); if (blk.startsWith('data: ')) heard.push(JSON.parse(blk.slice(6))); } }
  }).catch(() => {});
  await until(() => heard.length >= 1);
  ann(A.doc, sid).get('body').insert(0, 'Please: ');
  check(await until(() => heard.some((v) => v.annotations.some((a) => a.body.startsWith('Please: '))), 5000), 'watch delivers a person\'s edit to the agent');
  ctl.abort();

  // ---------- MCP.
  const mc = new Client({ name: 'test', version: '1.0.0' });
  await mc.connect(new StreamableHTTPClientTransport(new URL(base + '/mcp'), { requestInit: { headers: { Authorization: 'Bearer ' + agent } } }));
  const tools = (await mc.listTools()).tools.map((t) => t.name);
  check(['list_decks', 'get_deck', 'annotate', 'reply', 'edit_note', 'claim', 'resolve', 'reopen', 'assign_speaker', 'set_status'].every((n) => tools.includes(n)), `MCP lists the tools (${tools.length})`);
  let res = await mc.callTool({ name: 'annotate', arguments: { club: 'gdg', deck, slide: 'tell-a-stranger', n: 2, text: 'From MCP', kind: 'task', quote: 'Find someone new' } });
  const mid = JSON.parse(res.content[0].text).id;
  check(!res.isError && await until(() => ann(B.doc, mid) && ann(B.doc, mid).get('body').toString() === 'From MCP'), 'an MCP annotate shows up live for people');
  res = await mc.callTool({ name: 'get_deck', arguments: { club: 'gdg', deck } });
  const got = JSON.parse(res.content[0].text);
  check(got.annotations.some((a) => a.id === mid && a.target.selectors[0].exact === 'Find someone new'), 'get_deck returns it with its text-quote target');
  res = await mc.callTool({ name: 'edit_note', arguments: { club: 'gdg', deck, id: mid, text: 'From MCP, edited' } });
  check(!res.isError && await until(() => ann(A.doc, mid).get('body').toString() === 'From MCP, edited'), 'edit_note over MCP');
  res = await mc.callTool({ name: 'get_deck', arguments: { club: 'acm', deck: 'whatever' } });
  check(!res.isError, 'MCP reads another club the admin belongs to');
  await mc.close();
  r = await call(lee, '/auth/agent-token', { label: 'Lee laptop' });
  const mc2 = new Client({ name: 'test2', version: '1.0.0' });
  await mc2.connect(new StreamableHTTPClientTransport(new URL(base + '/mcp'), { requestInit: { headers: { Authorization: 'Bearer ' + r.j.token } } }));
  res = await mc2.callTool({ name: 'get_deck', arguments: { club: 'acm', deck: 'whatever' } });
  check(res.isError && /not on acm/.test(res.content[0].text), 'MCP keeps a GDG member out of ACM');
  await mc2.close();
  check((await fetch(base + '/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status === 401, 'MCP without a token: refused');

  A.close(); B.close(); await sleep(300);
  // ---------- Saved across a restart.
  if (!live) {
    await sleep(1300);               // past the save delay
    await stop(); await start();
    const C = connect('gdg', deck, lee);
    await C.ready;
    check(await until(() => ann(C.doc, id) && ann(C.doc, id).get('status') === 'resolved' && ann(C.doc, sid)), 'after a restart the deck comes back from storage, edits and all');
    const decks = await call(lee, '/api/decks');
    check(decks.j.some((d) => d.deck === deck && d.open === 2), `the deck index lists it with its open count (${(decks.j.find((d) => d.deck === deck) || {}).open})`);
    C.close();
  }
} catch (e) { check(false, 'crashed: ' + (e.stack || e.message)); }
// A live run leaves nothing behind: the test member, the test deck, and its index entry go.
if (live) {
  try {
    await call(auth.mintSession(ADMIN, 'Sam'), '/api/members/gdg', { email: MEMBER, remove: true });
    const fs = 'https://firestore.googleapis.com/v1/projects/rcc-deck-relay/databases/(default)/documents/';
    const H2 = { Authorization: 'Bearer ' + LIVE_TOKEN, 'Content-Type': 'application/json' };
    await sleep(1500);   // past the relay's save delay
    for (const d of [...testDecks]) {
      await fetch(fs + 'ydocs/' + encodeURIComponent('gdg--' + d), { method: 'DELETE', headers: H2 });
      await Promise.all(Array.from({ length: 48 }, (_, k) => fetch(fs + 'snapshots/' + encodeURIComponent(`gdg--${d}--${k}`), { method: 'DELETE', headers: H2 })));
    }
    const idx = await (await fetch(fs + 'index/decks', { headers: H2 })).json();
    const j = JSON.parse(idx.fields.json.stringValue); for (const d of testDecks) delete j.decks['gdg/' + d];
    await fetch(fs + 'index/decks', { method: 'PATCH', headers: H2, body: JSON.stringify({ fields: { json: { stringValue: JSON.stringify(j) } } }) });
    console.log('  cleanup: test member, test deck, and index entry removed');
  } catch (e) { check(false, 'cleanup: ' + e.message); }
}
await stop();
console.log(`\n${fails.length ? fails.length + ' failed' : 'all passed'}`);
process.exit(fails.length ? 1 : 0);
