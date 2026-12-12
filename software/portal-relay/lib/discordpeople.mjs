// Who is who on Discord (PORTAL.md "Discord"): the roster in index meta `discordPeople`, keyed by Discord
// user id: {name, teams, key, linkedBy, linkedAt, notMe, matchTried, discordName, at, prompted,
// openQuestion: {text, thread, about, at, post, threadAfter, welcome}, watch}.
// `name` and `teams` come from /join; `key` ties the account to a portal person, and then the portal
// profile's name and teams win. `linkedBy` says how: 'name' (the intake or /join matched the Discord
// name to one portal person), 'button' (Connect Discord), 'code' (/link), 'admin' (Profile page), or
// 'access' (the person said Yes to the link /access left, access.mjs). `access: {at, confirmed,
// declined}` marks an account that got portal access with /access (never the email).
// `notMe` lists portal people this account must never be matched to by name again ("not me", an undo). Also the message log: one relay-
// only room per month (p-dlog-<yyyymm>, which browsers can't open: projects.mjs ROOM doesn't match it),
// holding what happened to every message the intake read, so nothing is filed twice and an edit is seen.
import { createHmac, timingSafeEqual } from 'node:crypto';
import * as Y from 'yjs';
import { room } from './rooms.mjs';
import * as D from './portaldoc.mjs';
import * as P from './projects.mjs';

const ROSTER = 'discordPeople';
export const LOG_BYTES = Number(process.env.DISCORD_LOG_BYTES) || 600000;
export const LOG_TEXT = 1000;   // characters of each message kept in the log

export function roster(ix) { return { ...(ix.meta.get(ROSTER) || {}) }; }
export function setPerson(ix, uid, patch) {
  const all = roster(ix), prev = all[uid] || {};
  const next = patch === null ? null : { ...prev, ...patch, at: new Date().toISOString() };
  ix.doc.transact(() => { if (next) all[uid] = next; else delete all[uid]; ix.meta.set(ROSTER, all); }, { portal: true });
  return next;
}
// The name and teams the intake uses for a Discord author: a linked portal person's profile first, then
// /join, then the Discord display name.
export function whoIs(ix, uid, user = {}) {
  const r = roster(ix)[uid] || {}, linked = r.key ? ix.people.get(r.key) : null;
  const discordName = String(user.global_name || user.username || r.discordName || 'someone').slice(0, 60);
  return {
    name: String((linked && linked.name) || r.name || discordName).slice(0, 60),
    teams: (linked && linked.teams && linked.teams.length ? linked.teams : r.teams) || [],
    linked: linked ? linked.name : null, discordName, entry: r,
  };
}

// The code a person types into /link: 8 characters (40 bits of Crockford base32, so I, L, and O typed
// by mistake still match)
// from a keyed hash of their portal key and the day, so it changes daily and can't be worked out without
// the relay's secret. Today's and yesterday's both work.
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';   // Crockford base32: no I, L, O, or U
const secret = () => process.env.PORTAL_KEY_SECRET || process.env.SESSION_SECRET || '';
export function linkCode(p, key, day = P.today(p)) {
  const h = createHmac('sha256', secret()).update(`discord-link:${p.id}:${key}:${day}`).digest();
  let n = 0n; for (let i = 0; i < 5; i++) n = (n << 8n) | BigInt(h[i]);
  let out = ''; for (let i = 0; i < 8; i++) { out = ALPHABET[Number(n & 31n)] + out; n >>= 5n; }
  return out;
}
const dayBefore = (ymd) => new Date(Date.parse(ymd + 'T12:00:00Z') - 86400000).toISOString().slice(0, 10);
export const normCode = (code) => String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/[IL]/g, '1').replace(/O/g, '0').slice(0, 8);
// The portal keys a code matches (today's or yesterday's code). More than one match is refused by the
// caller rather than guessed.
export function keysForCode(p, ix, code) {
  const c = Buffer.from(normCode(code).padEnd(8, '_'));
  const days = [P.today(p), dayBefore(P.today(p))], hits = new Set();
  ix.people.forEach((v, key) => { for (const d of days) if (timingSafeEqual(Buffer.from(linkCode(p, key, d)), c)) hits.add(key); });
  return [...hits];
}
// One Discord account per portal person: linking moves the link. `how` is the linkedBy value. A link the
// person or an admin makes clears that person from the account's notMe.
export function link(ix, uid, key, how, extra = {}) {
  const all = roster(ix), at = new Date().toISOString();
  for (const [id, r] of Object.entries(all)) if (id !== uid && r && r.key === key) all[id] = { ...r, key: null, linkedBy: null, linkedAt: null };
  const prev = all[uid] || {};
  all[uid] = { ...prev, ...extra, key, linkedBy: how, linkedAt: at, notMe: how === 'name' ? prev.notMe || [] : (prev.notMe || []).filter((k) => k !== key), at };
  ix.doc.transact(() => ix.meta.set(ROSTER, all), { portal: true });
}

// ---------- Matching a Discord account to a portal person by name.
// Lowercase, trimmed, spaces collapsed, and emoji and punctuation taken off both ends: "  Kai ⚡ " and
// "kai!" are both "kai".
export const normName = (s) => String(s || '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim()
  .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '').trim();
// The names to try, in order: the server nickname, the display name, the username.
export const candidatesOf = (user = {}, nick = null) => [nick, user.global_name, user.username].map(normName).filter(Boolean);
// The one portal key these names point to, or null. A candidate matches a person whose profile name is
// the same; a one-word candidate with no such person matches a person whose first name it is. All
// candidates' matches together must be exactly one person, nobody else's Discord account may be linked
// to them, and they must not be in this account's notMe.
export function matchByName(ix, uid, candidates) {
  const entry = roster(ix)[uid] || {}, people = [];
  ix.people.forEach((v, k) => { if (v && v.name) people.push({ key: k, full: normName(v.name) }); });
  const hits = new Set();
  for (const c of new Set(candidates)) {
    let found = people.filter((x) => x.full === c);
    if (!found.length && !c.includes(' ')) found = people.filter((x) => x.full.split(' ')[0] === c);
    found.forEach((x) => hits.add(x.key));
  }
  if (hits.size !== 1) return null;
  const [key] = hits;
  if ((entry.notMe || []).includes(key)) return null;
  if (Object.entries(roster(ix)).some(([id, r]) => id !== uid && r && r.key === key)) return null;
  return key;
}

// ---------- The message log.
const monthOfId = (p, id) => P.monthOf(p, new Date(Number((BigInt(id) >> 22n) + 1420070400000n)));
async function logRoom(p, month) { return room(p.club, 'p-dlog-' + month); }
export async function logGet(p, id) {
  const r = await logRoom(p, monthOfId(p, id));
  return r.doc.getMap('log').get(String(id)) || null;
}
const full = new Set();
export async function logPut(p, entry) {
  const month = monthOfId(p, entry.id), r = await logRoom(p, month);
  if (Y.encodeStateAsUpdate(r.doc).length > LOG_BYTES) {
    if (!full.has(month)) { full.add(month); console.error(`discord log ${p.id} ${month} is full; messages are filed without being logged`); }
    return false;   // the intake says so in the status
  }
  const map = r.doc.getMap('log');
  const next = { ...(map.get(String(entry.id)) || {}), ...entry };
  if (entry.text !== undefined) next.text = String(entry.text || '').slice(0, LOG_TEXT);
  r.doc.transact(() => map.set(String(entry.id), next), { portal: true });
  return true;
}
