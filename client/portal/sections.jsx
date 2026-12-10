// The section editor (DESIGN.md in the design pass): a templated note (progress, meeting, decision, test)
// as its sections, each a list of plain lines, over the same markdown Y.Text the Plain text editor, the
// Discord intake, publish.mjs, and agents use. sectiondoc.js reads the text into sections and turns each
// change into a small {at, del, ins} range, computed from a fresh parse right before it is applied, so
// two people (or a person and the intake) typing in one note both land.
//
// Rules that keep merges clean (DESIGN.md "Collaboration and conflict rules"): new lines go in above a
// section's empty "- ", never into it; Enter never writes an empty line (the first letter writes the
// whole line); deleting, joining, or moving a line someone else is typing in is refused.
//
// The Add box files one line (progress notes guess the section with classify.js; one tap on the chip
// changes it). Tidy up sends a long update to the relay (lib/tidy.mjs) and the person checks each line
// before anything is written. Quiet nudges under a line, at most one per section, never on the line
// being typed in, hidden for good once dismissed, and never on a Discord draft nobody has checked.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import * as Y from 'yjs';
import { useApp, useYVersion, setAware } from './state.jsx';
import { Dialog, Faces, BusyLabel, ICON, IconBtn, personColor, saying, useAct, ActNote, team } from './ui.jsx';
import { NewRequestDialog } from './requests.jsx';
import { fileUrl, isImage } from './files.jsx';
import { classify, splitPaste, formatLine } from './classify.js';
import * as S from './sectiondoc.js';

export const hasSections = (kind) => !!S.TEMPLATES[kind];
// Edit opens the section editor when the text has one of the kind's headings and no more than half of
// it is text the editor keeps as written (a note written as paragraphs opens in Plain text).
export function isTemplated(kind, text) {
  if (!hasSections(kind)) return false;
  const doc = S.parse(text, kind);
  if (!doc.parts.some((p) => p.type === 'section')) return false;
  // The From Discord footer doesn't count: the intake writes it.
  const kept = doc.parts.filter((p) => p.type !== 'footer').reduce((n, p) => n + (p.blocks || []).filter((b) => b.type === 'raw').reduce((m, b) => m + b.text.length, 0), 0);
  return kept <= text.trim().length / 2;
}
// Sections or Plain text, remembered per person per kind on this browser. null: not picked yet.
const MODE_KEY = 'portal-editor-';
export const savedMode = (kind) => { try { return localStorage.getItem(MODE_KEY + kind); } catch { return null; } };
export const saveMode = (kind, mode) => { try { localStorage.setItem(MODE_KEY + kind, mode); } catch { /* private mode */ } };

const TIDY_MAX = 4000;
// Section names in chips and short lines: "Problems" for Problems and blockers.
const short = (sec) => (sec.key === 'problems' ? 'Problems' : sec.name);
const svg = (d, s = 20) => <svg width={s} height={s} viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d={d} /></svg>;
const IC = {
  photo: svg('M3.5 6.5h3l1.5-2h4l1.5 2h3v9h-13zM10 13.25a2.25 2.25 0 1 0 0-4.5 2.25 2.25 0 0 0 0 4.5z'),
  down: svg('M5.5 8l4.5 4.5L14.5 8', 16),
  more: <svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true" fill="currentColor"><circle cx="4.5" cy="10" r="1.6" /><circle cx="10" cy="10" r="1.6" /><circle cx="15.5" cy="10" r="1.6" /></svg>,
};
const PHONE = typeof matchMedia === 'function' ? matchMedia('(max-width: 760px)') : { matches: false };

// Nudges someone hid stay hidden on this browser, by doc and line text (newest 300).
const NUDGE_KEY = 'portal-nudges';
const readHidden = () => { try { return new Set(JSON.parse(localStorage.getItem(NUDGE_KEY) || '[]')); } catch { return new Set(); } };
const saveHidden = (set) => { try { localStorage.setItem(NUDGE_KEY, JSON.stringify([...set].slice(-300))); } catch { /* private mode */ } };

// Which team a problem probably needs, from its words. The person can change it in the request form.
function guessTeam(app, t) {
  t = t.toLowerCase();
  const pick = /\b(bracket|print|mount|gear|bolt|screw|frame|axis|cad|3d|base|wobbl|crack)/.test(t) ? 'cad'
    : /\b(voltage|volt|wire|wiring|regulator|battery|power|ldr|resistor|solder|short|current|\d+\s?v\b|ma\b)/.test(t) ? 'circuitry'
      : /\b(code|firmware|software|esp32|i2c|compile|loop|bug|flash|library|sensor read)/.test(t) ? 'software' : '';
  return app.project.teams.some((x) => x.id === pick) ? pick : '';
}
const VISIBLE = /print|bracket|mount|wir|crack|built|assembl|lamp|bench/i;
const hostOf = (u) => { try { return new URL(u).host.replace(/^www\./, ''); } catch { return u.slice(0, 40); } };
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const tailLinks = (tail) => [...tail.matchAll(/\[([^\]\n]*)\]\(([^)\s]+)\)/g)].map((m) => ({ label: cap(m[1]), url: m[2] }));
// Fit a textarea to its text, or to its placeholder while it is empty (scrollHeight leaves the
// placeholder out, so a long one would be cut off).
const grow = (el) => {
  if (!el) return;
  el.style.height = 'auto';
  if (!el.value && el.placeholder) { el.value = el.placeholder; el.style.height = el.scrollHeight + 'px'; el.value = ''; } else el.style.height = el.scrollHeight + 'px';
};
const isEnter = (e) => e.key === 'Enter' && !e.altKey && !e.metaKey && !e.ctrlKey && !e.isComposing && e.keyCode !== 229;
const isBreak = (e) => e.inputType === 'insertParagraph' || e.inputType === 'insertLineBreak';
const startOf = (b) => (b.type === 'item' ? b.lineStart : b.start);
const endOf = (b) => (b.type === 'item' ? b.lineEnd : b.end);

// Where in a line's text another person's caret is, measured with a hidden copy of the textarea.
const COPY = ['boxSizing', 'fontFamily', 'fontSize', 'fontWeight', 'lineHeight', 'letterSpacing', 'wordSpacing', 'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft', 'borderTopWidth', 'borderLeftWidth', 'borderRightWidth', 'tabSize'];
function caretXY(el, off) {
  const cs = getComputedStyle(el), m = document.createElement('div');
  for (const k of COPY) m.style[k] = cs[k];
  Object.assign(m.style, { position: 'absolute', visibility: 'hidden', top: '0', left: '0', width: el.offsetWidth + 'px', whiteSpace: 'pre-wrap', overflowWrap: 'break-word', borderStyle: 'solid', borderColor: 'transparent' });
  m.textContent = el.value.slice(0, off);
  const mark = document.createElement('span'); mark.textContent = '​'; m.append(mark);
  el.parentNode.append(m);
  const at = { x: mark.offsetLeft + el.offsetLeft, y: mark.offsetTop + el.offsetTop - el.scrollTop, h: parseFloat(cs.lineHeight) || 24 };
  m.remove();
  return at;
}

// One textarea for a line or a kept block, in step with the shared text without moving the cursor of
// the person typing. A word being composed (phone keyboards, IMEs) goes in when it is finished.
function Field({ value, ts, kept, onText, onKey, onBefore, onPaste, onBlur, onFocus, onCaret, label, carets }) {
  const ref = useRef(null), composing = useRef(false);
  useLayoutEffect(() => {
    const el = ref.current; if (!el) return;
    if (!composing.current && el.value !== value) {
      const focused = document.activeElement === el, s = el.selectionStart, e = el.selectionEnd, d = S.change(el.value, value);
      const move = (c) => (c <= d.at ? c : c >= d.at + d.del ? c + d.ins.length - d.del : d.at + d.ins.length);
      el.value = value;
      if (focused) el.setSelectionRange(move(s), move(e));
    }
    grow(el);
  }, [value]);
  useEffect(() => { const el = ref.current, ro = new ResizeObserver(() => grow(el)); ro.observe(el.parentNode); return () => ro.disconnect(); }, []);
  const [marks, setMarks] = useState([]);
  const sig = carets ? carets.map((c) => c.name + ':' + c.off).join() : '';
  useLayoutEffect(() => { const el = ref.current; setMarks(el && sig ? carets.map((c) => ({ ...c, ...caretXY(el, Math.min(c.off, el.value.length)) })) : []); }, [sig, value]);
  return (
    <span class="sx-field">
      <textarea ref={ref} rows={1} class={'sx-input' + (kept ? ' kept' : '')} data-ts={ts} spellcheck aria-label={label} defaultValue={value} enterKeyHint={kept ? undefined : 'next'}
        onInput={(e) => { if (!composing.current && !e.isComposing) onText(e.currentTarget); grow(e.currentTarget); }}
        onBeforeInput={onBefore}
        onCompositionStart={() => { composing.current = true; }}
        onCompositionEnd={(e) => { composing.current = false; onText(e.currentTarget); }}
        onKeyDown={onKey} onPaste={onPaste} onBlur={onBlur} onFocus={onFocus}
        onSelect={onCaret} onKeyUp={onCaret} onPointerUp={onCaret} />
      {marks.map((c) => <i key={c.name} class={'rcaret pc' + c.pc + (c.y < 18 ? ' below' : '')} style={{ transform: `translate(${c.x}px,${c.y}px)`, height: c.h + 'px' }} aria-hidden="true"><span class="rflag">{c.name}</span></i>)}
    </span>
  );
}

// A photo written into the note as ![caption](attachment:<id>).
function PhotoLine({ d, text }) {
  const app = useApp(), m = S.PHOTO.exec(text.trim());
  const [url, setUrl] = useState(null);
  useEffect(() => { let live = true; if (m) fileUrl(app, d.id, m[2]).then((u) => live && setUrl(u), () => {}); return () => { live = false; }; }, [m && m[2]]);
  return <span class="sx-photo"><span class="sx-thumb">{url ? <img src={url} alt="" /> : <span class="skel" />}</span><span class="sx-cap">{(m && m[1]) || 'Photo'}</span></span>;
}

// The section a line goes under: one chip that opens all of them when tapped, or all of them with the
// guess ringed when the classifier isn't sure.
function Route({ sections, cur, sure, open, onOpen, onPick, label = 'Goes under' }) {
  if (!cur) return null;
  if (sure && !open) return <><span class="sx-goes-label">{label}</span><button type="button" class="chip sx-chip on" aria-label={`${label} ${short(cur)}. Change`} onClick={onOpen}>{short(cur)}{IC.down}</button></>;
  return <><span class="sx-goes-label" id="sx-goes-l">{label}</span><span class="sx-chips" role="group" aria-labelledby="sx-goes-l">{sections.map((c) => <button key={c.key} type="button" class={'chip sx-chip' + (c.key === cur.key ? ' on' : '')} aria-pressed={c.key === cur.key} onClick={() => onPick(c)}>{short(c)}</button>)}</span></>;
}

// ---------- Add an update.
function AddBox({ kind, sections, inputRef, onFile, onLines, onTidy, note, onUndo, others }) {
  const [text, setText] = useState('');
  const [guess, setGuess] = useState(null);       // {sec, sure} from the classifier, refreshed at word ends
  const [picked, setPicked] = useState(null);
  const [open, setOpen] = useState(false);
  const t = useRef(0);
  const guessed = (v) => {
    if (kind !== 'progress') return { sec: sections[0], sure: true };     // other kinds: the person picks, first section first
    const c = classify(v); if (!c.cat) return null;
    return { sec: sections.find((s) => s.key === (c.cat === 'decision' ? 'did' : c.cat)) || sections[0], sure: c.sure };
  };
  const reclass = (v) => {
    clearTimeout(t.current);
    // Sorted again at the end of each word or after a short pause, so the chip doesn't flicker per letter.
    if (!v.trim() || /[\s.,!?;:]$/.test(v)) setGuess(v.trim() ? guessed(v) : null); else t.current = setTimeout(() => setGuess(guessed(v)), 300);
  };
  useEffect(() => () => clearTimeout(t.current), []);
  const cur = picked || (guess && guess.sec) || null;
  const file = () => {
    const raw = text.trim(); if (!raw) return;
    const many = splitPaste(raw);
    if (many) { onLines(many); setText(''); return; }
    const sec = picked || guessed(raw).sec;
    onFile(sec, formatLine(raw));
    setText(''); setPicked(null); setOpen(false); setGuess(null);
    if (inputRef.current) { inputRef.current.style.height = ''; inputRef.current.focus(); }
  };
  const adding = others.filter((p) => p.section === '+add');
  return (
    <form class="sx-add" onSubmit={(e) => { e.preventDefault(); file(); }}>
      <div class="sx-add-row">
        <textarea ref={inputRef} rows={1} class="sx-add-input" value={text} aria-label="Add an update" aria-describedby="sx-route" enterKeyHint="send" spellcheck
          placeholder={PHONE.matches ? 'Add an update' : 'Add an update, like “Measured 5.8 V at noon”'}
          onInput={(e) => { const v = e.currentTarget.value; setText(v); reclass(v); grow(e.currentTarget); }}
          onKeyDown={(e) => { if (isEnter(e) && !e.shiftKey) { e.preventDefault(); file(); } }}
          onBeforeInput={(e) => { if (isBreak(e)) { e.preventDefault(); file(); } }}
          onPaste={(e) => { const many = splitPaste(e.clipboardData && e.clipboardData.getData('text/plain')); if (many) { e.preventDefault(); onLines(many); } }} />
        <button type="submit" class="btn primary" disabled={!text.trim()}>Add</button>
      </div>
      <div class="sx-goes" id="sx-route">
        {text.trim() && cur
          ? <Route sections={sections} cur={cur} sure={!!picked || (guess && guess.sure)} open={open} onOpen={() => setOpen(true)} onPick={(c) => { setPicked(c); setOpen(false); if (inputRef.current) inputRef.current.focus(); }} />
          : <><span class="hint">One thing per line. The heading is picked for you, and you can change it.</span><button type="button" class="btn text sm sx-tidy-btn" onClick={() => onTidy(text)}>Tidy up a long update</button></>}
      </div>
      <p class="sx-note" role="status">
        {note && <><span class="fade-in">{note.text}</span>{note.undo && <button type="button" class="link-btn" onClick={onUndo}>Undo</button>}</>}
        {!note && adding.length > 0 && <span class="sx-here"><Faces list={adding} size={20} still /><span>{saying(adding, 'adding an update')}</span></span>}
      </p>
    </form>
  );
}

// ---------- Tidy up a long update, then check the lines (the same check is used for a pasted list).
function TidyDialog({ open, onClose, onSorted }) {
  const app = useApp();
  const [text, setText] = useState('');
  const [run, st] = useAct();
  useEffect(() => { if (open) setText(open.start || ''); }, [open]);
  const sort = (e) => {
    e.preventDefault();
    run(async () => {
      const r = await fetch(`${app.relay}/api/p/${app.project.id}/tidy`, { method: 'POST', headers: { Authorization: 'Bearer ' + app.api.token, 'Content-Type': 'application/json' }, body: JSON.stringify({ kind: open.kind, text }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || `The relay answered ${r.status}.`);
      onSorted(j.items);
    });
  };
  return (
    <Dialog open={!!open} onClose={onClose} title="Tidy up a long update">
      <form class="form sx-tidy" onSubmit={sort}>
        <p class="hint">Paste or type everything from today. Claude splits it into lines under each heading, and you check them before anything is added.</p>
        <label class="field"><span class="sr-only">Your update</span>
          <textarea rows={7} value={text} maxLength={TIDY_MAX} onInput={(e) => setText(e.currentTarget.value)} />
          {text.length > TIDY_MAX - 500 && <small class="hint">{text.length.toLocaleString()} of {TIDY_MAX.toLocaleString()} characters</small>}
        </label>
        <div class="form-actions"><button type="button" class="btn text" onClick={onClose}>Cancel</button><button type="submit" class="btn primary" disabled={st.s === 'busy' || !text.trim()} aria-busy={st.s === 'busy'}><BusyLabel busy={st.s === 'busy'} idle="Sort it" doing="Sorting…" /></button></div>
        <ActNote st={st} />
      </form>
    </Dialog>
  );
}
function ReviewDialog({ review, sections, onClose, onAdd }) {
  const [items, setItems] = useState([]);
  useEffect(() => { if (review) setItems(review.items.map((x) => ({ ...x, keep: true, open: false }))); }, [review]);
  const set = (i, v) => setItems(items.map((x, j) => (j === i ? { ...x, ...v } : x)));
  const keep = items.filter((x) => x.keep && x.text.trim());
  const tidy = review && review.why === 'tidy';
  return (
    <Dialog open={!!review} onClose={onClose} title={tidy ? 'Check the lines' : 'Add these lines?'}>
      <div class="form sx-review">
        <p class="hint">{tidy ? "Claude sorted these from what you wrote. Fix any line or heading, untick what you don't want, then add them." : 'You pasted a list, so each line is its own item. Fix any heading before you add them.'}</p>
        <ul class="sx-review-list">
          {items.map((x, i) => (
            <li key={i}>
              <input type="checkbox" class="sx-box" checked={x.keep} onChange={(e) => set(i, { keep: e.currentTarget.checked })} aria-label="Add this line" />
              <span class="sx-review-main">
                <textarea rows={1} value={x.text} aria-label={`Line ${i + 1}`} ref={grow} onInput={(e) => { set(i, { text: e.currentTarget.value.replace(/\n/g, ' ') }); grow(e.currentTarget); }} />
                <span class="sx-goes"><Route sections={sections} cur={x.sec} sure open={x.open} label="Under" onOpen={() => set(i, { open: true })} onPick={(c) => set(i, { sec: c, open: false })} /></span>
              </span>
            </li>
          ))}
        </ul>
        <div class="form-actions"><button type="button" class="btn text" onClick={onClose}>Cancel</button><button type="button" class="btn primary" disabled={!keep.length} onClick={() => { onAdd(keep); onClose(); }}>{keep.length === 1 ? 'Add 1 line' : `Add ${keep.length} lines`}</button></div>
      </div>
    </Dialog>
  );
}

// ---------- A line's menu: move it, ask a team, add a photo under it, delete it.
function LineMenu({ menu, sections, onClose, onMove, onAsk, onPhoto, onDelete }) {
  return (
    <Dialog open={!!menu} onClose={onClose} title={menu ? menu.text.slice(0, 60) || 'Empty line' : ''}>
      {menu && <ul class="menu sx-menu">
        {sections.filter((c) => c.key !== menu.sec).map((c) => <li key={c.key}><button type="button" onClick={() => onMove(c)}>Move to {c.name}</button></li>)}
        {menu.sec === 'problems' && <li><button type="button" onClick={onAsk}>Ask a team for help</button></li>}
        {menu.sec === 'results' && <li><button type="button" onClick={onPhoto}>Add a photo under it</button></li>}
        <li><button type="button" class="danger" onClick={onDelete}>Delete this line</button></li>
      </ul>}
    </Dialog>
  );
}

// ---------- The editor.
// d: the doc's index entry. body: its Y.Text. room: the doc room (presence). here: usePresence(room).
// up: the doc page's upload queue. photoRef: the doc page calls photoRef.current(file, docId) to put an
// uploaded photo in the note (drops, pastes, Put it in the note). placeRef: true when the note was just
// made, so the Add box gets the cursor (never the template's empty "- ", which the intake fills).
export function SectionEditor({ d, body, room, here, up, photoRef, placeRef }) {
  const app = useApp();
  const kind = d.kind;
  const v = useYVersion(body);
  const text = body.toString();
  const doc = useMemo(() => S.parse(text, kind), [v, body, kind]);
  // Undo takes back only this browser's changes: typing and filing (Add, Tidy up, move, delete, photos).
  const TYPE = useMemo(() => ({}), []), FILE = useMemo(() => ({}), []);
  const um = useMemo(() => new Y.UndoManager(body, { trackedOrigins: new Set([TYPE, FILE]) }), [body]);
  useEffect(() => () => um.destroy(), [um]);
  const pending = useRef(null), root = useRef(null), addRef = useRef(null), photoIn = useRef(null), photoAfter = useRef(null);
  const rels = useRef(new Map());
  const [focusKey, setFocusKey] = useState(null);
  const left = useRef(new Set());                   // lines this person was in on this visit: nudges show after they leave
  const [hidden, setHidden] = useState(readHidden);
  const [pend, setPend] = useState(null);            // a row Enter opened under a line, nothing written yet: {key}
  const [note, setNote] = useState(null);
  const noteT = useRef(0);
  const [asking, setAsking] = useState(null);        // {key, text, to}
  const [tidy, setTidy] = useState(null);            // {kind, start}
  const [review, setReview] = useState(null);        // {why, items: [{sec, text}]}
  const [menu, setMenu] = useState(null);            // {key, sec, text}
  const [kb, setKb] = useState(0);
  const aw = room ? room.provider.awareness : null;
  const sections = doc.sections.filter((s) => s.key !== 'options');
  const draft = !!(d.source && d.source.kind === 'discord' && !d.source.checked);

  const rel = (i) => Y.createRelativePositionFromTypeIndex(body, Math.max(0, Math.min(i, body.length)));
  const abs = (r) => { const p = Y.createAbsolutePositionFromRelativePosition(r, body.doc); return p && p.type === body ? p.index : null; };
  const keyOf = (i) => { const r = rel(i); const k = r.item ? `${r.item.client}.${r.item.clock}` : 'end'; rels.current.set(k, r); return k; };
  const apply = (ops) => { for (const op of ops) { if (op.del) body.delete(op.at, op.del); if (op.ins) body.insert(op.at, op.ins); } };
  const run = (ops, caret, origin = TYPE) => {
    if (ops && ops.length) body.doc.transact(() => apply(ops), origin);
    if (caret !== null && caret !== undefined) pending.current = { rel: rel(caret) };
  };
  const say = (t, undo) => { clearTimeout(noteT.current); setNote({ text: t, undo }); noteT.current = setTimeout(() => setNote(null), 6000); };
  useEffect(() => () => clearTimeout(noteT.current), []);
  // A block (by the key of where its line started when drawn) in the text as it is now.
  const fresh = (key) => {
    const r = rels.current.get(key), at = r ? abs(r) : null; if (at === null) return null;
    const now = S.parse(body.toString(), kind);
    for (const part of now.parts) {
      const list = part.blocks || (part.type === 'footer' ? [{ type: 'raw', start: part.start, end: part.end, text: part.text }] : []);
      const i = list.findIndex((b) => startOf(b) === at);
      if (i >= 0) return { doc: now, part, block: list[i], prev: list.slice(0, i).reverse().find((b) => b.type !== 'item' || !b.placeholder) };
    }
    return null;
  };
  // Someone else's caret in a line: deleting, joining, or moving it would glue their letters elsewhere.
  const typingIn = (...blocks) => caretsAt.find((c) => blocks.some((b) => b && c.at >= startOf(b) && c.at <= endOf(b)));

  // After an edit, put the cursor where it said: a text position, a section's add row, the new row, or
  // the Add box.
  useLayoutEffect(() => {
    const p = pending.current; if (!p || !root.current) return;
    pending.current = null;
    if (p.add) { if (addRef.current) addRef.current.focus(); return; }
    if (p.addSec) { const el = root.current.querySelector(`[data-add-sec="${p.addSec}"]`); if (el) el.focus(); return; }
    if (p.pend) { const el = root.current.querySelector('[data-pend]'); if (el) el.focus(); return; }
    const at = abs(p.rel); if (at === null) return;
    for (const el of root.current.querySelectorAll('[data-ts]')) {
      const ts = Number(el.dataset.ts);
      if (at >= ts && at <= ts + el.value.length) { el.focus(); el.setSelectionRange(at - ts, at - ts); return; }
    }
  });
  const [, redraw] = useState(0);
  const focusLater = (p) => { pending.current = p; redraw((n) => n + 1); };
  useEffect(() => { if (placeRef && placeRef.current && addRef.current) { placeRef.current = false; addRef.current.focus({ preventScroll: true }); } }, []);
  // Phones: the Add box sits above the keyboard. iOS doesn't shrink the layout viewport for the
  // keyboard, so the gap comes from visualViewport.
  useEffect(() => {
    const vv = window.visualViewport; if (!vv) return undefined;
    const f = () => { const gap = Math.max(0, window.innerHeight - vv.height - vv.offsetTop); setKb(gap > 80 ? Math.round(gap) : 0); };
    vv.addEventListener('resize', f); vv.addEventListener('scroll', f); f();
    return () => { vv.removeEventListener('resize', f); vv.removeEventListener('scroll', f); };
  }, []);

  // Presence: which section this person is in ('+add' for the Add box), and their caret as relative
  // positions in the same Y.Text, so the Plain text editor draws it too.
  const sendT = useRef(0);
  const shareCaret = (el, key, field) => {
    if (!aw) return;
    clearTimeout(sendT.current);
    sendT.current = setTimeout(() => {
      if (document.activeElement !== el) return;
      const f = fresh(key); if (!f) return;
      const start = field === 'text' ? f.block.textStart : f.block.start, json = (i) => Y.relativePositionToJSON(rel(i));
      setAware(aw, { caret: { anchor: json(start + el.selectionStart), head: json(start + el.selectionEnd) } });
    }, 50);
  };
  const enter = (where) => { if (aw) setAware(aw, { section: where }); };
  useEffect(() => () => { clearTimeout(sendT.current); if (aw && aw.getLocalState()) setAware(aw, { section: null, caret: null }); }, [aw]);
  const onFocusOut = (e) => { if (aw && !(e.relatedTarget && root.current && root.current.contains(e.relatedTarget))) setAware(aw, { section: null, caret: null }); };
  const onFocusIn = (e) => { if (aw && e.target === addRef.current) setAware(aw, { section: '+add', caret: null }); };
  const onKeyDown = (e) => {
    // Undo and Redo: only this person's changes, never someone else's typing.
    const mod = /Mac|iPhone|iPad/.test(navigator.platform || '') ? e.metaKey : e.ctrlKey;
    if (mod && !e.altKey && e.key.toLowerCase() === 'z' && e.target !== addRef.current) { e.preventDefault(); if (e.shiftKey) um.redo(); else um.undo(); }
    else if (mod && !e.altKey && e.key.toLowerCase() === 'y' && e.target !== addRef.current) { e.preventDefault(); um.redo(); }
  };

  // Others: who is in which section, and whose caret is in which line.
  const others = here.filter((p) => p.via === 'person' && p.editing);
  const caretsAt = useMemo(() => {
    const out = [];
    for (const p of others) {
      if (!p.caret || !p.caret.head) continue;
      try { const at = abs(Y.createRelativePositionFromJSON(p.caret.head)); if (at !== null) out.push({ name: p.name, pc: personColor(p.name), at }); } catch { /* a position from an older client */ }
    }
    return out;
  }, [others.map((p) => p.name + JSON.stringify(p.caret || null)).join(), v]);
  // A caret inside a line's marks ("- [ ] ") is drawn at the start of its text.
  const caretsIn = (b) => caretsAt.filter((c) => c.at >= startOf(b) && c.at <= endOf(b)).map((c) => ({ ...c, off: b.type === 'item' ? Math.max(0, Math.min(c.at - b.textStart, b.text.length)) : c.at - b.start }));

  // The section order as shown, for Enter on an empty line (on to the next section's add row).
  const order = [...doc.parts.filter((p) => p.type === 'section'), ...doc.missing].map((s) => s.key);
  const goNext = (key) => { const n = order[order.indexOf(key) + 1]; focusLater(n ? { addSec: n } : { add: true }); };

  // ---------- Typing in a line.
  const editLine = (key, el) => {
    const f = fresh(key); if (!f || f.block.type !== 'item') return;
    run(S.editItem(f.block, el.value));
  };
  const editKept = (key, el) => { const f = fresh(key); if (f && f.block.type === 'raw') run(S.editRaw(f.block, el.value)); };
  const enterIn = (key, el, secKey) => {
    const f = fresh(key); if (!f || f.block.type !== 'item') return;
    if (f.block.label) { focusNext(el); return; }
    if (!f.block.text.trim()) {
      // An empty line goes, and the cursor moves on to the next section (or the Add box after the last).
      const who = typingIn(f.block); if (who) { say(`${who.name} is typing in that line. Try again when they're done.`); return; }
      run(S.removeItem(body.toString(), f.part, f.block));
      goNext(secKey);
      return;
    }
    if (el.selectionStart >= f.block.text.length) { setPend({ key }); focusLater({ pend: true }); return; }   // nothing written until the first letter
    const r = S.splitItem(f.part, f.block, el.selectionStart);
    run(r.ops, r.textAt);
  };
  const lineKey = (key, secKey, e) => {
    const el = e.currentTarget;
    if (isEnter(e)) { e.preventDefault(); enterIn(key, el, secKey); return; }
    if (e.key === 'Backspace' && el.selectionStart === 0 && el.selectionEnd === 0 && !e.isComposing) {
      const f = fresh(key); if (!f || f.block.type !== 'item' || f.block.label) return;
      const prev = f.prev && f.prev.type === 'item' && !f.prev.label && !S.PHOTO.test(f.prev.text.trim()) ? f.prev : null;
      if (!prev && f.block.text) return;
      e.preventDefault();
      const who = typingIn(f.block, prev); if (who) { say(`${who.name} is typing in that line. Try again when they're done.`); return; }
      if (prev) { const j = S.joinUp(body.toString(), f.part, f.block, prev); run(j.ops, prev.textStart + j.caret); }
      else { run(S.removeItem(body.toString(), f.part, f.block)); focusLater({ addSec: secKey }); }
    }
  };
  const focusNext = (el) => { const all = [...root.current.querySelectorAll('textarea')], i = all.indexOf(el); if (all[i + 1]) all[i + 1].focus(); };
  // A paste of two or more lines opens the check (one line each); one line pastes as text.
  const onPasteLines = (e) => {
    const many = splitPaste(e.clipboardData && e.clipboardData.getData('text/plain'));
    if (!many) return;
    e.preventDefault();
    setReview({ why: 'paste', items: toLines(many) });
  };
  const tick = (key) => { const f = fresh(key); if (f && f.block.type === 'item') run(S.toggle(f.block)); };

  // The row Enter opened (the first letter writes the whole line) and each section's add row.
  const typePend = (el) => {
    const val = el.value.replace(/\n/g, ' ');
    if (!val || !pend) return;
    const f = fresh(pend.key);
    setPend(null); el.value = '';
    if (!f || f.block.type !== 'item') return;
    const r = S.insertAfter(f.part, f.block, val);
    run(r.ops, r.textAt + val.length);
  };
  const typeNew = (secKey, el) => {
    const val = el.value.replace(/\n/g, ' ');
    if (!val) return;
    el.value = '';
    const now = body.toString(), r = S.addItem(now, S.parse(now, kind), secKey, val);
    run(r.ops, r.textAt + val.length);
  };

  // ---------- Filing: the Add box, a checked list, photos. Each is one Undo.
  const filed = (t) => { um.stopCapturing(); say(t, true); };
  const fileOne = (sec, value) => {
    const now = body.toString();
    run(S.addItem(now, S.parse(now, kind), sec.key, value).ops, null, FILE);
    filed(`Added under ${short(sec)}.`);
  };
  const fileMany = (list) => {
    um.stopCapturing();
    body.doc.transact(() => { for (const x of list) { const now = body.toString(); apply(S.addItem(now, S.parse(now, kind), x.sec.key, formatLine(x.text), { done: !!x.done }).ops); } }, FILE);
    filed(list.length === 1 ? 'Added 1 line.' : `Added ${list.length} lines.`);
  };
  const undo = () => { um.undo(); say('Undone.'); };
  const resultsSec = sections.find((s) => s.key === 'results' || s.key === 'result');
  const photoMd = (f) => `![${(f.caption || f.name.replace(/\.[^.]+$/, '')).replace(/[[\]]/g, '')}](attachment:${f.id})`;
  const insertPhoto = (f, afterKey) => {
    if (!isImage(f.type) || !resultsSec) return;
    const at = afterKey && fresh(afterKey), now = body.toString();
    run(at && at.block.type === 'item' ? S.insertAfter(at.part, at.block, photoMd(f)).ops : S.addItem(now, S.parse(now, kind), resultsSec.key, photoMd(f)).ops, null, FILE);
    filed(`Added a photo under ${short(resultsSec)}.`);
  };
  if (photoRef) photoRef.current = (f, docId) => { if (docId === d.id) insertPhoto(f); };
  const pickPhoto = (afterKey) => { photoAfter.current = afterKey || null; if (photoIn.current) photoIn.current.click(); };
  const onPhotos = (e) => {
    const list = [...e.currentTarget.files], after = photoAfter.current; e.currentTarget.value = '';
    if (list.length) up.add(list, (f, docId) => { if (docId === d.id) insertPhoto(f, after); });
  };
  const toLines = (items) => items.map((x) => ({ sec: sections.find((s) => s.key === (x.cat === 'decision' ? 'did' : x.cat)) || sections[0], text: formatLine(x.text), done: x.done }));

  // ---------- The line menu and Ask a team.
  const moveTo = (sec) => {
    const m = menu; setMenu(null);
    const f = fresh(m.key); if (!f) return;
    const who = typingIn(f.block); if (who) { say(`${who.name} is typing in that line. Try again when they're done.`); return; }
    const r = S.moveItem(body.toString(), kind, f.block, f.part.key, sec.key);
    if (!r) return;
    run(r.ops, null, FILE);
    filed(`Moved to ${short(sec)}.`);
  };
  const del = () => {
    const m = menu; setMenu(null);
    const f = fresh(m.key); if (!f) return;
    const who = typingIn(f.block); if (who) { say(`${who.name} is typing in that line. Try again when they're done.`); return; }
    run(S.removeItem(body.toString(), f.part, f.block), null, FILE);
    filed('Deleted the line.');
  };
  const asked = (q) => {
    // The problem line gets a link to the request, kept at the end of the line like the intake's links.
    const f = asking && fresh(asking.key);
    setAsking(null);
    if (f && f.block.type === 'item') run([{ at: f.block.lineEnd, del: 0, ins: ` ([asked ${team(app, q.to).name}](#/request/${q.id}))` }], null, FILE);
    say(`Sent to ${team(app, q.to).name}.`);
  };
  const ask = (key, t) => setAsking({ key, text: t, to: guessTeam(app, t) });

  // ---------- Nudges: at most one per section, only after the person leaves the line, never on a
  // Discord draft nobody has checked.
  const hide = (k) => { const next = new Set(hidden); next.add(k); setHidden(next); saveHidden(next); };
  const hasPhoto = (d.attached && d.attached.photos > 0) || /\]\(attachment:/.test(text);
  const nudgeFor = (sec, b, key) => {
    if (draft || sec.key !== 'results' || b.label || !b.text.trim() || S.PHOTO.test(b.text.trim()) || focusKey === key || !left.current.has(key)) return null;
    if (!S.hasNumber(b.text) && !hidden.has(`${d.id}:num:${b.text}`)) return 'num';
    if (VISIBLE.test(b.text) && !hasPhoto && !hidden.has(`${d.id}:photo:${b.text}`)) return 'photo';
    return null;
  };
  // Still empty: the sections with nothing in them yet, once the note has any line. Problems and
  // Blocked are left out: a session where nothing broke is normal.
  const hasText = (s) => s.blocks.some((b) => (b.type === 'item' ? !b.placeholder && b.text.trim() : b.text.trim()));
  const anyText = doc.sections.some(hasText);
  const empty = anyText ? doc.sections.filter((s) => !['problems', 'blocked', 'options'].includes(s.key) && !hasText(s)) : [];

  const kept = (b, where) => {
    const key = keyOf(b.start);
    return (
      <li key={key} class="sx-kept"><p class="sx-kept-label" aria-hidden="true">Kept as written</p>
        <Field value={b.text} ts={b.start} kept label="Text kept as written, in markdown" onText={(el) => editKept(key, el)}
          onCaret={(e) => shareCaret(e.currentTarget, key, 'start')} onFocus={(e) => { setFocusKey(key); enter(where); shareCaret(e.currentTarget, key, 'start'); }} onBlur={() => setFocusKey(null)}
          carets={caretsIn(b)} /></li>
    );
  };
  const line = (sec, b, visible, nudged) => {
    const key = keyOf(b.lineStart), n = visible.indexOf(b) + 1, photo = S.PHOTO.test(b.text.trim());
    const nudge = nudged.done ? null : nudgeFor(sec, b, key);
    if (nudge) nudged.done = true;
    const links = focusKey === key ? [] : S.linksIn(b.text);
    const out = [
      <li key={key} class={'sx-line' + (b.check !== null ? ' sx-check' : '') + (b.check === 'x' ? ' is-done' : '') + (b.label ? ' labeled' : '')}>
        <span class="sx-row">
          {b.check !== null ? <label class="sx-boxwrap"><input type="checkbox" class="sx-box" checked={b.check === 'x'} onChange={() => tick(key)} aria-label={`Done: ${b.text.trim().slice(0, 80)}`} /></label>
            : b.num !== null ? <span class="sx-num" aria-hidden="true">{b.num}.</span> : !b.label && <span class="sx-dot" aria-hidden="true" />}
          {b.label && <span class="sx-label">{b.label}</span>}
          {photo ? <PhotoLine d={d} text={b.text} /> : <Field value={b.text} ts={b.textStart} label={b.label || `${short(sec)}, line ${n} of ${visible.length}`}
            onText={(el) => editLine(key, el)} onKey={(e) => lineKey(key, sec.key, e)} onPaste={onPasteLines}
            onBefore={(e) => { if (isBreak(e)) { e.preventDefault(); enterIn(key, e.currentTarget, sec.key); } }}
            onCaret={(e) => shareCaret(e.currentTarget, key, 'text')}
            onFocus={(e) => { setFocusKey(key); enter(sec.key); shareCaret(e.currentTarget, key, 'text'); }}
            onBlur={() => { left.current.add(key); setFocusKey(null); }}
            carets={caretsIn(b)} />}
          {!b.label && sec.key !== 'top' && <IconBtn cls="sx-more" label="More for this line" onClick={() => setMenu({ key, sec: sec.key, text: b.text.trim() })}>{IC.more}</IconBtn>}
        </span>
        {(b.tail || links.length > 0) && <span class="sx-links">
          {links.map((u) => <a key={u} href={u} target="_blank" rel="noopener noreferrer">{hostOf(u)}</a>)}
          {tailLinks(b.tail).map((l) => <a key={l.url} href={l.url} {...(l.url.startsWith('#') ? {} : { target: '_blank', rel: 'noopener noreferrer' })}>{l.label}</a>)}
        </span>}
        {sec.key === 'problems' && focusKey === key && b.text.trim() && !draft && <span class="sx-nudge"><button type="button" class="link-btn" onMouseDown={(e) => e.preventDefault()} onClick={() => ask(key, b.text.trim())}>Ask a team for help</button></span>}
        {nudge === 'num' && <span class="sx-nudge fade-in"><button type="button" class="link-btn" onClick={() => { const el = root.current.querySelector(`[data-ts="${b.textStart}"]`); if (el) { el.focus(); el.setSelectionRange(el.value.length, el.value.length); } }}>Add the number?</button><span>Like volts, degrees, or seconds.</span><IconBtn label="Hide this tip" onClick={() => hide(`${d.id}:num:${b.text}`)}>{ICON.x}</IconBtn></span>}
        {nudge === 'photo' && <span class="sx-nudge fade-in"><button type="button" class="link-btn" onClick={() => pickPhoto(key)}>Add a photo?</button><span>Like the wiring or the print.</span><IconBtn label="Hide this tip" onClick={() => hide(`${d.id}:photo:${b.text}`)}>{ICON.x}</IconBtn></span>}
      </li>,
    ];
    if (pend && pend.key === key) out.push(
      <li key={key + '-new'} class={'sx-line' + (sec.check ? ' sx-check' : '')}><span class="sx-row">
        {sec.check ? <span class="sx-boxwrap"><input type="checkbox" class="sx-box" disabled aria-hidden="true" tabIndex={-1} /></span> : sec.numbered ? <span class="sx-num" aria-hidden="true">{(b.num || 0) + 1}.</span> : <span class="sx-dot" aria-hidden="true" />}
        <span class="sx-field"><textarea rows={1} class="sx-input" data-pend aria-label={`New line in ${short(sec)}`} enterKeyHint="next"
          onInput={(e) => { if (!e.isComposing) typePend(e.currentTarget); }} onCompositionEnd={(e) => typePend(e.currentTarget)}
          onBeforeInput={(e) => { if (isBreak(e)) { e.preventDefault(); setPend(null); goNext(sec.key); } }}
          onKeyDown={(e) => {
            if (isEnter(e)) { e.preventDefault(); setPend(null); goNext(sec.key); }
            else if (e.key === 'Backspace' && !e.currentTarget.value) { e.preventDefault(); setPend(null); focusLater({ rel: rel(b.textEnd) }); }
          }}
          onBlur={(e) => { const el = e.currentTarget; setTimeout(() => { if (document.activeElement !== el && !el.value) setPend(null); }, 0); }} /></span>
        <span class="sx-more-space" aria-hidden="true" />
      </span></li>,
    );
    return out;
  };
  const section = (sec) => {
    const items = sec.blocks.filter((b) => b.type === 'item'), visible = items.filter((b) => !b.placeholder);
    const people = others.filter((p) => p.section === sec.key);
    const nextEmpty = (sec.key === 'next' || sec.key === 'actions') && !visible.length && anyText;
    const ph = nextEmpty ? "What's next? One thing someone can pick up." : `Add to ${short(sec)}`;
    const last = visible[visible.length - 1], nudged = { done: false }, hid = 'sx-h-' + sec.key;
    return (
      <section key={'s-' + sec.key} class="sx-sec" aria-labelledby={hid}>
        <header class="sx-head">
          <h2 id={hid}>{sec.name}</h2>
          {people.length > 0 && <span class="sx-here"><Faces list={people} size={20} still /><span>{saying(people, 'editing')} {sec.name}</span></span>}
          {sec === resultsSec && up && <IconBtn cls="sx-photo-btn" label={`Add a photo to ${short(sec)}`} onClick={() => pickPhoto(null)}>{IC.photo}</IconBtn>}
        </header>
        <ul class="sx-lines">
          {sec.blocks.map((b) => (b.type === 'raw' ? kept(b, sec.key) : b.placeholder ? null : line(sec, b, visible, nudged)))}
          {sec.key !== 'options' && <li class={'sx-line add-line' + (sec.check ? ' sx-check' : '')}><span class="sx-row">
            {sec.check ? <span class="sx-boxwrap"><input type="checkbox" class="sx-box" disabled aria-hidden="true" tabIndex={-1} /></span> : sec.numbered ? <span class="sx-num" aria-hidden="true">{(last && last.num ? last.num : 0) + 1}.</span> : <span class="sx-dot" aria-hidden="true" />}
            <span class="sx-field"><textarea rows={1} class="sx-input" ref={grow} data-add-sec={sec.key} placeholder={ph} aria-label={`New line in ${short(sec)}`} enterKeyHint="next"
              onFocus={() => enter(sec.key)}
              onInput={(e) => { if (!e.isComposing) typeNew(sec.key, e.currentTarget); }} onCompositionEnd={(e) => typeNew(sec.key, e.currentTarget)}
              onBeforeInput={(e) => { if (isBreak(e)) { e.preventDefault(); goNext(sec.key); } }}
              onPaste={onPasteLines}
              onKeyDown={(e) => {
                if (isEnter(e)) { e.preventDefault(); goNext(sec.key); }
                else if (e.key === 'Backspace' && !e.currentTarget.value && last && !S.PHOTO.test(last.text.trim())) { e.preventDefault(); focusLater({ rel: rel(last.textEnd) }); }
              }} /></span>
            <span class="sx-more-space" aria-hidden="true" />
          </span></li>}
        </ul>
      </section>
    );
  };
  const other = (part) => {
    const name = part.type === 'footer' ? 'From Discord' : part.type === 'top' ? 'Before the first section' : part.title;
    const blocks = part.blocks || [{ type: 'raw', start: part.start, end: part.end, text: part.text }];
    const list = <ul class="sx-lines">{blocks.map((b) => (b.type === 'raw' ? kept(b, null) : b.placeholder ? null : line({ key: 'top', name, check: false }, b, blocks.filter((x) => x.type === 'item' && !x.placeholder), { done: true })))}</ul>;
    // The intake owns From Discord: folded, as written.
    if (part.type === 'footer') return <details key="footer" class="fold sx-sec other"><summary>From Discord</summary>{list}</details>;
    return <section key={'k-' + keyOf(blocks[0] ? startOf(blocks[0]) : 0)} class="sx-sec other" aria-label={name}><header class="sx-head"><h2>{name}</h2></header>{list}</section>;
  };

  const addBox = <AddBox kind={kind} sections={sections} inputRef={addRef} others={others} note={note} onUndo={undo} onFile={fileOne}
    onLines={(items) => setReview({ why: 'paste', items: toLines(items) })} onTidy={(start) => setTidy({ kind, start })} />;
  return (
    <div class={'sx' + (kb ? ' kb' : '')} ref={root} onFocusOut={onFocusOut} onFocusIn={onFocusIn} onKeyDown={onKeyDown} style={kb ? { '--kb': kb + 'px' } : undefined}>
      {!PHONE.matches && addBox}
      {empty.length > 0 && <p class="sx-need">Still empty: {empty.map((s, i) => <span key={s.key}>{i ? ', ' : ''}<button type="button" class="link-btn" onClick={() => focusLater({ addSec: s.key })}>{short(s)}</button></span>)}.</p>}
      {doc.parts.filter((p) => p.type !== 'top' || p.blocks.length).map((p) => (p.type === 'section' ? section(p) : other(p)))}
      {doc.missing.map(section)}
      {PHONE.matches && addBox}
      <input ref={photoIn} type="file" accept="image/*" multiple hidden onChange={onPhotos} />
      <TidyDialog open={tidy} onClose={() => setTidy(null)} onSorted={(items) => { setTidy(null); setReview({ why: 'tidy', items: items.map((x) => ({ sec: sections.find((s) => s.name === x.section) || sections[0], text: formatLine(x.text) })) }); }} />
      <ReviewDialog review={review} sections={sections} onClose={() => setReview(null)} onAdd={fileMany} />
      <LineMenu menu={menu} sections={sections} onClose={() => setMenu(null)} onMove={moveTo} onDelete={del}
        onAsk={() => { const m = menu; setMenu(null); ask(m.key, m.text); }}
        onPhoto={() => { const m = menu; setMenu(null); pickPhoto(m.key); }} />
      <NewRequestDialog open={!!asking} onClose={() => setAsking(null)} to={asking ? asking.to : ''} title={asking ? asking.text.slice(0, 140) : ''}
        text={asking ? `From ${d.title}, under Problems and blockers.` : ''} onSent={asked} />
    </div>
  );
}
