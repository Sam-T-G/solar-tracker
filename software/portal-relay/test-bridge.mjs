// node test-bridge.mjs: the chat bridge (lib/bridge.mjs, PORTAL.md "Chat bridge") end to end against a
// local relay, with a stand-in for Discord (the bot's REST API, channel webhooks, and the CDN) and HTTP
// posts standing in for the listener (listener/test.mjs tests the listener itself). Every name, email,
// id, and token here is made up.
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const fails = [];
const check = (ok, m) => { console.log((ok ? '  ok   ' : '  FAIL ') + m); if (!ok) fails.push(m); };
const until = async (f, ms = 5000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await f()) return true; await sleep(25); } return false; };

const SECRET = 'bridge-secret-' + Math.random().toString(36).slice(2);
process.env.SESSION_SECRET = SECRET; process.env.REVIEW_STORE = 'memory';
const auth = await import('./lib/auth.mjs');
const { keyOf, botEmail, FROM_DISCORD } = await import('./lib/portaldoc.mjs');
const B = await import('./lib/bridge.mjs');
const DC = await import('./client/portal/discord.js');
const P = await import('./lib/projects.mjs');
const solar = P.project('solar');

const ADMIN = 'admin@example.test', LEE = 'lee@example.test', KAI = 'kai@example.test';
const ORIGIN = 'https://sam-t-g.github.io';
const BRIDGE_KEY = 'test-bridge-key-' + Math.random().toString(36).slice(2);
const SYNC_KEY = 'test-sync-key-' + Math.random().toString(36).slice(2);
const APP = '700000000000000001', GUILD = '900000000000000000';
// The bridged Discord channels: Everyone has its own; Software's is also Software's alert channel, so its
// alert must skip it. CAD isn't bridged.
const D_ALL = '900000000000000020', D_SOFT = '900000000000000003', D_OTHER = '900000000000000099';
const CH = { guild: GUILD, updates: '900000000000000001', all: '900000000000000002', teams: { software: D_SOFT, circuitry: '900000000000000004' }, bridge: { all: D_ALL, software: D_SOFT, cad: '900000000000000001' } };
const UID = { Lee: '800000000000000003', Max: '800000000000000005', Jo: '800000000000000004' };

// ---------- The Discord stand-in.
const snowAt = (ms, n = 0) => String(((BigInt(ms) - 1420070400000n) << 22n) + BigInt(n));
let seq = 0;
// history: each channel's messages, as Discord keeps them (said() adds to it). recordExecutes puts webhook
// posts in it too; noIdOnce answers the next webhook post without its id (the post went out, the relay
// never learned which message it was).
const dc = { history: new Map(), hooks: new Map(), hookMade: [], executes: [], patches: [], deletes: [], posts: [], gone: new Set(), failExecute: 0, listCalls: 0, recordExecutes: false, noIdOnce: 0, reads: [] };
const hist = (ch) => { if (!dc.history.has(ch)) dc.history.set(ch, []); return dc.history.get(ch); };
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0, 0xff, 0xd9]);
let CDN = '';
const discord = createServer((req, res) => {
  let b = ''; req.on('data', (c) => { b += c; });
  req.on('end', () => {
    const u = new URL(req.url, 'http://x'), send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(obj === undefined ? '' : JSON.stringify(obj)); };
    if (u.pathname.startsWith('/cdn/')) { res.writeHead(200, { 'Content-Type': 'image/jpeg' }); return res.end(JPEG); }
    if (req.headers.authorization !== 'Bot test-bot-token') return send(401, { message: '401: Unauthorized' });
    if (u.pathname === '/api/v10/applications/@me') return send(200, { id: APP, flags: 1 << 19, verify_key: 'ab'.repeat(32) });
    if (/\/commands$/.test(u.pathname) && req.method === 'PUT') return send(200, []);
    let m = /^\/api\/v10\/channels\/(\d+)\/messages$/.exec(u.pathname);
    if (m && req.method === 'GET') {
      const limit = Number(u.searchParams.get('limit') || 50), list = dc.history.get(m[1]) || [];
      dc.reads.push(u.search);
      if (u.searchParams.has('after')) { const after = BigInt(u.searchParams.get('after')); return send(200, list.filter((x) => BigInt(x.id) > after).sort((x, y) => (BigInt(x.id) < BigInt(y.id) ? -1 : 1)).slice(0, limit).reverse()); }
      // No after: newest first, before the given id.
      const before = u.searchParams.has('before') ? BigInt(u.searchParams.get('before')) : null;
      return send(200, list.filter((x) => before === null || BigInt(x.id) < before).sort((x, y) => (BigInt(x.id) < BigInt(y.id) ? 1 : -1)).slice(0, limit));
    }
    if (m && req.method === 'POST') { const j = JSON.parse(b); dc.posts.push({ channel: m[1], ...j }); return send(200, { id: snowAt(Date.now(), ++seq) }); }
    m = /^\/api\/v10\/channels\/(\d+)\/webhooks$/.exec(u.pathname);
    if (m && req.method === 'GET') { dc.listCalls++; return send(200, [...dc.hooks.values()].filter((h) => h.channel_id === m[1] && !dc.gone.has(h.id))); }
    if (m && req.method === 'POST') {
      const j = JSON.parse(b);
      if (/discord|clyde/i.test(j.name)) return send(400, { message: 'Invalid Form Body', code: 50035 });
      const h = { id: snowAt(Date.now(), ++seq), token: 'hooktoken' + seq, type: 1, channel_id: m[1], application_id: APP, name: j.name };
      dc.hooks.set(h.id, h); dc.hookMade.push(h);
      return send(200, h);
    }
    m = /^\/api\/v10\/webhooks\/(\d+)\/([^/]+)(?:\/messages\/(\d+))?$/.exec(u.pathname);
    if (m) {
      const h = dc.hooks.get(m[1]);
      if (!h || dc.gone.has(m[1]) || h.token !== m[2]) return send(404, { message: 'Unknown Webhook', code: 10015 });
      if (!m[3] && req.method === 'POST') {
        if (dc.failExecute > 0) { dc.failExecute--; return send(500, { message: 'oops' }); }
        const j = JSON.parse(b), id = snowAt(Date.now(), ++seq);
        dc.executes.push({ hook: h.id, channel: h.channel_id, wait: u.searchParams.get('wait'), ...j, id });
        const msg = { id, type: 0, webhook_id: h.id, application_id: APP, channel_id: h.channel_id, content: j.content, timestamp: new Date().toISOString(), edited_timestamp: null, author: { id: h.id, username: j.username, bot: true }, mentions: [], attachments: [] };
        if (dc.recordExecutes) hist(h.channel_id).push(msg);
        if (dc.noIdOnce > 0) { dc.noIdOnce--; return send(200, {}); }
        return send(200, msg);
      }
      if (m[3] && req.method === 'PATCH') { dc.patches.push({ id: m[3], ...JSON.parse(b) }); return send(200, { id: m[3] }); }
      if (m[3] && req.method === 'DELETE') { dc.deletes.push(m[3]); return send(204); }
    }
    send(404, { message: 'Unknown' });
  });
});
const listen = (s) => new Promise((ok) => s.listen(0, '127.0.0.1', () => ok(s.address().port)));
const dPort = await listen(discord);
CDN = `http://127.0.0.1:${dPort}/cdn`;

const { generateKeyPairSync, sign: edSign } = await import('node:crypto');
const ED = generateKeyPairSync('ed25519');
const PUBLIC_HEX = ED.publicKey.export({ format: 'der', type: 'spki' }).subarray(12).toString('hex');
// Test-only ids (DISCORD_BRIDGE_FAIL_IDS): one whose edit and delete the portal refuses, and one in the
// future whose read-in fails, so the catch-up has to skip it.
const REFUSE_ID = snowAt(Date.now(), 990001), FAIL_ID = snowAt(Date.now() + 3600000, 1), AFTER_FAIL_ID = snowAt(Date.now() + 3600000, 2);
let base, child = null;
const DIR = mkdtempSync(join(tmpdir(), 'relay-bridge-'));
async function start(extra = {}) {
  const port = 20000 + Math.floor(Math.random() * 20000);
  child = spawn(process.execPath, [new URL('./server.mjs', import.meta.url).pathname], {
    env: { ...process.env, PORT: String(port), REVIEW_STORE: 'file', STORE_DIR: DIR, SESSION_SECRET: SECRET, ADMINS: ADMIN,
      DISCORD_BOT_SOLAR: 'test-bot-token', DISCORD_CHANNELS_SOLAR: JSON.stringify(CH), DISCORD_SYNC_KEY_SOLAR: SYNC_KEY, DISCORD_BRIDGE_KEY_SOLAR: BRIDGE_KEY,
      DISCORD_API_BASE: `http://127.0.0.1:${dPort}/api/v10`, DISCORD_BATCH_MS: '100', DISCORD_CDN_HOSTS: `127.0.0.1:${dPort}`, DISCORD_CDN_TEST_HTTP: '1',
      DISCORD_BRIDGE_RESEND_AFTER_MS: '0', DISCORD_BRIDGE_FAIL_IDS: `refuse:${REFUSE_ID},${FAIL_ID}`, DISCORD_PUBLIC_KEY: PUBLIC_HEX, ANTHROPIC_API_KEY: '', GITHUB_API: 'http://127.0.0.1:9', ...extra },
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
const chat = async (tok, ch) => (await call(tok, `/api/p/solar/chat/${ch}?limit=200`)).j.messages;
// The listener's side: one gateway event, or a heartbeat.
const ev = async (t, d, key = BRIDGE_KEY) => { const r = await fetch(base + '/discord/events', { method: 'POST', headers: { 'X-Bridge-Key': key, 'Content-Type': 'application/json' }, body: JSON.stringify(t === 'heartbeat' ? { heartbeat: true } : { t, d }) }); return { status: r.status, j: await r.json().catch(() => null) }; };
// A Discord message; it goes into the channel's history unless push is false.
const said = (who, channel, content, extra = {}, push = true) => {
  const m = { id: snowAt(Date.now(), ++seq), channel_id: channel, guild_id: GUILD, type: 0, content, timestamp: new Date().toISOString(), edited_timestamp: null, author: { id: UID[who] || '800000000000000777', username: who.toLowerCase(), global_name: who, bot: false }, mentions: [], attachments: [], ...extra };
  if (push) hist(channel).push(m);
  return m;
};
// A slash command, signed like Discord signs it (lib/interactions.mjs checks the signature).
const command = async (body) => {
  const raw = JSON.stringify(body), ts = String(Math.floor(Date.now() / 1000));
  const sig = edSign(null, Buffer.concat([Buffer.from(ts), Buffer.from(raw)]), ED.privateKey).toString('hex');
  const r = await fetch(base + '/discord/interactions', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Signature-Ed25519': sig, 'X-Signature-Timestamp': ts }, body: raw });
  return r.json();
};

// ---------- Unit checks: names Discord accepts, and what goes out.
{
  check(B.safeName('Clyde') === 'Portal member' && B.safeName('Discord Dan') === 'Dan' && B.safeName('disdiscordcord') === 'Portal member' && B.safeName('everyone') === 'Portal member' && B.safeName('a@b#c:d```e') === 'abcde' && B.safeName('x'.repeat(100)).length === 80, 'webhook usernames never contain "discord" or "clyde" (any case), @ # : or ```, are never "everyone" or "here", and stop at 80');
  const ix = { people: new Map([[keyOf(LEE), { key: keyOf(LEE), name: 'Lee' }], [keyOf(KAI), { key: keyOf(KAI), name: 'Kai' }]]), meta: new Map([['discordPeople', { [UID.Lee]: { key: keyOf(LEE) } }]]) };
  ix.people.forEach = Map.prototype.forEach.bind(ix.people);
  const out = B.render(solar, ix, { text: 'hi @Lee and @Kai @everyone [docs](https://evil.example)', mentions: [keyOf(LEE), keyOf(KAI)], author: { name: 'Ana', via: 'person' } });
  check(out.content.startsWith(`hi <@${UID.Lee}> and @Kai @everyone`) && out.content.includes('docs (<https://evil.example>)') && JSON.stringify(out.allowed_mentions) === JSON.stringify({ users: [UID.Lee] }) && out.username === 'Ana', `a portal message pings only linked people it names, shows masked links' real address, and goes out under the portal name (${out.content})`);
  const none = B.render(solar, ix, { text: '@everyone look', mentions: [], author: { name: 'Ana', via: 'agent' } });
  check(JSON.stringify(none.allowed_mentions) === '{"parse":[]}' && none.username === 'Ana (agent)', 'with nobody linked named, nothing pings (not @everyone either), and an agent says so in its name');
}

await start();
try {
  const admin = auth.mintSession(ADMIN, 'Admin'), lee = auth.mintSession(LEE, 'Lee'), kai = auth.mintSession(KAI, 'Kai');
  for (const [email, name] of [[LEE, 'Lee'], [KAI, 'Kai']]) await call(admin, '/api/members/solar', { email, name });
  await op(lee, { op: 'profile', name: 'Lee', teams: ['software'] });
  await op(kai, { op: 'profile', name: 'Kai', teams: ['circuitry'] });
  check((await op(admin, { op: 'discord_person', uid: UID.Lee, key: keyOf(LEE) })).status === 200, 'an admin links a Discord account to Lee');

  // ---------- The key.
  check((await ev('MESSAGE_CREATE', said('Max', D_ALL, 'x', {}, false), 'wrong')).status === 401, 'an event with the wrong bridge key gets 401');
  check((await fetch(base + '/discord/events', { method: 'POST', body: '{}' })).status === 401, 'an event with no key gets 401');
  check((await fetch(base + '/discord/bridge-config', { headers: { 'X-Bridge-Key': 'wrong' } })).status === 401, 'the bridge config with the wrong key gets 401');
  const st0 = (await call(lee, '/api/p/solar')).j.project.discordBridge;
  check(st0 && st0.live === false && st0.since === null && DC.bridgeLines({ discordBridge: st0, teams: solar.teams }).status === 'Chat bridge: listener not connected yet; messages catch up every 10 minutes', 'before the listener has called, Profile says it isn\'t connected yet');
  const cfg = await fetch(base + '/discord/bridge-config', { headers: { 'X-Bridge-Key': BRIDGE_KEY } }).then((r) => r.json());
  check(JSON.stringify(cfg.channels) === JSON.stringify({ [D_ALL]: 'all', [D_SOFT]: 'software' }) && Array.isArray(cfg.webhooks), `the bridge config maps Discord channels to portal channels, leaving out #updates (${JSON.stringify(cfg.channels)})`);
  const st1 = (await call(lee, '/api/p/solar')).j.project.discordBridge;
  check(st1.live === true && DC.bridgeLines({ discordBridge: st1, teams: solar.teams }).status === 'Chat bridge: live', 'after the listener calls, Profile says "Chat bridge: live"');
  check(DC.bridgeLines({ discordBridge: st1, teams: solar.teams }).what.startsWith('Messages in Everyone and Software also post in the club Discord'), 'Profile names the bridged channels for everyone');
  check(DC.bridgeLines({ discordBridge: { channels: ['all'], live: false, since: '2026-12-09T23:42:00.000Z' }, teams: solar.teams }, () => 'Dec 9, 3:42 PM').status === 'Chat bridge: listener offline since Dec 9, 3:42 PM; messages catch up every 10 minutes', 'a listener not heard from in 5 minutes shows as offline since then');
  check(DC.bridgeLines({ discordBridge: null }) === null, 'with no bridge, Profile says nothing about it');

  // ---------- Discord -> portal: linked and unlinked people, mentions, replies, photos, other files.
  const m1 = said('Lee', D_ALL, 'Wired the second LDR divider');
  check((await ev('MESSAGE_CREATE', m1)).j.result === 'created', 'a message from Discord is added');
  let all = await chat(lee, 'all'), p1 = all.find((m) => m.discord && m.discord.id === m1.id);
  check(p1 && p1.author.key === keyOf(LEE) && p1.author.name === 'Lee' && p1.author.via === 'person' && p1.author.label === 'Discord' && p1.at === m1.timestamp && p1.discord.channel === D_ALL && p1.discord.in === true, 'a linked person\'s Discord message is theirs in the portal: their key and name, labeled Discord, at Discord\'s time');
  check((await ev('MESSAGE_CREATE', m1)).j.result === 'duplicate' && (await chat(lee, 'all')).filter((m) => m.discord && m.discord.id === m1.id).length === 1, 'the same event twice adds one message');
  const m2 = said('Max', D_ALL, `thanks <@${UID.Lee}>, and <@${UID.Jo}> can you check it`, { member: { nick: 'Max R' }, mentions: [{ id: UID.Lee, username: 'lee', global_name: 'Lee' }, { id: UID.Jo, username: 'jo', global_name: 'Jo', member: { nick: 'Jojo' } }], type: 19, message_reference: { message_id: m1.id, channel_id: D_ALL } });
  await ev('MESSAGE_CREATE', m2);
  all = await chat(lee, 'all'); const p2 = all.find((m) => m.discord && m.discord.id === m2.id);
  check(p2 && p2.author.name === 'Max R (Discord)' && p2.author.key === keyOf(botEmail(solar)) && p2.author.label === '', `someone not linked shows as "<name> (Discord)" (${p2 && p2.author.name})`);
  check(p2.text === 'thanks @Lee, and @Jojo can you check it' && JSON.stringify(p2.mentions) === JSON.stringify([keyOf(LEE)]), `mentions become @<portal name> for linked people and @<Discord name> for others (${p2.text})`);
  check(p2.replyTo && p2.replyTo.id === p1.id && p2.replyTo.name === 'Lee', 'a reply to a message the portal has is a reply in the portal too');
  check(await until(async () => (await call(lee, '/api/p/solar/me')).j.items.some((i) => i.kind === 'mention' && i.route === 'chat/all/' + p2.id)), 'the linked person mentioned from Discord gets it in their inbox');
  const m3 = said('Max', D_ALL, 'photos from the bench', { attachments: [{ id: '1', filename: 'wiring.jpg', url: `${CDN}/wiring.jpg`, size: JPEG.length, width: 4, height: 3 }, { id: '2', filename: 'notes.pdf', url: `${CDN}/notes.pdf`, size: 10 }] });
  await ev('MESSAGE_CREATE', m3);
  all = await chat(lee, 'all'); const p3 = all.find((m) => m.discord && m.discord.id === m3.id);
  check(p3 && p3.files && p3.files.length === 1 && p3.files[0].type === 'image/jpeg' && p3.files[0].name === 'wiring.jpg' && p3.files[0].holder === B.holderOf(solar, 'all'), 'a photo is copied into the portal with the message');
  check(p3.text === `photos from the bench\n\nAttached on Discord: notes.pdf (https://discord.com/channels/${GUILD}/${D_ALL}/${m3.id})`, `other attachments are listed by name with a link to the message (${JSON.stringify(p3.text)})`);
  const photo = await fetch(`${base}/api/p/solar/file/${p3.files[0].holder}/${p3.files[0].id}`, { headers: H(kai) });
  check(photo.status === 200 && Buffer.from(await photo.arrayBuffer()).equals(JPEG), 'members fetch the copied photo through the file route');
  check((await fetch(`${base}/api/p/solar/file/${p3.files[0].holder}/${p3.files[0].id}`)).status === 401, 'and nobody else can');
  check((await ev('MESSAGE_CREATE', said('Max', D_ALL, '', { attachments: [{ id: '3', filename: 'sticker.json', url: `${CDN}/x`, size: 1 }] }))).j.result === 'created', 'a message with only a file comes in');
  const sticker = (await chat(lee, 'all')).slice(-1)[0];
  check(/^Attached on Discord: sticker\.json \(https:\/\/discord\.com\/channels\//.test(sticker.text), 'as its file name and link');

  // ---------- A name match is a guess: it never writes, mentions, or pings as the matched person.
  // Jo's Discord account has the server nickname "Kai", so /join matches it to Kai by name.
  const joined = await command({ type: 2, guild_id: GUILD, member: { nick: 'Kai', user: { id: UID.Jo, username: 'jo', global_name: 'Jo' } }, data: { name: 'join', options: [{ name: 'name', value: 'Jo' }, { name: 'team', value: 'circuitry' }] } });
  const roster0 = (await call(admin, '/api/p/solar/index')).j.meta.discordPeople[UID.Jo];
  check(/matched you to Kai/.test(joined.data.content) && roster0.key === keyOf(KAI) && roster0.linkedBy === 'name', 'a Discord account nicknamed "Kai" gets matched to Kai by name');
  const j1 = said('Jo', D_ALL, 'I am totally Kai', { member: { nick: 'Kai' } });
  await ev('MESSAGE_CREATE', j1);
  let jm = (await chat(lee, 'all')).find((m) => m.discord && m.discord.id === j1.id);
  check(jm && jm.author.name === 'Kai (Discord)' && jm.author.key === keyOf(botEmail(solar)) && jm.author.label === '', `a name match writes as "<nick> (Discord)", never as the matched person (${jm && jm.author.name})`);
  const j2 = said('Max', D_ALL, `hey <@${UID.Jo}>`, { mentions: [{ id: UID.Jo, username: 'jo', global_name: 'Jo', member: { nick: 'Kai' } }] });
  await ev('MESSAGE_CREATE', j2);
  jm = (await chat(lee, 'all')).find((m) => m.discord && m.discord.id === j2.id);
  check(jm.text === 'hey @Kai' && jm.mentions.length === 0, 'a mention of a name-matched account doesn\'t mention the matched person in the portal');
  const e0 = dc.executes.length;
  await op(lee, { op: 'message', channel: 'all', text: 'thanks @Kai' });
  check(await until(() => dc.executes.length === e0 + 1), 'a portal message naming Kai goes to Discord');
  check(dc.executes[e0].content === 'thanks @Kai' && JSON.stringify(dc.executes[e0].allowed_mentions) === '{"parse":[]}', 'without pinging the account that was only matched by name');
  check((await op(admin, { op: 'discord_person', uid: UID.Jo, confirm: true })).status === 200, 'an admin can still Confirm the match on Profile');
  const j3 = said('Jo', D_ALL, 'confirmed now');
  await ev('MESSAGE_CREATE', j3);
  jm = (await chat(lee, 'all')).find((m) => m.discord && m.discord.id === j3.id);
  check(jm.author.key === keyOf(KAI) && jm.author.name === 'Kai', 'once confirmed, that account writes as Kai');
  await op(admin, { op: 'discord_person', uid: UID.Jo, key: null });

  // ---------- Edits and deletes from Discord follow; the portal can't change them.
  check((await ev('MESSAGE_UPDATE', { ...m1, content: 'Wired the second LDR divider, 10k', edited_timestamp: new Date().toISOString() })).j.result === 'edited', 'an edit on Discord is applied');
  all = await chat(lee, 'all');
  check(all.find((m) => m.id === p1.id).text === 'Wired the second LDR divider, 10k' && all.find((m) => m.id === p1.id).edited, 'the portal message has the new text and shows edited');
  check((await ev('MESSAGE_UPDATE', { ...m1, content: 'Wired the second LDR divider, 10k' })).j.result === 'unchanged', 'an update with the same text (Discord adding a link preview) changes nothing');
  const stale = await ev('MESSAGE_UPDATE', { ...m1, content: 'an older edit', edited_timestamp: new Date(Date.now() - 60000).toISOString() });
  check(stale.j.result === 'unchanged' && (await chat(lee, 'all')).find((m) => m.id === p1.id).text === 'Wired the second LDR divider, 10k', 'an update with an edit time older than the portal\'s copy is ignored');
  // A change the portal refuses answers 200 "refused", so the listener's ordered queue moves on.
  const rm = { ...said('Max', D_ALL, 'refuse my edits'), id: REFUSE_ID };
  hist(D_ALL).pop(); hist(D_ALL).push(rm);
  await ev('MESSAGE_CREATE', rm);
  const rEdit = await ev('MESSAGE_UPDATE', { ...rm, content: 'edited', edited_timestamp: new Date().toISOString() });
  const rDel = await ev('MESSAGE_DELETE', { id: REFUSE_ID, channel_id: D_ALL });
  check(rEdit.status === 200 && /^refused/.test(rEdit.j.result) && rDel.status === 200 && /^refused/.test(rDel.j.result), `an edit or delete the portal refuses answers 200 refused, not 500 (${rEdit.j.result})`);
  const tryEdit = await op(lee, { op: 'message_edit', channel: 'all', month: P.monthOf(solar), id: p1.id, text: 'changed here' });
  check(tryEdit.status === 400 && tryEdit.j.error === FROM_DISCORD, `the portal refuses to edit a message from Discord (${tryEdit.j && tryEdit.j.error})`);
  check((await op(lee, { op: 'message_delete', channel: 'all', month: P.monthOf(solar), id: p1.id })).status === 400, 'or to delete it');
  check((await ev('MESSAGE_DELETE', { id: m3.id, channel_id: D_ALL, guild_id: GUILD })).j.result === 'deleted', 'a delete on Discord is applied');
  all = await chat(lee, 'all');
  check(all.find((m) => m.id === p3.id).deleted === true && (await fetch(`${base}/api/p/solar/file/${p3.files[0].holder}/${p3.files[0].id}`, { headers: H(kai) })).status === 404, 'the portal message is deleted, and so is its photo');
  check((await ev('MESSAGE_DELETE', { id: m3.id, channel_id: D_ALL })).j.result === 'unchanged', 'a second delete changes nothing');

  // ---------- What isn't read in: other channels, bots, and the portal's own webhook posts.
  check(/^ignored/.test((await ev('MESSAGE_CREATE', said('Max', D_OTHER, 'elsewhere'))).j.result), 'a channel that isn\'t bridged is ignored');
  check(/^ignored/.test((await ev('MESSAGE_CREATE', said('Max', D_ALL, 'bot line', { author: { id: APP, username: 'bot', bot: true } }))).j.result), 'a bot\'s message is ignored');
  // A webhook the relay has no record of, owned by our application (Discord sets application_id): ours.
  const lostHook = '600000000000000777';
  const lh = await ev('MESSAGE_CREATE', said('Max', D_ALL, 'from a webhook we lost track of', { webhook_id: lostHook, application_id: APP, author: { id: lostHook, username: 'Ana', bot: true } }));
  check(lh.j.result === 'ignored: from the portal', `a webhook post carrying our application id is ours, even with no record of the webhook (${lh.j.result})`);
  check((await fetch(base + '/discord/bridge-config', { headers: { 'X-Bridge-Key': BRIDGE_KEY } }).then((r) => r.json())).webhooks.includes(lostHook), 'and from then on it is listed as ours');
  const other = await ev('MESSAGE_CREATE', said('Max', D_ALL, 'GitHub pushed', { webhook_id: '600000000000000888', application_id: '700000000000000555', author: { id: '600000000000000888', username: 'GitHub', bot: true } }));
  check(other.j.result === 'created', 'another app\'s webhook post comes in');
  // Too big: a clean 413 the listener can read, not a reset connection.
  const big = await fetch(base + '/discord/events', { method: 'POST', headers: { 'X-Bridge-Key': BRIDGE_KEY, 'Content-Type': 'application/json' }, body: JSON.stringify({ t: 'MESSAGE_CREATE', d: { content: 'x'.repeat(300000) } }) }).then(async (r) => ({ status: r.status, j: await r.json() })).catch((e) => ({ status: 0, error: e.message }));
  check(big.status === 413 && big.j.error === 'too large', `a body over 256 KB gets a 413 the listener can read (${big.status})`);
  const odd = await ev('MESSAGE_CREATE', { a: 1 });
  check(odd.status === 200 && /^ignored/.test(odd.j.result), `a message event with no channel or id is ignored (${odd.j && odd.j.result})`);
  check((await fetch(base + '/discord/events', { method: 'POST', headers: { 'X-Bridge-Key': BRIDGE_KEY, 'Content-Type': 'application/json' }, body: JSON.stringify({ t: 'GUILD_CREATE', d: {} }) })).status === 400, 'an event type the bridge doesn\'t take gets 400');
  check(dc.executes.every((x) => x.content === 'thanks @Kai'), 'nothing that came from Discord was posted back to Discord (the one post so far is a portal message)');

  // ---------- Portal -> Discord through a webhook.
  const before = dc.posts.length;
  const k1 = (await op(kai, { op: 'message', channel: 'all', text: 'Bench test at 4, @Lee bring the meter. @everyone welcome' })).j.result;
  check(await until(() => dc.executes.some((x) => /^Bench test at 4/.test(x.content))), 'a portal message in a bridged channel goes to Discord');
  const x1 = dc.executes.find((x) => /^Bench test at 4/.test(x.content));
  check(dc.hookMade.length === 1 && dc.hookMade[0].channel_id === D_ALL && !/discord|clyde/i.test(dc.hookMade[0].name) && dc.hookMade[0].name === 'Solar Tracker portal', `the bot makes one webhook in that channel, named "${dc.hookMade[0] && dc.hookMade[0].name}"`);
  check(x1.username === 'Kai' && x1.wait === 'true' && x1.content === `Bench test at 4, <@${UID.Lee}> bring the meter. @everyone welcome` && JSON.stringify(x1.allowed_mentions) === JSON.stringify({ users: [UID.Lee] }) && x1.flags === 4 && !('avatar_url' in x1), 'it posts under Kai\'s portal name, with wait=true, pinging only Lee (never @everyone), and no avatar');
  check(await until(async () => { const m = (await chat(kai, 'all')).find((x) => x.id === k1.id); return m.discord && m.discord.id === x1.id && m.discord.channel === D_ALL; }), 'the portal message keeps the Discord message id');
  const idx = (await call(admin, '/api/p/solar/index')).j;
  check(!JSON.stringify(idx).includes(dc.hookMade[0].token) && !JSON.stringify(await chat(kai, 'all')).includes(dc.hookMade[0].token), 'the webhook token is never in the index or in chat');
  await sleep(300);
  check(dc.posts.slice(before).every((x) => x.channel !== D_ALL), 'alerts never go to a bridged channel for the message the bridge already posted there');
  await op(kai, { op: 'message_edit', channel: 'all', month: P.monthOf(solar), id: k1.id, text: 'Bench test at 5, @Lee bring the meter' });
  check(await until(() => dc.patches.length === 1), 'an edit in the portal edits the Discord message');
  check(dc.patches[0].id === x1.id && dc.patches[0].content === `Bench test at 5, <@${UID.Lee}> bring the meter` && JSON.stringify(dc.patches[0].allowed_mentions) === JSON.stringify({ users: [UID.Lee] }), 'with allowed_mentions sent again, so the edit pings nobody new');
  await op(kai, { op: 'message_delete', channel: 'all', month: P.monthOf(solar), id: k1.id });
  check(await until(() => dc.deletes.includes(x1.id)), 'a delete in the portal deletes the Discord message');
  // The webhook's post comes back through the gateway: ignored.
  check((await ev('MESSAGE_CREATE', { id: x1.id, channel_id: D_ALL, guild_id: GUILD, type: 0, content: x1.content, timestamp: new Date().toISOString(), webhook_id: x1.hook, author: { id: x1.hook, username: 'Kai', bot: true }, mentions: [], attachments: [] })).j.result === 'ignored: from the portal', 'the webhook\'s own post coming back from Discord is ignored');
  check((await fetch(base + '/discord/bridge-config', { headers: { 'X-Bridge-Key': BRIDGE_KEY } }).then((r) => r.json())).webhooks.includes(x1.hook), 'the bridge config lists the webhook ids, so the listener drops them first');

  // Team chat: Software is bridged into its own alert channel; the alert skips it.
  const p0 = dc.posts.length;
  await op(lee, { op: 'message', channel: 'software', text: 'Pushed the tracking loop' });
  check(await until(() => dc.executes.some((x) => x.channel === D_SOFT)), 'Software chat goes to its bridged channel');
  await sleep(400);
  check(dc.posts.slice(p0).every((x) => x.channel !== D_SOFT), 'and its chat alert doesn\'t post the same line there again');

  // A webhook someone deleted in Discord is made again.
  const old = (await op(kai, { op: 'message', channel: 'all', text: 'Posted by the first webhook' })).j.result;
  check(await until(async () => !!(await chat(kai, 'all')).find((x) => x.id === old.id).discord), 'a message goes out through the first webhook');
  dc.gone.add(dc.hookMade[0].id);
  const k2 = (await op(kai, { op: 'message', channel: 'all', text: 'Still here?' })).j.result;
  check(await until(() => dc.executes.some((x) => x.content === 'Still here?')), 'after Discord says the webhook is gone (404), the message still goes out');
  check(dc.hookMade.filter((h) => h.channel_id === D_ALL).length === 2 && dc.executes.find((x) => x.content === 'Still here?').hook === dc.hookMade[dc.hookMade.length - 1].id, 'through a new webhook the bot made');
  check(await until(async () => !!(await chat(kai, 'all')).find((x) => x.id === k2.id).discord), 'and the portal message keeps its Discord id');
  const p0b = dc.patches.length;
  await op(kai, { op: 'message_edit', channel: 'all', month: P.monthOf(solar), id: old.id, text: 'Posted by the first webhook, edited' });
  check(await until(async () => /webhook that posted it was deleted\. Edit the copy in Discord by hand/.test(((await call(admin, '/api/p/solar/index')).j.meta.discord || {}).lastError || '')), 'an edit whose Discord copy came from a deleted webhook puts a Profile error saying to edit it by hand');
  check(dc.patches.length === p0b, 'and nothing is sent to the new webhook for it');

  // A portal message in a channel that isn't bridged stays in the portal.
  const n0 = dc.executes.length;
  await op(kai, { op: 'message', channel: 'circuitry', text: 'Not bridged' });
  await sleep(300);
  check(dc.executes.length === n0, 'a channel that isn\'t bridged never goes to Discord');

  // ---------- The 10-minute catch-up: Discord messages the listener missed, without duplicates, and a
  // portal message that didn't reach Discord.
  const missed = [said('Max', D_ALL, 'missed one'), said('Lee', D_ALL, 'missed two')];
  const known = said('Max', D_ALL, 'already in');
  await ev('MESSAGE_CREATE', known);
  said('Max', D_ALL, 'from the bot', { author: { id: APP, username: 'bot', bot: true } });
  said('Max', D_ALL, 'from our webhook', { webhook_id: x1.hook, author: { id: x1.hook, username: 'Kai', bot: true } });
  dc.failExecute = 1;
  const k3 = (await op(kai, { op: 'message', channel: 'all', text: 'This one fails the first time' })).j.result;
  await sleep(300);
  check(!(await chat(kai, 'all')).find((x) => x.id === k3.id).discord, 'a portal message Discord turned down has no Discord id yet');
  const s1 = await fetch(base + '/api/p/solar/discord/sync', { method: 'POST', headers: { 'X-Sync-Key': SYNC_KEY } }).then((r) => r.json());
  check(s1.bridge && s1.bridge.added === 2 && s1.bridge.read >= 5 && s1.bridge.deleted === 0 && s1.bridge.edited === 0, `the sync reads the bridged channel and adds only the messages it missed (${JSON.stringify(s1.bridge)})`);
  all = await chat(lee, 'all');
  check(missed.every((m) => all.filter((x) => x.discord && x.discord.id === m.id).length === 1) && all.filter((x) => x.discord && x.discord.id === known.id).length === 1, 'each missed message is in the portal once, and the one the listener sent isn\'t added again');
  check(all.find((x) => x.discord && x.discord.id === missed[1].id).author.key === keyOf(LEE), 'a missed message from a linked person is still theirs');
  check(await until(async () => !!(await chat(kai, 'all')).find((x) => x.id === k3.id).discord), 'the sync sends the portal message that didn\'t reach Discord');
  const s2 = await fetch(base + '/api/p/solar/discord/sync', { method: 'POST', headers: { 'X-Sync-Key': SYNC_KEY } }).then((r) => r.json());
  check(s2.bridge.read === 0 && s2.bridge.added === 0 && s2.bridge.sent === 0, `the next sync starts after its cursor and has nothing to do (${JSON.stringify(s2.bridge)})`);
  check((await ev('MESSAGE_CREATE', missed[0])).j.result === 'duplicate', 'the listener sending a message the sync already added is a duplicate');

  // Edits and deletes the listener missed: the sync rechecks the last 7 days of messages from Discord.
  const mE = said('Max', D_ALL, 'two photos', { attachments: [{ id: '5', filename: 'a.jpg', url: `${CDN}/a.jpg`, size: JPEG.length }, { id: '6', filename: 'b.jpg', url: `${CDN}/b.jpg`, size: JPEG.length }] });
  const mD = said('Max', D_ALL, 'delete me later');
  await ev('MESSAGE_CREATE', mE); await ev('MESSAGE_CREATE', mD);
  all = await chat(lee, 'all');
  const pE = all.find((x) => x.discord && x.discord.id === mE.id), pD = all.find((x) => x.discord && x.discord.id === mD.id);
  check(pE.files.length === 2, 'a message with two photos comes in with both');
  const bFile = pE.files.find((f) => f.name === 'b.jpg');
  Object.assign(mE, { content: 'one photo now', edited_timestamp: new Date().toISOString(), attachments: [mE.attachments[0]] });
  hist(D_ALL).splice(hist(D_ALL).indexOf(mD), 1);
  const s3 = await fetch(base + '/api/p/solar/discord/sync', { method: 'POST', headers: { 'X-Sync-Key': SYNC_KEY } }).then((r) => r.json());
  all = await chat(lee, 'all');
  const pE2 = all.find((x) => x.id === pE.id), pD2 = all.find((x) => x.id === pD.id);
  check(s3.bridge.edited === 1 && s3.bridge.deleted === 1, `the sync finds the edit and the delete the listener missed (${JSON.stringify(s3.bridge)})`);
  check(pE2.text === 'one photo now' && pE2.files.length === 1 && pE2.files[0].name === 'a.jpg' && pD2.deleted === true, 'the edit is applied, the photo the edit took off is gone, and the deleted message is deleted');
  check((await fetch(`${base}/api/p/solar/file/${bFile.holder}/${bFile.id}`, { headers: H(kai) })).status === 404, 'the removed photo\'s file is deleted too');
  check(dc.reads.some((q) => /^\?limit=100(&before=\d+)?$/.test(q)), 'the recheck reads the channel newest first, 100 at a time');

  // A webhook post that went out but whose id was never saved: the resend finds it instead of posting again.
  dc.recordExecutes = true; dc.noIdOnce = 1;
  const k4 = (await op(kai, { op: 'message', channel: 'all', text: 'Posted once, id lost' })).j.result;
  await until(() => dc.executes.some((x) => x.content === 'Posted once, id lost'));
  await sleep(200);
  check(!(await chat(kai, 'all')).find((x) => x.id === k4.id).discord, 'the portal message has no Discord id when Discord\'s answer had none');
  await fetch(base + '/api/p/solar/discord/sync', { method: 'POST', headers: { 'X-Sync-Key': SYNC_KEY } }).then((r) => r.json());
  const k4m = (await chat(kai, 'all')).find((x) => x.id === k4.id);
  check(dc.executes.filter((x) => x.content === 'Posted once, id lost').length === 1 && k4m.discord && k4m.discord.id === dc.executes.find((x) => x.content === 'Posted once, id lost').id, 'the sync finds the post in the channel and keeps its id, instead of posting it twice');
  dc.recordExecutes = false;

  // A Discord message that fails on 2 syncs in a row is skipped, and the channel moves on.
  hist(D_ALL).push({ ...said('Max', D_ALL, 'I fail', {}, false), id: FAIL_ID }, { ...said('Max', D_ALL, 'after the failing one', {}, false), id: AFTER_FAIL_ID });
  const f1 = await fetch(base + '/api/p/solar/discord/sync', { method: 'POST', headers: { 'X-Sync-Key': SYNC_KEY } }).then((r) => r.json());
  check(f1.bridge.errors === 1 && f1.bridge.skipped === 0 && !(await chat(lee, 'all')).some((x) => x.discord && x.discord.id === AFTER_FAIL_ID), 'the first failure stops the channel before that message');
  const f2 = await fetch(base + '/api/p/solar/discord/sync', { method: 'POST', headers: { 'X-Sync-Key': SYNC_KEY } }).then((r) => r.json());
  check(f2.bridge.skipped === 1 && f2.bridge.added === 1 && (await chat(lee, 'all')).some((x) => x.discord && x.discord.id === AFTER_FAIL_ID), `the second sync in a row skips it and adds the next one (${JSON.stringify(f2.bridge)})`);
  check(/skipped a Discord message it couldn't add on 2 syncs in a row/.test(((await call(admin, '/api/p/solar/index')).j.meta.discord || {}).lastError || ''), 'the skip is on the Profile page with a link to the message');

  // ---------- Metrics: linked people's Discord messages count as their chat; others count for teams only.
  await ev('MESSAGE_CREATE', said('Max', D_SOFT, 'from Max in software'));
  const tx = (await call(admin, '/api/p/solar/metrics?by=team')).j.rows.find((r) => r.team === 'software');
  check(tx && tx.chat === 2, `Software's chat counts Lee's portal message and Max's Discord message (${tx && tx.chat})`);
  const mx = (await call(admin, '/api/p/solar/metrics?by=person')).j;
  const leeRow = mx.rows.find((r) => r.key === keyOf(LEE));
  check(leeRow && leeRow.chat >= 3, `Lee's Discord messages count as Lee's chat (${leeRow && leeRow.chat}: two from Discord, one in Software)`);
  check(!mx.rows.some((r) => r.key === keyOf(botEmail(solar))), 'messages from people who aren\'t linked aren\'t anyone\'s row');
  const raw = await fetch(`${base}/api/p/solar/metrics/events?date=${P.today(solar)}`, { headers: H(admin) }).then((r) => r.text());
  const evs = raw.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  check(evs.some((e) => e.op === 'message' && e.key === keyOf(LEE) && e.via === 'person' && e.meta && e.meta.discord === true), 'a linked person\'s Discord message is recorded with meta.discord');
  check(evs.some((e) => e.op === 'message' && e.key === null && e.via === 'discord' && e.meta && e.meta.discord === true), 'someone else\'s is recorded for teams only');
  check(!raw.includes('missed one') && !raw.includes(UID.Max), 'no Discord text or ids reach the metrics log');

  // ---------- Offline status after the live window passes, and a restart keeps the last time heard.
  // ---------- Pointing Everyone at another Discord channel: that channel's history isn't copied in.
  const D_ALL2 = '900000000000000021';
  const before2 = said('Max', D_ALL2, 'said before the bridge pointed here');
  await sleep(30);
  await stop(); await start({ DISCORD_CHANNELS_SOLAR: JSON.stringify({ ...CH, bridge: { ...CH.bridge, all: D_ALL2 } }) });
  const r1 = await fetch(base + '/api/p/solar/discord/sync', { method: 'POST', headers: { 'X-Sync-Key': SYNC_KEY } }).then((r) => r.json());
  check(r1.bridge.added === 0 && !(await chat(lee, 'all')).some((x) => x.discord && x.discord.id === before2.id), `a new target's earlier messages aren't imported (${JSON.stringify(r1.bridge)})`);
  const after2 = said('Max', D_ALL2, 'said after');
  const r2 = await fetch(base + '/api/p/solar/discord/sync', { method: 'POST', headers: { 'X-Sync-Key': SYNC_KEY } }).then((r) => r.json());
  check(r2.bridge.added === 1 && (await chat(lee, 'all')).some((x) => x.discord && x.discord.id === after2.id), 'messages after the change come in');

  await stop(); await start({ DISCORD_BRIDGE_LIVE_MS: '300' });
  await sleep(400);
  const st2 = (await call(lee, '/api/p/solar')).j.project.discordBridge;
  check(st2.live === false && typeof st2.since === 'string' && /^Chat bridge: listener offline since .+; messages catch up every 10 minutes$/.test(DC.bridgeLines({ discordBridge: st2, teams: solar.teams }).status), `a restarted relay remembers when it last heard from the listener and says it's offline (${st2.since})`);
  await ev('heartbeat');
  check((await call(lee, '/api/p/solar')).j.project.discordBridge.live === true, 'a heartbeat makes it live again');
  // After a restart the webhook is still known: no new one is made.
  const made = dc.hookMade.length;
  await op(kai, { op: 'message', channel: 'all', text: 'After a restart' });
  check(await until(() => dc.executes.some((x) => x.content === 'After a restart')) && dc.hookMade.length === made, 'after a restart the relay posts with the webhook it already had');
} finally {
  await stop();
  discord.close();
}
// ---------- The deck index lists decks only: no rooms from the project club (p-dbridge, p-dtwin, p-dlog).
{
  const { readFileSync, existsSync } = await import('node:fs');
  const f = join(DIR, 'index', 'decks.json');
  const decks = existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')).decks || {} : {};
  check(existsSync(join(DIR, 'ydocs', 'solar--p-dbridge.json')) && existsSync(join(DIR, 'ydocs', 'solar--p-dtwin-' + P.monthOf(solar) + '.json')), 'the relay-only rooms were saved');
  check(!Object.values(decks).some((d) => d.club === 'solar'), `and no project-club room is in the deck index (${Object.keys(decks).join(', ') || 'none'})`);
}
if (fails.length) { console.error(`\n${fails.length} bridge check(s) failed`); process.exit(1); }
console.log('\nbridge checks passed');
process.exit(0);
