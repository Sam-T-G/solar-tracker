// A raw Discord gateway client for one bot connection (no sharding: the bot is in one server). It uses
// Node 22's built-in WebSocket (stable since v22.4.0), so the listener has no dependencies.
//
// The rules it follows, from discord/discord-api-docs (developers/events/gateway.mdx and
// developers/topics/opcodes-and-status-codes.mdx):
//   - Connect to the URL from GET /gateway/bot with ?v=10&encoding=json, and keep it for fresh connects.
//   - Hello (op 10) gives heartbeat_interval. The first Heartbeat (op 1, d = last sequence number) goes
//     after heartbeat_interval * a random 0..1, then one every heartbeat_interval.
//   - If no Heartbeat ACK (op 11) came back since the last heartbeat, the connection is zombied: close it
//     with a code other than 1000 or 1001 (we use 4000, which keeps the session) and resume.
//   - op 1 from Discord asks for a heartbeat right away.
//   - Ready gives session_id and resume_gateway_url. Resume (op 6, {token, session_id, seq}) goes to
//     resume_gateway_url with the same version and encoding.
//   - Reconnect (op 7): reconnect and resume.
//   - Invalid Session (op 9): d true means the session may be resumed; false means identify again on a
//     fresh connection to the cached URL.
//   - Close codes 4004, 4010, 4011, 4012, 4013, and 4014 must not be retried (onFatal). 4007 and 4009 need
//     a new session. Anything else (or no code) reconnects and resumes when there is a session.
export const INTENTS = { GUILDS: 1 << 0, GUILD_MESSAGES: 1 << 9, GUILD_MESSAGE_REACTIONS: 1 << 10, MESSAGE_CONTENT: 1 << 15 };
export const FATAL = new Map([
  [4004, 'Discord turned down the bot token (4004 Authentication failed)'],
  [4010, 'Discord says the shard is invalid (4010)'],
  [4011, 'Discord says the bot needs sharding (4011)'],
  [4012, 'Discord says the API version is invalid (4012)'],
  [4013, 'Discord says the intents are invalid (4013)'],
  [4014, 'Discord says an intent is not allowed (4014): turn on Message Content Intent on the Bot page of the developer portal'],
]);
const NEW_SESSION = new Set([4007, 4009]);
const query = '?v=10&encoding=json';
const withQuery = (u) => String(u).replace(/\/?(\?.*)?$/, '') + '/' + query;

export function createGateway({ token, intents, url, WebSocketImpl = globalThis.WebSocket, onDispatch = () => {}, onFatal = () => {}, onReady = () => {}, log = console.log, random = Math.random, backoffMs = (n) => Math.min(60000, 1000 * 2 ** n), invalidSessionMs = () => 1000 + 4000 * random(), properties = { os: 'linux', browser: 'solar-listener', device: 'solar-listener' } }) {
  const st = { ws: null, gen: 0, seq: null, sessionId: null, resumeUrl: null, botId: null, appId: null, beat: null, firstBeat: null, acked: true, attempts: 0, stopped: false, retry: null, resumeNext: false };
  const send = (obj) => { try { st.ws && st.ws.readyState === 1 && st.ws.send(JSON.stringify(obj)); } catch (e) { log('gateway send failed: ' + e.message); } };
  const stopBeats = () => { clearTimeout(st.firstBeat); clearInterval(st.beat); st.firstBeat = st.beat = null; };
  const heartbeat = () => { st.acked = false; send({ op: 1, d: st.seq }); };

  function connect() {
    if (st.stopped) return;
    const gen = ++st.gen, resume = !!(st.sessionId && st.resumeNext);
    const target = resume && st.resumeUrl ? withQuery(st.resumeUrl) : withQuery(url);
    let ws;
    try { ws = new WebSocketImpl(target); } catch (e) { log('gateway connect failed: ' + e.message); return later(); }
    st.ws = ws; st.acked = true;
    ws.onmessage = (ev) => { if (gen === st.gen) onMessage(ev.data, resume); };
    ws.onclose = (ev) => { if (gen === st.gen) onClose(ev.code, ev.reason); };
    ws.onerror = () => {};   // a close event follows
  }
  // Drop this connection without waiting for its close handshake (a zombied socket may never answer),
  // and connect again: resuming if there is a session and `resume`.
  function drop(code, resume, ms) {
    stopBeats();
    const ws = st.ws; st.gen++; st.ws = null;
    try { ws && ws.close(code); } catch { /* already closed */ }
    st.resumeNext = resume;
    later(ms);
  }
  function later(ms) {
    if (st.stopped) return;
    clearTimeout(st.retry);
    const wait = ms ?? backoffMs(st.attempts++) * (0.5 + random() / 2);
    st.retry = setTimeout(connect, wait);
  }

  function onMessage(raw, resuming) {
    let m; try { m = JSON.parse(typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8')); } catch { return; }
    if (m.s !== null && m.s !== undefined) st.seq = m.s;
    switch (m.op) {
      case 10: {
        const every = Number(m.d && m.d.heartbeat_interval) || 41250;
        stopBeats();
        st.firstBeat = setTimeout(() => { heartbeat(); st.beat = setInterval(() => {
          if (!st.acked) { log('gateway: no heartbeat ACK since the last heartbeat; reconnecting to resume'); return drop(4000, true); }
          heartbeat();
        }, every); }, every * random());
        if (resuming && st.sessionId) send({ op: 6, d: { token, session_id: st.sessionId, seq: st.seq } });
        else send({ op: 2, d: { token, intents, properties } });
        return;
      }
      case 11: st.acked = true; return;
      case 1: heartbeat(); return;
      case 7: log('gateway: Discord asked for a reconnect'); return drop(4000, true);
      case 9:
        if (m.d === true) { log('gateway: invalid session, resumable'); return drop(4000, true); }
        // Also what Discord sends when identifies come too fast, so wait 1 to 5 seconds first.
        log('gateway: invalid session; identifying again');
        st.sessionId = null; st.resumeUrl = null; st.seq = null;
        return drop(4000, false, invalidSessionMs());
      case 0:
        if (m.t === 'READY') {
          st.sessionId = m.d.session_id; st.resumeUrl = m.d.resume_gateway_url || null; st.botId = m.d.user && m.d.user.id; st.appId = (m.d.application && m.d.application.id) || null; st.attempts = 0;
          log('gateway: ready');
          onReady({ botId: st.botId, appId: st.appId, resumed: false });
          return;
        }
        if (m.t === 'RESUMED') { st.attempts = 0; log('gateway: resumed'); onReady({ botId: st.botId, appId: st.appId, resumed: true }); return; }
        try { onDispatch(m.t, m.d); } catch (e) { log('gateway dispatch failed: ' + e.message); }
        return;
      default: return;
    }
  }
  function onClose(code, reason) {
    stopBeats();
    st.ws = null;
    if (FATAL.has(code)) { st.stopped = true; log(`gateway closed: ${FATAL.get(code)}. Not reconnecting.`); onFatal(code, FATAL.get(code)); return; }
    if (NEW_SESSION.has(code)) { st.sessionId = null; st.resumeUrl = null; st.seq = null; }
    log(`gateway closed (${code || 'no code'}${reason ? ': ' + String(reason).slice(0, 80) : ''}); reconnecting`);
    st.resumeNext = !!st.sessionId;
    later();
  }

  return {
    start: connect,
    stop() { st.stopped = true; stopBeats(); clearTimeout(st.retry); const ws = st.ws; st.gen++; st.ws = null; try { ws && ws.close(1000); } catch { /* closed */ } },
    get botId() { return st.botId; },
    get state() { return { seq: st.seq, sessionId: st.sessionId, resumeUrl: st.resumeUrl }; },
  };
}
