// Notes and docs: progress notes, meeting notes, docs, decisions, and test records. A doc's body is
// markdown everyone can type into at once (a live Y.Text); its fields and comments go through the API.
// Decided decisions and finished test records can be marked ready, then published to the repo.
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { useApp, useRoom, useYVersion, usePresence, useTyping, useArrived, useEditingMark, liveWith, setAware, href, go } from './state.jsx';
import { Avatar, Who, TeamTags, TeamGlyph, Dialog, Empty, Composer, Presence, PageHere, TypingLine, Lockup, Options, SkelRows, Skel, Faces, saying, useAct, ActNote, ICON, team, arrivedClass, BusyLabel } from './ui.jsx';
import { shareCaret, drawCarets, drawMarks } from './carets.js';
import { mentionables } from './chat.jsx';
import { Attachments, useUploads, useDrop, fillImages, isImage } from './files.jsx';
import { ago, dateLabel, mdBlock, plural, todayIn } from './util.js';
import { SectionEditor, hasSections, isTemplated, savedMode, saveMode } from './sections.jsx';

// ---------- A textarea bound to a shared Y.Text: typing becomes the smallest edit, and others'
// edits update the box without moving this person's cursor. A doc stops at MAX_CHARS (the relay also
// refuses anything past its size cap), so a huge paste is turned back here with a message.
const MAX_CHARS = 150000;
// Grow the box to its text. Collapsing it to measure would shorten the page and scroll it, so the
// scroll position is put back; a hidden box (Preview showing on a phone) is left alone.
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
  // Move a position in the old text through other people's edits. A remote insert exactly at the
  // position moves it only when after is true.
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
    if (composing) return;     // a word being composed (phone keyboard, IME) goes in when it is finished
    const prev = ytext.toString(), next = ta.value;
    if (prev === next) return;
    if (next.length > MAX_CHARS && next.length > prev.length) { const at = ta.selectionStart - (next.length - prev.length); ta.value = prev; ta.setSelectionRange(at, at); onLimit(); return; }
    let a = 0; while (a < prev.length && a < next.length && prev[a] === next[a]) a++;
    let b = 0; while (b < prev.length - a && b < next.length - a && prev[prev.length - 1 - b] === next[next.length - 1 - b]) b++;
    ytext.doc.transact(() => { if (prev.length - a - b) ytext.delete(a, prev.length - a - b); if (next.length - a - b) ytext.insert(a, next.slice(a, next.length - b)); }, ORIGIN);
    fit();
  };
  // Someone else's edit: move this person's cursor by what changed before it.
  const observer = (event, tr) => {
    if (tr.origin === ORIGIN) return;
    // Rewriting the box mid-word breaks a phone keyboard or an IME: hold the edit until the word is done.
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
    // Others edited while the word was composed: apply this person's change (base -> the box now) at
    // the place it moved to in the shared text, then show the shared text.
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

// ---------- Editing helpers. Every change goes through put(), which types into the box the way a
// keyboard would (so undo works where the browser allows it) and lets bindText carry it into the
// shared text.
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

// Bold, italic, and code wrap the selection (or unwrap it when it is already wrapped). Heading, list,
// and checklist go on the start of every selected line, replacing a list or heading mark already
// there; pressing the same one again takes it off.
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

// Keys in the editor: Ctrl or Cmd with B, I, or K formats; Enter in a list starts the next item (the
// next number, or another empty checkbox), and Enter on an empty item ends the list.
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

// Where to put the cursor in a doc that was just made from a template: the first empty list item, a
// bold label with nothing after it ("**Firmware:** "), or the empty line under the first heading.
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

// Where each checkbox in the rendered doc is in the markdown: the index of the space or x between
// its brackets. Lines inside fenced code are skipped, and a box needs text after it, the same rule
// marked uses, so the nth box on the page is the nth place here.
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

// Template parts nobody filled in yet are left out when reading, and their names come back in `empty`
// so the page can list them on one line: a top-level list item that is only a bold label
// ("- **Firmware version:**") and a heading with nothing under it. The markdown is left alone. Nothing
// taken out holds a checkbox, so the boxes on the page still line up with taskSpots.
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
    // An empty checkbox item ("- [ ] ", left at the end of a section for the next update) comes out of
    // marked as the bare text "[ ]"; an empty "- " is already hidden by .prose li:empty.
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

// ---------- Kinds: an icon each (same construction as ui.jsx ICON), and what each template starts with.
const I = (d) => <svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d={d} /></svg>;
const KIND_ICON = {
  progress: I('M3.5 15.5l4.25-4.75 3 2.75 5.75-6.75M12.25 6.75h4.25V11'),
  meeting: ICON.people,
  decision: ICON.decision,
  test: I('M7.75 3h4.5M8.75 3v4.75L4.4 15.1a1.1 1.1 0 0 0 .95 1.65h9.3a1.1 1.1 0 0 0 .95-1.65l-4.35-7.35V3M6.25 12.25h7.5'),
  doc: I('M5.5 3h6.25L15 6.25V16.5a.5.5 0 0 1-.5.5h-9a.5.5 0 0 1-.5-.5V3.5a.5.5 0 0 1 .5-.5zM11.5 3v3.5H15'),
};
const KIND_ORDER = ['progress', 'meeting', 'decision', 'test', 'doc'];
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const STATUS = {
  decision: [['open', 'Open', 'open'], ['decided', 'Decided', 'done']],
  test: [['pending', 'Not run yet', 'pending'], ['pass', 'Pass', 'done'], ['fail', 'Fail', 'fail']],
};
const statusOf = (d) => (STATUS[d.kind] || []).find(([k]) => k === d.status);
const PLURAL = { progress: 'Progress notes', meeting: 'Meeting notes', decision: 'Decisions', test: 'Test records', doc: 'Docs' };
const START = {
  progress: 'Starts with What we did, Results (readings, measurements, links to logged data), Problems and blockers, and Next. Write one after each work session.',
  meeting: "Starts with each team's update, then Blocked, Decisions, and Action items.",
  decision: "Starts with the question, a table of options, and what you picked and why. Once it's marked Decided, it can go into the repo's docs/decisions.",
  test: "Starts with the requirement it checks (like R-3), the firmware commit (git log -1 --format=%h prints it), and the part revisions (like M-001 revB), then the setup, steps, what counts as a pass, and the result. Once it has a result, it can go into the repo's docs/testing.",
  doc: 'Starts empty. Use it for things like a pin map or a parts list.',
};
// Bodies the portal sends with doc_create. The progress note and the test record differ from the
// relay's TEMPLATES (lib/portaldoc.mjs): they start with empty items instead of lines of advice that
// people had to delete (the advice is in the dialog's hint, START), so the cursor can go straight to
// the first blank and nothing reads like a real value. Other kinds use the relay's template.
const BODY = {
  progress: '## What we did\n\n- \n\n## Results\n\n- \n\n## Problems and blockers\n\n- \n\n## Next\n\n- [ ] \n',
  test: '- **Checks requirement:** \n- **Firmware version:** \n- **Hardware:** \n\n## Setup\n\n## Steps\n\n1. \n\n## Passes if\n\n## Result\n\n## What to change\n',
};
// List excerpts the relay makes from a template nobody has written in yet (the relay's own templates
// and BODY above). A row shows "Nothing written yet" for these instead of the template's labels.
const UNTOUCHED = new Set([
  'Readings, measurements, print outcomes. Link logged data.',
  'Firmware: Electrical: Mechanical: Systems: Who, what, by when',
  'Checks requirement: R Firmware version: commit hash from git log 1 format=%h Hardware: part revisions, like M 001 revB 1.',
  'Checks requirement: Firmware version: Hardware: 1.',
]);
const EXAMPLE = { decision: 'e.g. Servo or stepper motors', test: 'e.g. Light sensor bench test', doc: 'e.g. Pin map' };

// Teams as a row of chips (checkboxes): a note usually belongs to one or two teams.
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

export function NewDocDialog({ open, onClose, kind: kind0 = 'progress', teams: teams0, issue, title: title0 = '' }) {
  const app = useApp();
  const startTeams = () => teams0 || app.myTeams.slice(0, 1);
  const [kind, setKind] = useState(kind0);
  const [teams, setTeams] = useState(startTeams);
  const [title, setTitle] = useState(title0 || '');
  const [date, setDate] = useState(app.project.today);
  const [run, st] = useAct();
  const titleRef = useRef(null);
  useEffect(() => {
    if (!open) return;
    setKind(kind0); setTeams(startTeams()); setTitle(title0 || ''); setDate(app.project.today);
    // The kind, teams, and date start filled in, so the title is the one thing to look at; Enter creates.
    requestAnimationFrame(() => titleRef.current && titleRef.current.focus());
  }, [open]);
  const names = teams.map((t) => team(app, t).name).join(' and ');
  const suggested = kind === 'progress' ? `${names || 'Team'} progress, ${dateLabel(date)}` : kind === 'meeting' ? `Club meeting, ${dateLabel(date)}` : '';
  const create = (e) => {
    e.preventDefault();
    if (!title.trim() && !suggested) { titleRef.current && titleRef.current.focus(); return; }
    run(async () => { const d = await app.api.op({ op: 'doc_create', kind, teams, title: title.trim() || suggested, date, issue: issue || null, ...(BODY[kind] ? { body: BODY[kind] } : {}) }); onClose(); go('doc/' + d.id + '/edit'); });
  };
  return (
    <Dialog open={open} onClose={onClose} title={'New ' + app.project.kinds[kind].toLowerCase()}>
      <form onSubmit={create} class="form new-doc">
        <fieldset class="field"><legend>Kind</legend>
          <div class="kind-pick">
            {KIND_ORDER.map((k) => (
              <label key={k} class={'chip' + (kind === k ? ' on' : '')}>
                <input type="radio" name="new-kind" checked={kind === k} onChange={() => setKind(k)} />{KIND_ICON[k]}<span>{app.project.kinds[k]}</span>
              </label>
            ))}
          </div>
          <p class="hint" id="new-kind-hint">{START[kind]}</p>
        </fieldset>
        <fieldset class="field"><legend>Teams</legend><TeamChips value={teams} onChange={setTeams} name="new-doc-teams" /></fieldset>
        <div class="new-doc-row">
          <label class="field"><span>Title</span>
            <input ref={titleRef} value={title} placeholder={suggested || EXAMPLE[kind]} onInput={(e) => setTitle(e.currentTarget.value)} maxLength={140} aria-describedby={suggested && !title.trim() ? 'new-title-hint' : undefined} />
            {suggested && !title.trim() && <small class="hint" id="new-title-hint">If you leave it empty, the title is “{suggested}”.</small>}
          </label>
          <label class="field"><span>Date</span><input type="date" value={date} onInput={(e) => setDate(e.currentTarget.value)} required /></label>
        </div>
        <div class="form-actions"><button type="button" class="btn text" onClick={onClose}>Cancel</button><button type="submit" class="btn primary" disabled={st.s === 'busy' || (!title.trim() && !suggested)}><BusyLabel busy={st.s === 'busy'} idle="Start writing" doing="Creating…" /></button></div>
        <ActNote st={st} />
      </form>
    </Dialog>
  );
}

// A draft the relay wrote from Discord's #updates channel (source.kind 'discord') that no person has
// marked checked yet. Archived drafts don't count.
export const unchecked = (d) => !!(d && d.source && d.source.kind === 'discord' && !d.source.checked && !d.archived);
// The drafts waiting on this person: the ones for their teams, and the ones with no team, which anyone
// can sort. Oldest first, like the rest of Waiting on you.
export const draftsToCheck = (app) => Object.values(app.ix.docs)
  .filter((d) => unchecked(d) && (!d.teams.length || d.teams.some((t) => app.myTeams.includes(t))))
  .sort((a, b) => (a.created || '').localeCompare(b.created || ''));
const TO_CHECK = 'Drafts from Discord to check';

const pubState = (d) => (d.publish && d.publish.state === 'published' ? ['done', 'In the repo'] : d.publish && d.publish.state === 'ready' ? ['claimed', 'Ready to publish'] : null);
// noStatus: the list is already grouped under Open and Decided, so the row leaves the status out.
// noCheck: the row sits under "Drafts from Discord to check", which already says it.
function DocState({ d, noStatus, noCheck }) {
  const s = noStatus ? null : statusOf(d), pub = pubState(d), chk = !noCheck && unchecked(d);
  if (!s && !d.archived && !pub && !chk) return null;
  return <span class="doc-state">{chk && <Lockup state="open">Not checked yet</Lockup>}{s && <Lockup state={s[2]}>{s[1]}</Lockup>}{d.archived && <Lockup state="archived">Archived</Lockup>}{pub && <span class="pub">{pub[1]}</span>}</span>;
}

// Groups for the docs list, by the day of the last edit in the project's time zone.
const dayNum = (ymd) => { const [y, m, d] = ymd.split('-').map(Number); return Date.UTC(y, m - 1, d) / 864e5; };
function groupOf(app, iso) {
  const t = Date.parse(iso); if (!t) return 'Older';
  const diff = dayNum(app.project.today) - dayNum(todayIn(app.project.timeZone, new Date(t)));
  return diff <= 0 ? 'Today' : diff === 1 ? 'Yesterday' : diff < 7 ? 'Last 7 days' : 'Older';
}

// Who edited the doc last, said the same way on rows and on the doc page.
const editedLine = (d) => (d.updatedBy || d.author ? `${(d.updatedBy || d.author).name} edited ${ago(d.updated)}` : `Edited ${ago(d.updated)}`);

// A row: the title, one line of text, and one line saying what it is, which teams, and who edited it
// last. The right side holds the state (Open, Pass, In the repo) and who is editing right now.
// noKind: the open tab already names the kind, so the meta line shows only the date.
function DocRow({ d, noKind, noStatus, noCheck }) {
  const app = useApp();
  const editors = liveWith(app, 'editing', 'doc:' + d.id).filter((p) => p.name !== app.myName);
  const blank = !d.excerpt || UNTOUCHED.has(d.excerpt);
  return (
    <li><a class={'row doc-row' + (d.archived ? ' archived' : '')} href={href('doc/' + d.id)}>
      <span class="row-main">
        <b>{d.title}</b>
        {!blank && <span class="excerpt">{d.excerpt}</span>}
        {blank && (d.kind === 'progress' || d.kind === 'meeting' || d.kind === 'test') && <span class="excerpt placeholder">Nothing written yet</span>}
        <span class="doc-meta">
          {noKind ? (d.date ? <span>{dateLabel(d.date)}</span> : null)
            : <span class="doc-kind">{KIND_ICON[d.kind] || KIND_ICON.doc}{app.project.kinds[d.kind]}{d.date ? `, ${dateLabel(d.date)}` : ''}</span>}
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

// group: true splits the list under Today, Yesterday, Last 7 days, and Older (the list is newest edit
// first); a function names each doc's group instead, in the order the groups first appear.
// noKind and noStatus pass to each row (see DocRow and DocState); rows in the group named TO_CHECK
// leave out their own "Not checked yet".
export function DocList({ docs, group, noKind = false, noStatus = false }) {
  const app = useApp();
  const name = typeof group === 'function' ? group : (d) => groupOf(app, d.updated);
  const row = (d) => <DocRow key={d.id} d={d} noKind={noKind} noStatus={noStatus} noCheck={!!group && name(d) === TO_CHECK} />;
  if (!group) return <ul class="rows docs">{docs.map(row)}</ul>;
  const groups = [];
  for (const d of docs) { const g = name(d), at = groups.find((x) => x[0] === g); if (at) at[1].push(d); else groups.push([g, [d]]); }
  return (
    <div class="doc-groups">
      {groups.map(([g, list], i) => (
        <section key={g} aria-labelledby={'doc-group-' + i}>
          <h2 class="doc-group" id={'doc-group-' + i}>{g}</h2>
          <ul class="rows docs">{list.map(row)}</ul>
        </section>
      ))}
    </div>
  );
}

// What the page's one primary button starts, by the kind tab that is open.
const START_LABEL = { all: 'Write a progress note', progress: 'Write a progress note', meeting: 'Write meeting notes', decision: 'Start a decision', test: 'Start a test record', doc: 'Start a doc' };

// GitHub issues labeled decision that have no doc here yet, each with a button to start its doc.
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

// Notes: every doc kind under one page, a tab per kind. #/decisions opens it on the Decisions tab,
// where open decisions come first and GitHub issues still waiting for a doc are listed under them.
export function DocsPage({ kind: kind0 = 'all' }) {
  const app = useApp();
  const [kind, setKind] = useState(kind0);
  const [teamF, setTeamF] = useState('all');
  const [q, setQ] = useState('');
  const [archived, setArchived] = useState(false);
  const [showF, setShowF] = useState(false);     // the team and Archived filters, folded on a phone
  const [creating, setCreating] = useState(null);
  const needle = q.trim().toLowerCase();
  const inTeam = (d) => teamF === 'all' || (teamF === 'mine' ? d.teams.some((t) => app.myTeams.includes(t)) : d.teams.includes(teamF));
  const matches = (d) => !needle || [d.title, d.excerpt, d.author && d.author.name, d.updatedBy && d.updatedBy.name].join(' ').toLowerCase().includes(needle);
  const base = Object.values(app.ix.docs).filter((d) => (archived ? d.archived : !d.archived) && inTeam(d) && matches(d));
  const count = (k) => base.filter((d) => d.kind === k).length;
  const list = base.filter((d) => kind === 'all' || d.kind === kind).sort((a, b) => b.updated.localeCompare(a.updated));
  const filtered = teamF !== 'all' || !!needle;     // the kind tab alone is not a filter
  const extra = (teamF !== 'all' ? 1 : 0) + (archived ? 1 : 0);
  const tab = (label, n) => <>{label}{n > 0 && <span class="tab-count">{n}</span>}</>;
  // Discord drafts waiting on this person go first, under their own group, on the tabs that show them.
  const waitIds = new Set(archived ? [] : draftsToCheck(app).map((d) => d.id));
  const byStatus = kind === 'decision' ? (d) => (d.status === 'decided' ? 'Decided' : 'Open') : (d) => (waitIds.has(d.id) ? TO_CHECK : groupOf(app, d.updated));
  const shown = kind === 'decision' ? [...list.filter((d) => d.status !== 'decided'), ...list.filter((d) => d.status === 'decided')]
    : [...list.filter((d) => waitIds.has(d.id)), ...list.filter((d) => !waitIds.has(d.id))];
  const reset = () => { setTeamF('all'); setQ(''); };
  const noneTitle = archived ? (filtered ? 'Nothing archived matches.' : 'Nothing is archived.')
    : filtered ? 'No notes match.' : kind === 'all' ? 'No notes yet.' : `No ${PLURAL[kind].toLowerCase()} yet.`;
  // Opened on a tab past the phone's width (#/decisions): scroll the tab row so the chosen tab shows.
  const tabs = useRef(null);
  useEffect(() => { const on = tabs.current && tabs.current.querySelector('.options label.on'); if (on) on.parentElement.scrollLeft = Math.max(0, on.offsetLeft - on.parentElement.offsetLeft - 16); }, []);
  return (
    <main class="page docs-page" id="main" tabindex="-1">
      <header class="page-head"><h1>Notes</h1>
        <div class="head-side"><PageHere /><button type="button" class="btn primary" onClick={() => setCreating({ kind: kind === 'all' ? 'progress' : kind })}>{ICON.plus}{START_LABEL[kind]}</button></div></header>
      <div class="docs-filters" ref={tabs}>
        <Options name="kindf" label="Kind" value={kind} onChange={setKind} options={[['all', tab('All', base.length)], ...KIND_ORDER.map((k) => [k, tab(PLURAL[k], count(k))])]} />
        <div class="docs-find">
          <input type="search" placeholder="Search notes" value={q} onInput={(e) => setQ(e.currentTarget.value)} aria-label="Search notes by title, text, or name" />
          <button type="button" class={'btn text filter-btn' + (extra ? ' on' : '')} aria-expanded={showF} aria-controls="docs-more" onClick={() => setShowF(!showF)}>Filter{extra ? <span class="tab-count">{extra}</span> : null}</button>
          <div class={'docs-more' + (showF ? ' open' : '')} id="docs-more">
            <select value={teamF} onChange={(e) => setTeamF(e.currentTarget.value)} aria-label="Team">
              <option value="all">All teams</option>
              {app.myTeams.length > 0 && <option value="mine">My teams</option>}
              {app.project.teams.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
            </select>
            <label class="check"><input type="checkbox" checked={archived} onChange={(e) => setArchived(e.currentTarget.checked)} />Archived</label>
          </div>
        </div>
      </div>
      {shown.length ? <DocList docs={shown} group={byStatus} noKind={kind !== 'all'} noStatus={kind === 'decision'} />
        : <Empty title={noneTitle}
          action={filtered ? <button type="button" class="btn text" onClick={reset}>Show everything</button> : null} />}
      {kind === 'decision' && !archived && <WaitingIssues decisions={Object.values(app.ix.docs).filter((d) => d.kind === 'decision')} onStart={setCreating} />}
      <NewDocDialog open={!!creating} onClose={() => setCreating(null)} kind={creating ? creating.kind : 'progress'} title={creating ? creating.title : ''} issue={creating ? creating.issue : null} teams={creating ? creating.teams : undefined} />
    </main>
  );
}

// #/decisions: the Notes page on the Decisions tab.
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

// Publishing a decided decision or a finished test record to the repo: what's left to do, or where
// it went. Only decisions and test records have it.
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

// Open or Decided, or a test's result, as one row of choices under the title.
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

// A draft from Discord nobody has checked: one line and the button, under the title. Once this person
// marks it checked, "Checked" shows in its place for a moment and then the line goes; Details keeps who
// checked it and when. Someone else checking it takes the line away at once.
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

// Everything about the doc that isn't its text, folded under the title until Details is pressed.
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

// The title, editable in place while the doc is open to edit. It saves on Enter or when the box loses
// focus; Esc puts the saved title back. Enter also moves on to the text.
// Only a title this person changed is sent: someone who tabs through the box while another person
// renames the doc gets the new name, instead of sending the old one back.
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

// The editor's focus ring shows only when Tab brought the cursor in. A textarea counts as focus-visible
// on any click or tap, and a ring around the text the whole time someone writes is loud.
let viaTab = false;
if (typeof document !== 'undefined') {
  document.addEventListener('keydown', (e) => { viaTab = e.key === 'Tab'; }, true);
  document.addEventListener('pointerdown', () => { viaTab = false; }, true);
}
const kbdFocus = (e) => { if (viaTab) e.currentTarget.parentNode.dataset.kbd = ''; };
const kbdBlur = (e) => { delete e.currentTarget.parentNode.dataset.kbd; };

export function DocPage({ id, mode }) {
  const app = useApp();
  const d = app.ix.docs[id];
  const { room, synced } = useRoom(d ? 'p-doc-' + id : null);
  const { room: cRoom, synced: cSynced } = useRoom(d ? 'p-cmt-' + id : null);   // comments: written only by the relay
  const body = room ? room.doc.getText('body') : null, comments = cRoom ? cRoom.doc.getArray('comments') : null;
  const fileList = cRoom ? cRoom.doc.getArray('files') : null;   // attached photos and files, also written only by the relay
  const bv = useYVersion(body); useYVersion(comments); useYVersion(fileList);
  const [editing, setEditing] = useState(mode === 'edit');
  const [pane, setPane] = useState('write');
  const [details, setDetails] = useState(false);     // the Edit the details dialog
  const [more, setMore] = useState(false);           // Details (facts and publishing) unfolded under the title
  const [refused, setRefused] = useState('');
  // Templated notes open in the section editor (sections.jsx); Plain text is the markdown editor, and
  // the default for a doc with none of its kind's headings. The pick is kept per kind (savedMode).
  // null: nothing picked on this visit.
  const [plainPick, setPlainPick] = useState(null);
  const photoRef = useRef(null);
  const ta = useRef(null), layer = useRef(null), under = useRef(null), prose = useRef(null);
  const place = useRef(mode === 'edit');     // opened to write (a new doc): put the cursor on the first blank
  const refocus = useRef(-1);                // a checkbox ticked from the keyboard gets focus back after the redraw
  const here = usePresence(room);
  const typingCmt = useTyping('cmt:' + id);
  // Photos and files: the button, drops anywhere on the page, and pictures pasted into the editor all
  // go through one queue. A picture dropped or pasted while writing also goes into the text at the cursor.
  const up = useUploads(id);
  const docNow = useRef(id); docNow.current = id;
  const insertPhoto = (f, doc = id) => {
    if (!plain && photoRef.current) { photoRef.current(f, doc); return; }
    const t = ta.current; if (!t || doc !== docNow.current) return;     // the page moved on to another doc
    // After the line the cursor is on, so a picture never splits a line (or another picture's link).
    const nl = t.value.indexOf('\n', t.selectionEnd), at = nl < 0 ? t.value.length : nl + 1, before = t.value.slice(0, at), lead = !before || before.endsWith('\n\n') ? '' : before.endsWith('\n') ? '\n' : '\n\n';
    const text = `${lead}![${(f.caption || f.name.replace(/\.[^.]+$/, '')).replace(/[[\]]/g, '')}](attachment:${f.id})\n`;
    // Typed in (undo works) only while the person is in the editor; otherwise set straight into the
    // text, so a finished upload never pulls the cursor out of the comment box or a caption.
    if (document.activeElement === t) put(t, at, at, text);
    else { const s0 = t.selectionStart, s1 = t.selectionEnd; t.setRangeText(text, at, at, 'preserve'); t.dispatchEvent(new Event('input', { bubbles: true })); if (s0 >= at) t.setSelectionRange(s0 + text.length, s1 + text.length); }
  };
  const isPic = (file) => /^image\//.test(file.type);
  const dragging = useDrop((list) => up.add(list, editing ? (f, doc) => { if (isImage(f.type)) insertPhoto(f, doc); } : undefined));
  const onPaste = (e) => {
    const cb = e.clipboardData; if (!cb) return;
    // Copying cells from Excel or text from Word also puts a picture of them on the clipboard: paste the text.
    if ([...cb.types].some((t) => t === 'text/plain' || t === 'text/html')) return;
    const list = [...cb.files].filter(isPic);
    if (!list.length) return;
    e.preventDefault();
    up.add(list.map((f, i) => (f.name && f.name !== 'image.png' ? f : new File([f], `Pasted picture ${new Date().toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}${i ? ' ' + (i + 1) : ''}.png`, { type: f.type }))), (f, doc) => { if (isImage(f.type)) insertPhoto(f, doc); });
  };
  useEditingMark('doc:' + id, editing && !!d);   // so Here now says what this person is editing
  // A link to this doc's edit page (or another doc) while this page is open starts that mode, since
  // the page stays mounted between routes.
  const first = useRef(true);
  useEffect(() => {
    if (first.current) { first.current = false; return; }
    setEditing(mode === 'edit'); setPane('write'); setRefused(''); setMore(false); setPlainPick(null); place.current = mode === 'edit';
  }, [id, mode]);
  // Show the loading blocks only before the doc's first sync. A dropped connection later keeps the
  // editor (and what is typed into it) in place; the edits go out when the connection is back.
  const everSynced = useRef(false); if (synced) everSynced.current = true;
  const loaded = synced || everSynced.current;
  // Which editor Edit opens, decided once per doc from its synced text, so deleting headings while
  // writing doesn't swap the editor out from under the cursor.
  const autoPlain = useRef({ id: null, v: null });
  if (autoPlain.current.id !== id) autoPlain.current = { id, v: null };
  if (autoPlain.current.v === null && synced && body && d) autoPlain.current.v = !isTemplated(d.kind, body.toString());
  const saved = d && hasSections(d.kind) ? savedMode(d.kind) : null;
  const plain = !d || !hasSections(d.kind) || (plainPick !== null ? plainPick : saved ? saved === 'plain' : autoPlain.current.v !== false);
  const pickMode = (p) => { setPlainPick(p); saveMode(d.kind, p ? 'plain' : 'sections'); };
  // What the sheet shows: the loading blocks, the editor, or the doc to read. Whatever shows first is
  // drawn as is; anything that replaces it later (the doc after loading, Edit, Done) fades in.
  const view = !loaded ? 'load' : editing ? 'edit' : 'read';
  // A doc whose room is already open and synced (a return visit) still draws the loading blocks for one
  // frame, so a swap away from loading blocks that showed under 50ms counts as drawn as is: no fade.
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
    const at = firstBlank(ta.current.value);
    ta.current.focus({ preventScroll: true }); ta.current.setSelectionRange(at, at);
  }, [loaded, editing, body, plain]);
  // The relay refused a change (the doc is at its size cap): say so in the doc, since the text was not saved.
  useEffect(() => { if (!room) return undefined; return room.provider.on((w) => { if (w === 'refused') setRefused(room.provider.refused); }); }, [room]);
  // Live carets: send this person's caret and draw everyone else's while the editor is open.
  useEffect(() => {
    if (!ta.current || !layer.current || !body || !editing || !room) return undefined;
    const stopShare = shareCaret(ta.current, body, room.provider.awareness);
    const stopDraw = drawCarets(ta.current, layer.current, body, room.provider, app.me.name);
    return () => { stopShare(); stopDraw(); };
  }, [body, editing, loaded, room, plain]);
  // Markdown marks in gray under the editor's text (carets.js, drawMarks).
  useEffect(() => {
    if (!ta.current || !under.current || !body || !editing) return undefined;
    const m = drawMarks(ta.current, under.current);
    const onText = () => queueMicrotask(m.redraw);     // after bindText has put others' edits in the box
    body.observe(onText);
    return () => { body.unobserve(onText); m.stop(); };
  }, [body, editing, loaded, pane, plain]);
  useEffect(() => { if (room) setAware(room.provider.awareness, { editing }); }, [room, editing]);
  // A page restored from the back-forward cache had its presence cleared when it was hidden (Provider,
  // on pagehide): say again whether this person is editing, so their caret shows to the others.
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
  // Checklists in the doc can be ticked while reading: each box flips its [ ] or [x] in the shared text.
  // When the boxes and the markdown don't line up one to one (unusual markdown), they stay read-only.
  const wasTicked = useRef(null);     // which boxes were ticked at the last draw, to show the check landing on new ones
  useEffect(() => {
    const el = prose.current; if (!el || !body) { wasTicked.current = null; return; }
    const boxes = [...el.querySelectorAll('input[type=checkbox]')];
    // The text is redrawn on every change, so a box ticked here or by someone else is a new element:
    // mark the ones that just went from empty to ticked so their check scales in (docs.css .ticked).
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
  // The comment list fades in only if its loading rows showed first for more than a frame (50ms).
  const cmtWait = !cSynced && !list.length, cmtSkelAt = useRef(0), cmtFade = useRef(false), cmtDone = useRef(false);
  if (cmtWait && !cmtSkelAt.current) cmtSkelAt.current = performance.now();
  if (!cmtWait && cmtSkelAt.current && !cmtDone.current) { cmtDone.current = true; cmtFade.current = performance.now() - cmtSkelAt.current >= 50; }
  const commenting = liveWith(app, 'typing', 'cmt:' + id);
  if (!d) return <main class="page" id="main" tabindex="-1"><Empty title="This doc doesn't exist.">The link may point at a doc in another project. <a href={href('notes')}>See all notes</a></Empty></main>;
  const editors = here.filter((p) => p.editing);
  const offline = room && room.provider.status !== 'live';
  const back = d.kind === 'decision' ? 'decisions' : 'notes';     // a decision goes back to Notes on the Decisions tab
  const done = () => {
    setEditing(false); setRefused('');
    // Done goes away with the toolbar; keep keyboard focus on the Edit button that takes its place.
    requestAnimationFrame(() => { const b = document.querySelector('.sheet-acts .btn'); if (b) b.focus({ preventScroll: true }); });
    if (mode === 'edit') location.replace(href('doc/' + id));   // the address (and a reload) shows the doc to read
  };
  const startEdit = () => { setEditing(true); setRefused(''); requestAnimationFrame(() => ta.current && ta.current.focus({ preventScroll: true })); };
  const who = editors.length ? <Presence list={editors} verb="editing" /> : <Presence list={here} verb="reading" />;
  const keyName = (k) => (MAC ? '⌘' : 'Ctrl+') + k;
  const pub = pubState(d);
  const canPublish = !pub && ((d.kind === 'decision' && d.status === 'decided') || (d.kind === 'test' && (d.status === 'pass' || d.status === 'fail')));
  const openPublish = () => { setMore(true); requestAnimationFrame(() => { const h = document.getElementById('pub-h'); if (h) h.scrollIntoView({ block: 'nearest' }); }); };
  return (
    <main class={'page doc-page' + (editing ? ' editing' : '')} id="main" tabindex="-1">
      <nav class="crumbs" aria-label="Breadcrumb"><a href={href(back)}>Notes</a>{d.teams.length === 1 && <> / <a href={href('team/' + d.teams[0] + '/notes')}>{team(app, d.teams[0]).name}</a></>}</nav>
      <article class="sheet" aria-labelledby="doc-title">
        <header class="sheet-head">
          <div class="sheet-top">
            <p class="sheet-kind">{KIND_ICON[d.kind] || KIND_ICON.doc}{app.project.kinds[d.kind]}{d.date ? `, ${dateLabel(d.date)}` : ''}</p>
            {!editing && <div class="sheet-acts">{who}<button type="button" class="btn" onClick={startEdit}>{ICON.edit}Edit</button></div>}
          </div>
          {editing ? <TitleField d={d} onDone={() => ta.current && ta.current.focus()} /> : <h1 id="doc-title">{d.title}</h1>}
          <div class="sheet-meta">
            <TeamTags ids={d.teams} link none={d.source ? 'No team yet' : undefined} />
            <span>{editedLine(d)}</span>
            {d.archived && <Lockup state="archived">Archived</Lockup>}
            <button type="button" class="btn text sm more-btn" aria-expanded={more} aria-controls="doc-details" onClick={() => setMore(!more)}>
              Details<svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5.5 8l4.5 4.5L14.5 8" /></svg>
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
          {who}
          {offline ? <span class="sync-note" role="status">Offline. Your edits stay in this tab and go out when the connection is back.</span>
            : <span class="save-note">Saves as you type</span>}
          <span class="spacer" />
          {hasSections(d.kind) && <span class="sx-modes" role="group" aria-label="How to edit"><button type="button" aria-pressed={!plain} onClick={() => pickMode(false)}>Sections</button><button type="button" aria-pressed={plain} onClick={() => pickMode(true)}>Plain text</button></span>}
          {plain && <span class="fmt" role="toolbar" aria-label="Formatting">
            {FORMATS.map(([k, label, key]) => <button key={k} type="button" class="icon-btn" title={key ? `${label} (${keyName(key)})` : label} aria-label={label} aria-keyshortcuts={key ? (MAC ? 'Meta+' : 'Control+') + key : undefined} onMouseDown={(e) => e.preventDefault()} onClick={() => { if (pane !== 'write') setPane('write'); requestAnimationFrame(() => ta.current && format(ta.current, k)); }}>{ICON[k]}</button>)}
          </span>}
          <button type="button" class={'btn' + (plain ? ' primary' : '')} onClick={done}>Done</button>
        </div>}
        {refused && <p class="act-error doc-refused" role="alert">{refused}</p>}
        {!loaded ? <div key="load" class="doc-loading" aria-busy="true"><p class="sr-only">Loading the doc</p><Skel w="90%" h={14} /><Skel w="78%" h={14} /><Skel w="64%" h={14} /></div>
          : editing && !plain ? <div key="sections" class={'sx-wrap' + swapIn}><SectionEditor d={d} body={body} room={room} here={here} up={up} photoRef={photoRef} placeRef={place} /></div>
          : editing ? (
            <div key="edit" class={'split show-' + pane + swapIn}>
              {hasSections(d.kind) && <p class="hint plain-hint">This is the markdown everyone saves, and what the Discord bot and agents read. Headings start with ##, items with -, and checkboxes with - [ ].</p>}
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
      <section class="discussion" aria-labelledby="disc-h">
        <h2 id="disc-h">{list.length ? plural(list.length, 'comment') : 'Comments'}</h2>
        {!cSynced && !list.length ? <SkelRows n={2} label="Loading comments" /> : list.length > 0 && (
          <ol class={'thread' + (cmtFade.current ? ' fade-in' : '')}>{list.map((c) => (
            <li key={c.id} class={'post' + (arrived.has(c.id) ? ' entered' + (c.author.key !== app.me.key ? arrivedClass(c.author) : '') : '')}><Avatar name={c.author.name} via={c.author.via} size={28} /><div><p class="post-head"><Who a={c.author} short /><time dateTime={c.at}>{ago(c.at)}</time></p>
              <div class="msg-text" dangerouslySetInnerHTML={{ __html: mdBlock(c.text, mentionables(app), app.myName) }} /></div></li>
          ))}</ol>
        )}
        <TypingLine list={commenting} />
        <Composer placeholder="Add a comment. Type @ and a name to tell them." label="Comment" submitLabel="Comment" onTyping={typingCmt} onSend={(text) => app.api.op({ op: 'doc_comment', id, text })} />
      </section>
      <DetailsDialog d={d} open={details} onClose={() => setDetails(false)} />
    </main>
  );
}
