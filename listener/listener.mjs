// The chat bridge's listener (PORTAL.md "Chat bridge"): holds the bot's gateway connection and forwards
// message creates, edits, and deletes in bridged channels to the relay, plus message creates in the
// intake channels (#updates and the team channels, PORTAL.md "Discord"), so the relay can put 👀 on them
// right away. It keeps no data: both channel lists come from the relay (GET <relay>/discord/bridge-config,
// at start and every 10 minutes), and each event waits in a small in-memory queue only until the relay
// takes it.
//
//   POST <relay>/discord/events  {t, d, at}      one event, oldest first, X-Bridge-Key
//   POST <relay>/discord/events  {heartbeat: true}  every 2 minutes, so the Profile page can say it's live
//   POST <relay>/discord/intake  {}              once intake channels have been quiet for 30 seconds
//                                               after a person's new message (debounceMs), so a burst
//                                               is sorted in one run; one call at a time
//
// The debounce lives here, not in the relay, because the listener is always on: Cloud Run takes the CPU
// away from the relay between requests, so a timer there could stall. A trigger the relay doesn't take
// is not retried; the 10-minute sync picks those messages up.
//
// A relay that is down gets the event again with backoff (1 s doubling to 60 s). The queue holds 500
// events; past that the oldest is dropped, and an event older than 10 minutes is dropped too (the relay's
// 10-minute catch-up reads it from Discord instead). Each drop is logged.
import { createGateway, INTENTS } from './gateway.mjs';

const UA = 'DiscordBot (https://github.com/Sam-T-G/solar-tracker, 1.0)';
// Only what the relay reads (lib/bridge.mjs): no embeds, components, or anything else Discord sends.
const pick = (o, keys) => { const out = {}; for (const k of keys) if (o && o[k] !== undefined) out[k] = o[k]; return out; };
const user = (u) => (u ? pick(u, ['id', 'username', 'global_name', 'bot']) : undefined);
export function trim(t, d) {
  if (t === 'MESSAGE_DELETE') return pick(d, ['id', 'channel_id', 'guild_id']);
  if (t === 'MESSAGE_DELETE_BULK') return pick(d, ['ids', 'channel_id', 'guild_id']);
  return {
    ...pick(d, ['id', 'channel_id', 'guild_id', 'type', 'content', 'timestamp', 'edited_timestamp', 'webhook_id', 'application_id']),
    author: user(d.author),
    ...(d.member ? { member: pick(d.member, ['nick']) } : {}),
    mentions: (d.mentions || []).map((m) => ({ ...user(m), ...(m.member ? { member: pick(m.member, ['nick']) } : {}) })),
    attachments: (d.attachments || []).map((a) => pick(a, ['id', 'filename', 'url', 'size', 'width', 'height', 'content_type'])),
    ...(d.message_reference ? { message_reference: pick(d.message_reference, ['message_id', 'channel_id']) } : {}),
    ...(d.message_snapshots ? { message_snapshots: d.message_snapshots.map((x) => ({ message: pick(x && x.message, ['content', 'attachments']) })) } : {}),
  };
}

export function startListener({
  relayUrl, bridgeKey, token,
  apiBase = 'https://discord.com/api/v10', gatewayUrl = null, WebSocketImpl = globalThis.WebSocket,
  configMs = 600000, heartbeatMs = 120000, maxAgeMs = 600000, queueMax = 500,
  retryMs = (n) => Math.min(60000, 1000 * 2 ** n), now = () => Date.now(), log = (s) => console.log(s), exit = (code) => process.exit(code),
  authRetryMs = 15 * 60000,
  intents = INTENTS.GUILDS | INTENTS.GUILD_MESSAGES | INTENTS.MESSAGE_CONTENT, gatewayOptions = {},
  debounceMs = 30000, intakeTimeoutMs = 10 * 60000,
} = {}) {
  if (!relayUrl || !bridgeKey || !token) throw new Error('RELAY_URL, BRIDGE_KEY, and DISCORD_TOKEN have to be set');
  const relay = relayUrl.replace(/\/$/, '');
  const st = { channels: {}, webhooks: new Set(), intake: new Set(), queue: [], sending: false, tries: 0, timers: [], gw: null, stopped: false, botId: null, appId: null, dropped: 0, debounce: null, running: false, again: false, triggers: 0 };
  const headers = { 'X-Bridge-Key': bridgeKey, 'Content-Type': 'application/json' };
  const wait = (ms) => new Promise((ok) => { const t = setTimeout(ok, ms); st.timers.push(t); });

  async function loadConfig() {
    const r = await fetch(relay + '/discord/bridge-config', { headers, signal: AbortSignal.timeout(15000) });
    if (r.status === 401) throw Object.assign(new Error('the relay turned down the bridge key (401)'), { status: 401 });
    if (!r.ok) throw new Error(`the relay answered ${r.status}`);
    const j = await r.json();
    st.channels = j && j.channels && typeof j.channels === 'object' ? j.channels : {};
    st.webhooks = new Set((j && j.webhooks) || []);
    st.intake = new Set(((j && j.intake) || []).map(String));
    return Object.keys(st.channels).length;
  }

  // Which events go to the relay: creates and edits in a bridged channel that aren't the bot's own posts or
  // the portal's webhook posts coming back (a webhook id the relay listed, or any webhook owned by our
  // application, which Discord marks with application_id); deletes in a bridged channel; and creates by a
  // person (no bot, no webhook) in an intake channel. Nothing else.
  const bridged = (d) => !!(d && st.channels[d.channel_id]);
  const person = (d) => !!(d && d.author && !d.author.bot && !d.webhook_id && !(st.botId && d.author.id === st.botId));
  const forIntake = (t, d) => t === 'MESSAGE_CREATE' && !!d && st.intake.has(String(d.channel_id)) && person(d);
  function wanted(t, d) {
    if (forIntake(t, d)) return true;
    if (!bridged(d)) return false;
    if (t === 'MESSAGE_DELETE' || t === 'MESSAGE_DELETE_BULK') return true;
    if (t !== 'MESSAGE_CREATE' && t !== 'MESSAGE_UPDATE') return false;
    if (d.webhook_id && (st.webhooks.has(String(d.webhook_id)) || (st.appId && String(d.application_id || '') === st.appId))) return false;
    if (d.author && st.botId && d.author.id === st.botId) return false;
    return true;
  }
  function onDispatch(t, d) {
    if (!wanted(t, d)) return;
    if (forIntake(t, d)) arm();
    st.queue.push({ t, d: trim(t, d), at: now() });
    if (st.queue.length > queueMax) {
      const gone = st.queue.splice(0, st.queue.length - queueMax);
      st.dropped += gone.length;
      log(`queue full (${queueMax}): dropped the ${gone.length} oldest event(s); the relay's 10-minute catch-up reads new messages from Discord`);
    }
    pump();
  }

  // One event at a time, oldest first, so an edit never lands before its message.
  async function pump() {
    if (st.sending || st.stopped) return;
    st.sending = true;
    try {
      while (st.queue.length && !st.stopped) {
        const ev = st.queue[0];
        if (now() - ev.at > maxAgeMs) {
          st.queue.shift(); st.dropped++;
          log(`dropped a ${ev.t} older than ${Math.round(maxAgeMs / 60000)} minutes; the relay's catch-up reads new messages from Discord`);
          continue;
        }
        let ok = false, status = 0;
        try {
          const r = await fetch(relay + '/discord/events', { method: 'POST', headers, body: JSON.stringify({ t: ev.t, d: ev.d, at: new Date(ev.at).toISOString() }), signal: AbortSignal.timeout(30000) });
          status = r.status; ok = r.ok;
          await r.text().catch(() => '');
        } catch (e) { status = 0; log(`relay did not answer (${e.message}); trying again`); }
        if (ok) { st.queue.shift(); st.tries = 0; continue; }
        // A request the relay will never take (bad key, bad body) isn't sent again.
        if (status === 400 || status === 401 || status === 403 || status === 413) { st.queue.shift(); st.dropped++; log(`relay refused a ${ev.t} (${status}); dropped`); continue; }
        if (status) log(`relay answered ${status}; trying again`);
        await wait(retryMs(st.tries++));
      }
    } finally { st.sending = false; }
  }

  // The intake trigger: each new person's message in an intake channel restarts a debounceMs timer; when
  // it runs out, the relay is asked to sort what came in. The call waits until the relay has taken every
  // queued event (so 👀 is on before the run ends), and only one call is out at a time; a message during
  // a call means one more call after it.
  function arm() {
    if (st.stopped) return;
    clearTimeout(st.debounce);
    st.debounce = setTimeout(fire, debounceMs);
  }
  async function fire() {
    st.debounce = null;
    if (st.stopped) return;
    if (st.running) { st.again = true; return; }
    if (st.queue.length || st.sending) { st.debounce = setTimeout(fire, 1000); return; }
    st.running = true; st.triggers++;
    try {
      const r = await fetch(relay + '/discord/intake', { method: 'POST', headers, body: '{}', signal: AbortSignal.timeout(intakeTimeoutMs) });
      const j = await r.json().catch(() => null);
      if (!r.ok) log(`intake: relay answered ${r.status}${j && j.error ? ` (${j.error})` : ''}; the 10-minute sync picks the messages up`);
      else if (j && j.error) log(`intake: ${j.error}`);
    } catch (e) { log(`intake: relay did not answer (${e.message}); the 10-minute sync picks the messages up`); }
    finally {
      st.running = false;
      if (st.again && !st.stopped) { st.again = false; if (!st.debounce) fire(); }
    }
  }

  async function heartbeat() {
    try { const r = await fetch(relay + '/discord/events', { method: 'POST', headers, body: '{"heartbeat":true}', signal: AbortSignal.timeout(15000) }); await r.text().catch(() => ''); if (!r.ok) log(`heartbeat: relay answered ${r.status}`); }
    catch (e) { log(`heartbeat: relay did not answer (${e.message})`); }
  }

  async function gatewayUrlNow() {
    if (gatewayUrl) return gatewayUrl;
    try {
      const r = await fetch(apiBase + '/gateway/bot', { headers: { Authorization: 'Bot ' + token, 'User-Agent': UA }, signal: AbortSignal.timeout(15000) });
      if (r.status === 401) { log('Discord turned down the bot token (401 from /gateway/bot). Not starting.'); exit(78); return null; }
      if (r.ok) { const j = await r.json(); if (j && j.url) return j.url; }
    } catch (e) { log(`GET /gateway/bot failed (${e.message}); using the default gateway address`); }
    return 'wss://gateway.discord.gg';
  }

  const ready = (async () => {
    // The channel map first: without it nothing can be forwarded. A relay that's down is asked again with
    // backoff. A 401 is asked again too for 15 minutes (the relay may still be deploying a new key), then
    // the listener stops with 78 and systemd shows it as failed.
    let first401 = null;
    for (let n = 0; !st.stopped; n++) {
      try { const k = await loadConfig(); log(`bridge config: ${k} channel(s), ${st.intake.size} intake channel(s)`); break; }
      catch (e) {
        if (e.status === 401) {
          first401 = first401 ?? now();
          if (now() - first401 >= authRetryMs) { log('The relay turned down BRIDGE_KEY for 15 minutes. Check the discord-bridge-key-solar secret, then restart the listener.'); exit(78); return; }
          log('The relay turned down BRIDGE_KEY; asking again (it may still be deploying a new key)');
        } else log(`bridge config failed (${e.message}); trying again`);
        await wait(retryMs(n));
      }
    }
    if (st.stopped) return;
    const url = await gatewayUrlNow();
    if (!url || st.stopped) return;
    st.gw = createGateway({
      token, intents, url, WebSocketImpl, log,
      onReady: ({ botId, appId }) => { st.botId = botId; if (appId) st.appId = String(appId); },
      onDispatch,
      onFatal: (code, why) => { log(`stopping: ${why}`); stop(); exit(78); },
      ...gatewayOptions,
    });
    st.gw.start();
    st.timers.push(setInterval(() => loadConfig().catch((e) => log(`bridge config refresh failed (${e.message}); keeping the last one`)), configMs));
    st.timers.push(setInterval(heartbeat, heartbeatMs));
    heartbeat();
  })();

  function stop() {
    st.stopped = true;
    clearTimeout(st.debounce);
    for (const t of st.timers) { clearTimeout(t); clearInterval(t); }
    if (st.gw) st.gw.stop();
  }
  return { ready, stop, get queue() { return st.queue; }, get channels() { return st.channels; }, get intake() { return st.intake; }, get dropped() { return st.dropped; }, get triggers() { return st.triggers; }, get gateway() { return st.gw; } };
}
