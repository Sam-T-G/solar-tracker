// Discord for a project: team alerts out, and the REST calls the #updates intake (intake.mjs) uses.
// PORTAL.md "Discord" is the contract.
//
// Alerts: notify(p, {teams, text}) posts a line to each listed team's channel and to the shared `all`
// channel, once each. With no bot token the line goes to the old webhook (projects.mjs discordEnv)
// instead. Lines for the same channel that arrive within DISCORD_BATCH_MS (default 2.5 s) go out as one
// post, split under Discord's 2000-character cap. Fire and forget: a Discord failure never blocks a
// portal change; the last failure is kept here and in the index meta `discord` for the Profile page.
// Every post sets allowed_mentions {parse: []} (never pings anyone) and flags 4 (no link previews), and
// masked links ([text](url)) are rewritten to show the address. drain() sends the queue at once, for the
// sync and for shutdown (Cloud Run takes the CPU away between requests).
import { room } from './rooms.mjs';
import * as P from './projects.mjs';

const UA = 'DiscordBot (https://github.com/Sam-T-G/solar-tracker, 1.0)';
const MAX = 2000;
// View Channel, Send Messages, Read Message History, Add Reactions (68672), Manage Webhooks (1 << 29, for the
// chat bridge's per-channel webhook), Create Public Threads (1 << 35), and Send Messages in Threads (1 << 38).
export const PERMISSIONS = '309774584896';
export const PERMISSION_NAMES = 'View Channel, Send Messages, Read Message History, Add Reactions, Manage Webhooks, Create Public Threads, Send Messages in Threads';
const SNOWFLAKE = /^\d{17,20}$/;
const apiBase = () => (process.env.DISCORD_API_BASE || 'https://discord.com/api/v10').replace(/\/$/, '');
const batchMs = () => Math.max(0, Number(process.env.DISCORD_BATCH_MS ?? 2500));

export class DiscordError extends Error { constructor(status, m) { super(m); this.status = status; } }

// ---------- Configuration (env, from Secret Manager; deploy.sh mounts each one only if it exists).
export const botToken = (p) => (p && p.discordBotEnv && process.env[p.discordBotEnv]) || '';
export const webhook = (p) => (p && p.discordEnv && process.env[p.discordEnv]) || '';
export const syncKey = (p) => (p && p.discordSyncKeyEnv && process.env[p.discordSyncKeyEnv]) || '';
export const aiKey = () => !!process.env.ANTHROPIC_API_KEY;
export const oauthSecret = (p) => (p && p.discordOauthEnv && process.env[p.discordOauthEnv]) || '';
// The key the chat bridge's listener sends as X-Bridge-Key (bridge.mjs).
export const bridgeKey = (p) => (p && p.discordBridgeKeyEnv && process.env[p.discordBridgeKeyEnv]) || '';

// {guild, updates, all, teams: {team: id}, bridge: {portal channel: id}}, or null when unset or unusable.
// Ids must be snowflakes and team keys the project's team ids; anything else is dropped (a missing team
// channel means that team's lines go only to `all`). `bridge` (the chat bridge, bridge.mjs) maps portal
// channels (`all` and team ids) to Discord channels, one to one: a Discord channel named twice keeps its
// first portal channel, and #updates can't be bridged (the intake reads it).
const configCache = new Map();
export function config(p) {
  const raw = (p && p.discordChannelsEnv && process.env[p.discordChannelsEnv]) || '';
  if (!raw) return null;
  if (configCache.has(raw)) return configCache.get(raw);
  let out = null;
  try {
    const j = JSON.parse(raw), id = (v) => (SNOWFLAKE.test(String(v || '')) ? String(v) : null);
    const teams = {};
    for (const t of P.teamIds(p)) if (j.teams && id(j.teams[t])) teams[t] = id(j.teams[t]);
    const bridge = {}, used = new Set();
    for (const ch of P.channels(p)) {
      const v = j.bridge && id(j.bridge[ch]);
      if (!v) continue;
      if (used.has(v) || v === id(j.updates)) { console.error(`discord: ${p.discordChannelsEnv} bridge.${ch} repeats a channel or names #updates; left out`); continue; }
      used.add(v); bridge[ch] = v;
    }
    out = { guild: id(j.guild), updates: id(j.updates), all: id(j.all), teams, bridge };
  } catch { console.error(`discord: ${p.discordChannelsEnv} is not JSON`); }
  configCache.set(raw, out);
  return out;
}

// The channels the intake sorts into notes (intake.mjs): #updates (team null) and each team's own channel
// (its team id), as a Map of Discord channel id -> team. A team channel that is #updates counts as
// #updates.
export function intakeChannels(p) {
  const c = config(p), out = new Map();
  if (!c || !c.updates) return out;
  out.set(c.updates, null);
  for (const [t, id] of Object.entries(c.teams || {})) if (!out.has(id)) out.set(id, t);
  return out;
}

// What is set up, for the Profile page (no ids or tokens). `connect`: the Connect Discord button works
// (the OAuth2 client secret is set, and the bot token, which gives the application id, its client id).
export function setup(p) {
  const c = config(p);
  return { bot: !!botToken(p), channels: !!(c && c.guild && c.updates && c.all), teamChannels: c ? Object.keys(c.teams) : [], syncKey: !!syncKey(p), ai: aiKey(), webhook: !!webhook(p), connect: !!(oauthSecret(p) && botToken(p)), bridge: c ? Object.keys(c.bridge || {}) : [], bridgeKey: !!bridgeKey(p) };
}
export function enabled(p) { const s = setup(p); return (s.bot && s.channels) || s.webhook; }
export const botReady = (p) => { const s = setup(p); return s.bot && s.channels; };

// ---------- Status: the last post error per project, in memory and in the index meta `discord`.
const status = new Map();
export function statusOf(p) { return { ...(status.get(p.id) || {}) }; }
export async function setStatus(p, patch) {
  status.set(p.id, { ...(status.get(p.id) || {}), ...patch });
  try {
    const r = await room(p.club, 'p-index'), meta = r.doc.getMap('meta');
    r.doc.transact(() => meta.set('discord', { ...(meta.get('discord') || {}), ...patch, setup: setup(p) }), { portal: true });
  } catch (e) { console.error('discord status', e.message); }
}
export function recordError(p, message) {
  console.error('discord', p.id, message);
  return setStatus(p, { lastError: message, lastErrorAt: new Date().toISOString() });
}

// ---------- REST. One call at a time per process (the relay runs one instance), waiting out rate limits:
// a 429's retry_after, and X-RateLimit-Reset-After when Remaining hits 0. A 401 stops all bot calls for
// 30 minutes (Cloudflare bans after 10,000 401/403/429s in 10 minutes); a 403 is not retried. Each call
// gives up after 15 seconds, so one hung connection can't hold every alert and the sync behind it.
const TIMEOUT_MS = 15000;
let chain = Promise.resolve(), gateUntil = 0, authBroken = 0;
const wait = (ms) => new Promise((ok) => setTimeout(ok, ms));
const timedOut = (e) => e && (e.name === 'TimeoutError' || e.name === 'AbortError');
const noAnswer = (e) => new DiscordError(0, timedOut(e) ? `Discord did not answer in ${TIMEOUT_MS / 1000} seconds.` : `Discord did not answer (${e.message}).`);
export function rest(p, method, path, body) {
  const run = chain.then(() => call(p, method, path, body));
  chain = run.catch(() => {});
  return run;
}
// Which channel a path is about, in words for the Profile page (never the id).
function channelName(p, path) {
  const id = (/\/channels\/(\d+)/.exec(path) || [])[1], c = config(p);
  if (!id || !c) return 'one of its channels';
  if (id === c.updates) return '#updates';
  if (id === c.all) return 'the shared channel';
  const t = Object.keys(c.teams).find((k) => c.teams[k] === id);
  if (t) return `the ${(p.teams.find((x) => x.id === t) || { name: t }).name} channel`;
  const b = Object.keys(c.bridge || {}).find((k) => c.bridge[k] === id);
  return b ? `the Discord channel bridged to ${b === 'all' ? 'Everyone' : (p.teams.find((x) => x.id === b) || { name: b }).name}` : 'one of its channels';
}
async function call(p, method, path, body) {
  const token = botToken(p);
  if (!token) throw new DiscordError(0, 'The bot token is not set.');
  if (authBroken && Date.now() - authBroken < 1800000) throw new DiscordError(401, 'Discord turned down the bot token. Check the discord-bot-solar secret, then redeploy.');
  for (let attempt = 0; attempt < 5; attempt++) {
    if (gateUntil > Date.now()) await wait(gateUntil - Date.now());
    const signal = AbortSignal.timeout(TIMEOUT_MS);
    let r;
    try {
      r = await fetch(apiBase() + path, {
        method, signal, headers: { Authorization: 'Bot ' + token, 'User-Agent': UA, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
    } catch (e) { throw noAnswer(e); }
    const remaining = r.headers.get('x-ratelimit-remaining'), reset = Number(r.headers.get('x-ratelimit-reset-after'));
    if (remaining === '0' && reset > 0) gateUntil = Math.max(gateUntil, Date.now() + Math.min(60, reset) * 1000);
    if (r.status === 429) {
      const j = await r.json().catch(() => ({}));
      const s = Number(j.retry_after ?? r.headers.get('retry-after') ?? 1);
      await wait(Math.min(60, Math.max(0.05, s)) * 1000);
      continue;
    }
    if (r.status === 401) { authBroken = Date.now(); throw new DiscordError(401, 'Discord turned down the bot token. Check the discord-bot-solar secret, then redeploy.'); }
    if (r.status === 403) {
      const verb = /\/threads$/.test(path) ? 'start a thread in' : /\/webhooks/.test(path) ? 'use webhooks in' : method === 'GET' ? 'read' : method === 'PUT' ? 'react in' : 'post in';
      throw new DiscordError(403, `The bot can't ${verb} ${channelName(p, path)}. Add the bot's role to that channel (${PERMISSION_NAMES}), or invite it again with permissions ${PERMISSIONS}.`);
    }
    if (!r.ok) throw new DiscordError(r.status, `Discord answered ${r.status}: ${(await r.text().catch(() => '')).slice(0, 160)}`);
    authBroken = 0;
    if (r.status === 204) return null;
    try { return await r.json(); } catch (e) { if (timedOut(e)) throw noAnswer(e); return null; }
  }
  throw new DiscordError(429, 'Discord kept rate limiting the bot.');
}

// The application (id, flags, verify_key), remembered for a day: the sync needs the id to register slash
// commands, the interactions route needs verify_key, and the flags say whether Message Content is on.
// Without that intent Discord sends every message with no text. `fresh` asks again (after an empty
// message, so turning the intent off is noticed).
const APP_TTL = 86400000;
const apps = new Map();
export async function appInfo(p, { fresh = false } = {}) {
  const k = botToken(p), hit = apps.get(k);
  if (!fresh && hit && Date.now() - hit.at < APP_TTL) return hit.app;
  const app = await rest(p, 'GET', '/applications/@me');
  if (!app || !app.id) throw new DiscordError(0, 'Discord did not say which application the bot is.');
  apps.set(k, { app, at: Date.now() });
  return app;
}
export const forgetApp = (p) => apps.delete(botToken(p));
// The application straight from Discord, outside the queue that every other call waits in and with a
// short timeout: the interactions route has 3 seconds to answer, so it can't wait behind a rate limit.
export async function appDirect(p, ms = 1500) {
  const token = botToken(p);
  if (!token) throw new DiscordError(0, 'The bot token is not set.');
  let r;
  try { r = await fetch(apiBase() + '/applications/@me', { signal: AbortSignal.timeout(ms), headers: { Authorization: 'Bot ' + token, 'User-Agent': UA } }); }
  catch (e) { throw noAnswer(e); }
  if (!r.ok) throw new DiscordError(r.status, `Discord answered ${r.status}`);
  return r.json();
}
// Whether the Message Content intent is on, from the application's flags (bit 18, or bit 19 for a bot in
// under 100 servers). null when Discord didn't say.
export async function messageContentOn(p, opts = {}) {
  const on = (app) => { const f = Number(app && app.flags); return Number.isFinite(f) ? (f & ((1 << 18) | (1 << 19))) !== 0 : null; };
  try {
    let app = await appInfo(p, opts);
    // Only "on" is remembered: while it's off, every run asks again, so turning it on works right away.
    if (on(app) !== true && !opts.fresh) app = await appInfo(p, { fresh: true });
    return on(app);
  } catch (e) { if (e.status === 401) throw e; return null; }
}

// One message now (not batched), for the bot's welcome and its questions. `users` are the only people
// the post may ping; everything else stays silent.
export async function postNow(p, channel, content, { users = [], replyTo = null } = {}) {
  return rest(p, 'POST', `/channels/${channel}/messages`, {
    content: unmask(content).slice(0, MAX), allowed_mentions: users.length ? { users: users.slice(0, 100), replied_user: false } : { parse: [] }, flags: 4,
    ...(replyTo ? { message_reference: { message_id: replyTo, fail_if_not_exists: false } } : {}),
  });
}
// A thread started from one message in an intake channel (#updates by default), for the bot's question
// about it. Discord archives it after a day with nothing new (archiving keeps every message, and the bot
// reopens it before posting again).
export async function threadFromMessage(p, messageId, name, channel = null) {
  const c = config(p);
  return rest(p, 'POST', `/channels/${channel || c.updates}/messages/${messageId}/threads`, { name: String(name).slice(0, 100), auto_archive_duration: 1440 });
}
// The answer to a deferred slash command (interactions.mjs): edits the "thinking" reply through the
// interaction's own webhook, which needs no bot token and stays out of the bot's call queue.
export async function editReply(appId, token, content) {
  if (!SNOWFLAKE.test(String(appId || '')) || !/^[\w.-]{10,1000}$/.test(String(token || ''))) throw new DiscordError(0, 'not an interaction');
  let r;
  try { r = await fetch(`${apiBase()}/webhooks/${appId}/${token}/messages/@original`, { method: 'PATCH', signal: AbortSignal.timeout(10000), headers: { 'Content-Type': 'application/json', 'User-Agent': UA }, body: JSON.stringify({ content, allowed_mentions: { parse: [] } }) }); }
  catch (e) { throw noAnswer(e); }
  if (!r.ok) throw new DiscordError(r.status, `Discord answered ${r.status}`);
}
export const react = (p, channel, id, emoji) => rest(p, 'PUT', `/channels/${channel}/messages/${id}/reactions/${encodeURIComponent(emoji)}/@me`);
export const unreact = (p, channel, id, emoji) => rest(p, 'DELETE', `/channels/${channel}/messages/${id}/reactions/${encodeURIComponent(emoji)}/@me`);
export async function reopenThread(p, id) {
  const ch = await rest(p, 'GET', `/channels/${id}`);
  if (ch && ch.thread_metadata && ch.thread_metadata.archived) await rest(p, 'PATCH', `/channels/${id}`, { archived: false });
  return ch;
}
// Where Discord keeps uploads: only these hosts are fetched (DISCORD_CDN_HOSTS for tests).
export const cdnHosts = () => (process.env.DISCORD_CDN_HOSTS || 'cdn.discordapp.com,media.discordapp.net').split(',').map((s) => s.trim()).filter(Boolean);
// One photo from a Discord attachment ({filename, url, size}), with the same checks as an upload: https
// only, a Discord CDN host, no redirects followed (so the host checked is the host read), the download
// stops at maxBytes, and the bytes must start with the type's real signature. Returns {buf, type}, or
// null for anything that isn't a jpg, png, gif, or webp photo that passes. The intake (#updates drafts)
// and the chat bridge both use it; the expiring URL is used once and never stored.
const PHOTO = /^image\/(jpeg|png|gif|webp)$/;
export async function cdnImage(a, { typeOf, looksLike, maxBytes }) {
  const type = typeOf(a && a.filename);
  if (!PHOTO.test(type || '')) return null;
  let u; try { u = new URL(a.url); } catch { return null; }
  if (u.protocol !== 'https:' && process.env.DISCORD_CDN_TEST_HTTP !== '1') return null;
  if (!cdnHosts().includes(u.host)) { console.error('discord photo from an unknown host', u.host); return null; }
  if (Number(a.size) > maxBytes) return null;
  const r = await fetch(u, { signal: AbortSignal.timeout(30000), redirect: 'error' });
  if (!r.ok) throw new Error(`the photo answered ${r.status}`);
  const parts = []; let size = 0;
  for await (const chunk of r.body) { size += chunk.length; if (size > maxBytes) break; parts.push(chunk); }
  if (size > maxBytes) return null;
  const buf = Buffer.concat(parts.map((x) => Buffer.from(x)));
  if (!buf.length || !looksLike(type, buf)) return null;
  return { buf, type };
}

// ---------- Alerts.
// Members' text can hold masked links ([text](url)); show the real address instead, so a post can never
// dress up one link as another. The plain form is rewritten first, then every backslash and square
// bracket left is escaped, so no other spelling ([a\\]b](url), [a[b]](url), a link title, HTTPS://)
// can make Discord build a masked link.
export const unmask = (s) => String(s)
  .replace(/\[([^\]]*)\]\(\s*<?(https?:\/\/[^)\s>]+)>?(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/gi, '$1 (<$2>)')
  .replace(/[\\[\]]/g, '\\$&');

const targets = new Map();   // key -> {p, kind: 'bot'|'hook', id, lines, timer, sending}
// `skip`: a Discord channel this line must not go to (portaldoc message(): the channel the chat bridge
// already mirrors that message into, so it doesn't show twice there).
export function notify(p, { teams = [], text, all = true, skip = null } = {}) {
  if (!p || !text) return false;
  const line = unmask(text).trim();
  const ids = new Set();
  if (botReady(p)) {
    const c = config(p);
    let toAll = all;
    for (const t of new Set(teams)) { if (c.teams[t]) ids.add(c.teams[t]); else toAll = true; }
    if (toAll || !ids.size) ids.add(c.all);
    if (skip) ids.delete(skip);
    for (const id of ids) queue(p, 'bot', id, line);
  } else if (webhook(p)) queue(p, 'hook', 'hook', line);
  else return false;
  return true;
}
// Old name: a line for everyone.
export const post = (p, text) => notify(p, { text });

function queue(p, kind, id, line) {
  const k = p.id + ':' + id;
  const t = targets.get(k) || { p, kind, id, lines: [], timer: null, sending: null };
  targets.set(k, t);
  t.lines.push(line);
  if (t.lines.length > 200) t.lines.splice(0, t.lines.length - 200);   // a burst never piles up without bound
  if (!t.timer) t.timer = setTimeout(() => { t.timer = null; send(t); }, batchMs());
}

// Lines joined into posts under the cap; a single line over the cap is cut into pieces.
export function pack(lines, max = MAX) {
  const out = []; let cur = '';
  for (let l of lines) {
    while (l.length > max) { if (cur) { out.push(cur); cur = ''; } out.push(l.slice(0, max)); l = l.slice(max); }
    if (!l) continue;
    if (cur && cur.length + 1 + l.length > max) { out.push(cur); cur = ''; }
    cur = cur ? cur + '\n' + l : l;
  }
  if (cur) out.push(cur);
  return out;
}

async function send(t) {
  if (t.sending) { await t.sending; if (!t.lines.length) return; }
  const lines = t.lines.splice(0);
  if (!lines.length) return;
  t.sending = (async () => {
    for (const content of pack(lines)) {
      try {
        if (t.kind === 'bot') await rest(t.p, 'POST', `/channels/${t.id}/messages`, { content, allowed_mentions: { parse: [] }, flags: 4 });
        else await hookPost(t.p, content);
        status.set(t.p.id, { ...(status.get(t.p.id) || {}), lastPostAt: new Date().toISOString() });
      } catch (e) { recordError(t.p, 'An alert did not post: ' + e.message); }
    }
  })();
  await t.sending;
  t.sending = null;
  if (t.lines.length && !t.timer) t.timer = setTimeout(() => { t.timer = null; send(t); }, batchMs());
}

async function hookPost(p, content) {
  for (let attempt = 0; attempt < 4; attempt++) {
    let r;
    try { r = await fetch(webhook(p), { method: 'POST', signal: AbortSignal.timeout(TIMEOUT_MS), headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content, allowed_mentions: { parse: [] }, flags: 4, username: p.name }) }); }
    catch (e) { throw noAnswer(e); }
    if (r.status === 429) { await wait(Math.min(10000, 1000 * Number(r.headers.get('retry-after') || 1))); continue; }
    if (!r.ok) throw new DiscordError(r.status, `the webhook answered ${r.status}`);
    return;
  }
  throw new DiscordError(429, 'the webhook kept rate limiting');
}

// Send what is queued now, without waiting out the batch window, and wait until it is out or `ms` has
// passed. Cloud Run only gives the relay CPU while a request is open (and during shutdown), so the sync
// calls this before it answers the scheduler, and the shutdown handler calls it before the process
// exits. With no project it drains every project.
export async function drain(p = null, ms = 20000) {
  const t0 = Date.now(), mine = () => [...targets.values()].filter((t) => !p || t.p.id === p.id);
  for (;;) {
    let busy = false;
    for (const t of mine()) {
      if (t.timer) { clearTimeout(t.timer); t.timer = null; send(t); }
      else if (t.lines.length && !t.sending) send(t);
      if (t.timer || t.sending || t.lines.length) busy = true;
    }
    if (!busy || Date.now() - t0 >= ms) return !busy;
    await wait(20);
  }
}
// For tests: wait until everything queued has been sent, batching as usual.
export async function flush() {
  for (;;) {
    const busy = [...targets.values()].some((t) => t.timer || t.sending || t.lines.length);
    if (!busy) return;
    await wait(20);
  }
}

// ---------- Helpers for the intake.
export const jumpLink = (c, channel, id) => `https://discord.com/channels/${c.guild}/${channel}/${id}`;
// The smallest snowflake for a time, for "only the last 24 hours" on a first run.
export const snowflakeAt = (ms) => String((BigInt(Math.max(0, ms - 1420070400000)) << 22n));
