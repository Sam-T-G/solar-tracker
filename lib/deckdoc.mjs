// The shared document behind one deck, and every change anyone can make to it.
//
// One Yjs document per deck (club + deck id). People edit it directly from the browser over the
// Yjs WebSocket, so note text merges keystroke by keystroke. Agents (REST, MCP, scripts/review.mjs)
// change it through the functions below, which the relay applies to the same live document, so an
// agent's edit merges with someone typing in the same note. SCHEMA.md documents the shape.
//
//   annotations  Y.Map  id -> Y.Map {
//       id, slide, label, n, kind ('comment' | 'suggestion' | 'task'), target (JSON),
//       status ('open' | 'claimed' | 'resolved'), author {email, name, via, label},
//       created, updated, claim {name, email, via, at} | null,
//       resolved {name, email, via, at, note, commit} | null, accepted {name, email, at} | null (a suggestion someone approved),
//       body Y.Text, suggestion Y.Text (kind 'suggestion' only),
//       replies Y.Array of Y.Map { id, author, at, body Y.Text } }
//   speakers     Y.Map  slide id -> { name, label, by, via, at }
//   activity     Y.Map  "<email>:<via>" -> { name, via, doing, slide, annotation, at }   (agents' live status)
import * as Y from 'yjs';
import { randomBytes } from 'node:crypto';

export const KINDS = ['comment', 'suggestion', 'task'];
const SLIDE = /^[a-z0-9][a-z0-9-]{0,79}$/;
const MAX_TEXT = 4000, MAX_TARGET = 6000, MAX_ANNOTATIONS = 2000, MAX_REPLIES = 100;
const now = () => new Date().toISOString();
const newId = () => randomBytes(6).toString('base64url');
const clean = (s, max) => String(s ?? '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').slice(0, max);

export class OpError extends Error {}
const fail = (m) => { throw new OpError(m); };

const parts = (doc) => ({ anns: doc.getMap('annotations'), speakers: doc.getMap('speakers'), activity: doc.getMap('activity') });
const author = (who) => ({ email: who.email, name: who.name, via: who.via, label: who.label || '' });
function find(doc, id) { const a = parts(doc).anns.get(String(id || '')); if (!a) fail('no annotation ' + id); return a; }
function slideRef(o) {
  const slide = clean(o.slide, 80);
  if (!SLIDE.test(slide)) fail('slide must be a slide id (lowercase letters, digits, hyphens)');
  const n = Number.isInteger(o.n) && o.n > 0 && o.n < 1000 ? o.n : null;
  return { slide, label: clean(o.label, 160).trim(), n };
}
function textOf(y) { return y ? y.toString() : ''; }
// Replace a Y.Text's content with the smallest edit, so concurrent typing elsewhere in it survives.
export function setText(ytext, next) {
  const prev = ytext.toString();
  if (prev === next) return;
  let a = 0; while (a < prev.length && a < next.length && prev[a] === next[a]) a++;
  let b = 0; while (b < prev.length - a && b < next.length - a && prev[prev.length - 1 - b] === next[next.length - 1 - b]) b++;
  if (prev.length - a - b) ytext.delete(a, prev.length - a - b);
  if (next.length - a - b) ytext.insert(a, next.slice(a, next.length - b));
}

// Apply an edit someone made to an older copy of the text (base -> next) onto the text as it is now,
// so changes others made meanwhile survive. The edit is the one region where base and next differ;
// it lands in the current text wherever that region still is. If others changed that same region,
// the edit replaces it (it was written to replace what was there).
export function mergeText(ytext, base, next) {
  const cur = ytext.toString();
  if (base === cur) return setText(ytext, next);
  let a = 0; while (a < base.length && a < next.length && base[a] === next[a]) a++;
  let b = 0; while (b < base.length - a && b < next.length - a && base[base.length - 1 - b] === next[next.length - 1 - b]) b++;
  const delEnd = base.length - b, ins = next.slice(a, next.length - b);
  // Where base and the current text agree at the start and end.
  let p = 0; while (p < base.length && p < cur.length && base[p] === cur[p]) p++;
  let s = 0; while (s < base.length - p && s < cur.length - p && base[base.length - 1 - s] === cur[cur.length - 1 - s]) s++;
  const map = (i) => (i <= p ? i : i >= base.length - s ? cur.length - (base.length - i) : -1);
  const from = map(a), to = map(delEnd);
  // The agent's region overlaps what others changed since base: the agent's version of it wins
  // (the head and tail outside both changes are identical in all three texts, so this is next).
  if (from < 0 || to < 0 || to < from) return setText(ytext, next);
  if (to > from) ytext.delete(from, to - from);
  if (ins) ytext.insert(from, ins);
}

// ---------- Reading: the whole document as plain JSON.
export function snapshot(doc) {
  const { anns, speakers, activity } = parts(doc);
  const annotations = [];
  anns.forEach((a) => {
    annotations.push({
      id: a.get('id'), slide: a.get('slide'), label: a.get('label'), n: a.get('n'), kind: a.get('kind'),
      status: a.get('status'), author: a.get('author'), created: a.get('created'), updated: a.get('updated'),
      target: a.get('target') || null, claim: a.get('claim') || null, resolved: a.get('resolved') || null, accepted: a.get('accepted') || null,
      body: textOf(a.get('body')), suggestion: a.get('suggestion') ? textOf(a.get('suggestion')) : null,
      replies: (a.get('replies') || new Y.Array()).toArray().map((r) => ({ id: r.get('id'), author: r.get('author'), at: r.get('at'), body: textOf(r.get('body')) })),
    });
  });
  annotations.sort((x, y) => (x.created < y.created ? -1 : 1));
  return { annotations, speakers: speakers.toJSON(), activity: activity.toJSON() };
}

// ---------- Changes. Each runs in one transaction tagged with who made it.
function tx(doc, who, fn) { let out; doc.transact(() => { out = fn(); }, { who: author(who) }); return out; }

export function annotate(doc, who, o) {
  const { slide, label, n } = slideRef(o);
  const kind = KINDS.includes(o.kind) ? o.kind : 'comment';
  const text = clean(o.text, MAX_TEXT).trim();
  if (!text && kind !== 'suggestion') fail('say what the note is');
  const target = o.target == null ? null : o.target;
  if (target != null && (typeof target !== 'object' || JSON.stringify(target).length > MAX_TARGET)) fail('target must be a small JSON object');
  if (kind === 'suggestion' && !clean(o.suggestion, MAX_TEXT).trim()) fail('a suggestion needs its replacement text');
  const { anns } = parts(doc);
  if (anns.size >= MAX_ANNOTATIONS) fail('this deck has too many annotations');
  return tx(doc, who, () => {
    const id = newId(), a = new Y.Map();
    anns.set(id, a);
    const t = now();
    a.set('id', id); a.set('slide', slide); a.set('label', label); a.set('n', n); a.set('kind', kind);
    a.set('target', target); a.set('status', 'open'); a.set('author', author(who));
    a.set('created', t); a.set('updated', t); a.set('claim', null); a.set('resolved', null); a.set('accepted', null);
    const body = new Y.Text(); a.set('body', body); body.insert(0, text);
    if (kind === 'suggestion') { const s = new Y.Text(); a.set('suggestion', s); s.insert(0, clean(o.suggestion, MAX_TEXT)); }
    a.set('replies', new Y.Array());
    return id;
  });
}

export function reply(doc, who, id, text) {
  const a = find(doc, id), body = clean(text, MAX_TEXT).trim();
  if (!body) fail('say what the reply is');
  const replies = a.get('replies');
  if (replies.length >= MAX_REPLIES) fail('too many replies on this thread');
  return tx(doc, who, () => {
    const r = new Y.Map(), rid = newId(), t = new Y.Text();
    r.set('id', rid); r.set('author', author(who)); r.set('at', now()); r.set('body', t);
    replies.push([r]); t.insert(0, body); a.set('updated', now());
    return rid;
  });
}

// Edit the note text, a reply's text, or a suggestion's replacement. Merges with live typing.
export function editNote(doc, who, id, o) {
  const a = find(doc, id), text = clean(o.text, MAX_TEXT);
  let y;
  if (o.reply) {
    const r = a.get('replies').toArray().find((x) => x.get('id') === o.reply);
    if (!r) fail('no reply ' + o.reply);
    y = r.get('body');
  } else if (o.field === 'suggestion') {
    if (a.get('kind') !== 'suggestion') fail('only a suggestion has replacement text');
    y = a.get('suggestion');
  } else y = a.get('body');
  tx(doc, who, () => { if (typeof o.base === 'string') mergeText(y, clean(o.base, MAX_TEXT), text); else setText(y, text); a.set('updated', now()); });
}

export function claim(doc, who, id, release = false) {
  const a = find(doc, id);
  if (a.get('status') === 'resolved') fail('that annotation is already resolved');
  const c = a.get('claim');
  if (!release && c && c.email !== who.email && Date.now() - Date.parse(c.at) < 3600000) fail(`${c.name}${c.via === 'agent' ? "'s agent" : ''} is already working on it`);
  tx(doc, who, () => {
    a.set('claim', release ? null : { name: who.name, email: who.email, via: who.via, at: now() });
    a.set('status', release ? 'open' : 'claimed'); a.set('updated', now());
  });
}

export function resolve(doc, who, id, o = {}) {
  const a = find(doc, id);
  const commit = o.commit ? clean(o.commit, 64).trim() : null;
  if (commit && !/^[0-9a-f]{7,40}$/.test(commit)) fail('commit must be a git commit id');
  tx(doc, who, () => {
    a.set('resolved', { name: who.name, email: who.email, via: who.via, at: now(), note: clean(o.note, MAX_TEXT).trim() || null, commit });
    a.set('status', 'resolved'); a.set('claim', null); a.set('updated', now());
  });
}

export function reopen(doc, who, id) {
  const a = find(doc, id);
  tx(doc, who, () => { a.set('resolved', null); a.set('status', 'open'); a.set('updated', now()); });
}

export function remove(doc, who, id) {
  const a = find(doc, id);
  if (a.get('author').email !== who.email) fail('only its author can delete an annotation; resolve it instead');
  tx(doc, who, () => { parts(doc).anns.delete(id); });
}

export function assignSpeaker(doc, who, o) {
  const { slide, label } = slideRef(o);
  const name = clean(o.name, 32).trim();
  tx(doc, who, () => {
    if (!name) parts(doc).speakers.delete(slide);
    else parts(doc).speakers.set(slide, { name, label, by: who.name, via: who.via, at: now() });
  });
}

// An agent's live status ("reading the inbox", "editing slide 12"): shown while fresh (2 minutes).
export function setActivity(doc, who, o) {
  const k = who.email + ':' + who.via;
  tx(doc, who, () => {
    if (!o || !o.doing) parts(doc).activity.delete(k);
    else parts(doc).activity.set(k, { name: who.name, via: who.via, label: who.label || '', doing: clean(o.doing, 120), slide: o.slide ? clean(o.slide, 80) : null, annotation: o.annotation ? clean(o.annotation, 20) : null, at: now() });
  });
}
// Drop stale agent statuses (run by the relay now and then).
export function sweepActivity(doc) {
  const act = parts(doc).activity, cut = Date.now() - 120000, stale = [];
  act.forEach((v, k) => { if (!v || Date.parse(v.at) < cut) stale.push(k); });
  if (stale.length) doc.transact(() => stale.forEach((k) => act.delete(k)), { who: { name: 'relay', via: 'system' } });
}

// ---------- One entry point for REST and MCP: { op, ... } -> result.
export function apply(doc, who, b) {
  switch (b.op) {
    case 'annotate': return { id: annotate(doc, who, b) };
    case 'reply': return { id: reply(doc, who, b.id, b.text) };
    case 'edit': editNote(doc, who, b.id, b); return {};
    case 'claim': claim(doc, who, b.id, !!b.release); return {};
    case 'resolve': resolve(doc, who, b.id, b); return {};
    case 'reopen': reopen(doc, who, b.id); return {};
    case 'delete': remove(doc, who, b.id); return {};
    case 'speaker': assignSpeaker(doc, who, b); return {};
    case 'activity': setActivity(doc, who, b); return {};
    default: fail('unknown op ' + b.op);
  }
}
