// node listener/test.mjs: the chat bridge's listener against a fake Discord gateway (a `ws` server, from
// the relay's own node_modules) and a fake relay. Covers hello, identify, heartbeats and ACKs, a missed
// ACK (reconnect and resume), op 7, op 9 both ways, forwarding only bridged channels, a relay that is down
// and then up (queued delivery, the 10-minute age limit, the queue cap), the relay heartbeat, the config
// refresh, the intake channels (creates forwarded for 👀, and the debounced call that sorts them), and the
// close codes and bad key that stop it. Every id and token here is made up.
import { createServer } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { WebSocketServer } from 'ws';
import { startListener, trim } from './listener.mjs';
import { INTENTS } from './gateway.mjs';
import { readSecrets } from './secrets.mjs';

const fails = [];
const check = (ok, m) => { console.log((ok ? '  ok   ' : '  FAIL ') + m); if (!ok) fails.push(m); };
const until = async (f, ms = 4000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await f()) return true; await sleep(10); } return false; };
const listen = (s) => new Promise((ok) => s.listen(0, '127.0.0.1', () => ok(s.address().port)));

const TOKEN = 'test-bot-token', KEY = 'test-bridge-key', BOT = '700000000000000001', APP = '700000000000000002';
const C1 = '900000000000000010', C2 = '900000000000000011', C3 = '900000000000000012', HOOK = '600000000000000001', OTHER_HOOK = '600000000000000002';
const HB = 120;

// ---------- The fake gateway. Each connection: {path, got: [payloads], closeCode, ack}.
const gw = { conns: [], ack: true };
const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
await new Promise((ok) => wss.on('listening', ok));
const GW = `ws://127.0.0.1:${wss.address().port}`;
let seq = 0;
wss.on('connection', (ws, req) => {
  const c = { ws, path: req.url, got: [], closeCode: null, ack: gw.ack };
  gw.conns.push(c);
  ws.on('message', (raw) => {
    const m = JSON.parse(raw.toString());
    c.got.push(m);
    if (m.op === 1 && c.ack) ws.send(JSON.stringify({ op: 11 }));
    if (m.op === 2) ws.send(JSON.stringify({ op: 0, t: 'READY', s: ++seq, d: { session_id: 'sess-' + gw.conns.length, resume_gateway_url: GW + '/resume', user: { id: BOT, username: 'bot', bot: true }, application: { id: APP, flags: 0 } } }));
    if (m.op === 6) ws.send(JSON.stringify({ op: 0, t: 'RESUMED', s: ++seq, d: {} }));
  });
  ws.on('close', (code) => { c.closeCode = code; });
  ws.send(JSON.stringify({ op: 10, d: { heartbeat_interval: HB } }));
});
const last = () => gw.conns[gw.conns.length - 1];
const dispatch = (t, d) => last().ws.send(JSON.stringify({ op: 0, t, s: ++seq, d }));
const msg = (id, channel, extra = {}) => ({ id, channel_id: channel, guild_id: '900000000000000000', type: 0, content: 'hi ' + id, timestamp: new Date().toISOString(), edited_timestamp: null, author: { id: '800000000000000001', username: 'kai', global_name: 'Kai', bot: false }, mentions: [], attachments: [], embeds: [{ type: 'rich', title: 'not needed' }], components: [], ...extra });

// ---------- The fake relay and the bit of Discord's REST API the listener uses.
const relay = { events: [], beats: 0, configs: 0, down: false, tries: 0, channels: { [C1]: 'all' }, intake: [], keys: [], triggers: [], hold: null };
const http = createServer((req, res) => {
  let b = ''; req.on('data', (c) => { b += c; });
  req.on('end', () => {
    const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (req.url === '/api/v10/gateway/bot') return req.headers.authorization === 'Bot ' + TOKEN ? send(200, { url: GW, shards: 1, session_start_limit: { total: 1000, remaining: 999, reset_after: 1, max_concurrency: 1 } }) : send(401, { message: '401: Unauthorized' });
    relay.keys.push(req.headers['x-bridge-key']);
    if (req.headers['x-bridge-key'] !== KEY) return send(401, { error: 'wrong bridge key' });
    if (req.url === '/discord/bridge-config') { relay.configs++; return send(200, { channels: relay.channels, webhooks: [HOOK], intake: relay.intake }); }
    if (req.url === '/discord/intake' && req.method === 'POST') {
      const t = { at: Date.now(), events: relay.events.length, done: false };
      relay.triggers.push(t);
      const answer = () => { t.done = true; send(200, { read: 0 }); };
      if (relay.hold) relay.hold.then(answer); else answer();
      return;
    }
    if (req.url === '/discord/events') {
      const j = JSON.parse(b);
      if (j.heartbeat) { relay.beats++; return send(200, { ok: true }); }
      relay.tries++;
      if (relay.down) return send(503, { error: 'down' });
      relay.events.push(j); return send(200, { ok: true, result: 'created' });
    }
    send(404, {});
  });
});
const RELAY = `http://127.0.0.1:${await listen(http)}`;

const logs = [];
let clock = 0, exits = [];
const opts = (extra = {}) => ({
  relayUrl: RELAY, bridgeKey: KEY, token: TOKEN, apiBase: RELAY + '/api/v10',
  configMs: 300, heartbeatMs: 200, retryMs: () => 40, now: () => Date.now() + clock,
  log: (s) => logs.push(s), exit: (code) => exits.push(code),
  gatewayOptions: { backoffMs: () => 30, invalidSessionMs: () => 30 }, ...extra,
});

// ---------- Trimming: only what the relay reads.
{
  const t = trim('MESSAGE_CREATE', msg('1', C1, { member: { nick: 'Kai K', roles: ['1'] }, mentions: [{ id: '2', username: 'ana', global_name: 'Ana', member: { nick: 'A', roles: [] } }], attachments: [{ id: '3', filename: 'a.jpg', url: 'https://cdn.discordapp.com/a.jpg', size: 9, proxy_url: 'x', width: 1, height: 1 }] }));
  check(!('embeds' in t) && !('components' in t) && t.member.nick === 'Kai K' && !('roles' in t.member) && t.mentions[0].member.nick === 'A' && !('proxy_url' in t.attachments[0]) && t.content === 'hi 1', 'an event is trimmed to what the relay reads (no embeds, components, roles, or proxy links)');
  check(JSON.stringify(trim('MESSAGE_DELETE', { id: '1', channel_id: C1, guild_id: 'g', extra: 1 })) === JSON.stringify({ id: '1', channel_id: C1, guild_id: 'g' }), 'a delete keeps its id and channel');
}

// ---------- Connect: hello, identify, heartbeats with the sequence number, ACKs.
const l = startListener(opts());
check(await until(() => gw.conns.length === 1 && last().got.some((m) => m.op === 2)), 'the listener fetches the bridge config, then connects and identifies');
{
  const id = last().got.find((m) => m.op === 2);
  check(id.d.token === TOKEN && id.d.intents === (INTENTS.GUILDS | INTENTS.GUILD_MESSAGES | INTENTS.MESSAGE_CONTENT) && id.d.intents === 33281 && id.d.properties.os === 'linux', `identify sends the token and intents GUILDS | GUILD_MESSAGES | MESSAGE_CONTENT (${id.d.intents})`);
  check(last().path === '/?v=10&encoding=json', `the first connection goes to the URL from /gateway/bot with v=10 and JSON (${last().path})`);
  check(await until(() => last().got.filter((m) => m.op === 1).length >= 3), 'heartbeats keep coming every heartbeat_interval while ACKed');
  check(last().got.filter((m) => m.op === 1).every((m) => m.d === null || typeof m.d === 'number') && last().got.filter((m) => m.op === 1).slice(-1)[0].d === seq, 'each heartbeat carries the last sequence number');
  check(relay.keys.every((k) => k === KEY), 'every call to the relay carries X-Bridge-Key');
}

// ---------- Forwarding: only bridged channels, never the bot's own posts or the portal's webhook.
{
  dispatch('MESSAGE_CREATE', msg('1001', C1));
  dispatch('MESSAGE_CREATE', msg('1002', C2));
  dispatch('MESSAGE_CREATE', msg('1003', C1, { author: { id: BOT, username: 'bot', bot: true } }));
  dispatch('MESSAGE_CREATE', msg('1004', C1, { webhook_id: HOOK, author: { id: HOOK, username: 'Ana', bot: true } }));
  dispatch('MESSAGE_CREATE', msg('1005', C1, { webhook_id: OTHER_HOOK, author: { id: OTHER_HOOK, username: 'GitHub', bot: true } }));
  dispatch('MESSAGE_CREATE', msg('1006', C1, { webhook_id: '600000000000000003', application_id: APP, author: { id: '600000000000000003', username: 'Ana', bot: true } }));
  dispatch('MESSAGE_UPDATE', msg('1001', C1, { content: 'hi again', edited_timestamp: new Date().toISOString() }));
  dispatch('MESSAGE_DELETE', { id: '1001', channel_id: C1, guild_id: '900000000000000000' });
  dispatch('MESSAGE_DELETE', { id: '1002', channel_id: C2, guild_id: '900000000000000000' });
  dispatch('TYPING_START', { channel_id: C1, user_id: '1' });
  dispatch('GUILD_CREATE', { id: '900000000000000000' });
  check(await until(() => relay.events.length >= 4), 'bridged events reach the relay');
  await sleep(150);
  check(relay.events.map((e) => `${e.t}:${e.d.id}`).join() === 'MESSAGE_CREATE:1001,MESSAGE_CREATE:1005,MESSAGE_UPDATE:1001,MESSAGE_DELETE:1001', `only bridged channels, in order, without the bot's posts or the portal's webhooks (a listed id, or any webhook owned by the bot's application) (${relay.events.map((e) => `${e.t}:${e.d.id}`).join()})`);
  check(relay.events.every((e) => !('embeds' in e.d) && typeof e.at === 'string'), 'each forwarded event is trimmed and says when it was received');
}

// ---------- Discord asks for a reconnect (op 7): resume on resume_gateway_url.
{
  const n = gw.conns.length, s0 = seq;
  last().ws.send(JSON.stringify({ op: 7, d: null }));
  check(await until(() => gw.conns.length === n + 1 && last().got.some((m) => m.op === 6)), 'op 7: the listener reconnects and sends Resume');
  const r = last().got.find((m) => m.op === 6);
  check(last().path === '/resume/?v=10&encoding=json' && r.d.session_id === 'sess-1' && r.d.seq === s0 && r.d.token === TOKEN && !last().got.some((m) => m.op === 2), `Resume goes to resume_gateway_url with the session and last sequence, and doesn't identify (${last().path}, seq ${r.d.seq})`);
  check(await until(() => gw.conns[n - 1].closeCode !== null) && ![1000, 1001].includes(gw.conns[n - 1].closeCode), `the old connection closes with a code that keeps the session (${gw.conns[n - 1].closeCode})`);
}

// ---------- A missed heartbeat ACK: close with a non-1000 code, reconnect, resume.
{
  const n = gw.conns.length;
  last().ack = false;
  check(await until(() => gw.conns.length === n + 1 && last().got.some((m) => m.op === 6), 3000), 'no ACK since the last heartbeat: the listener reconnects and resumes');
  check(gw.conns[n - 1].closeCode === 4000, `the zombied connection closed with 4000, not 1000 or 1001 (${gw.conns[n - 1].closeCode})`);
  check(logs.some((s) => /no heartbeat ACK/.test(s)), 'the missed ACK is logged');
}

// ---------- Invalid session: d false identifies again on the cached URL; d true resumes.
{
  let n = gw.conns.length;
  last().ws.send(JSON.stringify({ op: 9, d: false }));
  check(await until(() => gw.conns.length === n + 1 && last().got.some((m) => m.op === 2)), 'op 9 false: the listener identifies again');
  check(last().path === '/?v=10&encoding=json' && !last().got.some((m) => m.op === 6), 'and does it on the cached gateway URL, not the resume URL');
  await until(() => last().got.some((m) => m.op === 1));
  n = gw.conns.length;
  last().ws.send(JSON.stringify({ op: 9, d: true }));
  check(await until(() => gw.conns.length === n + 1 && last().got.some((m) => m.op === 6)), 'op 9 true: the listener resumes');
  check(last().got.find((m) => m.op === 6).d.session_id === `sess-${n}`, 'with the session from the last Ready');
}

// ---------- A close the session survives (no code from Discord's side, 4000): reconnect and resume.
{
  const n = gw.conns.length;
  last().ws.close(4000, 'test');
  check(await until(() => gw.conns.length === n + 1 && last().got.some((m) => m.op === 6)), 'a 4000 close from Discord: reconnect and resume');
  const m = gw.conns.length;
  last().ws.close(4009, 'session timed out');
  check(await until(() => gw.conns.length === m + 1 && last().got.some((x) => x.op === 2)), 'a 4009 close: a new session (identify)');
}

// ---------- The relay down, then up: events wait in order and all arrive.
{
  relay.events.length = 0; relay.down = true; relay.tries = 0;
  dispatch('MESSAGE_CREATE', msg('2001', C1));
  dispatch('MESSAGE_CREATE', msg('2002', C1));
  check(await until(() => relay.tries >= 3), 'a relay that answers 503 gets the event again');
  check(l.queue.length === 2 && relay.events.length === 0, 'meanwhile the events wait in the queue');
  relay.down = false;
  check(await until(() => relay.events.length === 2), 'once the relay is back, the queued events arrive');
  check(relay.events.map((e) => e.d.id).join() === '2001,2002' && l.queue.length === 0, 'in the order they happened, and the queue empties');
}

// ---------- The 10-minute age limit and the 500-event cap (smaller here).
{
  relay.events.length = 0; relay.down = true;
  dispatch('MESSAGE_CREATE', msg('3001', C1));
  await until(() => relay.tries > 0 && l.queue.length === 1);
  clock = 11 * 60000;
  relay.down = false;
  check(await until(() => l.queue.length === 0), 'an event that waited over 10 minutes leaves the queue');
  check(relay.events.length === 0 && logs.some((s) => /older than 10 minutes/.test(s)), 'without being sent, and the drop is logged');
  clock = 0;
}
// ---------- The relay heartbeat, and the channel list refreshed from the relay.
{
  const beats = relay.beats, configs = relay.configs;
  check(await until(() => relay.beats >= beats + 2), 'the listener POSTs a heartbeat to the relay on its interval');
  relay.channels = { [C1]: 'all', [C3]: 'software' };
  check(await until(() => relay.configs > configs + 1 && l.channels[C3] === 'software'), 'the bridge config is fetched again on its interval');
  relay.events.length = 0;
  dispatch('MESSAGE_CREATE', msg('5001', C3));
  check(await until(() => relay.events.some((e) => e.d.id === '5001')), 'a channel added on the relay is forwarded after the refresh');
}

// ---------- A close code that must not be retried: exit non-zero, no reconnect.
{
  const n = gw.conns.length;
  exits = [];
  last().ws.close(4004, 'Authentication failed.');
  check(await until(() => exits.length === 1), 'close 4004: the listener exits');
  await sleep(200);
  check(exits[0] === 78 && gw.conns.length === n && logs.some((s) => /4004/.test(s)), `with exit code 78 (systemd won't restart it), no new connection, and the reason logged (${exits[0]})`);
  l.stop();
}
{
  const small = startListener(opts({ queueMax: 3, heartbeatMs: 100000, configMs: 100000 }));
  await until(() => gw.conns.length && last().got.some((m) => m.op === 2) && small.gateway && small.gateway.botId);
  relay.down = true; relay.events.length = 0;
  for (const id of ['4001', '4002', '4003', '4004', '4005']) dispatch('MESSAGE_CREATE', msg(id, C1));
  await until(() => small.queue.length >= 3);
  await sleep(100);
  check(small.queue.length === 3 && small.queue[0].d.id === '4003' && logs.some((s) => /queue full/.test(s)), `past the cap the oldest events are dropped and it's logged (${small.queue.map((e) => e.d.id).join()})`);
  relay.down = false;
  await until(() => small.queue.length === 0);
  small.stop();
}

for (const code of [4010, 4011, 4012, 4013, 4014]) {
  exits = [];
  const x = startListener(opts({ heartbeatMs: 100000, configMs: 100000 }));
  await until(() => last().got.some((m) => m.op === 2) && x.gateway && x.gateway.botId);
  const n = gw.conns.length;
  last().ws.close(code, 'no');
  await until(() => exits.length === 1);
  await sleep(100);
  check(exits[0] === 78 && gw.conns.length === n, `close ${code}: exit 78 and no reconnect`);
  x.stop();
}
// ---------- The intake channels: #updates (not bridged) and a team channel that is also bridged.
{
  const UPD = '900000000000000013', DEB = 250;
  relay.channels = { [C3]: 'software' }; relay.intake = [UPD, C3]; relay.events.length = 0; relay.triggers.length = 0;
  const x = startListener(opts({ heartbeatMs: 100000, configMs: 100000, debounceMs: DEB }));
  await until(() => last().got.some((m) => m.op === 2) && x.gateway && x.gateway.botId);
  check(x.intake.has(UPD) && x.intake.has(C3) && !x.channels[UPD], 'the bridge config lists the intake channels apart from the bridged ones');
  dispatch('MESSAGE_CREATE', msg('6001', UPD));
  dispatch('MESSAGE_CREATE', msg('6002', UPD, { author: { id: BOT, username: 'bot', bot: true } }));
  dispatch('MESSAGE_CREATE', msg('6003', UPD, { author: { id: '800000000000000009', username: 'ci', bot: true } }));
  dispatch('MESSAGE_CREATE', msg('6004', UPD, { webhook_id: OTHER_HOOK, author: { id: OTHER_HOOK, username: 'GitHub', bot: true } }));
  dispatch('MESSAGE_UPDATE', msg('6001', UPD, { content: 'edited', edited_timestamp: new Date().toISOString() }));
  dispatch('MESSAGE_DELETE', { id: '6001', channel_id: UPD, guild_id: '900000000000000000' });
  dispatch('MESSAGE_CREATE', msg('6005', C3));
  dispatch('MESSAGE_UPDATE', msg('6005', C3, { content: 'edited', edited_timestamp: new Date().toISOString() }));
  check(await until(() => relay.events.length >= 3), 'intake events reach the relay');
  await sleep(100);
  check(relay.events.map((e) => `${e.t}:${e.d.id}`).join() === 'MESSAGE_CREATE:6001,MESSAGE_CREATE:6005,MESSAGE_UPDATE:6005', `#updates sends only a person's new messages (no bots, webhooks, edits, or deletes); a bridged team channel sends what it always did (${relay.events.map((e) => `${e.t}:${e.d.id}`).join()})`);
  check(relay.triggers.length === 0, 'the intake is not asked to run before the channels are quiet');
  check(await until(() => relay.triggers.length === 1, 2000), 'once they are quiet, the relay is asked to run the intake');
  const t0 = Date.now();
  for (const id of ['6101', '6102', '6103']) { dispatch('MESSAGE_CREATE', msg(id, id === '6102' ? C3 : UPD)); await sleep(DEB / 3); }
  check(await until(() => relay.triggers.length === 2, 2000) && relay.triggers[1].at - t0 >= DEB + (2 * DEB) / 3 - 30, `a burst across intake channels is one call, made after the last message's quiet period (${relay.triggers[1] && relay.triggers[1].at - t0} ms)`);
  check(relay.triggers[1].events >= relay.events.length, 'the call goes after the relay has taken every queued event, so 👀 is on first');
  await sleep(DEB * 2);
  check(relay.triggers.length === 2, 'nothing new, no more calls');
  dispatch('MESSAGE_CREATE', msg('6201', UPD, { author: { id: BOT, username: 'bot', bot: true } }));
  await sleep(DEB * 2);
  check(relay.triggers.length === 2, 'the bot\'s own post in #updates starts no run');
  // One call at a time: a message while the relay is still sorting means one more call after it.
  let release; relay.hold = new Promise((ok) => { release = ok; });
  dispatch('MESSAGE_CREATE', msg('6301', UPD));
  await until(() => relay.triggers.length === 3, 2000);
  dispatch('MESSAGE_CREATE', msg('6302', UPD));
  await sleep(DEB * 2);
  check(relay.triggers.length === 3, 'while a call is out, no second call goes');
  relay.hold = null; release();
  check(await until(() => relay.triggers.length === 4, 2000) && relay.triggers[2].done, 'when it finishes, one more call goes for the message that came in meanwhile');
  x.stop();
  relay.intake = [];
}
{
  exits = [];
  const configs = relay.configs, keysBefore = relay.keys.length;
  const bad = startListener(opts({ bridgeKey: 'nope', authRetryMs: 600 }));
  await sleep(300);
  check(exits.length === 0 && relay.keys.slice(keysBefore).filter((k) => k === 'nope').length >= 2, 'a bridge key the relay turns down is asked again for a while (the relay may still be deploying it)');
  await until(() => exits.length === 1);
  check(exits[0] === 78 && logs.some((s) => /turned down BRIDGE_KEY for 15 minutes/.test(s)) && relay.configs === configs, 'then the listener stops with exit 78');
  bad.stop();
}

// ---------- Reading the settings on the VM: retried through a metadata or Secret Manager outage; a secret
// the VM can't read stops it (78) after the give-up window.
{
  const md = { down: 2, calls: 0, secretStatus: 200, secretCalls: 0, auth: [] };
  const meta = createServer((req, res) => {
    const send = (code, body, type = 'text/plain') => { res.writeHead(code, { 'Content-Type': type }); res.end(body); };
    if (req.url.startsWith('/md/')) {
      md.calls++;
      if (req.headers['metadata-flavor'] !== 'Google') return send(403, 'no');
      if (md.down > 0) { md.down--; return send(503, 'down'); }
      const path = req.url.slice(4);
      if (path === 'instance/attributes/relay-url') return send(200, 'https://relay.example.test\n');
      if (path === 'project/project-id') return send(200, 'proj-test');
      if (path === 'instance/service-accounts/default/token') return send(200, JSON.stringify({ access_token: 'sa-token', expires_in: 3600 }), 'application/json');
    }
    const m = /^\/sm\/projects\/proj-test\/secrets\/([^/]+)\/versions\/latest:access$/.exec(req.url);
    if (m) {
      md.secretCalls++; md.auth.push(req.headers.authorization);
      if (md.secretStatus !== 200) return send(md.secretStatus, '{}', 'application/json');
      return send(200, JSON.stringify({ name: m[1], payload: { data: Buffer.from(m[1] === 'discord-bot-solar' ? 'tok-from-sm\n' : 'key-from-sm').toString('base64') } }), 'application/json');
    }
    send(404, 'nope');
  });
  const MB = `http://127.0.0.1:${await listen(meta)}`;
  const quiet = { metadataBase: MB + '/md/', secretsBase: MB + '/sm/', retryMs: () => 20, log: (s) => logs.push(s) };
  const got = await readSecrets({ env: {}, ...quiet });
  check(got.relayUrl === 'https://relay.example.test' && got.token === 'tok-from-sm' && got.bridgeKey === 'key-from-sm' && md.auth.every((a) => a === 'Bearer sa-token'), 'the VM reads the relay address from metadata and both secrets from Secret Manager with its own token');
  check(logs.some((s) => /settings not read yet \(metadata .*503\)/.test(s)), 'a metadata outage at start is retried, not a failed start');
  const env = await readSecrets({ env: { RELAY_URL: 'http://x', BRIDGE_KEY: 'k', DISCORD_TOKEN: 't' }, ...quiet });
  check(env.token === 't' && env.bridgeKey === 'k', 'locally, the environment is used as it is');
  md.secretStatus = 403;
  let clock2 = 0, err = null;
  await readSecrets({ env: {}, ...quiet, giveUpMs: 1000, now: () => clock2, wait: async () => { clock2 += 400; } }).catch((e) => { err = e; });
  check(err && err.code === 78 && /403/.test(err.message), 'a secret the VM can\'t read stops start-up with 78 after the give-up window');
  meta.close();
}

wss.close(); http.close();
if (fails.length) { console.error(`\n${fails.length} listener check(s) failed`); process.exit(1); }
console.log('\nlistener checks passed');
process.exit(0);
