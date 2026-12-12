// Contribution metrics (PORTAL.md "Metrics"): a raw event log of who did what in a project portal,
// and per-day counters built from it for the Activity page, the metrics route, and get_metrics.
//
//   record(p, event)   one event, or an array of them. Never blocks or throws: a change never waits on
//                      metrics and never fails because of them. Called from each op in portaldoc.mjs,
//                      from live typing in doc rooms (below), and from the Discord intake.
//   flush()            writes buffered events as NDJSON (files.mjs: metrics/<club>/<day>/<iso>-<rand>.ndjson)
//                      and the day counters (store: metrics/<club>--<day>). Every 60 s and on SIGTERM.
//   query(p, opts)     totals and per-day series by person, team, or day.
//   backfill(p)        rebuilds counters for the days before recording began from what the rooms hold.
//
// An event is {at, key, via, actor, op, teams, doc?, kind?, request?, channel?, words?, chars?, ms?, n?, meta?}.
// key is the person's portal key (never an email), via is person, agent, or discord, and actor is set
// only for agents (their label) and the Discord bot. normalize() keeps only those fields, so no message
// text or email can reach the log even if a caller passes one.
import { randomBytes } from 'node:crypto';
import * as P from './projects.mjs';
import * as files from './files.mjs';
import * as store from './store.mjs';
import { room, onRoomLoad, whoOf } from './rooms.mjs';

// ---------- Event names. The Discord intake records these (MERGE-NOTES.md has where and with what).
export const DISCORD = {
  update: 'discord_update',                    // a message filed into a draft: meta.items {section: count}, n photos
  questionAsked: 'discord_question_asked',
  questionAnswered: 'discord_question_answered', // ms from the question to the answer
  offtopic: 'discord_offtopic',
  linked: 'discord_linked',                    // a Discord account linked to a portal person: meta.how (LINK_HOW)
  join: 'discord_join',
};
// How a Discord account got linked: matched by name by the intake, the Connect Discord button, /link
// with the daily code, or an admin on the Profile page. The one string meta keeps, and only these values.
export const LINK_HOW = ['name', 'button', 'code', 'admin', 'access'];
// Events that count for the person in `key` even though someone else caused them.
const RECEIVED = new Set(['react_received', 'mention_received']);
// Events that aren't activity on their own (no sparkline count).
const QUIET = new Set(['active', 'profile', 'team_join', 'team_leave']);

const FLUSH_MS = Number(process.env.METRICS_FLUSH_MS) || 60000;
const TYPING_MS = Number(process.env.METRICS_TYPING_MS) || 2000;
const MAX_BUFFER = 5000;
const KEEP_DAYS = 400;
const DAY = 86400000;

// The storage layer, swappable in tests (test-metrics.mjs makes writes fail this way).
export const io = {
  putLog: (path, text) => files.putLog(path, text),
  readLog: (path) => files.readLog(path),
  listLogs: (prefix) => files.listLogs(prefix),
  delLog: (path) => files.delLog(path),
  getDay: (id) => store.get('metrics', id),
  putDay: (id, doc) => store.put('metrics', id, doc),
};

// The #updates intake's own identity (portaldoc.botEmail): its events count for teams, not a person.
const botEmail = (p) => `discord-bot@${p.club}.invalid`;
const botKeys = new Map();
const botKey = (p) => { if (!botKeys.has(p.club)) botKeys.set(p.club, P.keyOf(botEmail(p))); return botKeys.get(p.club); };

// ---------- Normalizing: only known fields, only ids, counts, and short labels.
const KEY = /^[0-9a-f]{16}$/, ID = /^[0-9a-f]{12}$/, OP = /^[a-z][a-z_]{1,39}$/, KIND = /^[a-z_]{1,20}$/;
const num = (v) => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Math.max(0, Math.round(Number(v))) : undefined);
const label = (s) => { s = String(s ?? '').replace(/[^\p{L}\p{N} ._#:()-]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 40); return s || null; };
function safeMeta(m) {
  if (!m || typeof m !== 'object' || Array.isArray(m)) return undefined;
  const out = {};
  for (const [k, v] of Object.entries(m).slice(0, 12)) {
    const kk = label(k); if (!kk) continue;
    if (typeof v === 'boolean') out[kk] = v;
    else if (typeof v === 'number') { const n = num(v); if (n !== undefined) out[kk] = n; }
    else if (v && typeof v === 'object' && !Array.isArray(v)) {   // counts by name, like items by section
      const o = {}; for (const [k2, v2] of Object.entries(v).slice(0, 12)) { const n = num(v2), l = label(k2); if (l && n !== undefined) o[l] = n; }
      if (Object.keys(o).length) out[kk] = o;
    }
    // Strings are left out on purpose: a string in meta is the easiest way for text to leak in.
  }
  return Object.keys(out).length ? out : undefined;
}
export function normalize(p, e) {
  const at = e.at && !isNaN(Date.parse(e.at)) ? new Date(e.at).toISOString() : new Date().toISOString();
  const out = { at, key: null, via: 'person', actor: null, op: String(e.op), teams: [] };
  if (e.who) {
    out.via = e.who.via === 'agent' ? 'agent' : 'person';
    if (String(e.who.email || '') === botEmail(p)) { out.via = 'discord'; out.actor = 'Discord'; }
    else { out.key = P.keyOf(e.who.email); if (out.via === 'agent') out.actor = label(e.who.label) || 'agent'; }
  } else {
    out.key = KEY.test(String(e.key || '')) ? String(e.key) : null;
    out.via = ['person', 'agent', 'discord'].includes(e.via) ? e.via : 'person';
    out.actor = out.via === 'person' ? null : label(e.actor);
  }
  if (out.key && out.key === botKey(p)) { out.key = null; out.via = 'discord'; out.actor = 'Discord'; }
  // Old team ids (projects.mjs renamed) count as the new team; a dropped team's id is left out.
  out.teams = P.currentTeams(p, e.teams);
  if (ID.test(String(e.doc || ''))) out.doc = String(e.doc);
  if (ID.test(String(e.request || ''))) out.request = String(e.request);
  if (P.channels(p).includes(String(e.channel || ''))) out.channel = String(e.channel);
  if (KIND.test(String(e.kind || ''))) out.kind = String(e.kind);
  for (const f of ['words', 'chars', 'ms', 'n']) { const n = num(e[f]); if (n !== undefined) out[f] = n; }
  const meta = safeMeta(e.meta) || {};
  if (out.op === DISCORD.linked && e.meta && LINK_HOW.includes(e.meta.how)) meta.how = e.meta.how;
  if (Object.keys(meta).length) out.meta = meta;
  return out;
}

// ---------- Counters. One event adds these to its person (by key) and to each of its teams.
const sum = (o) => (o && typeof o === 'object' ? Object.values(o).reduce((a, b) => a + (Number(b) || 0), 0) : Number(o) || 0);
export function countersOf(e) {
  const c = QUIET.has(e.op) ? {} : { events: 1 };
  const m = e.meta || {};
  switch (e.op) {
    case 'doc_create': if (!m.discord) c.notes = { [e.kind || 'doc']: 1 }; if (e.words) c.words_added = e.words; break;
    case 'doc_write': if (e.words) c.words_added = e.words; if (m.wordsRemoved) c.words_removed = m.wordsRemoved; if (e.chars) c.chars_added = e.chars; if (m.charsRemoved) c.chars_removed = m.charsRemoved; break;
    case 'doc_update': c.doc_updates = 1; break;
    case 'decision_decided': c.decided = 1; break;
    case 'test_pass': c.test_pass = 1; break;
    case 'test_fail': c.test_fail = 1; break;
    case 'archived': c.archived = 1; break;
    case 'doc_check': c.checked = 1; if (e.ms !== undefined) { c.check_ms = e.ms; c.check_n = 1; } break;
    case 'doc_comment': c.comments = 1; if (e.words) c.comment_words = e.words; break;
    case 'file_add': if (e.kind === 'photo') c.photos = 1; else c.files = 1; break;
    case 'file_remove': c.files_removed = 1; break;
    case 'publish_ready': c.publish_ready = 1; break;
    case 'published': c.published = 1; break;
    case 'request_create': c.req_created = 1; break;
    case 'request_claim': c.req_claimed = 1; if (e.ms !== undefined) { c.claim_ms = e.ms; c.claim_n = 1; } break;
    case 'request_resolve': c.req_resolved = 1; if (e.ms !== undefined) { c.resolve_ms = e.ms; c.resolve_n = 1; c.resolve_list = [e.ms]; } break;
    case 'request_reopen': c.req_reopened = 1; break;
    case 'request_reply': c.req_replied = 1; break;
    case 'message': c.chat = { [e.channel === 'all' ? 'all' : 'team']: 1 }; if (m.reply) c.replies = 1; if (e.words) c.chat_words = e.words; break;
    case 'message_edit': c.chat_edits = 1; break;
    case 'message_delete': c.chat_deletes = 1; break;
    case 'react': c.react_given = 1; break;
    case 'react_received': c.react_received = 1; break;
    case 'mention_given': c.mention_given = e.n ?? 1; break;
    case 'mention_received': c.mention_received = 1; break;
    case 'team_status': c.status_updates = 1; break;
    case 'blocked_set': c.blocked_set = 1; break;
    case 'blocked_clear': c.blocked_cleared = 1; if (e.ms !== undefined) c.blocked_ms = e.ms; break;
    case DISCORD.update: c.discord_updates = 1; if (e.n) c.discord_photos = e.n; if (m.items) c.discord_items = { ...m.items }; break;
    case DISCORD.questionAsked: c.questions_asked = 1; break;
    case DISCORD.questionAnswered: c.questions_answered = 1; if (e.ms !== undefined) { c.answer_ms = e.ms; c.answer_n = 1; } break;
    case DISCORD.offtopic: c.discord_offtopic = 1; break;
    case DISCORD.linked: c.discord_linked = 1; break;
    case DISCORD.join: c.discord_join = 1; break;
    default: break;
  }
  return c;
}
// Adds counters into a target: numbers add, `active` keeps 1, lists join (docs touched without repeats).
export function addTo(t, c) {
  for (const [k, v] of Object.entries(c)) {
    if (k === 'active') t.active = Math.max(t.active || 0, v || 0);
    else if (k === 'touched') { const s = new Set(t.touched || []); for (const x of v) if (s.size < 500) s.add(x); t.touched = [...s]; }
    else if (Array.isArray(v)) t[k] = [...(t[k] || []), ...v].slice(-200);
    else if (v && typeof v === 'object') addTo(t[k] || (t[k] = {}), v);
    else if (typeof v === 'number') t[k] = (t[k] || 0) + v;
  }
  return t;
}
const emptyRoll = () => ({ people: {}, teams: {}, agents: {} });
function rollInto(r, e) {
  const c = countersOf(e);
  if (e.key && (e.via !== 'agent' || RECEIVED.has(e.op))) addTo(r.people[e.key] || (r.people[e.key] = {}), { ...c, ...(RECEIVED.has(e.op) ? {} : { active: 1 }), ...(e.doc ? { touched: [e.doc] } : {}) });
  else if (e.key) addTo(r.people[e.key] || (r.people[e.key] = {}), { agent: 1 });   // an agent acting for its owner
  else if (e.via === 'agent' && e.actor) addTo(r.agents[e.actor] || (r.agents[e.actor] = {}), { agent: 1 });
  if (!RECEIVED.has(e.op)) for (const t of e.teams) addTo(r.teams[t] || (r.teams[t] = {}), c);
}

// ---------- Recording.
const state = new Map();   // club -> {p, buf, dropped, deltas: Map(day -> roll), inflight: Map, seenActive: Set, firstAt}
function st(p) {
  let s = state.get(p.club);
  if (!s) { s = { p, buf: [], dropped: 0, unlogged: 0, deltas: new Map(), inflight: new Map(), seenActive: new Set(), firstAt: null }; state.set(p.club, s); }
  return s;
}
const dayOf = (p, at) => P.today(p, new Date(at));
function bound(s) {
  if (s.buf.length <= MAX_BUFFER) return;
  const n = s.buf.length - MAX_BUFFER; s.buf.splice(0, n); s.dropped += n; s.unlogged += n;
}
// Said once per flush rather than once per event, so a long outage doesn't flood the log.
function sayDropped(s) {
  if (!s.unlogged) return;
  console.error(`metrics: dropped the ${s.unlogged} oldest unsaved events for ${s.p.club} (${s.dropped} in all); the event log couldn't be written and the buffer keeps ${MAX_BUFFER}`);
  s.unlogged = 0;
}
export function record(p, e) {
  try {
    if (!e) return;
    if (Array.isArray(e)) { for (const x of e) record(p, x); return; }
    if (!OP.test(String(e.op || ''))) return;
    const ev = normalize(p, e), s = st(p), day = dayOf(p, ev.at);
    if (ev.op === 'active') {   // the first visit each day only
      const k = day + '|' + ev.key; if (!ev.key || s.seenActive.has(k)) return;
      if (s.seenActive.size > 2000) s.seenActive.clear();
      s.seenActive.add(k);
    }
    s.buf.push(ev); bound(s);
    if (!s.firstAt || ev.at < s.firstAt) s.firstAt = ev.at;
    rollInto(s.deltas.get(day) || (s.deltas.set(day, emptyRoll()), s.deltas.get(day)), ev);
  } catch (err) { console.error('metrics record', err.message); }
}

// Helpers for the hook lines in portaldoc.mjs, so each op records with one line. They run before
// record()'s own guard, so each is wrapped: a bug here logs and records nothing instead of failing a change.
const guard = (fn) => (...a) => { try { return fn(...a); } catch (err) { console.error('metrics helper', err.message); return []; } };
export const words = (text) => (String(text || '').match(/[A-Za-z0-9][\w'.-]*/g) || []).length;
export const mentions = guard(function mentions(p, who, mp, ix, ctx = {}) {
  if (!mp || (!mp.people.length && !mp.teams.length && !mp.everyone)) return [];
  const me = P.keyOf(who.email), got = new Set(mp.people);
  // @team counts once for each member; @everyone is recorded as given but not as received by everyone.
  ix.people.forEach((v, k) => { if (v && (v.teams || []).some((t) => mp.teams.includes(t))) got.add(k); });
  got.delete(me);
  return [{ who, op: 'mention_given', n: got.size, meta: mp.everyone ? { everyone: true } : undefined, ...ctx }, ...[...got].map((k) => ({ key: k, via: 'person', op: 'mention_received', ...ctx }))];
});
export const statusEvents = guard(function statusEvents(who, team, prev, next) {
  const out = [], was = prev.blocked || '', is = next.blocked || '';
  if ((next.now || '') !== (prev.now || '') || (was && is && was !== is)) out.push({ who, op: 'team_status', teams: [team] });
  if (!was && is) out.push({ who, op: 'blocked_set', teams: [team] });
  if (was && !is) out.push({ who, op: 'blocked_clear', teams: [team], ms: prev.blockedAt ? Date.now() - Date.parse(prev.blockedAt) : undefined });
  return out;
});
export const docUpdateEvents = guard(function docUpdateEvents(who, d, next) {
  const out = [], base = { who, doc: d.id, kind: d.kind, teams: next.teams };
  if (next.status !== d.status) {
    if (d.kind === 'decision' && next.status === 'decided') out.push({ ...base, op: 'decision_decided' });
    else if (d.kind === 'test' && (next.status === 'pass' || next.status === 'fail')) out.push({ ...base, op: 'test_' + next.status });
  }
  if (next.archived && !d.archived) out.push({ ...base, op: 'archived' });
  return out.length ? out : [{ ...base, op: 'doc_update' }];
});
export const reactEvents = guard(function reactEvents(who, m, added, channel) {
  if (!added) return [];
  const me = P.keyOf(who.email);
  return [{ who, op: 'react', channel }, ...(m.author && m.author.key && m.author.key !== me ? [{ key: m.author.key, via: 'person', op: 'react_received', channel }] : [])];
});

// ---------- Live typing: one doc_write event per person per doc per typing burst (2 s after the last
// key), with words and characters added and removed, from the Y.Text change each WebSocket sends.
// The person is the connection's verified sign-in (rooms.whoOf), never a name the browser sent.
const isWord = (ch) => ch !== undefined && /[\p{L}\p{N}]/u.test(ch);
export function deltaCounts(old, now, delta) {
  let o = 0, n = 0; const d = { wa: 0, wr: 0, ca: 0, cr: 0 };
  for (const op of delta) {
    if (op.retain) { o += op.retain; n += op.retain; }
    else if (op.insert !== undefined) {
      const s = typeof op.insert === 'string' ? op.insert : '';
      // A word counts where it starts, so typing "hello" a letter at a time is one word, not five.
      for (let i = 0; i < s.length; i++) if (isWord(s[i]) && !isWord(i ? s[i - 1] : now[n - 1])) d.wa++;
      d.ca += s.length; n += s.length;
    } else if (op.delete) {
      for (let i = 0; i < op.delete; i++) if (isWord(old[o + i]) && !isWord(old[o + i - 1])) d.wr++;
      d.cr += op.delete; o += op.delete;
    }
  }
  return d;
}
const bursts = new Map();   // club|doc|key -> {p, who, doc, wa, wr, ca, cr, t}
function fireBurst(k) {
  const b = bursts.get(k); if (!b) return Promise.resolve();
  bursts.delete(k); clearTimeout(b.t);
  return room(b.p.club, 'p-index').then((r) => (r.doc.getMap('docs').get(b.doc) || {}).teams || []).catch(() => [])
    .then((teams) => record(b.p, { who: b.who, op: 'doc_write', doc: b.doc, teams, words: b.wa, chars: b.ca, meta: { live: true, wordsRemoved: b.wr, charsRemoved: b.cr } }));
}
const fireAllBursts = () => Promise.all([...bursts.keys()].map(fireBurst));
onRoomLoad((r) => {
  if (!P.isPortalRoom(r.club, r.deck) || !r.deck.startsWith('p-doc-')) return;
  const p = P.byClub(r.club), id = r.deck.slice('p-doc-'.length), text = r.doc.getText('body');
  let prev = text.toString();
  text.observe((ev, tr) => {
    const old = prev; prev = text.toString();
    const who = whoOf(r, tr.origin);
    if (!who) return;   // the relay's own writes record through their op
    const d = deltaCounts(old, prev, ev.delta);
    if (!d.ca && !d.cr) return;
    const k = `${p.club}|${id}|${P.keyOf(who.email)}|${who.via}`;
    const b = bursts.get(k) || { p, who, doc: id, wa: 0, wr: 0, ca: 0, cr: 0, t: 0 };
    b.wa += d.wa; b.wr += d.wr; b.ca += d.ca; b.cr += d.cr; b.who = who;
    clearTimeout(b.t); b.t = setTimeout(() => fireBurst(k), TYPING_MS); b.t.unref?.();
    bursts.set(k, b);
  });
});

// ---------- Saving.
const dayId = (club, day) => `${club}--${day}`;
const metaId = (club) => `${club}--meta`;
const stored = new Map();   // dayId -> the stored day doc, as last read or written
async function loadDay(club, day) {
  const id = dayId(club, day);
  if (!stored.has(id)) stored.set(id, (await io.getDay(id)) || { club, day, people: {}, teams: {}, agents: {} });
  return stored.get(id);
}
const metas = new Map();
async function loadMeta(club) {
  if (!metas.has(club)) metas.set(club, (await io.getDay(metaId(club))) || { club, start: null, first: null, last: {}, backfillDays: [] });
  return metas.get(club);
}
const clone = (x) => JSON.parse(JSON.stringify(x));
const rand = () => randomBytes(4).toString('hex');

async function flushClub(s) {
  const { p } = s, club = p.club;
  let failed = false;
  // The event log, one object per day.
  const events = s.buf.splice(0), byDay = new Map();
  for (const e of events) { const d = dayOf(p, e.at); if (!byDay.has(d)) byDay.set(d, []); byDay.get(d).push(e); }
  const keep = [];
  for (const [day, list] of byDay) {
    try { await io.putLog(`metrics/${club}/${day}/${new Date().toISOString()}-${rand()}.ndjson`, list.map((e) => JSON.stringify(e)).join('\n') + '\n'); }
    catch (err) { failed = true; keep.push(...list); console.error('metrics: event log write failed, kept for the next try', club, day, err.message); }
  }
  if (keep.length) { s.buf.unshift(...keep); bound(s); }
  sayDropped(s);
  // The day counters.
  for (const [day, delta] of [...s.deltas]) {
    s.deltas.delete(day); s.inflight.set(day, delta);
    try {
      const next = clone(await loadDay(club, day));
      for (const part of ['people', 'teams', 'agents']) for (const [k, c] of Object.entries(delta[part])) addTo(next[part][k] || (next[part][k] = {}), c);
      await io.putDay(dayId(club, day), next);
      stored.set(dayId(club, day), next);
    } catch (err) {
      failed = true; console.error('metrics: day counters write failed, kept for the next try', club, day, err.message);
      const cur = s.deltas.get(day) || emptyRoll();
      for (const part of ['people', 'teams', 'agents']) for (const [k, c] of Object.entries(delta[part])) addTo(cur[part][k] || (cur[part][k] = {}), c);
      s.deltas.set(day, cur);
    } finally { s.inflight.delete(day); }
  }
  // When recording began, and each person's last activity.
  const last = {};
  for (const e of events) if (e.key && !RECEIVED.has(e.op) && e.via !== 'agent' && (!last[e.key] || e.at > last[e.key])) last[e.key] = e.at;
  if (s.firstAt || Object.keys(last).length) {
    try {
      const m = clone(await loadMeta(club));
      if (!m.start && s.firstAt) m.start = s.firstAt;
      const d0 = m.start ? dayOf(p, m.start) : null;
      if (d0 && (!m.first || d0 < m.first)) m.first = d0;
      for (const [k, at] of Object.entries(last)) if (!m.last[k] || at > m.last[k]) m.last[k] = at;
      await io.putDay(metaId(club), m); metas.set(club, m);
    } catch (err) { failed = true; console.error('metrics: meta write failed', club, err.message); }
  }
  return !failed;
}
// Flushes and backfills both read a stored day doc, change it, and write it back, so they take turns.
let lock = Promise.resolve();
const locked = (fn) => { const r = lock.then(fn); lock = r.catch(() => {}); return r; };
async function flushNow() {
  await fireAllBursts();
  let ok = true;
  for (const s of state.values()) if (s.buf.length || s.deltas.size) ok = (await flushClub(s).catch((e) => { console.error('metrics flush', e.message); return false; })) && ok;
  return ok;
}
// Writes everything buffered. Resolves true when every write went through; never rejects.
export function flush() { return locked(flushNow); }
// For SIGTERM: flush, but give up after `ms`.
export function drain(ms = 8000) { return Promise.race([flush(), new Promise((ok) => { const t = setTimeout(() => ok(false), ms); t.unref?.(); })]); }
const flushT = setInterval(() => { flush(); }, FLUSH_MS); flushT.unref?.();

// Deletes event log days older than 400 days. The day counters stay (they are small).
export async function cleanup(p, now = Date.now()) {
  const cut = P.today(p, new Date(now - KEEP_DAYS * DAY));
  let n = 0;
  for (const name of await io.listLogs(`metrics/${p.club}/`)) {
    const day = name.split('/')[2];
    if (day < cut) { await io.delLog(name); n++; }
  }
  return n;
}
const cleanAll = () => Object.values(P.PROJECTS).forEach((p) => cleanup(p).catch((e) => console.error('metrics cleanup', p.club, e.message)));
const cleanT = setInterval(cleanAll, DAY); cleanT.unref?.();
const cleanFirst = setTimeout(cleanAll, 5 * 60000); cleanFirst.unref?.();

// ---------- Reading.
const YMD = /^\d{4}-\d{2}-\d{2}$/;
const addDays = (ymd, n) => new Date(Date.parse(ymd + 'T12:00:00Z') + n * DAY).toISOString().slice(0, 10);
async function dayView(p, day) {
  const s = st(p), doc = await loadDay(p.club, day), out = emptyRoll();
  for (const part of ['people', 'teams', 'agents']) {
    for (const src of [doc[part], doc.backfill && doc.backfill[part], s.inflight.get(day) && s.inflight.get(day)[part], s.deltas.get(day) && s.deltas.get(day)[part]]) {
      if (!src) continue;
      for (const [k0, c] of Object.entries(src)) {
        // Days saved before a team was renamed count under its new id; a dropped team's counts drop out
        // of the team totals (each person's own counts keep them).
        const k = part === 'teams' ? P.renameTeam(p, k0) : k0;
        if (!k) continue;
        addTo(out[part][k] || (out[part][k] = {}), c);
      }
    }
  }
  out.backfilled = !!doc.backfilled;
  return out;
}
const median = (list) => { if (!list.length) return null; const a = [...list].sort((x, y) => x - y), m = a.length >> 1; return a.length % 2 ? a[m] : Math.round((a[m - 1] + a[m]) / 2); };
// The columns people see, from summed counters.
export function columns(c) {
  return {
    notes: sum(c.notes), words: c.words_added || 0, words_removed: c.words_removed || 0, docs_touched: (c.touched || []).length,
    comments: c.comments || 0, chat: sum(c.chat), replies: c.replies || 0, reactions_given: c.react_given || 0, reactions_received: c.react_received || 0,
    mentions_given: c.mention_given || 0, mentions_received: c.mention_received || 0,
    requests_created: c.req_created || 0, requests_claimed: c.req_claimed || 0, requests_resolved: c.req_resolved || 0, requests_reopened: c.req_reopened || 0, requests_replied: c.req_replied || 0,
    resolve_median_ms: median(c.resolve_list || []),
    claim_avg_ms: c.claim_n ? Math.round(c.claim_ms / c.claim_n) : null, resolve_avg_ms: c.resolve_n ? Math.round(c.resolve_ms / c.resolve_n) : null,
    decided: c.decided || 0, tests_passed: c.test_pass || 0, tests_failed: c.test_fail || 0, published: c.published || 0,
    files: c.files || 0, photos: c.photos || 0, status_updates: c.status_updates || 0, blocked_set: c.blocked_set || 0, blocked_cleared: c.blocked_cleared || 0, blocked_ms: c.blocked_ms || 0,
    discord_updates: c.discord_updates || 0, discord_photos: c.discord_photos || 0, discord_items: c.discord_items || {},
    questions_asked: c.questions_asked || 0, questions_answered: c.questions_answered || 0, answer_avg_ms: c.answer_n ? Math.round(c.answer_ms / c.answer_n) : null,
    drafts_checked: c.checked || 0, check_avg_ms: c.check_n ? Math.round(c.check_ms / c.check_n) : null,
    agent_actions: c.agent || 0, events: c.events || 0,
  };
}
async function peopleOf(p) {
  try { const out = {}; (await room(p.club, 'p-index')).doc.getMap('people').forEach((v, k) => { if (v) out[k] = { name: v.name, teams: v.teams || [] }; }); return out; } catch { return {}; }
}
// opts: {from, to, by: person|team|day, person}. Bad or missing dates fall back to the last 30 days;
// a range is at most 400 days.
export async function query(p, opts = {}) {
  const today = P.today(p);
  let to = YMD.test(String(opts.to || '')) ? String(opts.to) : today;
  if (to > today) to = today;
  const meta = await loadMeta(p.club).catch(() => ({ last: {} })), s = st(p);
  const first = [meta.first, s.firstAt && dayOf(p, s.firstAt)].filter(Boolean).sort()[0] || null;
  // from=first: since the first day anything was recorded or backfilled ("This term" on the Activity page).
  let from = YMD.test(String(opts.from || '')) ? String(opts.from) : opts.from === 'first' && first ? first : addDays(to, -29);
  if (from > to) from = to;
  if (from < addDays(to, -(KEEP_DAYS - 1))) from = addDays(to, -(KEEP_DAYS - 1));
  const by = ['person', 'team', 'day'].includes(opts.by) ? opts.by : 'person';
  const only = KEY.test(String(opts.person || '')) ? String(opts.person) : null;
  const days = []; for (let d = from; d <= to; d = addDays(d, 1)) days.push(d);
  const views = await Promise.all(days.map((d) => dayView(p, d)));
  const people = await peopleOf(p);
  const total = {}, activeAll = new Set();
  views.forEach((v) => Object.entries(v.people).forEach(([k, c]) => { if (only && k !== only) return; addTo(total, c); if (c.active) activeAll.add(k); }));
  const out = { project: p.id, from, to, by, first, days, backfilled: days.filter((d, i) => views[i].backfilled), totals: { ...columns(total), active_people: activeAll.size }, rows: [] };
  if (by === 'person') {
    const keys = new Set(Object.keys(people)); views.forEach((v) => Object.keys(v.people).forEach((k) => keys.add(k)));
    for (const k of keys) {
      if (only && k !== only) continue;
      const c = {}, series = [], active = [];
      views.forEach((v, i) => { const x = v.people[k]; if (x) addTo(c, x); series.push(x ? x.events || 0 : 0); if (x && x.active) active.push(days[i]); });
      const last = (meta.last && meta.last[k]) || null, lastDay = active[active.length - 1] || null;
      out.rows.push({ key: k, name: people[k] ? people[k].name : null, teams: people[k] ? people[k].teams : [], ...columns(c), active_days: active.length, active, last_active: last && (!lastDay || dayOf(p, last) >= lastDay) ? last : lastDay, series });
    }
    out.agents = []; const ag = {};
    views.forEach((v) => Object.entries(v.agents).forEach(([l, c]) => addTo(ag[l] || (ag[l] = {}), c)));
    for (const [l, c] of Object.entries(ag)) out.agents.push({ label: l, actions: c.agent || 0 });
  } else if (by === 'team') {
    for (const { id: t, name } of p.teams) {
      const c = {}, series = [], act = new Set();
      views.forEach((v) => {
        const x = v.teams[t]; if (x) addTo(c, x); series.push(x ? x.events || 0 : 0);
        for (const [k, pc] of Object.entries(v.people)) if (pc.active && people[k] && people[k].teams.includes(t)) act.add(k);
      });
      out.rows.push({ team: t, name, ...columns(c), active_people: act.size, series });
    }
  } else {
    views.forEach((v, i) => {
      const c = {}; let act = 0;
      for (const [k, pc] of Object.entries(v.people)) { if (only && k !== only) continue; addTo(c, pc); if (pc.active) act++; }
      out.rows.push({ day: days[i], ...columns(c), active_people: act, backfilled: v.backfilled });
    });
  }
  return out;
}
// One day's raw events as NDJSON: what's saved, then what's still waiting to be saved.
export async function eventsOn(p, day) {
  if (!YMD.test(String(day || ''))) return null;
  let text = '';
  for (const name of await io.listLogs(`metrics/${p.club}/${day}/`)) text += (await io.readLog(name)) || '';
  for (const e of st(p).buf) if (dayOf(p, e.at) === day) text += JSON.stringify(e) + '\n';
  return text;
}

// ---------- Backfill: counters for the days before recording began, from what the rooms hold now.
// Idempotent: each run replaces the `backfill` part of every day it touches, and only counts things
// that happened before the first recorded event, so nothing is counted twice.
const footerLinks = (md) => { const i = md.lastIndexOf('\n## From Discord\n'); return i < 0 ? 0 : (md.slice(i).match(/https:\/\/discord\.com\/channels\/\d+\/\d+\/\d+/g) || []).length; };
export function backfill(p) { return locked(() => backfillNow(p)); }
async function backfillNow(p) {
  await flushNow();
  const meta = clone(await loadMeta(p.club));
  const start = meta.start || st(p).firstAt || new Date().toISOString();
  const ix = (await room(p.club, 'p-index')).doc;
  const byName = new Map(); ix.getMap('people').forEach((v, k) => { if (v && v.name && !byName.has(v.name)) byName.set(v.name, k); });
  const keyBy = (name) => byName.get(name) || null;
  const evs = [];
  const add = (e) => { if (e.at && e.at < start) evs.push(normalize(p, e)); };
  const by = (a) => (a ? { key: a.key, via: a.via, actor: a.label } : {});
  for (const d of Object.values(ix.getMap('docs').toJSON())) {
    const base = { doc: d.id, kind: d.kind, teams: d.teams };
    if (d.source && d.source.kind === 'discord') {
      const md = (await room(p.club, 'p-doc-' + d.id)).doc.getText('body').toString();
      add({ ...base, via: 'discord', actor: 'Discord', op: DISCORD.update, at: d.created, meta: { messages: footerLinks(md) } });
      if (d.source.checked) add({ ...base, key: keyBy(d.source.checked.name), op: 'doc_check', at: d.source.checked.at, ms: Date.parse(d.source.checked.at) - Date.parse(d.created) });
    } else add({ ...base, ...by(d.author), op: 'doc_create', at: d.created, words: d.words });
    if (d.decided) add({ ...base, key: keyBy(d.decided.name), via: d.decided.via, op: 'decision_decided', at: d.decided.at });
    if (d.publish && d.publish.state === 'published') add({ ...base, key: keyBy(d.publish.by), via: d.publish.via, op: 'published', at: d.publish.at });
    const c = (await room(p.club, 'p-cmt-' + d.id)).doc;
    for (const x of c.getArray('comments').toArray()) if (x && x.author) add({ ...base, ...by(x.author), op: 'doc_comment', at: x.at, words: words(x.text) });
    for (const f of c.getArray('files').toArray()) if (f && f.by) add({ ...base, ...by(f.by), op: 'file_add', kind: /^image\/(jpeg|png|gif|webp)$/.test(f.type) ? 'photo' : 'file', at: f.at });
  }
  for (const q of Object.values(ix.getMap('requests').toJSON())) {
    const base = { request: q.id, teams: [q.to] }, t0 = Date.parse(q.created);
    add({ ...base, ...by(q.author), teams: [q.from, q.to].filter(Boolean), op: 'request_create', at: q.created });
    if (q.claim) add({ ...base, ...by(q.claim), op: 'request_claim', at: q.claim.at, ms: Date.parse(q.claim.at) - t0 });
    if (q.resolved) add({ ...base, ...by(q.resolved), op: 'request_resolve', at: q.resolved.at, ms: Date.parse(q.resolved.at) - t0, meta: q.claim ? { claimMs: Date.parse(q.resolved.at) - Date.parse(q.claim.at) } : undefined });
    for (const r of q.replies || []) add({ ...base, ...by(r.author), op: 'request_reply', at: r.at, words: words(r.text) });
  }
  for (const [ch, info] of Object.entries(ix.getMap('channels').toJSON())) {
    for (const month of (info && info.months) || []) {
      const msgs = (await room(p.club, `p-chan-${ch}-${month}`)).doc.getMap('messages').toJSON();
      for (const m of Object.values(msgs)) {
        if (!m || !m.author || m.deleted) continue;
        const ctx = { channel: ch, at: m.at };
        add({ ...ctx, ...by(m.author), op: 'message', teams: ch === 'all' ? [] : [ch], words: words(m.text), meta: { mention: (m.mentions || []).length > 0, reply: !!m.replyTo } });
        const got = (m.mentions || []).filter((k) => k !== m.author.key);
        if (got.length) { add({ ...ctx, ...by(m.author), op: 'mention_given', n: got.length }); for (const k of got) add({ ...ctx, key: k, op: 'mention_received' }); }
        for (const keys of Object.values(m.reactions || {})) for (const k of keys) { add({ ...ctx, key: k, op: 'react' }); if (k !== m.author.key) add({ ...ctx, key: m.author.key, op: 'react_received' }); }
      }
    }
  }
  const rolls = new Map();
  for (const e of evs) { const d = dayOf(p, e.at); if (!rolls.has(d)) rolls.set(d, emptyRoll()); rollInto(rolls.get(d), e); }
  const days = [...rolls.keys()].sort();
  for (const day of new Set([...days, ...(meta.backfillDays || [])])) {
    const doc = clone(await loadDay(p.club, day));
    if (rolls.has(day)) { doc.backfill = rolls.get(day); doc.backfilled = true; } else { delete doc.backfill; delete doc.backfilled; }
    await io.putDay(dayId(p.club, day), doc); stored.set(dayId(p.club, day), doc);
  }
  meta.backfillDays = days;
  const d0 = [days[0], meta.start && dayOf(p, meta.start)].filter(Boolean).sort()[0] || null;
  meta.first = d0;
  await io.putDay(metaId(p.club), meta); metas.set(p.club, meta);
  return { days: days.length, events: evs.length, before: start, first: d0 };
}

// ---------- HTTP: GET /api/p/<project>/metrics and .../metrics/events (portalapi.mjs). Returns
// {status, type, body}. `admin` is auth.isAdmin for the caller.
export async function route(p, who, url, sub, admin) {
  const q = url.searchParams, json = (status, obj) => ({ status, type: 'application/json', body: JSON.stringify(obj) });
  if (!sub) return json(200, await query(p, { from: q.get('from'), to: q.get('to'), by: q.get('by'), person: q.get('person') }));
  if (sub === 'events') {
    if (!admin || who.via !== 'person') return json(403, { error: 'only a project admin can read the raw events' });
    const text = await eventsOn(p, q.get('date'));
    if (text === null) return json(400, { error: 'date looks like 2026-12-09' });
    return { status: 200, type: 'application/x-ndjson', body: text };
  }
  return json(404, { error: 'not found' });
}
