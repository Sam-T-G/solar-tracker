// The project portal's shared documents and every change anyone can make to them. PORTAL.md is the
// contract. Browsers read the rooms live over the Yjs WebSocket and type doc bodies straight into
// them; every other change (a message, a request, a status line) comes through apply() from the
// HTTP API or MCP, so the relay sets who wrote it, sends inbox items, and posts to Discord.
//
// People are keyed by a keyed hash of their email (projects.mjs keyOf), never the email itself:
// everyone on the project can read the index, and the member list's emails stay with the relay.
// Each person's inbox and read markers live in their own room (p-me-<key>) that only they can open.
// Comments and the list of attached files live in p-cmt-<id>, written only here, so nobody can post a
// comment, or list a file, as someone else.
import * as Y from 'yjs';
import { randomBytes } from 'node:crypto';
import { room, onRoomLoad, whoOf } from './rooms.mjs';
import { setText, mergeText } from './deckdoc.mjs';
import * as P from './projects.mjs';
import * as discord from './discord.mjs';
import * as files from './files.mjs';
import { isAdmin } from './auth.mjs';
import * as M from './metrics.mjs';   // contribution metrics: one M.record(...) line per op (PORTAL.md "Metrics")

export class PortalError extends Error {}
const fail = (m) => { throw new PortalError(m); };
const now = () => new Date().toISOString();
const newId = () => randomBytes(9).toString('hex').slice(0, 12);
const clean = (s, max) => String(s ?? '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').slice(0, max);
const line = (s, max) => clean(s, max).replace(/\s+/g, ' ').trim();
export const keyOf = P.keyOf;
// The #updates intake writes as this agent (intake.mjs botWho). Nobody reads its inbox, so nothing is
// delivered to it.
export const botEmail = (p) => `discord-bot@${p.club}.invalid`;
export const author = (who) => ({ key: keyOf(who.email), name: who.name, via: who.via, label: who.label || '' });

export const LIMITS = { title: 140, status: 280, summary: 600, message: 4000, text: 4000, body: 200000, inbox: 60, replies: 100, comments: 300, docs: 3000, requests: 1500, files: 40, caption: 280, projectFileBytes: Number(process.env.PORTAL_FILE_BUDGET) || 5 * 1024 ** 3, chanBytes: 600000, indexBytes: 600000, cmtBytes: 600000, docBytes: Number(process.env.PORTAL_DOC_MAX_BYTES) || 500000 };
export const REACTIONS = ['👍', '✅', '👀', '🎉'];
const DOC_STATUS = { decision: ['open', 'decided'], test: ['pending', 'pass', 'fail'] };

// Meeting notes start with one labeled line per team, so the template follows the project's teams.
const meetingTemplate = (teams) => `## Team updates\n\n${teams.map((t) => `- **${t.name}:** \n`).join('')}\n## Blocked\n\n## Decisions\n\n## Action items\n\n- [ ] \n`;
export const TEMPLATES = {
  progress: '## What we did\n\n- \n\n## Results\n\n- \n\n## Problems and blockers\n\n- \n\n## Next\n\n- [ ] \n',
  meeting: meetingTemplate(Object.values(P.PROJECTS)[0].teams),
  decision: '## What we have to decide\n\n## Options\n\n| Option | Pros | Cons | Cost |\n|---|---|---|---|\n| | | | |\n\n## What we picked and why\n\n## What has to change\n',
  test: '- **Checks requirement:** \n- **Firmware version:** \n- **Hardware:** \n\n## Setup\n\n## Steps\n\n1. \n\n## Passes if\n\n## Result\n\n## What to change\n',
  doc: '',
};
export const templateFor = (p, kind) => (kind === 'meeting' ? meetingTemplate(p.teams) : TEMPLATES[kind]);

// ---------- The rooms.
export async function index(p) {
  const r = await room(p.club, 'p-index'), d = r.doc;
  return {
    r, doc: d, meta: d.getMap('meta'), people: d.getMap('people'), teams: d.getMap('teams'), docs: d.getMap('docs'),
    requests: d.getMap('requests'), channels: d.getMap('channels'), activity: d.getMap('activity'),
    out: [],     // inbox items to deliver once the change is made (deliver)
  };
}
const docRoom = (p, id) => room(p.club, 'p-doc-' + id);
const cmtRoom = (p, id) => room(p.club, 'p-cmt-' + id);
const meRoom = (p, key) => room(p.club, 'p-me-' + key);
const bytes = (doc) => Y.encodeStateAsUpdate(doc).length;
const chanRoom = (p, channel, month) => room(p.club, `p-chan-${channel}-${month}`);
const tx = (doc, who, fn) => { let out; doc.transact(() => { out = fn(); }, { portal: true, who: who ? author(who) : null }); return out; };

// Old team ids (projects.mjs renamed) are taken as their new ones, so an agent that still knows the
// old names lands on the right team.
function teamList(p, arr, { min = 0 } = {}) {
  const out = P.currentTeams(p, Array.isArray(arr) ? arr : [arr]);
  if (out.length < min) fail(`pick a team: ${P.teamIds(p).join(', ')}`);
  return out;
}
const teamName = (p, id) => (p.teams.find((t) => t.id === id) || { name: id }).name;
const membersOf = (ix, team) => { const out = []; ix.people.forEach((v, k) => { if (v && (v.teams || []).includes(team)) out.push(k); }); return out; };
const link = (p, route) => p.site + '#/' + route;
const monthDay = (ymd) => new Date(ymd + 'T12:00:00Z').toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
// A doc's first words for lists: one sentence per line, so list items don't run together. Headings,
// tables, pictures, link targets, list and checkbox marks, and labels nobody filled in are left out,
// so a template nobody has written in yet comes out empty.
function excerptOf(md, n = 180) {
  return String(md).replace(/```[\s\S]*?```/g, '\n').split('\n')
    .filter((l) => !/^\s*#{1,6}\s/.test(l) && !/^\s*\|.*\|\s*$/.test(l) && !/^\s*([-*_=])\1{2,}\s*$/.test(l))
    .map((l) => l.replace(/!\[[^\]]*\]\([^)]*\)/g, ' ').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/^\s*(?:[-*+]|\d+[.)])(?:\s+(?:\[[ xX]\]\s*)?|\s*$)/, '').replace(/^\s*>\s?/, '')
      .replace(/^\*\*[^*]+:\*\*\s*$/, '').replace(/[*_`~]+/g, '').replace(/\s+/g, ' ').trim())
    .filter(Boolean).map((l) => (/[.!?:;,]$/.test(l) ? l : l + '.')).join(' ').slice(0, n);
}
const wordsOf = (md) => (md.match(/[A-Za-z0-9][\w'.-]*/g) || []).length;
// A Discord draft's text for its excerpt and word count: without the From Discord links at the bottom.
const shown = (md, d) => { if (!d || !d.source) return md; const i = md.lastIndexOf('\n## From Discord\n'); return i >= 0 ? md.slice(0, i) : md; };

// Who a text mentions: @Name for anyone on the project (longest names first), @<team> for a team,
// @everyone for all. Returns person keys.
export function mentionsIn(p, ix, text) { return mentionParts(p, ix, text).keys; }
// The same, split for Discord: person keys, the teams mentioned with @<team>, and whether anyone was
// named (@Name or @everyone), which also sends the alert to the shared channel.
export function mentionParts(p, ix, text) {
  const keys = new Set(), teams = [], named = [], lower = String(text).toLowerCase();
  let everyone = false;
  const at = (word) => { let i = lower.indexOf('@' + word); while (i >= 0) { const next = lower[i + 1 + word.length]; if (next === undefined || !/[\p{L}\p{N}_]/u.test(next)) return true; i = lower.indexOf('@' + word, i + 1); } return false; };
  const people = []; ix.people.forEach((v, k) => { if (v && v.name) people.push([k, v.name.toLowerCase()]); });
  people.sort((a, b) => b[1].length - a[1].length);
  for (const [k, name] of people) if (at(name)) { keys.add(k); named.push(k); }
  for (const t of p.teams) if (at(t.id) || at(t.name.toLowerCase())) { teams.push(t.id); membersOf(ix, t.id).forEach((k) => keys.add(k)); }
  if (at('everyone')) { everyone = true; ix.people.forEach((_, k) => keys.add(k)); }
  return { keys: [...keys], teams, people: named, everyone, named: everyone || named.length > 0 };
}
// A mention alert: to each mentioned team's channel, and to the shared channel when someone is named.
// Who an alert says was mentioned: the people named, then @Team, then @everyone.
function whoMentioned(p, ix, mp) {
  const list = [];
  if (mp.people.length && !mp.everyone) list.push(names(ix, mp.people));
  list.push(...mp.teams.map((t) => teamName(p, t)));
  if (mp.everyone) list.push('everyone');
  return list.join(', ') || 'someone';
}
function mentionAlert(p, mp, text) {
  if (mp.keys.length || mp.teams.length) discord.notify(p, { teams: mp.teams, all: mp.named || !mp.teams.length, text });
}

// Inbox items go to each person once, never to whoever caused them. They are queued during a change
// and written to each person's own room after it (deliver), so the shared index never holds them.
function notify(ix, keys, me, item) {
  const full = { id: newId(), at: now(), ...item };
  for (const k of new Set(keys)) if (k && k !== me && /^[0-9a-f]{16}$/.test(k)) ix.out.push([k, full]);
}
async function deliver(p, ix) {
  const bot = keyOf(botEmail(p));
  for (const [k, item] of ix.out.splice(0)) {
    if (k === bot) continue;
    try {
      const r = await meRoom(p, k), m = r.doc.getMap('me');
      r.doc.transact(() => m.set('items', [item, ...(m.get('items') || [])].slice(0, LIMITS.inbox)), { portal: true });
    } catch (e) { console.error('inbox delivery', k, e.message); }
  }
}
const short = (s, n = 140) => { s = line(s, 600); return s.length > n ? s.slice(0, n - 1) + '…' : s; };

// ---------- Changes.
function profile(p, ix, who, b) {
  const a = author(who), prev = ix.people.get(a.key) || {};
  const name = line(b.name, 32) || prev.name || who.name;
  const teams = b.teams === undefined ? prev.teams || [] : teamList(p, b.teams);
  tx(ix.doc, who, () => ix.people.set(a.key, { key: a.key, name, teams, joined: prev.joined || now(), at: now() }));
  M.record(p, [{ who, op: 'profile' }, ...teams.filter((t) => !(prev.teams || []).includes(t)).map((t) => ({ who, op: 'team_join', teams: [t] })), ...(prev.teams || []).filter((t) => !teams.includes(t)).map((t) => ({ who, op: 'team_leave', teams: [t] }))]);
  return { key: a.key, name, teams };
}

async function seen(p, ix, who, b) {
  const a = author(who), r = await meRoom(p, a.key), m = r.doc.getMap('me');
  const prev = m.get('seen') || { at: null, ch: {}, inbox: null };
  const next = { ...prev, ch: { ...(prev.ch || {}) } };
  if (b.channel) { if (!P.channels(p).includes(b.channel)) fail('no channel ' + b.channel); next.ch[b.channel] = now(); }
  else if (b.inbox) next.inbox = now();
  else next.at = now();
  tx(r.doc, who, () => m.set('seen', next));
  // "Last on" in the shared index, at most every ten minutes, so visits do not churn the index.
  const person = ix.people.get(a.key);
  if (person && (!person.at || Date.now() - Date.parse(person.at) > 600000)) tx(ix.doc, who, () => ix.people.set(a.key, { ...person, at: now() }));
  M.record(p, { who, op: 'active' });
  return { ok: true };
}

function teamStatus(p, ix, who, b) {
  const [team] = teamList(p, [b.team], { min: 1 });
  const prev = ix.teams.get(team) || {};
  const entry = { now: b.now === undefined ? prev.now || '' : line(b.now, LIMITS.status), blocked: b.blocked === undefined ? prev.blocked || '' : line(b.blocked, LIMITS.status), at: now(), by: author(who) };
  entry.blockedAt = entry.blocked ? (prev.blocked && prev.blockedAt) || now() : null;   // for metrics: how long a block lasted
  tx(ix.doc, who, () => ix.teams.set(team, entry));
  const said = [];
  if (entry.now !== (prev.now || '')) said.push(entry.now ? `Working on: ${entry.now}` : `Cleared what ${teamName(p, team)} is working on.`);
  if (entry.blocked !== (prev.blocked || '')) said.push(entry.blocked ? `Blocked on: ${entry.blocked}` : 'No longer blocked.');
  if (said.length) discord.notify(p, { teams: [team], text: `**${entry.by.name}** updated the ${teamName(p, team)} status. ${said.join(' ')}\n<${link(p, 'team/' + team)}>` });
  M.record(p, M.statusEvents(who, team, prev, entry));
  return { team, ...entry };
}

function meta(p, ix, who, b) {
  if (b.demo !== undefined && b.demo !== '' && !/^\d{4}-\d{2}-\d{2}$/.test(String(b.demo))) fail('demo is a date like 2027-05-14, or empty');
  tx(ix.doc, who, () => {
    if (b.summary !== undefined) ix.meta.set('summary', clean(b.summary, LIMITS.summary).trim());
    if (b.demo !== undefined) ix.meta.set('demo', String(b.demo));
    ix.meta.set('updated', now()); ix.meta.set('by', author(who));
  });
  return ix.meta.toJSON();
}

async function docCreate(p, ix, who, b, internal = {}) {
  const kind = String(b.kind || 'doc');
  if (!P.KINDS[kind]) fail(`kind is one of ${Object.keys(P.KINDS).join(', ')}`);
  if (ix.docs.size >= LIMITS.docs) fail('this project has too many docs; archive some first');
  const title = line(b.title, LIMITS.title);
  if (!title) fail('a doc needs a title');
  const teams = teamList(p, b.teams || []);
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(b.date || '')) ? String(b.date) : P.today(p);
  const issue = b.issue ? Math.max(0, parseInt(b.issue, 10) || 0) || null : null;
  const body = clean(b.body === undefined ? templateFor(p, kind) : b.body, LIMITS.body);
  const id = newId(), a = author(who), at = now();
  const entry = { id, kind, title, teams, date, status: (DOC_STATUS[kind] || [''])[0], issue, author: a, created: at, updated: at, updatedBy: { name: a.name, via: a.via }, excerpt: excerptOf(shown(body, internal)), words: wordsOf(shown(body, internal)), comments: 0, publish: null, decided: null, archived: false };
  // A draft the #updates intake wrote (intake.mjs): only the relay sets this, never a caller's body.
  if (internal.source) entry.source = { kind: 'discord', checked: null };
  const r = await docRoom(p, id);
  tx(r.doc, who, () => r.doc.getText('body').insert(0, body));
  tx(ix.doc, who, () => ix.docs.set(id, entry));
  const forTeams = teams.length ? ` for ${teams.map((t) => teamName(p, t)).join(' and ')}` : '';
  if (internal.source) { /* the intake posts its own "Draft from #updates ready to check" line */ }
  else if (kind === 'decision') discord.notify(p, { teams, text: `**${a.name}** opened a decision${forTeams}: **${title}**\n<${link(p, 'doc/' + id)}>` });
  else if (teams.length) discord.notify(p, { teams, text: `**${a.name}** added ${KIND_LINE[kind]}${forTeams}: **${title}**\n<${link(p, 'doc/' + id)}>` });
  M.record(p, { who, op: 'doc_create', kind, doc: id, teams, words: entry.words, meta: internal.source ? { discord: true } : undefined });
  return entry;
}

const KIND_LINE = { progress: 'a progress note', meeting: 'meeting notes', doc: 'a doc', test: 'a test record', decision: 'a decision' };
function findDoc(ix, id) { const d = ix.docs.get(String(id || '')); if (!d) fail('no doc ' + id); return d; }

function docUpdate(p, ix, who, b) {
  const d = findDoc(ix, b.id), next = { ...d }, a = author(who);
  if (b.title !== undefined) { next.title = line(b.title, LIMITS.title); if (!next.title) fail('a doc needs a title'); }
  if (b.teams !== undefined) next.teams = teamList(p, b.teams);
  if (b.date !== undefined) { if (!/^\d{4}-\d{2}-\d{2}$/.test(String(b.date))) fail('date looks like 2026-12-10'); next.date = String(b.date); }
  if (b.issue !== undefined) next.issue = b.issue ? Math.max(0, parseInt(b.issue, 10) || 0) || null : null;
  if (b.archived !== undefined) next.archived = !!b.archived;
  let decidedNow = false, resultNow = null;
  if (b.status !== undefined) {
    const allowed = DOC_STATUS[d.kind];
    if (!allowed || !allowed.includes(b.status)) fail(allowed ? `status is one of ${allowed.join(', ')}` : `a ${P.KINDS[d.kind]} has no status`);
    next.status = b.status;
    if (d.kind === 'test' && b.status !== d.status && (b.status === 'pass' || b.status === 'fail')) resultNow = b.status;
    if (d.kind === 'decision') { decidedNow = b.status === 'decided' && d.status !== 'decided'; next.decided = b.status === 'decided' ? (decidedNow ? { name: a.name, via: a.via, at: now() } : d.decided) : null; }
    if (d.publish && d.publish.state === 'ready' && !publishable(next)) next.publish = null;   // no longer final
  }
  next.updated = now(); next.updatedBy = { name: a.name, via: a.via };
  tx(ix.doc, who, () => {
    ix.docs.set(d.id, next);
    if (decidedNow) {
      const keys = new Set(); next.teams.forEach((t) => membersOf(ix, t).forEach((k) => keys.add(k))); keys.add(d.author.key);
      notify(ix, [...keys], a.key, { kind: 'decided', from: a.name, text: `Decided: ${next.title}`, route: 'doc/' + d.id });
    }
  });
  if (decidedNow) discord.notify(p, { teams: next.teams, text: `**${a.name}** marked a decision as decided: **${next.title}**\n<${link(p, 'doc/' + d.id)}>` });
  if (resultNow) discord.notify(p, { teams: next.teams, text: `**${a.name}** marked the test **${next.title}** as ${resultNow === 'pass' ? 'passed' : 'failed'}\n<${link(p, 'doc/' + d.id)}>` });
  M.record(p, M.docUpdateEvents(who, d, next));
  return next;
}

async function docWrite(p, ix, who, b, internal = {}) {
  const d = findDoc(ix, b.id), text = clean(b.text, LIMITS.body), a = author(who);
  const r = await docRoom(p, d.id), body = r.doc.getText('body');
  tx(r.doc, who, () => {
    if (b.base === undefined) return setText(body, text);
    const base = clean(b.base, LIMITS.body);
    // The intake merges line by line, so it never writes over a line someone typed while Claude worked,
    // and only adds lines ('append'), so Claude can't drop or reword what anyone wrote in the draft.
    if (internal.lines) return applyLines(body, mergeLines(base, body.toString(), text, { append: internal.lines === 'append' }));
    return mergeText(body, base, text);
  });
  const md = body.toString();
  tx(ix.doc, who, () => ix.docs.set(d.id, { ...ix.docs.get(d.id), updated: now(), updatedBy: { name: a.name, via: a.via }, excerpt: excerptOf(shown(md, d)), words: wordsOf(shown(md, d)) }));
  M.record(p, { who, op: 'doc_write', doc: d.id, teams: d.teams, words: Math.max(0, wordsOf(shown(md, d)) - (d.words || 0)), meta: { wordsRemoved: Math.max(0, (d.words || 0) - wordsOf(shown(md, d))) } });
  return { id: d.id, length: md.length };
}

// A person marks a Discord draft as checked against the messages. Editing the text does not check it,
// and agents can't: the point is that a person read it.
function docCheck(p, ix, who, b) {
  if (who.via !== 'person') fail('only a person can mark a draft checked');
  const d = findDoc(ix, b.id), a = author(who);
  if (!d.source || d.source.kind !== 'discord') fail('only drafts from Discord get checked');
  if (d.source.checked) return d.source;
  const next = { ...d, source: { ...d.source, checked: { name: a.name, at: now() } } };
  tx(ix.doc, who, () => ix.docs.set(d.id, next));
  M.record(p, { who, op: 'doc_check', doc: d.id, teams: d.teams, ms: Date.now() - Date.parse(d.created) });
  return next.source;
}

async function docComment(p, ix, who, b) {
  const d = findDoc(ix, b.id), text = clean(b.text, LIMITS.text).trim(), a = author(who);
  if (!text) fail('write something first');
  const r = await cmtRoom(p, d.id), list = r.doc.getArray('comments');
  if (list.length >= LIMITS.comments || bytes(r.doc) > LIMITS.cmtBytes) fail('this doc has too many comments; start a new doc for the next round');
  const c = { id: newId(), author: a, at: now(), text };
  const earlier = list.toArray().map((x) => x && x.author && x.author.key);
  tx(r.doc, who, () => list.push([c]));
  const mp = mentionParts(p, ix, text), mentioned = mp.keys;
  tx(ix.doc, who, () => {
    ix.docs.set(d.id, { ...ix.docs.get(d.id), comments: list.length });
    notify(ix, [d.author.key, ...earlier], a.key, { kind: 'comment', from: a.name, text: `On ${d.title}: ${short(text)}`, route: 'doc/' + d.id });
    notify(ix, mentioned, a.key, { kind: 'mention', from: a.name, text: `On ${d.title}: ${short(text)}`, route: 'doc/' + d.id });
  });
  mentionAlert(p, mp, `**${a.name}** mentioned ${whoMentioned(p, ix, mp)} on **${d.title}**: ${short(text, 300)}\n<${link(p, 'doc/' + d.id)}>`);
  M.record(p, [{ who, op: 'doc_comment', doc: d.id, teams: d.teams, words: M.words(text) }, ...M.mentions(p, who, mp, ix, { doc: d.id })]);
  return c;
}

// ---------- Attachments: photos and files on a doc (PORTAL.md "Attachments"). The bytes go to files.mjs
// first (portalapi's upload route); attachFile then lists them. The list lives in the doc's comment room
// (p-cmt-<id>, written only by the relay) so photos never crowd the shared index; the index entry keeps
// only counts ({photos, files}) for lists, and meta.fileBytes keeps the project's total.
export const filePath = (p, docId, fileId) => `${p.club}/${docId}/${fileId}`;
export const newFileId = () => randomBytes(8).toString('hex');
const isPhoto = (type) => /^image\/(jpeg|png|gif|webp)$/.test(type);
const counts = (list) => ({ photos: list.filter((f) => isPhoto(f.type)).length, files: list.filter((f) => !isPhoto(f.type)).length });
const filesOf = (c) => c.doc.getArray('files');
export async function fileRoom(p, docId) { return cmtRoom(p, docId); }
export function fileBudget(ix) { return LIMITS.projectFileBytes - (Number(ix.meta.get('fileBytes')) || 0); }
export async function attachFile(p, who, docId, f) {
  const ix = await index(p), d = findDoc(ix, docId), a = author(who);
  if (bytes(ix.doc) > LIMITS.indexBytes) fail('the project index is nearly full, so changes are paused; tell the project admin');
  if (f.size > fileBudget(ix)) fail('the project has used its file space; remove old files first, or ask the project admin');
  const c = await fileRoom(p, d.id), arr = filesOf(c);
  if (arr.length >= LIMITS.files) fail(`a doc holds up to ${LIMITS.files} files; start a new doc for more`);
  const entry = { id: f.id, name: f.name, type: f.type, size: f.size, caption: line(f.caption, LIMITS.caption), w: f.w || null, h: f.h || null, by: { key: a.key, name: a.name, via: a.via }, at: now() };
  tx(c.doc, who, () => arr.push([entry]));
  tx(ix.doc, who, () => {
    ix.docs.set(d.id, { ...ix.docs.get(d.id), attached: counts(arr.toArray()), updated: now(), updatedBy: { name: a.name, via: a.via } });
    ix.meta.set('fileBytes', (Number(ix.meta.get('fileBytes')) || 0) + f.size);
  });
  M.record(p, { who, op: 'file_add', kind: isPhoto(f.type) ? 'photo' : 'file', doc: d.id, teams: d.teams });
  return entry;
}
export async function attachedFile(p, docId, fileId) {
  const ix = await index(p); if (!ix.docs.get(String(docId || ''))) return null;
  return filesOf(await fileRoom(p, docId)).toArray().find((f) => f && f.id === fileId) || null;
}
const mayChangeFile = (who, d, f) => { const k = keyOf(who.email); return f.by.key === k || d.author.key === k || isAdmin(who.email); };
async function findFile(p, ix, b) {
  const d = findDoc(ix, b.id), c = await fileRoom(p, d.id), arr = filesOf(c), list = arr.toArray();
  const at = list.findIndex((x) => x && x.id === String(b.file || ''));
  if (at < 0) fail('no such file on this doc');
  return { d, c, arr, at, f: list[at] };
}
async function fileRemove(p, ix, who, b) {
  const { d, c, arr, at, f } = await findFile(p, ix, b);
  if (!mayChangeFile(who, d, f)) fail('only the person who added a file, or the doc\'s author, can remove it');
  tx(c.doc, who, () => arr.delete(at, 1));
  tx(ix.doc, who, () => {
    ix.docs.set(d.id, { ...ix.docs.get(d.id), attached: counts(arr.toArray()) });
    ix.meta.set('fileBytes', Math.max(0, (Number(ix.meta.get('fileBytes')) || 0) - (f.size || 0)));
  });
  await files.del(filePath(p, d.id, f.id)).catch((e) => console.error('file delete', d.id, f.id, e.message));
  M.record(p, { who, op: 'file_remove', kind: isPhoto(f.type) ? 'photo' : 'file', doc: d.id, teams: d.teams });
  return { removed: f.id };
}
async function fileCaption(p, ix, who, b) {
  const { c, arr, at, f } = await findFile(p, ix, b);
  const next = { ...f, caption: line(b.caption, LIMITS.caption) };
  tx(c.doc, who, () => { arr.delete(at, 1); arr.insert(at, [next]); });
  return next;
}

const publishable = (d) => (d.kind === 'decision' && d.status === 'decided') || (d.kind === 'test' && (d.status === 'pass' || d.status === 'fail'));
function docPublish(p, ix, who, b) {
  const d = findDoc(ix, b.id), a = author(who);
  if (d.kind !== 'decision' && d.kind !== 'test') fail('only decisions and test records get published to the repo');
  if (!publishable(d)) fail(d.kind === 'decision' ? 'mark the decision as decided first' : 'set the test result to pass or fail first');
  const next = { ...d, publish: b.cancel ? (d.publish && d.publish.state === 'published' ? d.publish : null) : { ...(d.publish || {}), state: 'ready', by: a.name, at: now() } };
  tx(ix.doc, who, () => ix.docs.set(d.id, next));
  if (!b.cancel) M.record(p, { who, op: 'publish_ready', doc: d.id, kind: d.kind, teams: d.teams });
  return next.publish;
}
const PUBLISH_PATH = { decision: /^docs\/decisions\/\d{4}-[a-z0-9-]+\.md$/, test: /^docs\/testing\/T-\d{3}-[a-z0-9-]+\.md$/ };
function docPublished(p, ix, who, b) {
  const d = findDoc(ix, b.id), a = author(who);
  const path = line(b.path, 200), commit = line(b.commit, 64);
  if (!d.publish || d.publish.state !== 'ready' || !publishable(d)) fail('only a doc marked ready to publish can be marked published');
  if (!PUBLISH_PATH[d.kind].test(path)) fail(d.kind === 'decision' ? 'path looks like docs/decisions/0001-one-axis-or-two.md' : 'path looks like docs/testing/T-001-ldr-bench.md');
  if (!/^[0-9a-f]{7,40}$/.test(commit)) fail('commit is the commit id');
  const next = { ...d, publish: { state: 'published', path, commit, by: a.name, via: a.via, at: now() } };
  tx(ix.doc, who, () => {
    ix.docs.set(d.id, next);
    notify(ix, [d.author.key], a.key, { kind: 'published', from: a.name, text: `Published to the repo: ${d.title}`, route: 'doc/' + d.id });
  });
  discord.notify(p, { teams: d.teams, text: `Published to the repo: **${d.title}** <https://github.com/${p.repo}/blob/main/${path}>` });
  M.record(p, { who, op: 'published', doc: d.id, kind: d.kind, teams: d.teams });
  return next.publish;
}

// " for Circuitry", or nothing for a request whose To team was dropped (migrateIndex sets it to null).
const forTeam = (p, q) => (q.to ? ` for ${teamName(p, q.to)}` : '');
function findReq(ix, id) { const q = ix.requests.get(String(id || '')); if (!q) fail('no request ' + id); return q; }
function requestCreate(p, ix, who, b) {
  if (ix.requests.size >= LIMITS.requests) fail('this project has too many requests');
  const a = author(who), me = ix.people.get(a.key);
  const [to] = teamList(p, [b.to], { min: 1 });
  // A team never asks itself: an explicit From equal to To is refused, and the default From is the
  // asker's first team that isn't To.
  const from = b.from ? teamList(p, [b.from])[0] || '' : ((me && me.teams && me.teams.find((t) => t !== to)) || '');
  if (from && from === to) fail('a team cannot send a request to itself; pick another team in To');
  const title = line(b.title, LIMITS.title), text = clean(b.text, LIMITS.text).trim();
  if (!title) fail('say what you need in the title');
  const due = /^\d{4}-\d{2}-\d{2}$/.test(String(b.due || '')) ? String(b.due) : null;
  const q = { id: newId(), from, to, title, text, status: 'open', author: a, created: now(), updated: now(), due, claim: null, resolved: null, replies: [] };
  const mp = mentionParts(p, ix, title + '\n' + text), mentioned = mp.keys;
  tx(ix.doc, who, () => {
    ix.requests.set(q.id, q);
    notify(ix, membersOf(ix, to), a.key, { kind: 'request', from: a.name, text: `${from ? teamName(p, from) + ' asks' : 'New request for'} ${teamName(p, to)}: ${title}`, route: 'request/' + q.id });
    notify(ix, mentioned, a.key, { kind: 'mention', from: a.name, text: `In a request: ${title}`, route: 'request/' + q.id });
  });
  // To and From teams, and any team @mentioned in the title or text.
  discord.notify(p, { teams: [to, from, ...mp.teams].filter(Boolean), text: `**${a.name}**${from ? ` (${teamName(p, from)})` : ''} asked **${teamName(p, to)}**: ${title}${due ? ` (needed by ${monthDay(due)})` : ''}\n<${link(p, 'request/' + q.id)}>` });
  M.record(p, [{ who, op: 'request_create', request: q.id, teams: [from, to].filter(Boolean) }, ...M.mentions(p, who, mp, ix, { request: q.id })]);
  return q;
}
function requestClaim(p, ix, who, b) {
  const q = findReq(ix, b.id), a = author(who);
  if (q.status === 'resolved') fail('that request is already resolved; reopen it first');
  const next = { ...q, status: b.release ? 'open' : 'claimed', claim: b.release ? null : { ...a, at: now() }, updated: now() };
  tx(ix.doc, who, () => {
    ix.requests.set(q.id, next);
    if (!b.release) notify(ix, [q.author.key], a.key, { kind: 'claimed', from: a.name, text: `${a.name} is working on: ${q.title}`, route: 'request/' + q.id });
  });
  if (!b.release && !(q.claim && q.claim.key === a.key)) M.record(p, { who, op: 'request_claim', request: q.id, teams: [q.to], ms: Date.now() - Date.parse(q.created) });
  if (!b.release && !(q.claim && q.claim.key === a.key)) discord.notify(p, { teams: [q.to, q.from].filter(Boolean), text: `**${a.name}** took the request${forTeam(p, q)}: **${q.title}**\n<${link(p, 'request/' + q.id)}>` });
  return next;
}
function requestResolve(p, ix, who, b) {
  const q = findReq(ix, b.id), a = author(who);
  const note = clean(b.note, LIMITS.text).trim(), url = line(b.link, 300);
  if (url && !/^https?:\/\//.test(url)) fail('the link starts with https://');
  const next = { ...q, status: 'resolved', resolved: { ...a, at: now(), note, link: url || null }, updated: now() };
  tx(ix.doc, who, () => {
    ix.requests.set(q.id, next);
    notify(ix, [q.author.key, q.claim && q.claim.key], a.key, { kind: 'resolved', from: a.name, text: `Resolved: ${q.title}${note ? ' (' + short(note, 80) + ')' : ''}`, route: 'request/' + q.id });
  });
  discord.notify(p, { teams: [q.to, q.from].filter(Boolean), text: `**${a.name}** resolved the request${forTeam(p, q)}: **${q.title}**${note ? `. ${short(note, 300)}` : ''}${url ? ` <${url}>` : ''}\n<${link(p, 'request/' + q.id)}>` });
  M.record(p, { who, op: 'request_resolve', request: q.id, teams: [q.to], ms: Date.now() - Date.parse(q.created), meta: q.claim ? { claimMs: Date.now() - Date.parse(q.claim.at) } : undefined });
  return next;
}
function requestReopen(p, ix, who, b) {
  const q = findReq(ix, b.id);
  const next = { ...q, status: 'open', resolved: null, claim: null, updated: now() };
  tx(ix.doc, who, () => ix.requests.set(q.id, next));
  M.record(p, { who, op: 'request_reopen', request: q.id, teams: [q.to] });
  return next;
}
function requestReply(p, ix, who, b) {
  const q = findReq(ix, b.id), a = author(who), text = clean(b.text, LIMITS.text).trim();
  if (!text) fail('write something first');
  if ((q.replies || []).length >= LIMITS.replies) fail('this request has too many replies');
  const reply = { id: newId(), author: a, at: now(), text };
  const next = { ...q, replies: [...(q.replies || []), reply], updated: now() };
  const mp = mentionParts(p, ix, text), mentioned = mp.keys;
  tx(ix.doc, who, () => {
    ix.requests.set(q.id, next);
    notify(ix, [q.author.key, q.claim && q.claim.key, ...(q.replies || []).map((r) => r.author.key)], a.key, { kind: 'reply', from: a.name, text: `On ${q.title}: ${short(text)}`, route: 'request/' + q.id });
    notify(ix, mentioned, a.key, { kind: 'mention', from: a.name, text: `On ${q.title}: ${short(text)}`, route: 'request/' + q.id });
  });
  mentionAlert(p, mp, `**${a.name}** mentioned ${whoMentioned(p, ix, mp)} on the request **${q.title}**: ${short(text, 300)}\n<${link(p, 'request/' + q.id)}>`);
  M.record(p, [{ who, op: 'request_reply', request: q.id, teams: [q.to], words: M.words(text) }, ...M.mentions(p, who, mp, ix, { request: q.id })]);
  return reply;
}

// ---------- Chat. The chat bridge (bridge.mjs) mirrors chat to Discord: it registers here, and hears about
// every message made, edited, or deleted in the portal (people and agents). Messages that came from
// Discord go through the same ops with internal.bridge and are never handed back, so nothing loops.
const chatHooks = [];
export function onChat(fn) { chatHooks.push(fn); }
function chatChanged(p, ev) { for (const fn of chatHooks) { try { fn(p, ev); } catch (e) { console.error('chat hook', e.message); } } }
export const FROM_DISCORD = 'This message came from Discord, so edit or delete it there.';
const fromDiscord = (m) => !!(m && m.discord && m.discord.in);
// Metrics for a message that came from Discord: a linked person's counts as their own chat (meta.discord),
// anyone else's counts for teams only (the #updates bot's identity, via 'discord').
function bridgeEvent(br, op, channel, extra = {}) {
  const teams = channel === 'all' ? (br.key ? [] : br.teams || []) : [channel];
  return { key: br.key || null, via: br.key ? 'person' : 'discord', actor: br.key ? null : 'Discord', op, channel, teams, ...extra, meta: { discord: true, ...(extra.meta || {}) } };
}

function names(ix, keys) {
  const list = keys.map((k) => (ix.people.get(k) || {}).name).filter(Boolean);
  if (list.length > 4) return list.slice(0, 3).join(', ') + ` and ${list.length - 3} others`;
  return list.join(', ') || 'someone';
}

// internal.bridge (bridge.mjs only): a message from Discord, {author, key, teams, at, discord, files,
// mentions}. Its author is the Discord person (linked: their portal identity), it keeps Discord's time,
// its mentions are only the linked people Discord mentioned, and it posts no alerts.
async function message(p, ix, who, b, internal = {}) {
  const br = internal.bridge || null;
  const channel = String(b.channel || '');
  if (!P.channels(p).includes(channel)) fail(`channel is one of ${P.channels(p).join(', ')}`);
  const text = clean(b.text, LIMITS.message).trim(), a = br ? br.author : author(who);
  if (!text && !(br && br.files && br.files.length)) fail('write something first');
  const at = br && br.at && !isNaN(Date.parse(br.at)) ? new Date(br.at).toISOString() : now();
  const month = P.monthOf(p, new Date(at)), r = await chanRoom(p, channel, month), msgs = r.doc.getMap('messages');
  if (Y.encodeStateAsUpdate(r.doc).length > LIMITS.chanBytes) fail('this channel is full for the month; post in another channel and tell an admin');
  let replyTo = null, replyKey = null;
  if (b.replyTo && b.replyTo.id) {
    const rm = /^\d{6}$/.test(String(b.replyTo.month || '')) ? String(b.replyTo.month) : month;
    const src = (rm === month ? r : await chanRoom(p, channel, rm)).doc.getMap('messages').get(String(b.replyTo.id));
    if (src && !src.deleted) { replyTo = { id: src.id, month: rm, name: src.author.name, excerpt: short(src.text, 120) }; replyKey = src.author.key; }
  }
  const mp = br ? { keys: [...new Set(br.mentions || [])], teams: [], people: [...new Set(br.mentions || [])], everyone: false, named: (br.mentions || []).length > 0 } : mentionParts(p, ix, text);
  const mentions = mp.keys;
  const m = { id: newId(), author: a, at, text, replyTo, mentions, edited: null, deleted: false, reactions: {}, ...(br ? { discord: br.discord, ...(br.files && br.files.length ? { files: br.files } : {}) } : {}) };
  tx(r.doc, who, () => msgs.set(m.id, m));
  const where = channel === 'all' ? 'Everyone' : teamName(p, channel);
  tx(ix.doc, who, () => {
    const c = ix.channels.get(channel) || { months: [], count: 0 };
    const newer = !c.last || m.at >= c.last;
    ix.channels.set(channel, { last: newer ? m.at : c.last, lastBy: newer ? a.name : c.lastBy, months: [...new Set([...(c.months || []), month])].sort(), count: (c.count || 0) + 1 });
    notify(ix, mentions, a.key, { kind: 'mention', from: a.name, text: `In ${where}: ${short(text)}`, route: 'chat/' + channel + '/' + m.id });
    if (replyKey && !mentions.includes(replyKey)) notify(ix, [replyKey], a.key, { kind: 'reply', from: a.name, text: `Replied in ${where}: ${short(text)}`, route: 'chat/' + channel + '/' + m.id });
  });
  if (br) {
    // From Discord: no alerts (people there already saw it), and nothing handed back to the bridge.
    const got = mentions.filter((k) => k !== br.key);
    M.record(p, [bridgeEvent(br, 'message', channel, { words: M.words(text), meta: { mention: mentions.length > 0, reply: !!replyTo } }),
      ...(got.length ? [bridgeEvent(br, 'mention_given', channel, { n: got.length }), ...got.map((k) => ({ key: k, via: 'person', op: 'mention_received', channel }))] : [])]);
    return { ...m, month };
  }
  // A team's chat goes to that team's channel (and to the shared one only when someone is named);
  // in Everyone, only mentions are posted. A Discord channel the chat bridge mirrors this channel into
  // already gets the message itself, so the alert skips it.
  const mirror = ((discord.config(p) || {}).bridge || {})[channel] || null;
  if (channel !== 'all') discord.notify(p, { teams: [channel, ...mp.teams], all: mp.named, skip: mirror, text: `**${a.name}** in ${where}: ${short(text, 300)}\n<${link(p, 'chat/' + channel + '/' + m.id)}>` });
  else if (mp.keys.length || mp.teams.length) discord.notify(p, { teams: mp.teams, all: mp.named || !mp.teams.length, skip: mirror, text: `**${a.name}** mentioned ${whoMentioned(p, ix, mp)} in ${where}: ${short(text, 300)}\n<${link(p, 'chat/' + channel)}>` });
  M.record(p, [{ who, op: 'message', channel, teams: channel === 'all' ? [] : [channel], words: M.words(text), meta: { mention: mentions.length > 0, reply: !!replyTo } }, ...M.mentions(p, who, mp, ix, { channel })]);
  chatChanged(p, { op: 'create', channel, month, id: m.id });
  return { ...m, month };
}

// A person can change their own messages and their agent's; an agent can change only its own.
const mayChange = (m, a) => m.author.key === a.key && (a.via === 'person' || m.author.via === 'agent');
async function findMsg(p, b) {
  const channel = String(b.channel || ''), month = String(b.month || '');
  if (!P.channels(p).includes(channel) || !/^\d{6}$/.test(month)) fail('needs channel and month');
  const r = await chanRoom(p, channel, month), msgs = r.doc.getMap('messages'), m = msgs.get(String(b.id || ''));
  if (!m) fail('no message ' + b.id);
  return { r, msgs, m };
}
// A message from Discord changes only from Discord (internal.bridge, with the Discord edit's time, and
// `files` when the edit took photos off).
async function messageEdit(p, ix, who, b, internal = {}) {
  const br = internal.bridge || null;
  const { r, msgs, m } = await findMsg(p, b), a = author(who);
  if (!br && !mayChange(m, a)) fail('you can only change your own messages');
  if (!br && fromDiscord(m)) fail(FROM_DISCORD);
  if (m.deleted) fail('that message was deleted');
  const keepFiles = br && Array.isArray(br.files) ? br.files : m.files || [];
  const text = clean(b.text, LIMITS.message).trim(); if (!text && !(br && keepFiles.length)) fail('write something, or delete the message');
  const next = { ...m, text, edited: br && br.at && !isNaN(Date.parse(br.at)) ? new Date(br.at).toISOString() : now(), ...(m.files || (br && br.files) ? { files: keepFiles } : {}) };
  tx(r.doc, who, () => msgs.set(m.id, next));
  if (br) { M.record(p, bridgeEvent(br, 'message_edit', b.channel)); return next; }
  M.record(p, { who, op: 'message_edit', channel: b.channel });
  chatChanged(p, { op: 'edit', channel: b.channel, month: b.month, id: m.id });
  return next;
}
async function messageDelete(p, ix, who, b, internal = {}) {
  const br = internal.bridge || null;
  const { r, msgs, m } = await findMsg(p, b), a = author(who);
  if (!br && !mayChange(m, a)) fail('you can only delete your own messages');
  if (!br && fromDiscord(m)) fail(FROM_DISCORD);
  if (br && m.deleted) return { id: m.id, deleted: true };
  const next = { ...m, text: '', deleted: true, reactions: {}, edited: now(), ...(m.files ? { files: [] } : {}) };
  tx(r.doc, who, () => msgs.set(m.id, next));
  if (br) { M.record(p, bridgeEvent(br, 'message_delete', b.channel)); return { id: m.id, deleted: true, files: m.files || [] }; }
  M.record(p, { who, op: 'message_delete', channel: b.channel });
  chatChanged(p, { op: 'delete', channel: b.channel, month: b.month, id: m.id });
  return { id: m.id, deleted: true };
}
async function react(p, ix, who, b) {
  const { r, msgs, m } = await findMsg(p, b), a = author(who);
  if (!REACTIONS.includes(b.emoji)) fail('reaction is one of ' + REACTIONS.join(' '));
  const reactions = { ...(m.reactions || {}) }, list = new Set(reactions[b.emoji] || []);
  if (list.has(a.key)) list.delete(a.key); else list.add(a.key);
  if (list.size) reactions[b.emoji] = [...list]; else delete reactions[b.emoji];
  tx(r.doc, who, () => msgs.set(m.id, { ...m, reactions }));
  M.record(p, M.reactEvents(who, m, list.has(a.key), b.channel));
  return { id: m.id, reactions };
}

// An admin ties a Discord account to a portal person, renames it, or removes it from the roster (index
// meta discordPeople, written otherwise only by the intake, the slash commands, and Connect Discord).
// `confirm` keeps a link the intake made by name (linkedBy 'name') and marks it as the admin's. Undoing a
// name match (key null) also adds that person to the account's notMe, so the intake never matches them
// by name again.
function discordPerson(p, ix, who, b) {
  if (who.via !== 'person' || !isAdmin(who.email)) fail('only a project admin can change who is who on Discord');
  const uid = String(b.uid || '');
  if (!/^\d{17,20}$/.test(uid)) fail('uid is a Discord user id');
  const all = { ...(ix.meta.get('discordPeople') || {}) };
  if (b.remove) { delete all[uid]; tx(ix.doc, who, () => ix.meta.set('discordPeople', all)); return { removed: uid }; }
  const prev = all[uid] || {};
  // An admin added them, so the bot doesn't send its first-time welcome.
  const next = { ...prev, prompted: true, at: now() };
  if (b.confirm) {
    if (!prev.key) fail('that Discord account is not linked to anyone');
    next.linkedBy = 'admin'; next.linkedAt = now();
  }
  if (b.key !== undefined) {
    const key = b.key === null || b.key === '' ? null : String(b.key);
    if (key && !ix.people.get(key)) fail('no person with that key');
    if (key) {
      for (const [id, r] of Object.entries(all)) if (id !== uid && r && r.key === key) all[id] = { ...r, key: null, linkedBy: null, linkedAt: null };
      next.notMe = (prev.notMe || []).filter((k) => k !== key);
    } else if (prev.key && prev.linkedBy === 'name') next.notMe = [...new Set([...(prev.notMe || []), prev.key])];
    next.key = key; next.linkedBy = key ? 'admin' : null; next.linkedAt = key ? now() : null;
    if (key && key !== prev.key) M.record(p, { via: 'discord', actor: 'Discord', key, op: M.DISCORD.linked, meta: { how: 'admin' } });
  }
  if (b.name !== undefined) next.name = line(b.name, 60) || null;
  if (b.teams !== undefined) next.teams = teamList(p, b.teams);
  all[uid] = next;
  tx(ix.doc, who, () => ix.meta.set('discordPeople', all));
  return { uid, ...next };
}
// A person disconnects their own Discord account (Profile > Disconnect). The account keeps its roster
// entry and gets this person in its notMe, so the intake doesn't match them by name again; Connect
// Discord or /link links them again.
function discordUnlink(p, ix, who) {
  if (who.via !== 'person') fail('only a person can disconnect their own Discord account');
  const key = author(who).key, all = { ...(ix.meta.get('discordPeople') || {}) };
  let n = 0;
  for (const [uid, r] of Object.entries(all)) {
    if (!r || r.key !== key) continue;
    all[uid] = { ...r, key: null, linkedBy: null, linkedAt: null, notMe: [...new Set([...(r.notMe || []), key])], at: now() };
    n++;
  }
  if (!n) fail('your Discord account is not connected');
  tx(ix.doc, who, () => ix.meta.set('discordPeople', all));
  return { disconnected: n };
}

function activity(p, ix, who, b) {
  const k = author(who).key + ':' + who.via;
  tx(ix.doc, who, () => {
    if (!b.doing) ix.activity.delete(k);
    else ix.activity.set(k, { name: who.name, via: who.via, label: who.label || '', doing: line(b.doing, 120), at: now() });
  });
  return { ok: true };
}

const OPS = {
  profile, seen, team_status: teamStatus, meta,
  doc_create: docCreate, doc_update: docUpdate, doc_write: docWrite, doc_check: docCheck, doc_comment: docComment, publish: docPublish, published: docPublished, file_remove: fileRemove, file_caption: fileCaption,
  request_create: requestCreate, request_claim: requestClaim, request_resolve: requestResolve, request_reopen: requestReopen, request_reply: requestReply,
  message, message_edit: messageEdit, message_delete: messageDelete, react, activity, discord_person: discordPerson, discord_unlink: discordUnlink,
  metrics_backfill: (p, ix, who) => { if (who.via !== 'person' || !isAdmin(who.email)) fail('only a project admin can run the metrics backfill'); return M.backfill(p); },
};
export const OP_NAMES = Object.keys(OPS);

// One entry point for the browser, REST, and MCP: { op, ... } -> result. `internal` is only ever passed
// by the relay's own code (intake.mjs): {source} marks a new doc as a Discord draft, {lines} merges a
// doc_write line by line. HTTP and MCP never pass it.
export async function apply(p, who, b, internal = {}) {
  const fn = OPS[String(b && b.op)];
  if (!fn) fail(`op is one of ${OP_NAMES.join(', ')}`);
  if (who.via === 'agent' && (b.op === 'profile' || b.op === 'seen' || b.op === 'discord_person' || b.op === 'discord_unlink')) fail('agents do not have a profile; they act for the person who connected them');
  const ix = await index(p);
  // Firestore keeps a room as one document of about 740 KB of Yjs state at most: every change writes
  // the index, so every change stops well before that.
  const size = bytes(ix.doc);
  if (size > LIMITS.indexBytes) { console.error(`PORTAL INDEX NEARLY FULL: ${p.id} is ${size} bytes; refusing ${b.op}`); fail('the project index is nearly full, so changes are paused; tell the project admin'); }
  const out = await fn(p, ix, who, b, internal);
  await deliver(p, ix);
  return out;
}

// ---------- Line merge for the intake: base is the text Claude read, cur the text now (people may have
// typed meanwhile), next Claude's version. Claude's changed lines go in where nobody else changed
// anything; where both changed the same lines, the person's lines stay and Claude's new lines go in
// after them, so nothing anyone typed is lost.
function hunks(A, B) {
  let p = 0; while (p < A.length && p < B.length && A[p] === B[p]) p++;
  let s = 0; while (s < A.length - p && s < B.length - p && A[A.length - 1 - s] === B[B.length - 1 - s]) s++;
  const a = A.slice(p, A.length - s), b = B.slice(p, B.length - s), n = a.length, m = b.length;
  if (!n && !m) return [];
  if (n * m > 4e6) return [{ s: p, e: p + n, ins: b }];
  const L = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = a[i] === b[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const out = []; let h = null, i = 0, j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) { h = null; i++; j++; continue; }
    if (!h) { h = { s: p + i, e: p + i, ins: [] }; out.push(h); }
    if (j < m && (i === n || L[i][j + 1] >= L[i + 1][j])) { h.ins.push(b[j]); j++; } else { i++; h.e = p + i; }
  }
  return out;
}
//
// With {append} (the intake) Claude only adds: every base line that has text stays, even where Claude's
// version drops or rewords it, and Claude's new lines go in after it. Blank lines and empty "- " or
// "- [ ] " items may go, and a line the text already has is never added twice.
const emptyLine = (l) => !l.trim() || /^\s*[-*+]\s*(\[[ xX]?\])?\s*$/.test(l);
export function mergeLines(base, cur, next, { append = false } = {}) {
  if (cur === base && !append) return next;
  const B0 = base.split('\n'), C = cur.split('\n'), have = new Set(C);
  const G = hunks(B0, C).map((g) => ({ ...g, extra: [] }));
  const edits = [...G];
  for (let h of hunks(B0, next.split('\n'))) {
    if (append) {
      const keep = B0.slice(h.s, h.e).filter((l) => !emptyLine(l));
      h = { ...h, ins: [...keep, ...h.ins.filter((l) => !(l.trim() && (have.has(l) || keep.includes(l))))] };
    }
    const hit = G.filter((g) => h.s <= g.e && g.s <= h.e);
    if (!hit.length) { edits.push({ ...h, extra: [] }); continue; }
    hit[hit.length - 1].extra.push(...h.ins.filter((l) => l.trim() && !have.has(l)));
  }
  edits.sort((x, y) => x.s - y.s || x.e - y.e);
  const out = []; let at = 0;
  for (const e of edits) { out.push(...B0.slice(at, e.s), ...e.ins, ...e.extra); at = Math.max(at, e.e); }
  out.push(...B0.slice(at));
  return out.join('\n');
}
// Change ytext to `next` with one small edit per changed run of lines, so carets elsewhere stay put.
export function applyLines(ytext, next) {
  const cur = ytext.toString();
  if (cur === next) return;
  const A = cur.split('\n'), off = [0];
  for (const l of A) off.push(off[off.length - 1] + l.length + 1);   // line starts in cur + '\n'
  for (const h of hunks(A, next.split('\n')).reverse()) {
    let from = off[h.s], to = off[h.e], ins = h.ins.map((l) => l + '\n').join('');
    // Worked out on cur + '\n'; a change that reaches that last newline (which isn't really there) is
    // moved one place back, onto a newline that is.
    if (h.s === A.length) { from = cur.length; ins = '\n' + ins.slice(0, -1); to = from; }
    else if (h.e === A.length) { to = cur.length; if (ins) ins = ins.slice(0, -1); else from -= 1; }
    const old = cur.slice(from, to);
    let a = 0; while (a < old.length && a < ins.length && old[a] === ins[a]) a++;
    let b = 0; while (b < old.length - a && b < ins.length - a && old[old.length - 1 - b] === ins[ins.length - 1 - b]) b++;
    if (old.length - a - b) ytext.delete(from + a, old.length - a - b);
    if (ins.length - a - b) ytext.insert(from + a, ins.slice(a, ins.length - b));
  }
}

// ---------- Reading.
export async function snapshot(p) {
  const ix = await index(p);
  const out = {};
  for (const k of ['meta', 'people', 'teams', 'docs', 'requests', 'channels', 'activity']) out[k] = ix[k].toJSON();
  return out;
}
export async function readDoc(p, id) {
  const ix = await index(p), d = findDoc(ix, id), r = await docRoom(p, d.id), c = await cmtRoom(p, d.id);
  return { ...d, body: r.doc.getText('body').toString(), comments: c.doc.getArray('comments').toArray().filter((x) => x && x.author && typeof x.text === 'string'), files: c.doc.getArray('files').toArray() };
}
// The caller's own inbox and read markers.
export async function readMe(p, who) {
  const m = (await meRoom(p, keyOf(who.email))).doc.getMap('me');
  return { items: m.get('items') || [], seen: m.get('seen') || { at: null, ch: {}, inbox: null } };
}
export async function readChannel(p, channel, { month, since, limit = 50 } = {}) {
  if (!P.channels(p).includes(channel)) fail('no channel ' + channel);
  const m = /^\d{6}$/.test(String(month || '')) ? String(month) : P.monthOf(p);
  const r = await chanRoom(p, channel, m);
  let list = Object.values(r.doc.getMap('messages').toJSON()).sort((a, b) => a.at.localeCompare(b.at));
  if (since) list = list.filter((x) => x.at > since);
  return { channel, month: m, messages: list.slice(-Math.min(200, Math.max(1, limit))) };
}

// What changed since a time: for an agent starting work, or anyone catching up.
export async function brief(p, since) {
  const cut = since && !isNaN(Date.parse(since)) ? new Date(since).toISOString() : new Date(Date.now() - 7 * 86400000).toISOString();
  const s = await snapshot(p);
  const docs = Object.values(s.docs).filter((d) => d.updated > cut && !d.archived).sort((a, b) => b.updated.localeCompare(a.updated))
    .map((d) => ({ id: d.id, kind: d.kind, title: d.title, teams: d.teams, status: d.status, updated: d.updated, by: d.updatedBy.name, excerpt: d.excerpt }));
  const requests = Object.values(s.requests).filter((q) => q.updated > cut || q.status !== 'resolved').sort((a, b) => b.updated.localeCompare(a.updated))
    .map((q) => ({ id: q.id, from: q.from, to: q.to, title: q.title, status: q.status, by: q.author.name, claim: q.claim && q.claim.name, replies: (q.replies || []).length, updated: q.updated }));
  const teams = Object.fromEntries(Object.entries(s.teams).map(([k, v]) => [k, { now: v.now, blocked: v.blocked, at: v.at, by: v.by && v.by.name }]));
  const chat = [];
  const firstMonth = P.monthOf(p, new Date(cut));
  for (const [ch, c] of Object.entries(s.channels)) {
    // A retired team's chat (projects.mjs renamed) stays in storage but isn't a channel any more.
    if (!c.last || c.last <= cut || !P.channels(p).includes(ch)) continue;
    const msgs = [];
    for (const month of (c.months || []).filter((m) => m >= firstMonth)) msgs.push(...(await readChannel(p, ch, { month, since: cut, limit: 30 })).messages);
    chat.push({ channel: ch, messages: msgs.filter((m) => !m.deleted).slice(-30).map((m) => ({ id: m.id, month: P.monthOf(p, new Date(m.at)), by: m.author.name, via: m.author.via, at: m.at, text: m.text })) });
  }
  const queue = Object.values(s.docs).filter((d) => d.publish && d.publish.state === 'ready').map((d) => ({ id: d.id, kind: d.kind, title: d.title }));
  return { project: p.id, since: cut, now: now(), meta: s.meta, teams, docs, requests, chat, publishQueue: queue, agents: Object.values(s.activity) };
}

// ---------- Publishing finished decisions and test records to the repo (without member names).
const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'untitled';
export async function publishQueue(p, rosterNames = []) {
  const ix = await index(p), out = [];
  const names = new Set(rosterNames.filter(Boolean));
  ix.people.forEach((v) => { if (v && v.name) names.add(v.name); });
  const tokens = [...new Set([...names].flatMap((n) => [n, ...n.split(/\s+/)]).map((t) => t.trim()).filter((t) => t.length >= 2))];
  for (const d of Object.values(ix.docs.toJSON())) {
    if (!d.publish || d.publish.state !== 'ready') continue;
    const body = (await docRoom(p, d.id)).doc.getText('body').toString().trim();
    const teams = d.teams.map((t) => teamName(p, t)).join(', ') || 'All teams';
    const head = d.kind === 'decision'
      ? [`# ${d.title}`, '', `- **Decided:** ${d.decided ? P.today(p, new Date(d.decided.at)) : d.date}`, `- **Teams:** ${teams}`, ...(d.issue ? [`- **Issue:** [#${d.issue}](https://github.com/${p.repo}/issues/${d.issue})`] : [])]
      : [`# ${d.title}`, '', `- **Date:** ${d.date}`, `- **Teams:** ${teams}`, `- **Result:** ${d.status === 'pass' ? 'Pass' : 'Fail'}`, ...(d.issue ? [`- **Issue:** [#${d.issue}](https://github.com/${p.repo}/issues/${d.issue})`] : [])];
    const markdown = [...head, '', body, '', `_Published from the ${p.name} portal._`, ''].join('\n');
    // Only what people wrote (the title, line 1, and the body) is checked, with links taken out: the
    // header lines are generated, and a link like github.com/<owner> is a public handle, not a member.
    const found = [], bodyStart = head.length + 2;
    [[1, d.title], ...body.split('\n').map((l, i) => [bodyStart + i, l])].forEach(([n, l]) => {
      const plain = l.replace(/https?:\/\/\S+/g, ' ');
      // Case-sensitive: names are capitalized, so a member called Will does not flag every "will". Two-letter
      // names (Al, Jo) count too.
      for (const t of tokens) if (new RegExp(`(^|[^\\p{L}])${t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^\\p{L}])`, 'u').test(plain)) found.push({ name: t, line: n, text: l.slice(0, 160) });
    });
    out.push({ id: d.id, kind: d.kind, title: d.title, slug: slug(d.title), dir: d.kind === 'decision' ? 'docs/decisions' : 'docs/testing', path: d.publish.path || null, markdown, names_found: found });
  }
  return out;
}

// ---------- Who may open which portal room over the WebSocket (server.mjs asks before joining).
// Doc and comment rooms must belong to a doc in the index, chat rooms to a real channel and a month
// that has started, and an inbox room to the person opening it.
export async function mayOpen(club, name, who) {
  const p = P.byClub(club);
  if (!p || !P.isPortalRoom(club, name)) return false;
  if (name === 'p-index') return true;
  if (name.startsWith('p-me-')) return name === 'p-me-' + keyOf(who.email);
  let m = /^p-chan-([a-z0-9]+)-(\d{6})$/.exec(name);
  if (m) return P.channels(p).includes(m[1]) && m[2] >= '202001' && m[2] <= P.monthOf(p, new Date(Date.now() + 2 * 86400000));
  m = /^p-(?:doc|cmt)-([a-z0-9]+)$/.exec(name);
  return !!(m && (await index(p)).docs.has(m[1]));
}

// ---------- Renamed teams (projects.mjs renamed): when the index loads, every old team id in it becomes
// the new one, and a dropped team's id is taken out. Runs on every load and changes nothing once the
// index has no old ids, so it is safe to run any number of times. Returns how many entries changed.
//   people[].teams, docs[].teams                 renamed, dropped ids left out
//   requests[].from / .to                        renamed; a dropped From becomes '' (no team, as when
//                                                the asker had none) and a dropped To becomes null
//                                                (the request is for anyone)
//   teams (the status map)                       moved to the new key; a dropped team's status is deleted
//   meta.discordPeople[].teams                   renamed, dropped ids left out
// Chat rooms (p-chan-<old id>-<month>) and their `channels` entries stay as they were: the rooms are
// kept, but P.channels() no longer lists them, so nobody can open them.
export function migrateIndex(p, doc) {
  const map = p.renamed || {}, old = Object.keys(map);
  if (!old.length) return 0;
  const isOld = (t) => old.includes(t);
  const fix = (list) => P.currentTeams(p, list);
  const people = doc.getMap('people'), docs = doc.getMap('docs'), requests = doc.getMap('requests'), teams = doc.getMap('teams'), meta = doc.getMap('meta');
  const changes = [];
  people.forEach((v, k) => { if (v && (v.teams || []).some(isOld)) changes.push(() => people.set(k, { ...v, teams: fix(v.teams) })); });
  docs.forEach((v, k) => { if (v && (v.teams || []).some(isOld)) changes.push(() => docs.set(k, { ...v, teams: fix(v.teams) })); });
  requests.forEach((v, k) => {
    if (!v || !(isOld(v.from) || isOld(v.to))) return;
    const next = { ...v };
    if (isOld(v.from)) next.from = map[v.from] || '';
    if (isOld(v.to)) next.to = map[v.to] || null;
    if (next.from && next.from === next.to) next.from = '';
    changes.push(() => requests.set(k, next));
  });
  for (const id of old) {
    const s = teams.get(id);
    if (s === undefined) continue;
    const to = map[id], cur = to ? teams.get(to) : null;
    changes.push(() => {
      // The newer status wins if the new id somehow has one already.
      if (to && s && (!cur || String(s.at || '') > String(cur.at || ''))) teams.set(to, s);
      teams.delete(id);
    });
  }
  const roster = meta.get('discordPeople');
  if (roster && Object.values(roster).some((r) => r && (r.teams || []).some(isOld))) {
    const next = {};
    for (const [uid, r] of Object.entries(roster)) next[uid] = r && r.teams ? { ...r, teams: fix(r.teams) } : r;
    changes.push(() => meta.set('discordPeople', next));
  }
  if (changes.length) {
    doc.transact(() => changes.forEach((fn) => fn()), { portal: true });
    console.log(`portal ${p.id}: moved ${changes.length} index entries to the new team ids`);
  }
  return changes.length;
}

// ---------- Room setup. The index and chat rooms are read-only for browsers (rooms.mjs): every change
// to them comes through apply(). Typing into a doc's body updates its index entry (when, who, excerpt).
onRoomLoad((r) => {
  if (!P.isPortalRoom(r.club, r.deck)) return;
  if (r.deck === 'p-index') { const p = P.byClub(r.club); if (p) migrateIndex(p, r.doc); }
  if (!r.deck.startsWith('p-doc-')) { r.readOnly = true; return; }   // index, chat, comments, inboxes
  r.maxBytes = LIMITS.docBytes;                                        // doc bodies: refuse changes past the cap
  const p = P.byClub(r.club), id = r.deck.slice('p-doc-'.length);
  let t = 0, last = null;
  r.watch((origin) => {
    const who = whoOf(r, origin);
    if (!who) return;                         // the relay's own writes update the index themselves
    last = who; clearTimeout(t);
    t = setTimeout(async () => {
      try {
        const ix = await index(p), d = ix.docs.get(id); if (!d) return;
        const md = r.doc.getText('body').toString();
        if (md.length > LIMITS.body) { console.error('doc over limit', id, md.length); }
        tx(ix.doc, last, () => ix.docs.set(id, { ...d, updated: now(), updatedBy: { name: last.name, via: last.via }, excerpt: excerptOf(shown(md, d)), words: wordsOf(shown(md, d)) }));
      } catch (e) { console.error('doc index update', id, e.message); }
    }, 2000);
  });
});
