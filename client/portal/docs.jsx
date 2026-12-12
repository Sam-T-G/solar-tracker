// Notes and docs: progress notes, meeting notes, docs, decisions, and test records.
// Starting a new note opens the Note Canvas immediately (#/new/<kind>) with sensible defaults
// and inline Kind/Teams/Date/Title controls right on the canvas — zero upfront setup dialog.
// Every live doc body stays a shared Y.Text markdown room edited concurrently by people and agents.
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import * as Y from 'yjs';
import { useApp, useRoom, useYVersion, usePresence, useTyping, useArrived, useEditingMark, liveWith, setAware, href, go } from './state.jsx';
import { Avatar, Who, TeamTags, TeamGlyph, Dialog, Empty, Composer, Presence, PageHere, TypingLine, Lockup, Options, SkelRows, Skel, Faces, saying, useAct, ActNote, ICON, team, arrivedClass, BusyLabel } from './ui.jsx';
import { shareCaret, drawCarets, drawMarks } from './carets.js';
import { mentionables } from './chat.jsx';
import { Attachments, useUploads, useDrop, fillImages, isImage } from './files.jsx';
import { ago, dateLabel, mdBlock, plural, todayIn } from './util.js';
import { goSmooth } from './motion.js';
import { useFloat } from './float.js';
import * as S from './sectiondoc.js';
import { NoteCanvas, hasSections, isTemplated, savedMode, saveMode } from './canvas.jsx';

// ---------- Seamless zero-dialog creation seed & draft handoff between #/new and #/doc/<id>/edit
let pendingSeed = null;
let draftHandoff = null;

export function startNewDoc({ kind = 'progress', teams, title = '', issue = null } = {}) {
  pendingSeed = { kind, teams, title, issue };
  go('new/' + kind);
}

function consumeSeed(routeKind) {
  const s = pendingSeed;
  pendingSeed = null;
  const kind = KIND_ORDER.includes(routeKind) ? routeKind : (s && KIND_ORDER.includes(s.kind) ? s.kind : 'progress');
  return { kind, teams: s ? s.teams : undefined, title: (s && s.title) || '', issue: (s && s.issue) || null };
}

// ---------- Textarea bound to a shared Y.Text (Plain text editor)
const MAX_CHARS = 150000;
export function fitEditor(ta) {
  if (!ta || !ta.offsetParent) return;
  const y = window.scrollY;
  ta.style.height = 'auto'; ta.style.height = Math.max(ta.scrollHeight + 2, 360) + 'px';
  if (window.scrollY !== y) window.scrollTo(window.scrollX, y);
}
export function bindText(ta, ytext, onLimit) {
  const ORIGIN = {};
  let composing = false, base = '', held = [];
  ta.value = ytext.toString();
  const fit = () => fitEditor(ta);
  fit();
  const shift = (pos, deltas, after) => {
    for (const delta of deltas) {
      let old = 0, p = pos;
      for (const op of delta) {
        if (op.retain) old += op.retain;
        else if (op.insert) { const n = typeof op.insert === 'string' ? op.insert.length : 1; if (old < pos || (after && old === pos)) p += n; }
        else if (op.delete) { if (old < pos) p -= Math.min(op.delete, pos - old); old += op.delete; }
      }
      pos = p;
    }
    return pos;
  };
  const onInput = () => {
    if (composing) return;
    const prev = ytext.toString(), next = ta.value;
    if (prev === next) return;
    if (next.length > MAX_CHARS && next.length > prev.length) { const at = ta.selectionStart - (next.length - prev.length); ta.value = prev; ta.setSelectionRange(at, at); onLimit(); return; }
    let a = 0; while (a < prev.length && a < next.length && prev[a] === next[a]) a++;
    let b = 0; while (b < prev.length - a && b < next.length - a && prev[prev.length - 1 - b] === next[next.length - 1 - b]) b++;
    ytext.doc.transact(() => { if (prev.length - a - b) ytext.delete(a, prev.length - a - b); if (next.length - a - b) ytext.insert(a, next.slice(a, next.length - b)); }, ORIGIN);
    fit();
  };
  const observer = (event, tr) => {
    if (tr.origin === ORIGIN) return;
    if (composing) { held.push(event.delta.map((op) => ({ ...op }))); return; }
    const s = shift(ta.selectionStart, [event.delta], false), e = shift(ta.selectionEnd, [event.delta], false);
    const focused = document.activeElement === ta;
    ta.value = ytext.toString(); fit();
    if (focused) ta.setSelectionRange(s, e);
  };
  const onStart = () => { composing = true; base = ta.value; held = []; };
  const onEnd = () => {
    composing = false;
    if (!held.length) { onInput(); return; }
    const next = ta.value;
    let a = 0; while (a < base.length && a < next.length && base[a] === next[a]) a++;
    let b = 0; while (b < base.length - a && b < next.length - a && base[base.length - 1 - b] === next[next.length - 1 - b]) b++;
    const text = next.slice(a, next.length - b);
    const s = shift(a, held, true), e = Math.max(s, shift(base.length - b, held, false));
    held = [];
    ytext.doc.transact(() => { if (e > s) ytext.delete(s, e - s); if (text) ytext.insert(s, text); }, ORIGIN);
    ta.value = ytext.toString(); fit();
    ta.setSelectionRange(s + text.length, s + text.length);
  };
  ta.addEventListener('input', onInput);
  ta.addEventListener('compositionstart', onStart); ta.addEventListener('compositionend', onEnd);
  ytext.observe(observer);
  return () => { ta.removeEventListener('input', onInput); ta.removeEventListener('compositionstart', onStart); ta.removeEventListener('compositionend', onEnd); ytext.unobserve(observer); };
}

const MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent || '');
function put(ta, start, end, text, selStart, selEnd) {
  ta.focus();
  ta.setSelectionRange(start, end);
  let ok = false;
  try { ok = text ? document.execCommand('insertText', false, text) : start === end || document.execCommand('delete'); } catch { ok = false; }
  if (!ok) { ta.setRangeText(text, start, end, 'end'); ta.dispatchEvent(new Event('input', { bubbles: true })); }
  const a = selStart === undefined ? start + text.length : selStart;
  ta.setSelectionRange(a, selEnd === undefined ? a : selEnd);
}

const LINE_MARK = /^(#{1,6}\s+|[-*+]\s+(\[[ xX]\]\s+)?|\d+[.)]\s+)/;
function format(ta, kind) {
  const s = ta.selectionStart, e = ta.selectionEnd, v = ta.value, sel = v.slice(s, e);
  if (kind === 'bold' || kind === 'italic' || kind === 'code') {
    const m = kind === 'bold' ? '**' : kind === 'italic' ? '_' : '`';
    if (s >= m.length && v.slice(s - m.length, s) === m && v.slice(e, e + m.length) === m) { put(ta, s - m.length, e + m.length, sel, s - m.length, e - m.length); return; }
    const t = sel || 'text';
    put(ta, s, e, m + t + m, s + m.length, s + m.length + t.length);
    return;
  }
  if (kind === 'link') { const t = sel || 'text'; put(ta, s, e, '[' + t + '](https://)', s + t.length + 3, s + t.length + 11); return; }
  const prefix = kind === 'heading' ? '## ' : kind === 'list' ? '- ' : '- [ ] ';
  const ls = s === 0 ? 0 : v.lastIndexOf('\n', s - 1) + 1;
  let le = v.indexOf('\n', e > s && v[e - 1] === '\n' ? e - 1 : e); if (le < 0) le = v.length;
  const lines = v.slice(ls, le).split('\n');
  const has = lines.every((l) => l.startsWith(prefix) && (kind !== 'list' || !/^- \[[ xX]\]/.test(l)));
  const next = lines.map((l) => (has ? l.slice(prefix.length) : prefix + l.replace(LINE_MARK, ''))).join('\n');
  if (lines.length === 1 && s === e) { const at = Math.max(ls, s + next.length - lines[0].length); put(ta, ls, le, next, at, at); }
  else put(ta, ls, le, next, ls, ls + next.length);
}
const FORMATS = [['heading', 'Heading'], ['bold', 'Bold', 'B'], ['italic', 'Italic', 'I'], ['list', 'List'], ['checklist', 'Checklist'], ['link', 'Link', 'K'], ['code', 'Code']];

function onEditorKey(e) {
  const ta = e.currentTarget;
  if (e.isComposing || e.keyCode === 229) return;
  const mod = MAC ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
  if (mod && !e.altKey && !e.shiftKey) {
    const k = { b: 'bold', i: 'italic', k: 'link' }[e.key.toLowerCase()];
    if (k) { e.preventDefault(); format(ta, k); }
    return;
  }
  if (e.key !== 'Enter' || e.shiftKey || e.altKey || e.metaKey || e.ctrlKey) return;
  const s = ta.selectionStart; if (s !== ta.selectionEnd) return;
  const v = ta.value, ls = s === 0 ? 0 : v.lastIndexOf('\n', s - 1) + 1;
  const m = /^([ \t]*)(?:([-*+])|(\d+)([.)]))[ \t]+(\[[ xX]\][ \t]+)?/.exec(v.slice(ls, s));
  if (!m) return;
  e.preventDefault();
  let le = v.indexOf('\n', s); if (le < 0) le = v.length;
  if (m[0].length === s - ls && !v.slice(s, le).trim()) { put(ta, ls, le, '', ls, ls); return; }
  put(ta, s, s, '\n' + m[1] + (m[3] ? Number(m[3]) + 1 + m[4] : m[2]) + ' ' + (m[5] ? '[ ] ' : ''));
}

function firstBlank(text) {
  const lines = text.split('\n');
  let at = 0;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (/^[ \t]*(?:[-*+]|\d+[.)])[ \t]*(?:\[ \][ \t]*)?$/.test(l) || /^[ \t]*(?:[-*+][ \t]+)?\*\*[^*\n]+:\*\*[ \t]*\S{0,2}$/.test(l)) return at + l.length;
    if (/^#{1,6}\s/.test(l) && lines[i + 1] === '' && (i + 2 >= lines.length || /^#{1,6}\s/.test(lines[i + 2]))) return at + l.length + 1;
    at += l.length + 1;
  }
  return text.length;
}

function taskSpots(src) {
  const out = []; let fence = null, pos = 0;
  for (const line of src.split('\n')) {
    const f = /^[ \t]*(`{3,}|~{3,})/.exec(line);
    if (fence) { if (f && f[1][0] === fence[0] && f[1].length >= fence.length) fence = null; }
    else if (f) fence = f[1];
    else { const m = /^((?:[ \t]*>)*[ \t]*(?:[-*+]|\d+[.)])[ \t]+)\[([ xX])\][ \t]+\S/.exec(line); if (m) out.push(pos + m[1].length + 1); }
    pos += line.length + 1;
  }
  return out;
}

function splitEmpty(html) {
  if (!html) return { html, empty: [] };
  const t = document.createElement('template'); t.innerHTML = html;
  const empty = [];
  const blank = (el) => !el.textContent.replace(/\[[ xX]?\]/g, '').trim() && !el.querySelector('img, table, input, hr');
  for (const list of [...t.content.children].filter((el) => el.tagName === 'UL')) {
    for (const li of [...list.children]) {
      const b = li.children.length === 1 && li.firstElementChild.tagName === 'STRONG' ? li.firstElementChild.textContent.trim() : '';
      if (b.endsWith(':') && li.textContent.trim() === b) { empty.push(b.slice(0, -1)); li.remove(); }
    }
    for (const li of [...list.children]) if (/^\[[ xX]?\]$/.test(li.textContent.trim()) && !li.querySelector('input, img')) li.remove();
    if (!list.children.length) list.remove();
  }
  for (const h of [...t.content.children].filter((el) => el.tagName === 'H2')) {
    const under = []; let n = h.nextElementSibling, isEmpty = true;
    while (n && !/^H[12]$/.test(n.tagName)) { if (!blank(n)) { isEmpty = false; break; } under.push(n); n = n.nextElementSibling; }
    if (isEmpty) { empty.push(h.textContent.trim()); h.remove(); under.forEach((el) => el.remove()); }
  }
  return { html: t.innerHTML.trim(), empty };
}

// ---------- Kinds, templates, and suggested titles
const KIND_ICON = {
  progress: ICON.progress,
  meeting: ICON.people,
  decision: ICON.decision,
  test: ICON.test,
  doc: ICON.notes,
};
const KIND_ORDER = ['progress', 'meeting', 'decision', 'test', 'doc'];
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const STATUS = {
  decision: [['open', 'Open', 'open'], ['decided', 'Decided', 'done']],
  test: [['pending', 'Not run yet', 'pending'], ['pass', 'Pass', 'done'], ['fail', 'Fail', 'fail']],
};
const statusOf = (d) => (STATUS[d.kind] || []).find(([k]) => k === d.status);
const PLURAL = { progress: 'Progress notes', meeting: 'Meeting notes', decision: 'Decisions', test: 'Test records', doc: 'Docs' };
const TAB_LABEL = { progress: 'Progress', meeting: 'Meetings', decision: 'Decisions', test: 'Tests', doc: 'Docs' };
const START_SHORT = {
  progress: 'What you did, readings, problems, and next steps',
  meeting: 'Team updates, blockers, decisions, and action items',
  decision: 'Options and what the club picked (publishable to repo)',
  test: 'Setup, steps, pass check, and result (publishable to repo)',
  doc: 'Blank markdown page for pin maps or parts lists',
};
const START = {
  progress: 'Starts with What we did, Results (readings, measurements, links to logged data), Problems and blockers, and Next. Write one after each work session.',
  meeting: "Starts with each team's update, then Blocked, Decisions, and Action items.",
  decision: "Starts with the question, a table of options, and what you picked and why. Once it's marked Decided, it can go into the repo's docs/decisions.",
  test: "Starts with the requirement it checks (like R-3), the firmware commit (git log -1 --format=%h prints it), and the part revisions (like M-001 revB), then the setup, steps, what counts as a pass, and the result. Once it has a result, it can go into the repo's docs/testing.",
  doc: 'Starts empty. Use it for things like a pin map or a parts list.',
};
const BODY = {
  progress: '## What we did\n\n- \n\n## Results\n\n- \n\n## Problems and blockers\n\n- \n\n## Next\n\n- [ ] \n',
  decision: '## What we have to decide\n\n## Options\n\n| Option | Pros | Cons | Cost |\n|---|---|---|---|\n| | | | |\n\n## What we picked and why\n\n## What has to change\n',
  test: '- **Checks requirement:** \n- **Firmware version:** \n- **Hardware:** \n\n## Setup\n\n## Steps\n\n1. \n\n## Passes if\n\n## Result\n\n## What to change\n',
  doc: '',
};
function initialBodyFor(app, kind) {
  if (kind === 'meeting') {
    return `## Team updates\n\n${app.project.teams.map((t) => `- **${t.name}:** \n`).join('')}\n## Blocked\n\n## Decisions\n\n## Action items\n\n- [ ] \n`;
  }
  return BODY[kind] || '';
}
function suggestedTitle(app, kind, teams, date) {
  const names = teams.map((t) => team(app, t).name).join(' and ');
  if (kind === 'progress') return `${names || 'Team'} progress, ${dateLabel(date)}`;
  if (kind === 'meeting') return `Club meeting, ${dateLabel(date)}`;
  return '';
}
function fallbackTitleFromBody(app, kind, bodyText, date) {
  const firstLine = String(bodyText || '')
    .split('\n')
    .map((l) => l.replace(/^\s*(?:#{1,6}\s+|[-*+]\s+(?:\[[ xX]\]\s+)?|\d+[.)]\s+|\*\*[^*]+:\*\*\s*)/, '').trim())
    .find((l) => l && !/^\|/.test(l) && !/^(What we did|Results|Problems and blockers|Next|Team updates|Blocked|Decisions|Action items|What we have to decide|Options|What we picked and why|What has to change|Setup|Steps|Passes if|Result|What to change)$/i.test(l));
  if (firstLine) return firstLine.slice(0, 72);
  return `${app.project.kinds[kind]}, ${dateLabel(date)}`;
}

const UNTOUCHED = new Set([
  'Readings, measurements, print outcomes. Link logged data.',
  'Firmware: Electrical: Mechanical: Systems: Who, what, by when',
  'Checks requirement: R Firmware version: commit hash from git log 1 format=%h Hardware: part revisions, like M 001 revB 1.',
  'Checks requirement: Firmware version: Hardware: 1.',
]);
const EXAMPLE = { decision: 'e.g. Servo or stepper motors', test: 'e.g. Light sensor bench test', doc: 'e.g. Pin map' };

function TeamChips({ value, onChange, name }) {
  const app = useApp();
  return (
    <div class="team-chips" role="group" aria-label="Teams">
      {app.project.teams.map((t) => {
        const on = value.includes(t.id);
        return (
          <label key={t.id} class={'chip' + (on ? ' on' : '')}>
            <input type="checkbox" name={name} checked={on} onChange={() => onChange(on ? value.filter((x) => x !== t.id) : [...value, t.id])} />
            <TeamGlyph id={t.id} size={18} /><span>{t.name}</span>
            {app.myTeams.includes(t.id) && <small>yours</small>}
          </label>
        );
      })}
    </div>
  );
}

// ---------- Inline canvas header popovers (Kind, Teams, Date) powered by @floating-ui/dom
function useDismiss(open, btnRef, popRef, onClose) {
  useEffect(() => {
    if (!open) return undefined;
    const off = (e) => {
      if (popRef.current && !popRef.current.contains(e.target) && !(btnRef.current && btnRef.current.contains(e.target))) onClose();
    };
    const esc = (e) => { if (e.key === 'Escape') { e.stopPropagation(); onClose(); if (btnRef.current) btnRef.current.focus(); } };
    document.addEventListener('pointerdown', off);
    document.addEventListener('keydown', esc, true);
    return () => { document.removeEventListener('pointerdown', off); document.removeEventListener('keydown', esc, true); };
  }, [open]);
}

function KindPill({ kind, onChange }) {
  const app = useApp();
  const [open, setOpen] = useState(false);
  const btnRef = useRef(null), popRef = useRef(null);
  useFloat(btnRef, popRef, open, { placement: 'bottom-start', gap: 6, padding: 10 });
  useDismiss(open, btnRef, popRef, () => setOpen(false));
  return (
    <span class="meta-pill-wrap">
      <button ref={btnRef} type="button" class="meta-pill" aria-expanded={open} aria-haspopup="menu" onClick={() => setOpen(!open)}>
        <span>{app.project.kinds[kind]}</span>
        {ICON.down}
      </button>
      {open && (
        <div ref={popRef} class="meta-pop float-pop" role="menu" aria-label="Note kind">
          {KIND_ORDER.map((k) => (
            <button key={k} type="button" role="menuitemradio" aria-checked={k === kind}
              class={'meta-pop-row' + (k === kind ? ' on' : '')}
              onClick={() => { onChange(k); setOpen(false); }}>
              {KIND_ICON[k]}
              <span><b>{app.project.kinds[k]}</b><small>{START_SHORT[k]}</small></span>
              {k === kind && <span class="meta-pop-chk">{ICON.check}</span>}
            </button>
          ))}
        </div>
      )}
    </span>
  );
}

function TeamsPill({ value, onChange, busy }) {
  const app = useApp();
  const [open, setOpen] = useState(false);
  const btnRef = useRef(null), popRef = useRef(null);
  useFloat(btnRef, popRef, open, { placement: 'bottom-start', gap: 6, padding: 10 });
  useDismiss(open, btnRef, popRef, () => setOpen(false));
  const toggle = (id) => {
    const next = value.includes(id) ? value.filter((x) => x !== id) : [...value, id];
    onChange(next);
  };
  return (
    <span class="meta-pill-wrap">
      <button ref={btnRef} type="button" class="meta-pill" aria-expanded={open} aria-haspopup="true" disabled={busy} onClick={() => setOpen(!open)}>
        {value.length > 0 ? (
          <span class="meta-pill-teams">
            {value.map((id) => <span key={id} class="meta-pill-team"><TeamGlyph id={id} size={15} /><span>{team(app, id).name}</span></span>)}
          </span>
        ) : <span class="placeholder">Add team</span>}
        {ICON.down}
      </button>
      {open && (
        <div ref={popRef} class="meta-pop float-pop compact" role="group" aria-label="Teams">
          {app.project.teams.map((t) => {
            const on = value.includes(t.id);
            return (
              <label key={t.id} class={'meta-pop-check' + (on ? ' on' : '')}>
                <input type="checkbox" checked={on} onChange={() => toggle(t.id)} />
                <TeamGlyph id={t.id} size={18} />
                <span>{t.name}{app.myTeams.includes(t.id) ? <small> (yours)</small> : null}</span>
                <span class="meta-pop-chk" aria-hidden="true">{on ? ICON.check : null}</span>
              </label>
            );
          })}
        </div>
      )}
    </span>
  );
}

function DatePill({ value, onChange, busy }) {
  const [open, setOpen] = useState(false);
  const btnRef = useRef(null), popRef = useRef(null), inpRef = useRef(null);
  useFloat(btnRef, popRef, open, { placement: 'bottom-start', gap: 6, padding: 10 });
  useDismiss(open, btnRef, popRef, () => setOpen(false));
  useEffect(() => { if (open && inpRef.current) inpRef.current.focus(); }, [open]);
  return (
    <span class="meta-pill-wrap">
      <button ref={btnRef} type="button" class="meta-pill" aria-expanded={open} disabled={busy} aria-label={`Date: ${dateLabel(value) || 'None'}`} onClick={() => setOpen(!open)}>
        <span>{dateLabel(value) || 'Set date'}</span>
        {ICON.down}
      </button>
      {open && (
        <div ref={popRef} class="meta-pop float-pop date-pop" role="dialog" aria-label="Note date">
          <label class="field">
            <span>Date</span>
            <input ref={inpRef} type="date" value={value || ''} onChange={(e) => {
              if (e.currentTarget.value) { onChange(e.currentTarget.value); setOpen(false); }
            }} />
          </label>
        </div>
      )}
    </span>
  );
}

// Backwards-compatible dialog export (main flows now jump straight to #/new/<kind>).
export function NewDocDialog({ open, onClose, kind: kind0 = 'progress', teams: teams0, issue, title: title0 = '' }) {
  useEffect(() => {
    if (!open) return;
    onClose();
    startNewDoc({ kind: kind0, teams: teams0, issue, title: title0 });
  }, [open]);
  return null;
}

// ---------- Instant zero-dialog new-note canvas (#/new/<kind>)
export function NewDocPage({ kind: routeKind }) {
  const app = useApp();
  const seed = useMemo(() => consumeSeed(routeKind), [routeKind]);
  const [kind, setKind] = useState(seed.kind);
  const [teams, setTeams] = useState(() => (seed.teams !== undefined ? seed.teams : app.myTeams.slice(0, 1)));
  const [title, setTitle] = useState(seed.title || '');
  const [date, setDate] = useState(app.project.today);
  const [pane, setPane] = useState('write');
  const [plainPick, setPlainPick] = useState(null);
  const [saveErr, setSaveErr] = useState('');
  const [creating, setCreating] = useState(false);

  // Local Y.Doc holds edits from the very first keystroke with 0 ms latency.
  const localDoc = useMemo(() => {
    const yd = new Y.Doc();
    yd.getText('body').insert(0, initialBodyFor(app, kind));
    return yd;
  }, [kind]);
  useEffect(() => () => localDoc.destroy(), [localDoc]);
  const body = localDoc.getText('body');
  const bv = useYVersion(body);
  const initBody = useMemo(() => initialBodyFor(app, kind), [kind]);
  const ta = useRef(null), under = useRef(null), preview = useRef(null), newPhotoIn = useRef(null);
  const place = useRef(true);
  const promoting = useRef(false);
  const promoteT = useRef(0);
  const stateRef = useRef({ kind, teams, title, date, plain: false });
  useEffect(() => () => clearTimeout(promoteT.current), []);

  const saved = hasSections(kind) ? savedMode(kind) : null;
  const plain = !hasSections(kind) || (plainPick !== null ? plainPick : saved === 'plain');
  const pickMode = (p) => { setPlainPick(p); saveMode(kind, p ? 'plain' : 'canvas'); };

  const suggested = suggestedTitle(app, kind, teams, date);
  const displayTitle = title.trim() || suggested;
  stateRef.current = { kind, teams, title, date, plain, suggested };

  // Promote local draft to a real live Yjs doc on the relay (zero lost keystrokes).
  const promote = async ({ goRead = false, pendingFiles = null } = {}) => {
    if (promoting.current) return;
    clearTimeout(promoteT.current);
    promoting.current = true;
    setCreating(true);
    setSaveErr('');
    const cur = stateRef.current;
    const sentBody = body.toString();
    const finalTitle = cur.title.trim() || cur.suggested || fallbackTitleFromBody(app, cur.kind, sentBody, cur.date);
    try {
      const created = await app.api.op({
        op: 'doc_create',
        kind: cur.kind,
        teams: cur.teams,
        title: finalTitle,
        date: cur.date,
        issue: seed.issue || null,
        body: sentBody,
      });
      const latestBody = body.toString();
      const writeEl = document.querySelector('.cv-write-input');
      draftHandoff = {
        id: created.id,
        doc: created,
        extraBody: latestBody !== sentBody ? latestBody : null,
        writerText: writeEl ? writeEl.value : '',
        writerSel: writeEl ? [writeEl.selectionStart, writeEl.selectionEnd] : null,
        plainSel: ta.current && document.activeElement === ta.current ? [ta.current.selectionStart, ta.current.selectionEnd] : null,
        focusWriter: !goRead && document.activeElement === writeEl,
        plain: cur.plain,
        pendingFiles,
      };
      location.replace(href(goRead ? 'doc/' + created.id : 'doc/' + created.id + '/edit'));
    } catch (e) {
      promoting.current = false;
      setCreating(false);
      setSaveErr(e.message || String(e));
    }
  };

  // Auto-promote once the user writes into the note: immediately when filing from OpenWriter,
  // or after a short 450ms pause when typing directly in Plain text / labeled rows.
  useEffect(() => {
    const nowText = body.toString();
    if (nowText === initBody || promoting.current) return undefined;
    const inInline = document.activeElement && (document.activeElement === ta.current || document.activeElement.classList.contains('cv-input'));
    clearTimeout(promoteT.current);
    if (inInline) promoteT.current = setTimeout(() => promote(), 450);
    else promote();
    return () => clearTimeout(promoteT.current);
  }, [bv, initBody]);

  // Plain text binding on #/new
  useEffect(() => {
    if (!ta.current || !plain) return undefined;
    return bindText(ta.current, body, () => setSaveErr(`A doc holds up to ${MAX_CHARS.toLocaleString()} characters.`));
  }, [body, plain]);
  useEffect(() => {
    if (!ta.current || !under.current || !plain) return undefined;
    const m = drawMarks(ta.current, under.current);
    const onText = () => queueMicrotask(m.redraw);
    body.observe(onText);
    return () => { body.unobserve(onText); m.stop(); };
  }, [body, plain, pane]);
  useEffect(() => {
    if (!plain || !ta.current || !place.current) return;
    place.current = false;
    const at = firstBlank(ta.current.value);
    ta.current.focus({ preventScroll: true });
    ta.current.setSelectionRange(at, at);
  }, [plain, kind]);

  const html = useMemo(() => (plain ? mdBlock(body.toString(), mentionables(app), app.myName) : ''), [bv, plain]);
  const focusBody = () => {
    if (ta.current) ta.current.focus();
    else { const el = document.querySelector('.cv-write-input'); if (el) el.focus(); }
  };
  const back = kind === 'decision' ? 'decisions' : 'notes';
  const onDone = () => {
    const hasContent = body.toString() !== initBody || !!title.trim();
    if (hasContent) promote({ goRead: true });
    else go(back);
  };
  const keyName = (k) => (MAC ? '⌘' : 'Ctrl+') + k;
  const fakeDoc = { id: '', kind, title: displayTitle || app.project.kinds[kind], teams, date, attached: { photos: 0, files: 0 } };

  return (
    <main class="page doc-page editing is-new" id="main" tabindex="-1">
      <nav class="crumbs stage-1" aria-label="Breadcrumb"><a href={href(back)}>Notes</a> / <span>New {app.project.kinds[kind].toLowerCase()}</span></nav>
      <article class="sheet stage-2" aria-labelledby="doc-title">
        <header class="sheet-head">
          <div class="canvas-meta-ribbon">
            <KindPill kind={kind} onChange={(k) => { setKind(k); place.current = true; }} />
            <TeamsPill value={teams} onChange={setTeams} />
            <DatePill value={date} onChange={setDate} />
          </div>
          <div class="title-edit">
            <h1 id="doc-title">
              <input class="title-input" value={title} placeholder={suggested || EXAMPLE[kind] || 'Note title'}
                aria-label="Title" maxLength={140} spellcheck
                onInput={(e) => setTitle(e.currentTarget.value)}
                onKeyDown={(e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); focusBody(); } }} />
            </h1>
          </div>
          {seed.issue && <p class="quiet">Linked to GitHub issue #{seed.issue}</p>}
        </header>

        <div class="doc-toolbar">
          <div class="doc-toolbar-row">
            <span class="save-note">
              <span class={'save-dot' + (creating ? ' busy' : '')} aria-hidden="true" />
              <span class="save-long">{creating ? 'Creating note…' : 'Starts saving on your first line'}</span>
              <span class="save-short" aria-hidden="true">{creating ? 'Saving…' : 'Ready'}</span>
            </span>
            <span class="spacer" />
            {hasSections(kind) && (
              <button type="button" class="btn text sm sx-mode-btn" onClick={() => pickMode(!plain)}>
                {plain ? 'Canvas' : 'Plain text'}
              </button>
            )}
            <button type="button" class="btn primary doc-done" onClick={onDone} disabled={creating}>Done</button>
          </div>
          {plain && (
            <span class="fmt" role="toolbar" aria-label="Formatting">
              {FORMATS.map(([k, label, key]) => <button key={k} type="button" class="icon-btn" title={key ? `${label} (${keyName(key)})` : label} aria-label={label} aria-keyshortcuts={key ? (MAC ? 'Meta+' : 'Control+') + key : undefined} onMouseDown={(e) => e.preventDefault()} onClick={() => { if (pane !== 'write') setPane('write'); requestAnimationFrame(() => ta.current && format(ta.current, k)); }}>{ICON[k]}</button>)}
            </span>
          )}
        </div>

        {saveErr && (
          <div class="doc-refused-bar" role="alert">
            <p class="act-error">Couldn't save this note yet: {saveErr}</p>
            <button type="button" class="btn sm" onClick={() => promote()}>Try again</button>
          </div>
        )}

        {!plain ? (
          <div key={'new-cv-' + kind} class="sx-wrap">
            <NoteCanvas d={fakeDoc} body={body} room={null} here={[]} up={null} photoRef={null} placeRef={place}
              onRequestPhoto={() => { if (newPhotoIn.current) newPhotoIn.current.click(); }} />
          </div>
        ) : (
          <div key={'new-plain-' + kind} class={'split show-' + pane}>
            <div class="split-tabs"><Options name="pane" label="Show" value={pane} onChange={setPane} options={[['write', 'Write'], ['preview', 'Preview']]} /></div>
            <div class="pane-write">
              <p class="pane-label" aria-hidden="true">Write</p>
              <div class="editor-wrap">
                <div class="md-under" ref={under} aria-hidden="true" />
                <textarea ref={ta} class="editor" onFocus={kbdFocus} onBlur={kbdBlur} spellcheck aria-label="Doc text, in markdown" onKeyDown={onEditorKey} placeholder={'Write in markdown.\n\n## A heading\n- A list item\n- [ ] A checklist item'} />
              </div>
            </div>
            <div class="pane-preview">
              <p class="pane-label" aria-hidden="true">Preview</p>
              <div class="prose" ref={preview} aria-label="Preview" dangerouslySetInnerHTML={{ __html: html || '<p class="placeholder">Nothing to preview yet.</p>' }} />
            </div>
          </div>
        )}
      </article>
      <input ref={newPhotoIn} type="file" accept="image/*" multiple hidden onChange={(e) => {
        const list = [...e.currentTarget.files];
        e.currentTarget.value = '';
        if (list.length) promote({ pendingFiles: list });
      }} />
    </main>
  );
}

// ---------- Notes list & Discord draft helpers
export const unchecked = (d) => !!(d && d.source && d.source.kind === 'discord' && !d.source.checked && !d.archived);
export const draftsToCheck = (app) => Object.values(app.ix.docs)
  .filter((d) => unchecked(d) && (!d.teams.length || d.teams.some((t) => app.myTeams.includes(t))))
  .sort((a, b) => (a.created || '').localeCompare(b.created || ''));
const TO_CHECK = 'Drafts from Discord to check';

const pubState = (d) => (d.publish && d.publish.state === 'published' ? ['done', 'In the repo'] : d.publish && d.publish.state === 'ready' ? ['claimed', 'Ready to publish'] : null);
function DocState({ d, noStatus, noCheck }) {
  const s = noStatus ? null : statusOf(d), pub = pubState(d), chk = !noCheck && unchecked(d);
  if (!s && !d.archived && !pub && !chk) return null;
  return <span class="doc-state">{chk && <Lockup state="open">Not checked yet</Lockup>}{s && <Lockup state={s[2]}>{s[1]}</Lockup>}{d.archived && <Lockup state="archived">Archived</Lockup>}{pub && <span class="pub">{pub[1]}</span>}</span>;
}

const dayNum = (ymd) => { const [y, m, d] = ymd.split('-').map(Number); return Date.UTC(y, m - 1, d) / 864e5; };
function groupOf(app, iso) {
  const t = Date.parse(iso); if (!t) return 'Older';
  const diff = dayNum(app.project.today) - dayNum(todayIn(app.project.timeZone, new Date(t)));
  return diff <= 0 ? 'Today' : diff === 1 ? 'Yesterday' : diff < 7 ? 'Last 7 days' : 'Older';
}

const editedLine = (d) => (d.updatedBy || d.author ? `${(d.updatedBy || d.author).name}, ${ago(d.updated)}` : `Edited ${ago(d.updated)}`);

function DocRow({ d, noKind, noStatus, noCheck }) {
  const app = useApp();
  const editors = liveWith(app, 'editing', 'doc:' + d.id).filter((p) => p.name !== app.myName);
  const blank = !d.excerpt || UNTOUCHED.has(d.excerpt);
  return (
    <li><a class={'row doc-row' + (d.archived ? ' archived' : '')} href={href('doc/' + d.id)} onClick={(e) => goSmooth(e, 'doc/' + d.id, 'doc-title-' + d.id)}>
      <span class="row-main">
        <b>{d.title}</b>
        {!blank && <span class="excerpt">{d.excerpt}</span>}
        <span class="doc-meta">
          {noKind ? (d.date ? <span>{dateLabel(d.date)}</span> : null)
            : <span class="doc-kind">{app.project.kinds[d.kind]}{d.date ? `, ${dateLabel(d.date)}` : ''}</span>}
          <TeamTags ids={d.teams} none={d.source ? 'No team yet' : undefined} />
          <span>{editedLine(d)}</span>
          {d.comments ? <span>{plural(d.comments, 'comment')}</span> : null}
        </span>
      </span>
      <span class="row-side">
        {editors.length > 0 && <span class="row-live"><Faces list={editors} size={20} /><span>{saying(editors, 'editing')}</span></span>}
        <DocState d={d} noStatus={noStatus} noCheck={noCheck} />
      </span>
    </a></li>
  );
}

export function DocList({ docs, group, noKind = false, noStatus = false }) {
  const app = useApp();
  const name = typeof group === 'function' ? group : (d) => groupOf(app, d.updated);
  const row = (d) => <DocRow key={d.id} d={d} noKind={noKind} noStatus={noStatus} noCheck={!!group && name(d) === TO_CHECK} />;
  if (!group) return <ul class="rows docs">{docs.map(row)}</ul>;
  const groups = [];
  for (const d of docs) { const g = name(d), at = groups.find((x) => x[0] === g); if (at) at[1].push(d); else groups.push([g, [d]]); }
  return (
    <div class="doc-groups">
      {groups.map(([g, list], i) => {
        const isCheck = g === TO_CHECK;
        return (
          <section key={g} aria-labelledby={'doc-group-' + i}>
            <h2 class={'doc-group' + (isCheck ? ' is-check' : '')} id={'doc-group-' + i}>{g}</h2>
            <ul class={'rows docs' + (isCheck ? ' is-check' : '')}>{list.map(row)}</ul>
          </section>
        );
      })}
    </div>
  );
}

const START_LABEL = { all: 'Write a progress note', progress: 'Write a progress note', meeting: 'Write meeting notes', decision: 'Start a decision', test: 'Start a test record', doc: 'Start a doc' };

function WaitingIssues({ decisions, onStart }) {
  const app = useApp();
  const linked = new Set(decisions.map((d) => d.issue).filter(Boolean));
  const gh = app.github.data ? app.github.data.issues.filter((i) => !i.pr && i.state === 'open' && i.labels.includes('decision') && !linked.has(i.number)) : [];
  if (!gh.length) return null;
  return (
    <section class="gh-waiting" aria-labelledby="gh-h">
      <h2 class="doc-group" id="gh-h">GitHub issues with no doc yet</h2>
      <ul class="rows gh-decisions">{gh.map((i) => {
        const title = cap(i.title.replace(/^Decide:\s*/i, '')), teams = i.labels.filter((l) => l.startsWith('team: ')).map((l) => l.slice(6));
        return (
          <li key={i.number} class="row static">
            <span class="row-main"><b>{title}</b><span class="doc-meta"><a href={i.url} target="_blank" rel="noopener noreferrer">Issue #{i.number}</a><TeamTags ids={teams} /></span></span>
            <span class="row-side"><button type="button" class="btn sm" onClick={() => onStart({ kind: 'decision', title, issue: i.number, teams })} aria-label={`Start the doc for ${title}`}>Start the doc</button></span>
          </li>
        );
      })}</ul>
    </section>
  );
}

export function DocsPage({ kind: kind0 = 'all' }) {
  const app = useApp();
  const [kind, setKind] = useState(kind0);
  const [teamF, setTeamF] = useState('all');
  const [q, setQ] = useState('');
  const [archived, setArchived] = useState(false);
  const [showF, setShowF] = useState(false);
  const needle = q.trim().toLowerCase();
  const inTeam = (d) => teamF === 'all' || (teamF === 'mine' ? d.teams.some((t) => app.myTeams.includes(t)) : d.teams.includes(teamF));
  const matches = (d) => !needle || [d.title, d.excerpt, d.author && d.author.name, d.updatedBy && d.updatedBy.name].join(' ').toLowerCase().includes(needle);
  const base = Object.values(app.ix.docs).filter((d) => (archived ? d.archived : !d.archived) && inTeam(d) && matches(d));
  const list = base.filter((d) => kind === 'all' || d.kind === kind).sort((a, b) => b.updated.localeCompare(a.updated));
  const filtered = teamF !== 'all' || !!needle;
  const extra = (teamF !== 'all' ? 1 : 0) + (archived ? 1 : 0);
  const waitIds = new Set(archived ? [] : draftsToCheck(app).map((d) => d.id));
  const byStatus = kind === 'decision' ? (d) => (d.status === 'decided' ? 'Decided' : 'Open') : (d) => (waitIds.has(d.id) ? TO_CHECK : groupOf(app, d.updated));
  const shown = kind === 'decision' ? [...list.filter((d) => d.status !== 'decided'), ...list.filter((d) => d.status === 'decided')]
    : [...list.filter((d) => waitIds.has(d.id)), ...list.filter((d) => !waitIds.has(d.id))];
  const reset = () => { setTeamF('all'); setQ(''); };
  const noneTitle = archived ? (filtered ? 'Nothing archived matches.' : 'Nothing is archived.')
    : filtered ? 'No notes match.' : kind === 'all' ? 'No notes yet.' : `No ${PLURAL[kind].toLowerCase()} yet.`;
  const tabs = useRef(null);
  useEffect(() => { const on = tabs.current && tabs.current.querySelector('.options label.on'); if (on) on.parentElement.scrollLeft = Math.max(0, on.offsetLeft - on.parentElement.offsetLeft - 16); }, []);
  return (
    <main class="page docs-page" id="main" tabindex="-1">
      <header class="page-head stage-1"><h1>Notes</h1>
        <div class="head-side"><PageHere /><button type="button" class="btn primary" onClick={() => startNewDoc({ kind: kind === 'all' ? 'progress' : kind })}>{START_LABEL[kind]}</button></div></header>
      <div class="docs-filters stage-1" ref={tabs}>
        <div class="docs-tabs">
          <Options name="kindf" label="Kind" value={kind} onChange={setKind} options={[['all', 'All'], ...KIND_ORDER.map((k) => [k, TAB_LABEL[k]])]} />
        </div>
        <div class="docs-find">
          <input type="search" placeholder="Search notes" value={q} onInput={(e) => setQ(e.currentTarget.value)} aria-label="Search notes by title, text, or name" />
          <button type="button" class={'btn text filter-btn' + (extra ? ' on' : '')} aria-expanded={showF} aria-controls="docs-more" onClick={() => setShowF(!showF)}>Filter{extra ? <span class="tab-count">{extra}</span> : null}</button>
          <div class={'docs-more' + (showF ? ' open' : '')} id="docs-more">
            <select value={teamF} onChange={(e) => setTeamF(e.currentTarget.value)} aria-label="Team">
              <option value="all">All teams</option>
              {app.myTeams.length > 0 && <option value="mine">My teams</option>}
              {app.project.teams.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
            </select>
            <label class="check docs-arch-check"><input type="checkbox" checked={archived} onChange={(e) => setArchived(e.currentTarget.checked)} />Archived</label>
          </div>
          {archived && <button type="button" class="btn sm docs-arch-pill" onClick={() => setArchived(false)}>Archived {ICON.x}</button>}
        </div>
      </div>
      <div class="stage-2">
        {shown.length ? <DocList docs={shown} group={byStatus} noKind={kind !== 'all'} noStatus={kind === 'decision'} />
          : <Empty title={noneTitle}
            action={filtered ? <button type="button" class="btn text" onClick={reset}>Show everything</button> : null} />}
        {kind === 'decision' && !archived && <WaitingIssues decisions={Object.values(app.ix.docs).filter((d) => d.kind === 'decision')} onStart={startNewDoc} />}
        {!archived && <p class="docs-foot"><button type="button" class="btn text sm quiet-link" onClick={() => setArchived(true)}>Show archived</button></p>}
      </div>
    </main>
  );
}

export function DecisionsPage() { return <DocsPage kind="decision" />; }

function DetailsDialog({ d, open, onClose }) {
  const app = useApp();
  const [title, setTitle] = useState(d.title), [teams, setTeams] = useState(d.teams), [date, setDate] = useState(d.date), [issue, setIssue] = useState(d.issue || '');
  const [run, st] = useAct();
  useEffect(() => { if (open) { setTitle(d.title); setTeams(d.teams); setDate(d.date); setIssue(d.issue || ''); } }, [open]);
  const save = (e) => { e.preventDefault(); run(async () => { await app.api.op({ op: 'doc_update', id: d.id, title, teams, date, issue: issue ? Number(issue) : null }); onClose(); }); };
  const archive = () => run(async () => { await app.api.op({ op: 'doc_update', id: d.id, archived: !d.archived }); onClose(); });
  return (
    <Dialog open={open} onClose={onClose} title="Doc details">
      <form class="form" onSubmit={save}>
        <label class="field"><span>Title</span><input value={title} onInput={(e) => setTitle(e.currentTarget.value)} maxLength={140} required /></label>
        <fieldset class="field"><legend>Teams</legend><TeamChips value={teams} onChange={setTeams} name="doc-teams" /></fieldset>
        <div class="field-row">
          <label class="field"><span>Date</span><input type="date" value={date} onInput={(e) => setDate(e.currentTarget.value)} required /></label>
          <label class="field"><span>GitHub issue number</span><input type="number" min="1" value={issue} onInput={(e) => setIssue(e.currentTarget.value)} placeholder="None" /></label>
        </div>
        <div class="form-actions spread">
          <button type="button" class="btn text" onClick={archive}>{d.archived ? 'Restore from the archive' : 'Archive'}</button>
          <span><button type="button" class="btn text" onClick={onClose}>Cancel</button><button type="submit" class="btn primary" disabled={st.s === 'busy'}>Save</button></span>
        </div>
        <ActNote st={st} />
      </form>
    </Dialog>
  );
}

function Publish({ d }) {
  const app = useApp();
  const [run, st] = useAct();
  if (d.kind !== 'decision' && d.kind !== 'test') return null;
  const ready = (d.kind === 'decision' && d.status === 'decided') || (d.kind === 'test' && (d.status === 'pass' || d.status === 'fail'));
  const p = d.publish, folder = d.kind === 'decision' ? 'docs/decisions/' : 'docs/testing/';
  const act = (body, done) => run(() => app.api.op({ op: 'publish', id: d.id, ...body }), done);
  let body;
  if (p && p.state === 'published') body = <>
    <p><Lockup state="done">In the repo</Lockup></p>
    <p>As <a href={`https://github.com/${app.project.repo}/blob/main/${p.path}`} target="_blank" rel="noopener noreferrer">{p.path}</a>, commit <a href={`https://github.com/${app.project.repo}/commit/${p.commit}`} target="_blank" rel="noopener noreferrer">{p.commit.slice(0, 7)}</a>. {p.by}{p.via === 'agent' ? "'s agent" : ''} published it {ago(p.at)}.</p>
    {ready && <p><button type="button" class="btn sm" onClick={() => act({}, 'Queued')}>Publish the edits too</button></p>}
  </>;
  else if (p && p.state === 'ready') body = <>
    <p><Lockup state="claimed">Ready to publish</Lockup></p>
    <p class="aside-note">The next time someone runs <code>node scripts/publish.mjs</code> in the repo, or asks Claude to publish the portal's queue, it goes into <code>{folder}</code>. Anything with a member's name in it is skipped.</p>
    <p><button type="button" class="btn text sm" onClick={() => act({ cancel: true })}>Take it off the queue</button></p>
  </>;
  else body = <>
    <ol class="pub-steps">
      <li class={ready ? 'done' : ''}><Lockup state={ready ? 'done' : 'open'}>{d.kind === 'decision' ? 'Mark it Decided' : 'Mark it Pass or Fail'}</Lockup></li>
      <li><Lockup state="open">Take out member names</Lockup></li>
      <li><Lockup state="open">Mark it ready to publish</Lockup></li>
    </ol>
    <p class="aside-note">The repo is public. A ready {d.kind === 'decision' ? 'decision' : 'test record'} goes into <code>{folder}</code> the next time someone publishes the queue.</p>
    {ready && <p><button type="button" class="btn sm" onClick={() => act({}, 'Queued')}>Mark ready to publish</button></p>}
  </>;
  return <section class="aside-block" aria-labelledby="pub-h"><h3 id="pub-h">Publish to the repo</h3>{body}<ActNote st={st} /></section>;
}

function StatusPick({ d }) {
  const app = useApp();
  const [run, st] = useAct();
  const opts = STATUS[d.kind];
  if (!opts) return null;
  return (
    <div class="status-pick">
      <span class="status-label" id="status-h">{d.kind === 'decision' ? 'Decision' : 'Result'}</span>
      <div class="pick" role="radiogroup" aria-labelledby="status-h">
        {opts.map(([k, label, glyph]) => (
          <label key={k} class={d.status === k ? 'on' : ''}>
            <input type="radio" name="doc-status" checked={d.status === k} onChange={() => run(() => app.api.op({ op: 'doc_update', id: d.id, status: k }))} />
            <Lockup state={glyph}>{label}</Lockup>
          </label>
        ))}
      </div>
      <ActNote st={st} />
    </div>
  );
}

function CheckStrip({ d }) {
  const app = useApp();
  const [run, st] = useAct();
  if (!unchecked(d) && st.s !== 'done') return null;
  if (!unchecked(d)) return <div class="doc-strip check-strip"><ActNote st={st} /></div>;
  return (
    <div class="doc-strip check-strip">
      <p>{d.teams.length
        ? 'Draft from #updates. Check it against the Discord messages linked under From Discord, fix anything wrong, then mark it checked.'
        : "Draft from #updates that Claude couldn't match to a team. Move each item into its team's note or pick a team in Details, then mark it checked."}</p>
      <button type="button" class="btn sm" onClick={() => run(() => app.api.op({ op: 'doc_check', id: d.id }), 'Checked')} disabled={st.s === 'busy'} aria-busy={st.s === 'busy'}><BusyLabel busy={st.s === 'busy'} idle="Mark checked" doing="Saving…" /></button>
      <ActNote st={st} />
    </div>
  );
}

function DocDetails({ d, onEdit }) {
  const app = useApp();
  return (
    <div class="doc-details entered-down" id="doc-details">
      <section class="aside-block" aria-label="Details">
        <dl class="facts">
          <div><dt>Date</dt><dd>{dateLabel(d.date) || <span class="placeholder">None</span>}</dd></div>
          <div><dt>Started by</dt><dd><Who a={d.author} short /></dd></div>
          <div><dt>GitHub issue</dt><dd>{d.issue ? <a href={`https://github.com/${app.project.repo}/issues/${d.issue}`} target="_blank" rel="noopener noreferrer">#{d.issue}</a> : <span class="placeholder">None</span>}</dd></div>
          <div><dt>Words</dt><dd class="num">{d.words || 0}</dd></div>
        </dl>
        {d.decided && d.status === 'decided' && <p class="aside-note">{d.decided.name} marked it decided {ago(d.decided.at)}.</p>}
        {d.source && d.source.kind === 'discord' && <p class="aside-note">{d.source.checked
          ? <>Checked by {d.source.checked.name}, <time dateTime={d.source.checked.at} title={new Date(d.source.checked.at).toLocaleString()}>{ago(d.source.checked.at)}</time>.</>
          : 'Written from messages in #updates on Discord. Nobody has checked it yet.'}</p>}
        {d.archived && <p class="aside-note">Archived docs only show in Notes when Archived is checked.</p>}
        <p><button type="button" class="btn sm" onClick={onEdit}>Edit the details</button></p>
      </section>
      <Publish d={d} />
    </div>
  );
}

function TitleField({ d, onDone }) {
  const app = useApp();
  const [v, setV] = useState(d.title);
  const focused = useRef(false), dirty = useRef(false);
  const [run, st] = useAct();
  useEffect(() => { if (!focused.current || !dirty.current) setV(d.title); }, [d.title]);
  const save = () => {
    const t = v.replace(/\s+/g, ' ').trim();
    const changed = dirty.current; dirty.current = false;
    if (!changed || !t) { setV(d.title); return; }
    if (t !== d.title) run(() => app.api.op({ op: 'doc_update', id: d.id, title: t }), 'Saved');
  };
  return (
    <div class="title-edit">
      <h1 id="doc-title"><input class="title-input" value={v} aria-label="Title" maxLength={140} spellcheck
        onFocus={() => { focused.current = true; }} onBlur={() => { focused.current = false; save(); }}
        onInput={(e) => { dirty.current = true; setV(e.currentTarget.value); }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); onDone(); }
          if (e.key === 'Escape') { e.preventDefault(); dirty.current = false; setV(d.title); requestAnimationFrame(() => onDone()); }
        }} /></h1>
      <ActNote st={st} />
    </div>
  );
}

let viaTab = false;
if (typeof document !== 'undefined') {
  document.addEventListener('keydown', (e) => { viaTab = e.key === 'Tab'; }, true);
  document.addEventListener('pointerdown', () => { viaTab = false; }, true);
}
const kbdFocus = (e) => { if (viaTab) e.currentTarget.parentNode.dataset.kbd = ''; };
const kbdBlur = (e) => { delete e.currentTarget.parentNode.dataset.kbd; };

export function DocPage({ id, mode }) {
  const app = useApp();
  // Consume any seamless handoff from #/new/<kind> so zero keystrokes are lost and no "doesn't exist" flashes.
  const handoff = useRef(null);
  if (!handoff.current && draftHandoff && draftHandoff.id === id) {
    handoff.current = draftHandoff;
    draftHandoff = null;
  }
  const d = app.ix.docs[id] || (handoff.current && handoff.current.doc) || null;
  const { room, synced } = useRoom(d ? 'p-doc-' + id : null);
  const { room: cRoom, synced: cSynced } = useRoom(d ? 'p-cmt-' + id : null);
  const body = room ? room.doc.getText('body') : null, comments = cRoom ? cRoom.doc.getArray('comments') : null;
  const fileList = cRoom ? cRoom.doc.getArray('files') : null;
  const bv = useYVersion(body); useYVersion(comments); useYVersion(fileList);

  const [editing, setEditing] = useState(mode === 'edit');
  const [pane, setPane] = useState('write');
  const [details, setDetails] = useState(false);
  const [more, setMore] = useState(false);
  const [refused, setRefused] = useState('');
  const [plainPick, setPlainPick] = useState(handoff.current ? handoff.current.plain : null);
  const [metaRun, metaSt] = useAct();
  const photoRef = useRef(null);
  const ta = useRef(null), layer = useRef(null), under = useRef(null), prose = useRef(null);
  const place = useRef(mode === 'edit' || !!(handoff.current && handoff.current.focusWriter));
  const refocus = useRef(-1);
  const here = usePresence(room);
  const typingCmt = useTyping('cmt:' + id);
  const up = useUploads(id);
  const docNow = useRef(id); docNow.current = id;

  // Apply any extra edits typed while #/new was promoting to a live Yjs room.
  const handoffApplied = useRef(false);
  useEffect(() => {
    if (!synced || !body || !handoff.current || handoffApplied.current) return;
    handoffApplied.current = true;
    const h = handoff.current;
    if (h.extraBody && body.toString() !== h.extraBody) {
      const diff = S.change(body.toString(), h.extraBody);
      body.doc.transact(() => {
        if (diff.del) body.delete(diff.at, diff.del);
        if (diff.ins) body.insert(diff.at, diff.ins);
      });
    }
    if (h.pendingFiles && h.pendingFiles.length) {
      up.add(h.pendingFiles, (f, docId) => { if (isImage(f.type)) insertPhoto(f, docId); });
    }
  }, [synced, body]);

  const insertPhoto = (f, doc = id) => {
    if (!plain && photoRef.current) { photoRef.current(f, doc); return; }
    const t = ta.current; if (!t || doc !== docNow.current) return;
    const nl = t.value.indexOf('\n', t.selectionEnd), at = nl < 0 ? t.value.length : nl + 1, before = t.value.slice(0, at), lead = !before || before.endsWith('\n\n') ? '' : before.endsWith('\n') ? '\n' : '\n\n';
    const text = `${lead}![${(f.caption || f.name.replace(/\.[^.]+$/, '')).replace(/[[\]]/g, '')}](attachment:${f.id})\n`;
    if (document.activeElement === t) put(t, at, at, text);
    else { const s0 = t.selectionStart, s1 = t.selectionEnd; t.setRangeText(text, at, at, 'preserve'); t.dispatchEvent(new Event('input', { bubbles: true })); if (s0 >= at) t.setSelectionRange(s0 + text.length, s1 + text.length); }
  };
  const isPic = (file) => /^image\//.test(file.type);
  const dragging = useDrop((list) => up.add(list, editing ? (f, doc) => { if (isImage(f.type)) insertPhoto(f, doc); } : undefined));
  const onPaste = (e) => {
    const cb = e.clipboardData; if (!cb) return;
    if ([...cb.types].some((t) => t === 'text/plain' || t === 'text/html')) return;
    const list = [...cb.files].filter(isPic);
    if (!list.length) return;
    e.preventDefault();
    up.add(list.map((f, i) => (f.name && f.name !== 'image.png' ? f : new File([f], `Pasted picture ${new Date().toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}${i ? ' ' + (i + 1) : ''}.png`, { type: f.type }))), (f, doc) => { if (isImage(f.type)) insertPhoto(f, doc); });
  };
  useEditingMark('doc:' + id, editing && !!d);
  const first = useRef(true);
  useEffect(() => {
    if (first.current) { first.current = false; return; }
    setEditing(mode === 'edit'); setPane('write'); setRefused(''); setMore(false); setPlainPick(null); place.current = mode === 'edit';
  }, [id, mode]);

  const everSynced = useRef(false); if (synced) everSynced.current = true;
  const loaded = synced || everSynced.current;
  const autoPlain = useRef({ id: null, v: null });
  if (autoPlain.current.id !== id) autoPlain.current = { id, v: null };
  if (autoPlain.current.v === null && synced && body && d) autoPlain.current.v = !isTemplated(d.kind, body.toString());
  const saved = d && hasSections(d.kind) ? savedMode(d.kind) : null;
  const plain = !d || !hasSections(d.kind) || (plainPick !== null ? plainPick : saved ? saved === 'plain' : autoPlain.current.v !== false);
  const pickMode = (p) => { setPlainPick(p); saveMode(d.kind, p ? 'plain' : 'canvas'); };

  const view = !loaded ? 'load' : editing ? 'edit' : 'read';
  const loadAt = useRef(view === 'load' ? performance.now() : 0);
  const firstView = useRef(view), swapped = useRef(false);
  if (view !== firstView.current && !swapped.current) {
    if (firstView.current === 'load' && performance.now() - loadAt.current < 50) firstView.current = view;
    else swapped.current = true;
  }
  const swapIn = swapped.current ? ' fade-in' : '';
  useEffect(() => { if (pane === 'write') fitEditor(ta.current); }, [pane, plain]);
  useEffect(() => { if (!ta.current || !body || !editing) return undefined; return bindText(ta.current, body, () => setRefused(`A doc holds up to ${MAX_CHARS.toLocaleString()} characters, so that paste didn't go in. Split the doc in two, or link large data files instead of pasting them.`)); }, [body, editing, loaded, plain]);
  useEffect(() => {
    if (!place.current || !loaded || !editing || !ta.current || !body) return;
    place.current = false;
    const h = handoff.current;
    if (h && h.plainSel) {
      const [a, b] = h.plainSel, len = ta.current.value.length;
      ta.current.focus({ preventScroll: true });
      ta.current.setSelectionRange(Math.min(a, len), Math.min(b, len));
      h.plainSel = null;
      return;
    }
    const at = firstBlank(ta.current.value);
    ta.current.focus({ preventScroll: true }); ta.current.setSelectionRange(at, at);
  }, [loaded, editing, body, plain]);
  useEffect(() => { if (!room) return undefined; return room.provider.on((w) => { if (w === 'refused') setRefused(room.provider.refused); }); }, [room]);
  useEffect(() => {
    if (!ta.current || !layer.current || !body || !editing || !room) return undefined;
    const stopShare = shareCaret(ta.current, body, room.provider.awareness);
    const stopDraw = drawCarets(ta.current, layer.current, body, room.provider, app.me.name);
    return () => { stopShare(); stopDraw(); };
  }, [body, editing, loaded, room, plain]);
  useEffect(() => {
    if (!ta.current || !under.current || !body || !editing) return undefined;
    const m = drawMarks(ta.current, under.current);
    const onText = () => queueMicrotask(m.redraw);
    body.observe(onText);
    return () => { body.unobserve(onText); m.stop(); };
  }, [body, editing, loaded, pane, plain]);
  useEffect(() => { if (room) setAware(room.provider.awareness, { editing }); }, [room, editing]);
  useEffect(() => {
    if (!room) return undefined;
    const f = (e) => { if (e.persisted) setAware(room.provider.awareness, { editing }); };
    window.addEventListener('pageshow', f); return () => window.removeEventListener('pageshow', f);
  }, [room, editing]);
  useEffect(() => () => { if (room) room.provider.awareness.setLocalState(null); }, [room]);
  useEffect(() => { if (synced && body && !body.toString().trim() && !editing) setEditing(true); }, [synced]);

  const html = useMemo(() => (body ? mdBlock(body.toString(), mentionables(app), app.myName) : ''), [bv, body]);
  const readHtml = useMemo(() => splitEmpty(html), [html]);
  const preview = useRef(null);
  useEffect(() => { fillImages(prose.current, app, id); fillImages(preview.current, app, id); });

  const wasTicked = useRef(null);
  useEffect(() => {
    const el = prose.current; if (!el || !body) { wasTicked.current = null; return; }
    const boxes = [...el.querySelectorAll('input[type=checkbox]')];
    const was = wasTicked.current, now = boxes.map((b) => b.checked);
    if (was && was.length === now.length) now.forEach((c, i) => { if (c && !was[i]) boxes[i].classList.add('ticked'); });
    wasTicked.current = now;
    const live = boxes.length > 0 && taskSpots(body.toString()).length === boxes.length;
    boxes.forEach((b) => {
      b.disabled = !live;
      const li = b.closest('li'); if (li) b.setAttribute('aria-label', li.textContent.trim().slice(0, 120) || 'Checklist item');
    });
    if (refocus.current >= 0 && boxes[refocus.current]) boxes[refocus.current].focus();
    refocus.current = -1;
  }, [html, editing, loaded]);
  const tick = (e) => {
    const box = e.target;
    if (!body || !(box instanceof HTMLInputElement) || box.type !== 'checkbox' || box.disabled) return;
    const boxes = [...e.currentTarget.querySelectorAll('input[type=checkbox]')], n = boxes.indexOf(box);
    const src = body.toString(), spots = taskSpots(src);
    if (n < 0 || spots.length !== boxes.length) { e.preventDefault(); return; }
    const at = spots[n];
    if (document.activeElement === box) refocus.current = n;
    body.doc.transact(() => { body.delete(at, 1); body.insert(at, src[at] === ' ' ? 'x' : ' '); });
  };

  const list = comments ? comments.toArray().filter((c) => c && c.author && typeof c.text === 'string') : [];
  const arrived = useArrived(list.map((c) => c.id), cSynced);
  const cmtWait = !cSynced && !list.length, cmtSkelAt = useRef(0), cmtFade = useRef(false), cmtDone = useRef(false);
  if (cmtWait && !cmtSkelAt.current) cmtSkelAt.current = performance.now();
  if (!cmtWait && cmtSkelAt.current && !cmtDone.current) { cmtDone.current = true; cmtFade.current = performance.now() - cmtSkelAt.current >= 50; }
  const commenting = liveWith(app, 'typing', 'cmt:' + id);
  if (!d) return <main class="page" id="main" tabindex="-1"><Empty title="This doc doesn't exist.">The link may point at a doc in another project. <a href={href('notes')}>See all notes</a></Empty></main>;

  const editors = here.filter((p) => p.editing);
  const offline = room && room.provider.status !== 'live';
  const back = d.kind === 'decision' ? 'decisions' : 'notes';
  const done = () => {
    setEditing(false); setRefused('');
    requestAnimationFrame(() => { const b = document.querySelector('.sheet-acts .btn'); if (b) b.focus({ preventScroll: true }); });
    if (mode === 'edit') location.replace(href('doc/' + id));
  };
  const startEdit = () => {
    place.current = true;
    setEditing(true); setRefused('');
    requestAnimationFrame(() => { if (ta.current) ta.current.focus({ preventScroll: true }); });
  };
  const focusBody = () => {
    if (ta.current) ta.current.focus();
    else { const el = document.querySelector('.cv-write-input'); if (el) el.focus(); }
  };
  const updateInlineMeta = (patch) => metaRun(() => app.api.op({ op: 'doc_update', id: d.id, ...patch }), 'Saved');
  const who = editors.length ? <Presence list={editors} verb="editing" /> : <Presence list={here} verb="reading" />;
  const keyName = (k) => (MAC ? '⌘' : 'Ctrl+') + k;
  const pub = pubState(d);
  const canPublish = !pub && ((d.kind === 'decision' && d.status === 'decided') || (d.kind === 'test' && (d.status === 'pass' || d.status === 'fail')));
  const openPublish = () => { setMore(true); requestAnimationFrame(() => { const h = document.getElementById('pub-h'); if (h) h.scrollIntoView({ block: 'nearest' }); }); };

  return (
    <main class={'page doc-page' + (editing ? ' editing' : '')} id="main" tabindex="-1">
      <nav class="crumbs stage-1" aria-label="Breadcrumb"><a href={href(back)}>Notes</a>{d.teams.length === 1 && <> / <a href={href('team/' + d.teams[0] + '/notes')}>{team(app, d.teams[0]).name}</a></>}</nav>
      <article class="sheet stage-2" aria-labelledby="doc-title">
        <header class="sheet-head">
          {editing ? (
            <div class="canvas-meta-ribbon">
              <span class="sheet-kind static-kind">{app.project.kinds[d.kind]}</span>
              <TeamsPill value={d.teams || []} busy={metaSt.s === 'busy'} onChange={(teams) => updateInlineMeta({ teams })} />
              <DatePill value={d.date} busy={metaSt.s === 'busy'} onChange={(date) => updateInlineMeta({ date })} />
              <ActNote st={metaSt} />
            </div>
          ) : (
            <div class="sheet-top">
              <p class="sheet-kind">{app.project.kinds[d.kind]}{d.date ? `, ${dateLabel(d.date)}` : ''}</p>
              <div class="sheet-acts">{who}<button type="button" class="btn" onClick={startEdit}>Edit</button></div>
            </div>
          )}
          {editing ? <TitleField d={d} onDone={focusBody} /> : <h1 id="doc-title" style={{ viewTransitionName: 'doc-title-' + d.id }}>{d.title}</h1>}
          <div class="sheet-meta">
            {!editing && <TeamTags ids={d.teams} link none={d.source ? 'No team yet' : undefined} />}
            <span>{editedLine(d)}</span>
            {d.archived && <Lockup state="archived">Archived</Lockup>}
            <button type="button" class="btn text sm more-btn" aria-expanded={more} aria-controls="doc-details" onClick={() => setMore(!more)}>
              Details{ICON.down}
            </button>
          </div>
          {more && <DocDetails d={d} onEdit={() => setDetails(true)} />}
          {d.source && d.source.kind === 'discord' && <CheckStrip key={d.id} d={d} />}
          {STATUS[d.kind] && <div class="doc-strip">
            <StatusPick d={d} />
            {pub ? <Lockup state={pub[0]}>{pub[1]}</Lockup> : canPublish && <button type="button" class="btn text sm" onClick={openPublish}>Publish to the repo</button>}
          </div>}
        </header>

        {editing && <div class="doc-toolbar">
          <div class="doc-toolbar-row">
            {who}
            {offline ? <span class="sync-note" role="status">Offline. Edits stay in this tab.</span>
              : <span class="save-note"><span class="save-dot" aria-hidden="true" /><span class="save-long">Saves as you type</span><span class="save-short" aria-hidden="true">Saved</span></span>}
            <span class="spacer" />
            {hasSections(d.kind) && <button type="button" class="btn text sm sx-mode-btn" onClick={() => pickMode(!plain)}>{plain ? 'Canvas' : 'Plain text'}</button>}
            <button type="button" class="btn primary doc-done" onClick={done}>Done</button>
          </div>
          {plain && <span class="fmt" role="toolbar" aria-label="Formatting">
            {FORMATS.map(([k, label, key]) => <button key={k} type="button" class="icon-btn" title={key ? `${label} (${keyName(key)})` : label} aria-label={label} aria-keyshortcuts={key ? (MAC ? 'Meta+' : 'Control+') + key : undefined} onMouseDown={(e) => e.preventDefault()} onClick={() => { if (pane !== 'write') setPane('write'); requestAnimationFrame(() => ta.current && format(ta.current, k)); }}>{ICON[k]}</button>)}
          </span>}
        </div>}

        {refused && <p class="act-error doc-refused" role="alert">{refused}</p>}
        {!loaded ? <div key="load" class="doc-loading" aria-busy="true"><p class="sr-only">Loading the doc</p><Skel w="90%" h={14} /><Skel w="78%" h={14} /><Skel w="64%" h={14} /></div>
          : editing && !plain ? <div key="sections" class={'sx-wrap' + swapIn}>
              <NoteCanvas d={d} body={body} room={room} here={here} up={up} photoRef={photoRef} placeRef={place}
                initialWriterText={handoff.current ? handoff.current.writerText : ''}
                initialWriterSel={handoff.current ? handoff.current.writerSel : null} />
            </div>
          : editing ? (
            <div key="edit" class={'split show-' + pane + swapIn}>
              <div class="split-tabs"><Options name="pane" label="Show" value={pane} onChange={setPane} options={[['write', 'Write'], ['preview', 'Preview']]} /></div>
              <div class="pane-write">
                <p class="pane-label" aria-hidden="true">Write</p>
                <div class="editor-wrap">
                  <div class="md-under" ref={under} aria-hidden="true" />
                  <textarea ref={ta} class="editor" onFocus={kbdFocus} onBlur={kbdBlur} spellcheck aria-label="Doc text, in markdown" onKeyDown={onEditorKey} onPaste={onPaste} placeholder={'Write in markdown.\n\n## A heading\n- A list item\n- [ ] A checklist item'} />
                  <div class="caret-layer" ref={layer} aria-hidden="true" />
                </div>
              </div>
              <div class="pane-preview">
                <p class="pane-label" aria-hidden="true">Preview</p>
                <div class="prose" ref={preview} aria-label="Preview" dangerouslySetInnerHTML={{ __html: html || '<p class="placeholder">Nothing to preview yet.</p>' }} />
              </div>
            </div>
          ) : readHtml.html ? <div key="read" class={'doc-read' + swapIn}>
              <div class="prose doc-prose" ref={prose} onClick={tick} dangerouslySetInnerHTML={{ __html: readHtml.html }} />
              {readHtml.empty.length > 0 && <p class="not-yet">Not filled in yet: {readHtml.empty.join(', ')}. <button type="button" class="link-btn" onClick={startEdit}>Fill them in</button></p>}
            </div>
            : <div key="read" class={'doc-read' + swapIn}><p class="empty-title">Nothing written yet.</p>
              {readHtml.empty && readHtml.empty.length > 0 && <p class="not-yet">To fill in: {readHtml.empty.join(', ')}. <button type="button" class="link-btn" onClick={startEdit}>Start writing</button></p>}</div>}
        {loaded && <Attachments d={d} files={fileList ? fileList.toArray().filter((f) => f && f.id) : []} up={up} ready={cSynced} onInsert={editing ? insertPhoto : undefined} />}
      </article>
      {dragging && <div class="drop-target" aria-hidden="true"><p><b>Drop to add to {d.title}</b><span>{editing ? 'Photos also go into the text where your cursor is.' : 'Photos and files show under the note.'}</span></p></div>}
      <section class="discussion stage-3" aria-labelledby="disc-h">
        <h2 id="disc-h">{list.length ? plural(list.length, 'comment') : 'Comments'}</h2>
        {!cSynced && !list.length ? <SkelRows n={2} label="Loading comments" /> : list.length > 0 && (
          <ol class={'thread' + (cmtFade.current ? ' fade-in' : '')}>{list.map((c) => (
            <li key={c.id} class={'post' + (arrived.has(c.id) ? ' entered' + (c.author.key !== app.me.key ? arrivedClass(c.author) : '') : '')}><Avatar name={c.author.name} via={c.author.via} size={28} /><div><p class="post-head"><Who a={c.author} short /><time dateTime={c.at}>{ago(c.at)}</time></p>
              <div class="msg-text" dangerouslySetInnerHTML={{ __html: mdBlock(c.text, mentionables(app), app.myName) }} /></div></li>
          ))}</ol>
        )}
        <TypingLine list={commenting} />
        <Composer placeholder="Add a comment" label="Comment" submitLabel="Comment" onTyping={typingCmt} onSend={(text) => app.api.op({ op: 'doc_comment', id, text })} />
      </section>
      <DetailsDialog d={d} open={details} onClose={() => setDetails(false)} />
    </main>
  );
}
