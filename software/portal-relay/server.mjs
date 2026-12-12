// deck-relay: passes presses between a slide deck and the phone or tablet driving
// it, for the GDG and ACM deck kits (deck-kit/presenter.js in rcc-gdg and rcc-acm).
//
// It speaks the small part of the ntfy.sh API the decks use, so ntfy.sh stays a
// drop-in fallback:
//   POST /<topic>        body = one short JSON message, sent to every listener
//   GET  /<topic>/sse    Server-Sent Events: an "open" event, then each message as
//                        {"event":"message","message":"<body>"}
//   GET  /health         "ok" (Cloud Run reserves paths ending in z)
//
// Presses are never stored: they live only in flight, in this one process, so the
// service must run as a single instance (deploy.sh sets --max-instances=1).
// Review v2 (lib/): live deck annotations over the Yjs WebSocket at /yjs/<club>/<deck>, an HTTP API
// for agents (/api, /auth), an MCP server (/mcp), and the sign-in popup (/auth). SCHEMA.md has the
// document shape and the protocol. (The v1 passcode review at /review was retired 2026-10-08.)

import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { WebSocketServer } from 'ws';
import * as auth from './lib/auth.mjs';
import * as api from './lib/api.mjs';
import * as mcp from './lib/mcp.mjs';
import * as portalApi from './lib/portalapi.mjs';
import * as interactions from './lib/interactions.mjs';
import * as discordOauth from './lib/discordoauth.mjs';
import * as bridge from './lib/bridge.mjs';
import * as portalMcp from './lib/portalmcp.mjs';
import * as projects from './lib/projects.mjs';
import { mayOpen } from './lib/portaldoc.mjs';
import { join, flushAll } from './lib/rooms.mjs';
import { drain as drainDiscord } from './lib/discord.mjs';
import { drain as drainMetrics } from './lib/metrics.mjs';
import { pages as makePages } from './lib/pages.mjs';
import { readFileSync, existsSync } from 'node:fs';

const PORT = Number(process.env.PORT) || 8080;
// A topic is a deck's long random name; it is the only key, so it must be long.
const TOPIC = /^[a-z]{2,12}deck-[a-z0-9]{16,64}$/;
const MAX_BODY = 2048;                 // a press or a state is under 200 bytes
const MAX_LISTENERS_PER_TOPIC = 10;    // a deck, a presenter view, a phone, a tablet
const MAX_LISTENERS = 500;
const KEEPALIVE_MS = 20000;            // under every proxy's idle timeout
// Pages allowed to talk to the relay: the published decks (club members' GitHub Pages, ExplorAI, rccacm.com), a deck opened as a local
// file (its origin is "null"), and local testing.
// The relay's own pages (the sign-in popup posts to it) count too.
const ORIGINS = [/^https:\/\/sam-t-g\.github\.io$/, /^https:\/\/pcolee\.github\.io$/, /^https:\/\/(www\.)?rccacm\.com$/, /^null$/, /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/,
  /^https:\/\/deck-relay-954308885597\.us-west1\.run\.app$/, /^https:\/\/deck-relay-u72idwfyma-uw\.a\.run\.app$/];
const pages = makePages(ORIGINS.filter((re) => !/deck-relay/.test(re.source)));
// Per address: a burst of 120 requests, refilled at 10 a second. A presenter
// tapping as fast as a thumb can never meets it; a flood does.
const BUCKET = { size: 120, perSec: 10 };

const topics = new Map();              // topic -> Set of response streams
let listeners = 0;
const buckets = new Map();             // address -> { tokens, at }

function allowedOrigin(origin) { return origin && ORIGINS.some((re) => re.test(origin)) ? origin : null; }
function cors(req, res) {
  const o = allowedOrigin(req.headers.origin);
  if (o) { res.setHeader('Access-Control-Allow-Origin', o); res.setHeader('Vary', 'Origin'); }
  return !!o || !req.headers.origin;   // no Origin header: curl, a health check
}
function addressOf(req) { return String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim(); }
function take(addr) {
  const now = Date.now(), b = buckets.get(addr) || { tokens: BUCKET.size, at: now };
  b.tokens = Math.min(BUCKET.size, b.tokens + ((now - b.at) / 1000) * BUCKET.perSec); b.at = now;
  if (b.tokens < 1) { buckets.set(addr, b); return false; }
  b.tokens -= 1; buckets.set(addr, b); return true;
}
setInterval(() => { const cut = Date.now() - 600000; for (const [a, b] of buckets) if (b.at < cut) buckets.delete(a); }, 60000).unref();

function send(res, code, body, type = 'text/plain') { res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' }); res.end(body); }
function id() { return randomBytes(9).toString('base64url'); }
function event(obj) { return 'data: ' + JSON.stringify(obj) + '\n\n'; }

const server = createServer(async (req, res) => {
  const ok = cors(req, res);
  if (req.method === 'OPTIONS') {
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Review-Key, Authorization, Mcp-Protocol-Version, Mcp-Session-Id, Last-Event-ID');
    res.setHeader('Access-Control-Max-Age', '86400');
    return send(res, ok ? 204 : 403, '');
  }
  if (!ok) return send(res, 403, 'origin not allowed');
  const url = new URL(req.url, 'http://x'), path = url.pathname;
  if (req.method === 'GET' && path === '/health') return send(res, 200, 'ok');
  if (req.method === 'GET' && path === '/auth/check') return pages.check(res);
  // The browser client (client/dist, built from client/src). Decks load it through their review.js loader.
  if (req.method === 'GET' && /^\/client\/v1\/annotate\.js(\.map)?$/.test(path)) {
    const f = new URL('./client/dist/' + path.split('/').pop(), import.meta.url);
    if (!existsSync(f)) return send(res, 404, 'client not built');
    res.writeHead(200, { 'Content-Type': path.endsWith('.map') ? 'application/json' : 'text/javascript; charset=utf-8', 'Cache-Control': 'public, max-age=300', 'Access-Control-Allow-Origin': '*' });
    return res.end(readFileSync(f));
  }
  // The project portal app (client/portal, built to client/dist/portal.js). A project's page loads it.
  if (req.method === 'GET' && /^\/client\/portal\/v1\/portal\.js(\.map)?$/.test(path)) {
    const f = new URL('./client/dist/' + path.split('/').pop(), import.meta.url);
    if (!existsSync(f)) return send(res, 404, 'portal not built');
    res.writeHead(200, { 'Content-Type': path.endsWith('.map') ? 'application/json' : 'text/javascript; charset=utf-8', 'Cache-Control': 'public, max-age=300', 'Access-Control-Allow-Origin': '*' });
    return res.end(readFileSync(f));
  }
  if (!take(addressOf(req))) return send(res, 429, 'slow down');
  try {
    if (await interactions.handle(req, res, url)) return;
    if (await discordOauth.handle(req, res, url)) return;
    if (await bridge.handle(req, res, url)) return;
    if (await mcp.handle(req, res, url)) return;
    if (await portalMcp.handle(req, res, url)) return;
    if (await portalApi.handle(req, res, url)) return;
    if (await api.handle(req, res, url, pages)) return;
  } catch (e) { console.error('v2', path, e); if (!res.headersSent) send(res, 500, 'server error'); return; }

  const parts = path.split('/').filter(Boolean);
  const topic = parts[0] || '';
  if (!TOPIC.test(topic)) return send(res, 404, 'not found');

  // Listen.
  if (req.method === 'GET' && parts.length === 2 && parts[1] === 'sse') {
    const set = topics.get(topic) || new Set();
    if (set.size >= MAX_LISTENERS_PER_TOPIC || listeners >= MAX_LISTENERS) return send(res, 503, 'too many listeners');
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no', Connection: 'keep-alive' });
    res.write(event({ id: id(), time: Math.floor(Date.now() / 1000), event: 'open', topic }));
    set.add(res); topics.set(topic, set); listeners++;
    const beat = setInterval(() => res.write(': keepalive\n\n'), KEEPALIVE_MS);
    req.on('close', () => {
      clearInterval(beat); listeners--;
      set.delete(res); if (!set.size) topics.delete(topic);
    });
    return;
  }

  // Publish.
  if (req.method === 'POST' && parts.length === 1) {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > MAX_BODY) { send(res, 413, 'too large'); req.destroy(); } else chunks.push(c); });
    req.on('end', () => {
      if (size > MAX_BODY) return;
      const message = Buffer.concat(chunks).toString('utf8');
      const msg = { id: id(), time: Math.floor(Date.now() / 1000), event: 'message', topic, message };
      const line = event(msg);
      for (const s of topics.get(topic) || []) s.write(line);
      send(res, 200, JSON.stringify(msg), 'application/json');
    });
    return;
  }
  send(res, 405, 'method not allowed');
});

// The live review rooms: /yjs/<club>/<deck>?token=<session or agent token>, from an allowed page.
const wss = new WebSocketServer({ noServer: true, maxPayload: 4 * 1024 * 1024 });
server.on('upgrade', async (req, socket, head) => {
  const deny = (code, why) => { socket.write(`HTTP/1.1 ${code} ${why}\r\nConnection: close\r\n\r\n`); socket.destroy(); };
  try {
    const url = new URL(req.url, 'http://x'), [kind, club, deck] = url.pathname.split('/').filter(Boolean);
    if (kind !== 'yjs' || !auth.CLUBS.includes(club) || !api.DECK.test(deck || '')) return deny(404, 'Not Found');
    if (req.headers.origin && !allowedOrigin(req.headers.origin)) return deny(403, 'Forbidden');
    if (!take(addressOf(req))) return deny(429, 'Too Many Requests');
    const who = await auth.identify(auth.tokenFrom(req, url));
    if (!who) return deny(401, 'Unauthorized');
    if (!who.clubs.includes(club)) return deny(403, 'Forbidden');
    // A project's list opens only its portal rooms, and only the ones this person may see (PORTAL.md).
    if (projects.byClub(club) && !(await mayOpen(club, deck, who))) return deny(404, 'Not Found');
    wss.handleUpgrade(req, socket, head, (ws) => join(ws, club, deck, who).catch((e) => { console.error('join', e.message); ws.close(1011, 'room unavailable'); }));
  } catch (e) { console.error('upgrade', e.message); deny(500, 'Server Error'); }
});

server.listen(PORT, () => console.log(`deck-relay on :${PORT}`));
// Cloud Run gives 10 seconds after SIGTERM: send chat still going to Discord, save the rooms, send any Discord alerts still queued, and save the metrics buffer.
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { server.close(); Promise.all([bridge.drain(4000).finally(flushAll), drainDiscord(null, 8000), drainMetrics(8000)]).finally(() => process.exit(0)); });
