// The chat bridge (PORTAL.md "Chat bridge"): portal chat channels and Discord channels mirror each other.
//
//   Discord -> portal   The listener (listener/, an always-on process on a small VM that holds the bot's
//                       gateway connection) POSTs each message create, edit, and delete in a bridged
//                       channel to /discord/events with X-Bridge-Key. The relay writes it through apply()
//                       as a chat message whose author is the Discord person: a person linked by Connect
//                       Discord, /link, or an admin is their portal self; anyone else (a name match
//                       included) is "<Discord name> (Discord)". If the listener is down, the 10-minute
//                       sync reads each bridged channel after its cursor and rechecks the last 7 days for
//                       edits and deletes (catchUp), so nothing is lost; both paths dedupe by Discord
//                       message id.
//   portal -> Discord   Every chat message made, edited, or deleted in a bridged portal channel (people
//                       and agents) goes out through a webhook the bot creates in that Discord channel,
//                       with the person's portal name as the username and pings only for people linked
//                       the same trusted ways that the message names.
//   Loops               Messages from our own webhooks (by id, or by our application id) and from bots are
//                       never read in, and messages that came from Discord (discord.in) are never sent back.
//
// What only the relay may see lives in relay-only rooms that browsers can't open (projects.mjs ROOM
// doesn't match them): p-dbridge (each channel's webhook id and token, the catch-up cursors, when each
// channel and Discord channel pair started bridging, and the photos copied into chat) and
// p-dtwin-<yyyymm> (Discord message id -> portal message, by the Discord message's month). The webhook
// token is never logged or sent anywhere.
import { createHash, timingSafeEqual } from 'node:crypto';
import { room } from './rooms.mjs';
import * as D from './portaldoc.mjs';
import * as P from './projects.mjs';
import * as discord from './discord.mjs';
import * as R from './discordpeople.mjs';
import * as files from './files.mjs';
import * as intake from './intake.mjs';
import * as store from './store.mjs';

const SNOWFLAKE = /^\d{17,20}$/;
const LIVE_MS = Number(process.env.DISCORD_BRIDGE_LIVE_MS) || 5 * 60000;   // a listener heard from within this long counts as live (env for tests)
const SAVE_SEEN_MS = 10 * 60000;     // how often the last time we heard from it is written down
const MAX_BODY = 262144;
const DRAIN_MAX = 4 * 1048576;       // past this a too-large body is cut off instead of read to the end
const CONTENT_MAX = 2000;            // Discord's cap on a message's content
const NAME_MAX = 80;                 // and on a webhook's name
const PHOTOS = 4;                    // photos copied from one Discord message, as the intake does
const CATCH_UP_MAX = 300;            // Discord messages read per channel per sync
const RECHECK_MS = 7 * 86400000;     // messages from Discord this recent are rechecked for edits and deletes
const RECHECK_PAGES = 10;            // at most this many pages of 100 per channel per sync for the recheck
const RESEND_MS = 24 * 3600000;      // portal messages that didn't reach Discord are retried for a day
const TRIES = 3;
const FAILS = 2;                     // a Discord message that fails this many syncs in a row is skipped
const RESEND_AFTER_MS = Number(process.env.DISCORD_BRIDGE_RESEND_AFTER_MS ?? 60000);   // leave a new message to its own send first (env for tests)
const PHOTO = /^image\/(jpeg|png|gif|webp)$/;

const json = (res, code, obj, h = {}) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...h }); res.end(JSON.stringify(obj)); };
const digest = (s) => createHash('sha256').update(String(s)).digest();
const oneLine = (s, n) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, n);
// An attachment's name as the portal keeps it (the photo's name and the "Attached on Discord" list).
const attName = (a) => oneLine(a && a.filename, 120).replace(/[\u0000-\u001f\u007f/\\]/g, ' ').trim() || 'file';
const teamName = (p, ch) => (ch === 'all' ? 'Everyone' : (p.teams.find((t) => t.id === ch) || { name: ch }).name);
const monthOfSnow = (p, id) => P.monthOf(p, new Date(Number((BigInt(id) >> 22n) + 1420070400000n)));

// ---------- Configuration.
// Portal channel -> Discord channel, and the other way round.
export function targets(p) { const c = discord.config(p); return (c && c.bridge) || {}; }
export function sources(p) { const out = {}; for (const [ch, id] of Object.entries(targets(p))) out[id] = ch; return out; }
// The bridge runs when the bot is set up and at least one channel is bridged. The listener also needs the
// bridge key; without it only the 10-minute catch-up brings Discord messages in.
export const on = (p) => discord.botReady(p) && Object.keys(targets(p)).length > 0;
const botKey = (p) => D.keyOf(D.botEmail(p));
// Who apply() sees for bridge writes. Never a person, so no inbox item goes to it.
const bridgeWho = (p) => ({ email: D.botEmail(p), name: 'Discord', via: 'agent', label: 'Discord chat' });
// The application id (our webhooks' messages carry it as application_id), or null if Discord didn't say.
async function appId(p) { try { return String((await discord.appInfo(p)).id || '') || null; } catch { return null; } }
// Tests only: Discord message ids whose read-in fails, to exercise the catch-up's skip and the refusal path.
const failIds = () => new Set(String(process.env.DISCORD_BRIDGE_FAIL_IDS || '').split(',').filter(Boolean));

// ---------- Relay-only rooms.
const bridgeRoom = (p) => room(p.club, 'p-dbridge');
const twinRoom = (p, id) => room(p.club, 'p-dtwin-' + monthOfSnow(p, id));
async function twinGet(p, id) { return (await twinRoom(p, id)).doc.getMap('twins').get(String(id)) || null; }
async function twinSet(p, id, v) { const r = await twinRoom(p, id); r.doc.transact(() => r.doc.getMap('twins').set(String(id), v), { portal: true }); }
async function bget(p, map, k) { return (await bridgeRoom(p)).doc.getMap(map).get(k); }
async function bset(p, map, k, v) { const r = await bridgeRoom(p); r.doc.transact(() => { if (v === undefined) r.doc.getMap(map).delete(k); else r.doc.getMap(map).set(k, v); }, { portal: true }); }

// When a portal channel started bridging to its current Discord channel: nothing from before then is
// copied either way. Both `started` and the catch-up cursors are keyed by "<portal channel>:<Discord
// channel>", and p-dbridge `active` remembers which Discord channel each portal channel was last seen
// bridged to. When that changes (a new target, or the bridge taken off and put back), the pair starts
// over from now, so the new channel's history and the gap's portal chat aren't copied.
const pairKey = (ch, target) => `${ch}:${target}`;
const pruned = new Set();
async function prune(p) {
  const t = targets(p), r = await bridgeRoom(p), active = r.doc.getMap('active');
  const gone = [...active.keys()].filter((ch) => active.get(ch) !== t[ch]);
  if (gone.length) r.doc.transact(() => gone.forEach((ch) => active.delete(ch)), { portal: true });
}
async function startedAt(p, ch, target) {
  if (!pruned.has(p.id)) { pruned.add(p.id); await prune(p); }
  const r = await bridgeRoom(p), k = pairKey(ch, target);
  if ((await bget(p, 'active', ch)) !== target) {
    const at = new Date().toISOString();
    r.doc.transact(() => { r.doc.getMap('active').set(ch, target); r.doc.getMap('started').set(k, at); r.doc.getMap('cursors').delete(k); }, { portal: true });
    return at;
  }
  let at = await bget(p, 'started', k);
  if (!at) { at = new Date().toISOString(); await bset(p, 'started', k, at); }
  return at;
}

// Photos copied from Discord into chat live with the doc attachments (files.mjs, same bucket, same budget),
// under a holder id per portal channel instead of a doc id, so the browser fetches them through the same
// file route.
export const holderOf = (p, ch) => createHash('sha256').update(`chat:${p.club}:${ch}`).digest('hex').slice(0, 12);
export async function chatFile(p, holder, fileId) {
  const f = await bget(p, 'files', String(fileId));
  return f && f.holder === holder ? f : null;
}

// ---------- One thing at a time per project: events from the listener and the catch-up never race on the
// same Discord message, so a message is never written twice.
const chains = new Map();
function serial(p, fn) {
  const run = (chains.get(p.id) || Promise.resolve()).then(fn);
  chains.set(p.id, run.catch(() => {}));
  return run;
}

// ---------- Who a Discord account is in the portal.
// Only links a person or an admin made count: Connect Discord ('button'), /link ('code'), or an admin
// ('admin'). Links from before linkedBy existed (no linkedBy) came from /link or an admin, since name
// matching arrived with linkedBy. A name match ('name') stays a guess until the person or an admin
// confirms it, so the bridge treats that account as not linked: it doesn't write as the matched person,
// isn't mentioned as them, and isn't pinged for them. Profile still lists the match for Confirm.
const TRUSTED = new Set(['button', 'code', 'admin']);
export function linkedPerson(ix, r) {
  if (!r || !r.key || !(r.linkedBy == null || TRUSTED.has(r.linkedBy))) return null;
  return ix.people.get(r.key) || null;
}

// ---------- Discord -> portal.
// The portal author for a Discord message: a linked person is themselves (their key, portal name, and a
// "Discord" label so the portal shows where it was written); anyone else is "<name> (Discord)" under the
// #updates bot's key, which no person has, so their messages count for teams only.
function authorFor(p, ix, d) {
  const uid = String((d.author && d.author.id) || ''), r = R.roster(ix)[uid] || {};
  const person = d.webhook_id ? null : linkedPerson(ix, r);
  if (person) return { author: { key: person.key, name: person.name, via: 'person', label: 'Discord' }, key: person.key, teams: person.teams || [] };
  const shown = oneLine((d.member && d.member.nick) || (d.author && (d.author.global_name || d.author.username)) || 'Someone', 48) || 'Someone';
  return { author: { key: botKey(p), name: `${shown} (Discord)`, via: 'person', label: '' }, key: null, teams: r.teams || [] };
}
const when = (p, sec) => { const t = new Date(Number(sec) * 1000); return isNaN(t) ? 'a time' : t.toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: p.timeZone }); };
const attachmentsOf = (d) => [...(d.attachments || []), ...(d.message_snapshots || []).flatMap((x) => (x && x.message && x.message.attachments) || [])];
// Discord's text as portal text: <@id> becomes @<portal name> for linked people (they're also mentioned
// in the portal, so it reaches their inbox) and @<Discord name> for anyone else; roles, channels, custom
// emoji, and timestamps become plain words. Attachments that aren't copied photos are listed by name
// with a link to the message. `skip` is the set of photo names already on the portal message.
function textOf(p, ix, d, { skip = null, copied = [] } = {}) {
  const roster = R.roster(ix), src = sources(p), c = discord.config(p), keys = new Set();
  const named = (uid) => {
    const person = linkedPerson(ix, roster[uid]);
    if (person) { keys.add(person.key); return person.name; }
    const u = (d.mentions || []).find((x) => x && x.id === uid);
    return oneLine(u ? (u.member && u.member.nick) || u.global_name || u.username : '', 48) || 'someone';
  };
  let text = [d.content, ...(d.message_snapshots || []).map((x) => x && x.message && x.message.content)].filter(Boolean).join('\n')
    .replace(/<@!?(\d{17,20})>/g, (_, id) => '@' + named(id))
    .replace(/<@&\d{17,20}>/g, '@role')
    .replace(/<#(\d{17,20})>/g, (_, id) => '#' + (src[id] ? teamName(p, src[id]) : 'channel'))
    .replace(/<a?:(\w{1,32}):\d{17,20}>/g, ':$1:')
    .replace(/<t:(-?\d{1,13})(?::[tTdDfFR])?>/g, (_, s) => when(p, s));
  const link = c && c.guild ? discord.jumpLink(c, d.channel_id, d.id) : '';
  const photos = [], others = [];
  for (const a of attachmentsOf(d)) {
    const name = attName(a);
    if (skip ? skip.has(name) : (photos.length < PHOTOS && PHOTO.test(files.typeOf(name) || ''))) { photos.push(a); continue; }
    others.push(name);
  }
  // Photos that couldn't be copied are listed like any other attachment.
  if (!skip) for (const a of photos) if (!copied.includes(a)) others.push(attName(a));
  text = text.trim();
  if (others.length) text += `${text ? '\n\n' : ''}Attached on Discord: ${others.join(', ')}${link ? ` (${link})` : ''}`;
  if (!text && !copied.length && !(skip && skip.size)) text = `Posted something on Discord that the portal can't show${link ? `: ${link}` : '.'}`;
  return { text, mentions: [...keys], photos };
}
const isChat = (d) => d && (d.type === 0 || d.type === 19 || d.type === undefined);
// Why a Discord message isn't read in, or null to read it: one of our webhooks (a portal message coming
// back), a bot (ours posts alerts and questions), or a system message. A webhook id we don't know is ours
// when the message carries our application id (Discord sets application_id on messages from
// application-owned webhooks); it is then remembered, so a lost record never echoes portal messages back.
async function skipWhy(p, d) {
  if (!d || !SNOWFLAKE.test(String(d.id || '')) || !d.author) return 'not a message';
  if (d.webhook_id) {
    if (await ourHook(p, String(d.webhook_id))) return 'from the portal';
    const app = d.application_id ? await appId(p) : null;
    if (app && String(d.application_id) === app) { await bset(p, 'ourHooks', String(d.webhook_id), new Date().toISOString()); return 'from the portal'; }
  } else if (d.author.bot) return 'from a bot';
  if (!isChat(d)) return 'not a chat message';
  return null;
}

async function copyPhotos(p, ix, ch, photos) {
  const out = [], copied = [];
  for (const a of photos) {
    try {
      const got = await discord.cdnImage(a, { typeOf: files.typeOf, looksLike: files.looksLike, maxBytes: files.MAX_BYTES });
      if (!got || got.buf.length > D.fileBudget(ix)) continue;
      const holder = holderOf(p, ch), id = D.newFileId(), name = attName(a);
      await files.put(D.filePath(p, holder, id), (async function* () { yield got.buf; })(), got.type);
      const f = { id, holder, name, type: got.type, size: got.buf.length, w: Number(a.width) || null, h: Number(a.height) || null };
      await bset(p, 'files', id, { ...f, channel: ch });
      ix.doc.transact(() => ix.meta.set('fileBytes', (Number(ix.meta.get('fileBytes')) || 0) + f.size), { portal: true });
      out.push(f); copied.push(a);
    } catch (e) { console.error('bridge photo', ch, e.message); }
  }
  return { files: out, copied };
}
async function dropFiles(p, list) {
  if (!list || !list.length) return;
  const ix = await D.index(p);
  let freed = 0;
  for (const f of list) {
    await files.del(D.filePath(p, f.holder, f.id)).catch((e) => console.error('bridge photo delete', e.message));
    await bset(p, 'files', f.id, undefined);
    freed += f.size || 0;
  }
  ix.doc.transact(() => ix.meta.set('fileBytes', Math.max(0, (Number(ix.meta.get('fileBytes')) || 0) - freed)), { portal: true });
}
// A change the portal turns down (a channel full for the month, a message gone) answers 'refused' rather
// than failing, so the listener's queue, which sends events in order, never stalls on it.
async function applyOrRefuse(p, ch, b, internal) {
  try {
    if (internal.did && failIds().has('refuse:' + internal.did)) throw new D.PortalError('refused for a test');
    return { out: await D.apply(p, bridgeWho(p), b, internal) };
  } catch (e) {
    if (!(e instanceof D.PortalError)) throw e;
    console.error('bridge: a Discord change was not applied', ch, e.message);
    return { refused: 'refused: ' + e.message };
  }
}

async function created(p, d, ch) {
  const why = await skipWhy(p, d); if (why) return 'ignored: ' + why;
  if (await twinGet(p, d.id)) return 'duplicate';
  if (failIds().has(String(d.id))) throw new Error('failing for a test');
  // A message written before its twin was saved (the relay stopped in between) is found in its chat room.
  const at = d.timestamp && !isNaN(Date.parse(d.timestamp)) ? new Date(d.timestamp) : new Date();
  const month = P.monthOf(p, at);
  let found = null;
  (await room(p.club, `p-chan-${ch}-${month}`)).doc.getMap('messages').forEach((m, id) => { if (m && m.discord && m.discord.in && m.discord.id === String(d.id)) found = id; });
  if (found) { await twinSet(p, d.id, { channel: ch, month, id: found, dch: String(d.channel_id) }); return 'duplicate'; }
  const ix = await D.index(p), who = authorFor(p, ix, d);
  const first = textOf(p, ix, d);
  const { files: photos, copied } = await copyPhotos(p, ix, ch, first.photos);
  const { text, mentions } = textOf(p, ix, d, { copied });
  let replyTo;
  const parent = d.message_reference && d.message_reference.message_id;
  if (parent && SNOWFLAKE.test(String(parent))) { const tw = await twinGet(p, parent); if (tw && tw.channel === ch) replyTo = { id: tw.id, month: tw.month }; }
  const { out, refused } = await applyOrRefuse(p, ch, { op: 'message', channel: ch, text, replyTo }, {
    bridge: { author: who.author, key: who.key, teams: who.teams, at: d.timestamp, discord: { id: String(d.id), channel: String(d.channel_id), in: true }, files: photos, mentions },
  }).catch(async (e) => { await dropFiles(p, photos); throw e; });
  if (refused) { await dropFiles(p, photos); return refused; }
  await twinSet(p, d.id, { channel: ch, month: out.month, id: out.id, dch: String(d.channel_id) });
  return 'created';
}
// An edit from Discord: the text, and any copied photo the edit took off. An update older than the edit
// the portal already has (or with no edit time when the portal has one) is stale and changes nothing.
async function updated(p, d, ch) {
  const tw = await twinGet(p, d.id);
  if (!tw || tw.out) return 'ignored: not a message from Discord the portal has';
  if (typeof d.content !== 'string') return 'unchanged';
  const r = await room(p.club, `p-chan-${tw.channel}-${tw.month}`), m = r.doc.getMap('messages').get(tw.id);
  if (!m || m.deleted) return 'unchanged';
  if (m.edited && (!d.edited_timestamp || Date.parse(d.edited_timestamp) <= Date.parse(m.edited))) return 'unchanged';
  const ix = await D.index(p), who = authorFor(p, ix, d);
  const names = new Set(attachmentsOf(d).map(attName));
  const keep = (m.files || []).filter((f) => names.has(f.name)), gone = (m.files || []).filter((f) => !names.has(f.name));
  const { text } = textOf(p, ix, d, { skip: new Set(keep.map((f) => f.name)) });
  if (text === m.text && !gone.length) return 'unchanged';
  const { refused } = await applyOrRefuse(p, tw.channel, { op: 'message_edit', channel: tw.channel, month: tw.month, id: tw.id, text }, { did: String(d.id), bridge: { ...who, at: d.edited_timestamp || new Date().toISOString(), files: keep } });
  if (refused) return refused;
  await dropFiles(p, gone);
  return 'edited';
}
async function deleted(p, d) {
  const tw = await twinGet(p, d.id);
  // A portal message's copy deleted on Discord (by a moderator) stays in the portal.
  if (!tw || tw.out) return 'ignored: not a message from Discord the portal has';
  const r = await room(p.club, `p-chan-${tw.channel}-${tw.month}`), m = r.doc.getMap('messages').get(tw.id);
  if (!m || m.deleted) return 'unchanged';
  const key = m.author && m.author.key !== botKey(p) ? m.author.key : null;
  const { out, refused } = await applyOrRefuse(p, tw.channel, { op: 'message_delete', channel: tw.channel, month: tw.month, id: tw.id }, { did: String(d.id), bridge: { key, teams: [] } });
  if (refused) return refused;
  await dropFiles(p, out.files);
  return 'deleted';
}

// One gateway event (or a message the catch-up read). Returns what happened, in words, for the listener's
// log and the tests.
export function ingest(p, t, d) {
  return serial(p, async () => {
    const c = discord.config(p);
    if (!on(p) || !d) return 'ignored: the bridge is off';
    if (d.guild_id && c.guild && String(d.guild_id) !== c.guild) return 'ignored: another server';
    if (t === 'MESSAGE_DELETE_BULK') { const out = []; for (const id of d.ids || []) out.push(sources(p)[d.channel_id] ? await deleted(p, { id, channel_id: d.channel_id }) : 'ignored'); return out.join(', '); }
    const ch = sources(p)[String(d.channel_id || '')];
    if (!ch) return 'ignored: not a bridged channel';
    if (!SNOWFLAKE.test(String(d.id || ''))) return 'ignored: not a message';
    await startedAt(p, ch, String(d.channel_id));
    if (t === 'MESSAGE_CREATE') return created(p, d, ch);
    if (t === 'MESSAGE_UPDATE') return updated(p, d, ch);
    if (t === 'MESSAGE_DELETE') return deleted(p, d);
    return 'ignored: ' + String(t).slice(0, 40);
  });
}

// ---------- Portal -> Discord.
// A webhook's name follows Discord's rule for webhook names (no "clyde" or "discord", any case, up to 80
// characters); usernames sent with each message follow the same rule, plus Discord's username rule
// (no @, #, :, or ```, and never "everyone" or "here"), so Discord never turns a post down for its name.
export function safeName(name, fallback = 'Portal member') {
  let s = String(name || '').replace(/```/g, '').replace(/[@#:]/g, '');
  for (let prev = null; prev !== s;) { prev = s; s = s.replace(/discord|clyde/gi, ''); }
  s = s.replace(/\s+/g, ' ').trim().slice(0, NAME_MAX).trim();
  return !s || /^(everyone|here)$/i.test(s) ? fallback : s;
}
const hookName = (p) => safeName(`${p.name} portal`, 'Project portal');
// Webhooks are remembered per Discord channel in p-dbridge `hooks`: {id, token}. Every webhook id the
// bridge ever made or recognized stays in `ourHooks` (id -> when), so posts from one that was deleted and
// replaced are still never read back in.
async function ourHook(p, id) { return !!(await bget(p, 'ourHooks', String(id))); }
async function hookIds(p) { return [...(await bridgeRoom(p)).doc.getMap('ourHooks').keys()]; }
async function makeHook(p, target) {
  // One this application made before (its record lost) is used again rather than making another.
  const app = await appId(p);
  const list = await discord.rest(p, 'GET', `/channels/${target}/webhooks`).catch((e) => { if (e.status === 403 || e.status === 401) throw e; return []; });
  let h = (Array.isArray(list) ? list : []).find((w) => w && w.type === 1 && w.token && app && String(w.application_id) === app);
  if (!h) h = await discord.rest(p, 'POST', `/channels/${target}/webhooks`, { name: hookName(p) });
  if (!h || !h.id || !h.token) throw new discord.DiscordError(0, 'Discord did not hand back a webhook for the chat bridge.');
  await bset(p, 'hooks', target, { id: String(h.id), token: String(h.token), at: new Date().toISOString() });
  await bset(p, 'ourHooks', String(h.id), new Date().toISOString());
  return { id: String(h.id), token: String(h.token) };
}
// Runs fn with the channel's webhook. A webhook someone deleted (Discord answers 404) is made again once.
async function withHook(p, target, fn) {
  let h = await bget(p, 'hooks', target) || await makeHook(p, target);
  try { return { out: await fn(h), hook: h }; }
  catch (e) {
    if (e.status !== 404) throw e;
    await bset(p, 'hooks', target, undefined);
    h = await makeHook(p, target);
    return { out: await fn(h), hook: h };
  }
}

// What goes to Discord for a portal message: the text with masked links shown as their address (the same
// rule as alerts), @Name turned into a real mention for each person linked a trusted way that the message
// names, a quote line for a reply, and pings for those people only, never roles, @everyone, or @here.
export function render(p, ix, m) {
  const roster = R.roster(ix), uidOf = {};
  for (const [uid, r] of Object.entries(roster)) if (linkedPerson(ix, r)) uidOf[r.key] = uid;
  let content = discord.unmask(m.text);
  const users = [];
  const people = (m.mentions || []).map((k) => [k, ix.people.get(k)]).filter(([k, v]) => v && v.name && uidOf[k]).sort((a, b) => b[1].name.length - a[1].name.length);
  for (const [k, v] of people) {
    const esc = v.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`@${esc}(?![\\p{L}\\p{N}_])`, 'giu');
    if (re.test(content)) { content = content.replace(re, `<@${uidOf[k]}>`); users.push(uidOf[k]); }
  }
  if (m.replyTo && m.replyTo.name) content = `> **${discord.unmask(oneLine(m.replyTo.name, 60))}**: ${discord.unmask(oneLine(m.replyTo.excerpt, 90))}\n${content}`;
  if (content.length > CONTENT_MAX) content = content.slice(0, CONTENT_MAX - 1) + '…';
  const a = m.author || {};
  const username = safeName(a.via === 'agent' ? `${a.name} (agent)` : a.name);
  return { content, username, allowed_mentions: users.length ? { users: [...new Set(users)].slice(0, 100) } : { parse: [] }, flags: 4 };
}

const outChains = new Map(), tries = new Map();
let pending = 0;
function enqueue(p, ev) {
  pending++;
  const run = (outChains.get(p.id) || Promise.resolve()).then(() => send(p, ev))
    .catch((e) => {
      if (ev.op === 'create') tries.set(ev.id, (tries.get(ev.id) || 0) + 1);
      discord.recordError(p, `${ev.op === 'create' ? 'A chat message' : ev.op === 'edit' ? 'A chat edit' : 'A chat delete'} didn't reach Discord: ${e.message}`);
    })
    .finally(() => { pending--; });
  outChains.set(p.id, run);
  return run;
}
async function send(p, ev) {
  const target = targets(p)[ev.channel];
  if (!target || !discord.botReady(p)) return;
  const r = await room(p.club, `p-chan-${ev.channel}-${ev.month}`), msgs = r.doc.getMap('messages');
  const m = msgs.get(ev.id);
  if (!m || (m.discord && m.discord.in)) return;   // never send a Discord message back
  if (ev.op === 'create') {
    if (m.deleted || (m.discord && m.discord.id)) return;
    const ix = await D.index(p), body = render(p, ix, m);
    // A resend first looks for the post among the channel's newest messages: the post may have gone out
    // last time while its id never got saved, and posting again would show it twice.
    let out = null, hook = null;
    if (ev.recent) {
      const app = await appId(p);
      for (const x of ev.recent) {
        if (!x || x.content !== body.content || !x.webhook_id || (await twinGet(p, x.id))) continue;
        if ((await ourHook(p, String(x.webhook_id))) || (app && String(x.application_id) === app)) { out = x; hook = { id: String(x.webhook_id) }; break; }
      }
    }
    if (!out) ({ out, hook } = await withHook(p, target, (h) => discord.rest(p, 'POST', `/webhooks/${h.id}/${h.token}?wait=true`, body)));
    if (!out || !SNOWFLAKE.test(String(out.id || ''))) throw new discord.DiscordError(0, 'Discord did not say which message it posted.');
    const cur = msgs.get(ev.id) || m;
    r.doc.transact(() => msgs.set(ev.id, { ...cur, discord: { id: String(out.id), channel: target, hook: hook.id } }), { portal: true });
    await twinSet(p, out.id, { channel: ev.channel, month: ev.month, id: ev.id, out: true, dch: target });
    tries.delete(ev.id);
    return;
  }
  const dm = m.discord;
  if (!dm || !dm.id) return;
  // An edit or delete has to use the webhook that posted the message. Deleting a webhook in Discord
  // leaves its messages there, but nothing can edit or delete them through the API any more (a new
  // webhook can't touch the old one's posts), so the Profile page says to change the copy by hand.
  const h = await bget(p, 'hooks', dm.channel);
  const what = ev.op === 'edit' ? 'edit' : 'delete';
  if (!h || h.id !== dm.hook) {
    discord.recordError(p, `A chat ${what} couldn't reach its Discord copy, because the webhook that posted it was deleted. ${what === 'edit' ? 'Edit' : 'Delete'} the copy in Discord by hand.`);
    return;
  }
  const path = `/webhooks/${h.id}/${h.token}/messages/${dm.id}`;
  try {
    if (ev.op === 'edit' && !m.deleted) {
      const ix = await D.index(p), body = render(p, ix, m);
      // allowed_mentions again: without it Discord reads the edited text with its default pings.
      await discord.rest(p, 'PATCH', path, { content: body.content, allowed_mentions: body.allowed_mentions, flags: 4 });
    } else if (ev.op === 'delete') await discord.rest(p, 'DELETE', path);
  } catch (e) {
    if (e.status !== 404) throw e;
    if (ev.op === 'edit') discord.recordError(p, 'A chat edit couldn\'t reach its Discord copy, because someone deleted the copy in Discord.');
  }
}
D.onChat((p, ev) => {
  const target = on(p) && targets(p)[ev.channel];
  if (!target) return;
  // A channel that just started bridging starts now, so older portal messages aren't sent later.
  startedAt(p, ev.channel, target).catch(() => {});
  enqueue(p, ev);
});
// Wait until what is queued for Discord has gone (the sync answers the scheduler after this; tests too).
export async function drain(ms = 20000) {
  const t0 = Date.now();
  while (pending > 0 && Date.now() - t0 < ms) await new Promise((ok) => setTimeout(ok, 20));
  return pending === 0;
}

// ---------- The 10-minute catch-up (portalapi.mjs discordSync calls it after the intake). For each
// bridged channel:
//   1. Discord messages after the pair's cursor (100 a page, at most 300), each read in as if the listener
//      had sent it (dedupe by id). One that fails on 2 syncs in a row is skipped, so one bad message can't
//      hold the channel back.
//   2. The last 7 days of messages from Discord the portal has, checked against Discord, newest first (at
//      most 10 pages of 100): one Discord no longer has is deleted in the portal, and an edit the listener
//      missed is applied.
//   3. Portal messages from the last day that never reached Discord, each tried up to 3 times per relay
//      start, after looking for them among the channel's newest messages.
export async function catchUp(p) {
  if (!on(p)) return null;
  await prune(p);
  const out = { read: 0, added: 0, sent: 0, edited: 0, deleted: 0, skipped: 0, errors: 0 };
  for (const [ch, target] of Object.entries(targets(p))) {
    const start = await startedAt(p, ch, target), k = pairKey(ch, target);
    try {
      let after = (await bget(p, 'cursors', k)) || discord.snowflakeAt(Date.parse(start));
      read: for (let n = 0; n < CATCH_UP_MAX;) {
        const page = await discord.rest(p, 'GET', `/channels/${target}/messages?after=${after}&limit=100`);
        const list = (Array.isArray(page) ? page : []).sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
        for (const d of list) {
          out.read++; n++;
          let res;
          try { res = await ingest(p, 'MESSAGE_CREATE', { ...d, channel_id: target }); await bset(p, 'fails', String(d.id), undefined); }
          catch (e) {
            const fails = (Number(await bget(p, 'fails', String(d.id))) || 0) + 1;
            if (fails < FAILS) { await bset(p, 'fails', String(d.id), fails); throw e; }
            await bset(p, 'fails', String(d.id), undefined);
            out.skipped++;
            discord.recordError(p, `The chat bridge skipped a Discord message it couldn't add on ${FAILS} syncs in a row (${discord.jumpLink(discord.config(p), target, d.id)}): ${e.message}`);
          }
          if (res === 'created') out.added++;
          after = d.id;
          await bset(p, 'cursors', k, after);
          if (n >= CATCH_UP_MAX) break read;
        }
        if (list.length < 100) break;
      }
      const r2 = await recheck(p, ch, target, start);
      out.edited += r2.edited; out.deleted += r2.deleted;
    } catch (e) { out.errors++; discord.recordError(p, `The chat bridge couldn't read the Discord channel bridged to ${teamName(p, ch)}: ${e.message}`); }
    const now = Date.now(), cut = new Date(Math.max(Date.parse(start), now - RESEND_MS)).toISOString(), resend = [];
    for (const month of new Set([P.monthOf(p, new Date(now - RESEND_MS)), P.monthOf(p)])) {
      (await room(p.club, `p-chan-${ch}-${month}`)).doc.getMap('messages').forEach((m, id) => {
        if (!m || m.deleted || m.discord || m.at <= cut || now - Date.parse(m.at) < RESEND_AFTER_MS || (tries.get(id) || 0) >= TRIES) return;
        resend.push({ op: 'create', channel: ch, month, id });
      });
    }
    if (resend.length) {
      let recent = [];
      try { recent = await discord.rest(p, 'GET', `/channels/${target}/messages?limit=100`); } catch (e) { console.error('bridge resend check', e.message); }
      for (const ev of resend) { out.sent++; enqueue(p, { ...ev, recent: Array.isArray(recent) ? recent : [] }); }
    }
  }
  await drain(20000);
  return out;
}
// Step 2 of the catch-up for one channel.
async function recheck(p, ch, target, start) {
  const out = { edited: 0, deleted: 0 }, now = Date.now();
  const floor = discord.snowflakeAt(Math.max(Date.parse(start), now - RECHECK_MS));
  const twins = [];
  for (const month of new Set([P.monthOf(p, new Date(now - RECHECK_MS)), P.monthOf(p)])) {
    (await room(p.club, 'p-dtwin-' + month)).doc.getMap('twins').forEach((v, id) => {
      if (v && !v.out && v.channel === ch && (v.dch || target) === target && BigInt(id) >= BigInt(floor)) twins.push(id);
    });
  }
  if (!twins.length) return out;
  const oldest = twins.reduce((a, b) => (BigInt(a) < BigInt(b) ? a : b));
  const seen = new Map();
  let before = null, low = null, complete = false;
  for (let page = 0; page < RECHECK_PAGES; page++) {
    const list = await discord.rest(p, 'GET', `/channels/${target}/messages?limit=100${before ? `&before=${before}` : ''}`);
    const arr = Array.isArray(list) ? list : [];
    for (const d of arr) { seen.set(String(d.id), d); low = low === null ? d.id : (BigInt(d.id) < BigInt(low) ? d.id : low); }
    if (arr.length < 100) { complete = true; break; }
    if (BigInt(low) <= BigInt(oldest)) break;
    before = low;
  }
  for (const id of twins) {
    // Only ids the pages reached: past the last page nothing is known, so nothing is deleted.
    if (!complete && (low === null || BigInt(id) < BigInt(low))) continue;
    const d = seen.get(String(id));
    const res = d ? await ingest(p, 'MESSAGE_UPDATE', { ...d, channel_id: target }) : await ingest(p, 'MESSAGE_DELETE', { id, channel_id: target });
    if (res === 'edited') out.edited++;
    if (res === 'deleted') out.deleted++;
  }
  return out;
}

// ---------- The listener's health, for the Profile page: when we last heard from it (an event or its
// heartbeat every 2 minutes). Kept in memory and written to the store at most every 10 minutes, so a
// relay that just started still knows.
const seen = new Map();   // club -> {at, savedAt, loaded}
async function lastSeen(p) {
  let s = seen.get(p.club);
  if (!s) { s = { at: null, savedAt: 0, loaded: false }; seen.set(p.club, s); }
  if (!s.loaded) {
    s.loaded = true;
    try { const doc = await store.get('bridge', p.club + '--listener'); if (doc && doc.at && (!s.at || doc.at > s.at)) s.at = doc.at; } catch (e) { console.error('bridge seen', e.message); }
  }
  return s;
}
async function heard(p) {
  const s = await lastSeen(p), at = new Date().toISOString();
  s.at = at;
  if (Date.now() - s.savedAt > SAVE_SEEN_MS) { s.savedAt = Date.now(); store.put('bridge', p.club + '--listener', { at }).catch((e) => console.error('bridge seen', e.message)); }
}
// {channels, live, since} for GET /api/p/<project>, or null when nothing is bridged. No ids.
export async function status(p) {
  if (!on(p)) return null;
  const s = await lastSeen(p);
  return { channels: Object.keys(targets(p)), live: !!s.at && Date.now() - Date.parse(s.at) < LIVE_MS, since: s.at, listener: !!discord.bridgeKey(p) };
}

// ---------- HTTP: the listener's three routes. Each needs X-Bridge-Key (compared as sha256 digests in
// constant time); the key also says which project it is.
//   GET  /discord/bridge-config   {channels: {Discord channel: portal channel}, webhooks, intake: [Discord channel]}
//   POST /discord/events          one gateway event, or {heartbeat: true}
//   POST /discord/intake          run the intake now (the listener calls it about 30 s after the last new
//                                 message in an intake channel; intake.mjs)
// `intake` lists the intake channels (#updates and the team channels, intake.mjs) when the intake can
// sort messages (bot, channel ids, and the Anthropic key set). It is kept apart from `channels`: the
// listener forwards only message creates there, and a channel that is only in `intake` (#updates) is
// never copied into portal chat.
export function intakeIds(p) { return discord.botReady(p) && discord.aiKey() ? [...discord.intakeChannels(p).keys()] : []; }
function projectFor(req) {
  const got = digest(req.headers['x-bridge-key'] || '');
  for (const p of Object.values(P.PROJECTS)) { const k = discord.bridgeKey(p); if (k && timingSafeEqual(got, digest(k))) return p; }
  return null;
}
// The body as JSON. A body over MAX_BODY is read to its end and thrown away (up to DRAIN_MAX), so the
// listener gets a clean 413 instead of a reset connection; past DRAIN_MAX the connection is closed once
// the 413 is out.
function readBody(req) {
  return new Promise((ok, no) => {
    let size = 0, over = false; const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { over = true; chunks.length = 0; }
      else chunks.push(c);
      if (size > DRAIN_MAX) { req.pause(); no(Object.assign(new Error('too large'), { cut: true })); }
    });
    req.on('end', () => {
      if (over) return no(new Error('too large'));
      try { ok(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch { no(new Error('body must be JSON')); }
    });
    req.on('error', no);
  });
}
export async function handle(req, res, url) {
  const path = url.pathname;
  if (path !== '/discord/events' && path !== '/discord/bridge-config' && path !== '/discord/intake') return false;
  const p = projectFor(req);
  if (!p) { req.resume(); json(res, 401, { error: 'wrong bridge key' }); return true; }
  if (path === '/discord/bridge-config') {
    req.resume();
    if (req.method !== 'GET') { json(res, 405, { error: 'method not allowed' }); return true; }
    await heard(p);
    json(res, 200, { channels: on(p) ? sources(p) : {}, webhooks: on(p) ? await hookIds(p) : [], intake: intakeIds(p) });
    return true;
  }
  if (path === '/discord/intake') {
    req.resume();
    if (req.method !== 'POST') { json(res, 405, { error: 'method not allowed' }); return true; }
    if (!intakeIds(p).length) { json(res, 503, { error: 'the intake is not set up (bot, channel ids, and Anthropic key)' }); return true; }
    // The run happens inside this request: Cloud Run only gives the relay CPU while a request is open.
    try { json(res, 200, await intake.syncWhenFree(p, { quiet: intake.fastQuietMs() })); }
    catch (e) { console.error('intake run', e.message); json(res, 500, { error: 'the intake run failed: ' + e.message }); }
    return true;
  }
  if (req.method !== 'POST') { req.resume(); json(res, 405, { error: 'method not allowed' }); return true; }
  let b;
  try { b = await readBody(req); }
  catch (e) {
    if (e.message !== 'too large') { json(res, 400, { error: e.message }); return true; }
    res.writeHead(413, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...(e.cut ? { Connection: 'close' } : {}) });
    res.end(JSON.stringify({ error: 'too large' }), () => { if (e.cut) req.destroy(); });
    return true;
  }
  await heard(p);
  if (b.heartbeat) { json(res, 200, { ok: true }); return true; }
  const t = String(b.t || '');
  if (!/^MESSAGE_(CREATE|UPDATE|DELETE|DELETE_BULK)$/.test(t) || !b.d || typeof b.d !== 'object') { json(res, 400, { error: 'send {t, d} for a message event, or {heartbeat: true}' }); return true; }
  // A new message in an intake channel gets 👀 first (intake.seen), then a bridged channel's message is
  // copied into portal chat as before. #updates isn't bridged, so its messages stop at the 👀.
  try {
    const seen = t === 'MESSAGE_CREATE' ? await intake.seen(p, b.d) : null;
    json(res, 200, { ok: true, result: await ingest(p, t, b.d), ...(seen ? { intake: seen } : {}) });
  }
  catch (e) { console.error('bridge event', t, e.message); json(res, 500, { error: 'the relay could not take that event; send it again' }); }
  return true;
}
