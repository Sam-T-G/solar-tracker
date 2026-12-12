// Note Canvas: an open, calm writing surface over the shared markdown Y.Text.
// Opens straight into typing with zero upfront form. Quiet helpers fade in as they become useful
// (live section classification via classify.js, missing-number and missing-photo nudges, "Ask a team
// for help" on problem lines, and a gentle next-step prompt after a pause) and step aside when
// typing resumes. Popovers use @floating-ui/dom so nothing clips on phones or near viewport edges.
//
// Underneath, every write goes through sectiondoc.js (addItem, editItem, editRaw, insertAfter,
// splitItem, joinUp, removeItem, moveItem, toggle) in a single Yjs transaction, so live multi-user
// editing, carets, Discord intake merges, agents, and Plain text mode work unchanged.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import * as Y from 'yjs';
import { useApp, useYVersion, setAware } from './state.jsx';
import { Faces, BusyLabel, ICON, IconBtn, personColor, saying, useAct, ActNote, team } from './ui.jsx';
import { NewRequestDialog } from './requests.jsx';
import { fileUrl, isImage } from './files.jsx';
import { classify, splitPaste, formatLine } from './classify.js';
import { useFloat } from './float.js';
import { springLand } from './motion.js';
import * as S from './sectiondoc.js';

export const hasSections = (kind) => !!S.TEMPLATES[kind];

// Open Canvas when the body has at least one of the kind's headings and no more than half is raw text.
export function isTemplated(kind, text) {
  if (!hasSections(kind)) return false;
  const doc = S.parse(text, kind);
  if (!doc.parts.some((p) => p.type === 'section')) return false;
  const kept = doc.parts
    .filter((p) => p.type !== 'footer')
    .reduce((n, p) => n + (p.blocks || []).filter((b) => b.type === 'raw').reduce((m, b) => m + b.text.length, 0), 0);
  return kept <= text.trim().length / 2;
}

// Canvas or Plain text, remembered per person per kind on this browser.
const MODE_KEY = 'portal-editor-';
export const savedMode = (kind) => { try { return localStorage.getItem(MODE_KEY + kind); } catch { return null; } };
export const saveMode = (kind, mode) => { try { localStorage.setItem(MODE_KEY + kind, mode); } catch { /* private mode */ } };

const TIDY_MAX = 4000;
const LONG_PASTE = 140;
const CLASSIFY_MS = 350;
const PAUSE_PROMPT_MS = 2200;
const FILED_NUDGE_MS = 1200;

const short = (sec) => (sec.key === 'problems' ? 'Problems' : sec.name);
const compactLabel = (sec) => ({
  did: 'Did',
  results: 'Results',
  problems: 'Problems',
  next: 'Next',
  updates: 'Updates',
  blocked: 'Blocked',
  decisions: 'Decisions',
  actions: 'Actions',
  question: 'Question',
  options: 'Options',
  picked: 'Picked',
  change: 'Changes',
}[sec.key] || short(sec));

function useMedia(q) {
  const [m, setM] = useState(() => typeof matchMedia === 'function' && matchMedia(q).matches);
  useEffect(() => {
    if (typeof matchMedia !== 'function') return undefined;
    const mq = matchMedia(q), f = () => setM(mq.matches);
    f(); mq.addEventListener('change', f);
    return () => mq.removeEventListener('change', f);
  }, [q]);
  return m;
}

const NUDGE_KEY = 'portal-nudges';
const readHidden = () => { try { return new Set(JSON.parse(localStorage.getItem(NUDGE_KEY) || '[]')); } catch { return new Set(); } };
const saveHidden = (set) => { try { localStorage.setItem(NUDGE_KEY, JSON.stringify([...set].slice(-300))); } catch { /* private mode */ } };

const PAUSE_KEY = 'portal-canvas-pause-off-';
const readPauseOff = (id) => { try { return sessionStorage.getItem(PAUSE_KEY + id) === '1'; } catch { return false; } };
const savePauseOff = (id) => { try { sessionStorage.setItem(PAUSE_KEY + id, '1'); } catch { /* private mode */ } };

function guessTeam(app, t) {
  t = t.toLowerCase();
  const pick = /\b(bracket|print|mount|gear|bolt|screw|frame|axis|cad|3d|base|wobbl|crack)/.test(t) ? 'cad'
    : /\b(voltage|volt|wire|wiring|regulator|battery|power|ldr|resistor|solder|short|current|\d+\s?v\b|ma\b)/.test(t) ? 'circuitry'
      : /\b(code|firmware|software|esp32|i2c|compile|loop|bug|flash|library|sensor read)/.test(t) ? 'software' : '';
  return app.project.teams.some((x) => x.id === pick) ? pick : '';
}

const VISIBLE = /print|bracket|mount|wir|crack|built|assembl|lamp|bench|solder|breadboard|panel/i;
const hostOf = (u) => { try { return new URL(u).host.replace(/^www\./, ''); } catch { return u.slice(0, 40); } };
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const tailLinks = (tail) => [...tail.matchAll(/\[([^\]\n]*)\]\(([^)\s]+)\)/g)].map((m) => ({ label: cap(m[1]), url: m[2] }));

const grow = (el, max = 0) => {
  if (!el) return;
  el.style.height = 'auto';
  let h = 0;
  if (!el.value && el.placeholder) {
    el.value = el.placeholder;
    h = el.scrollHeight;
    el.value = '';
  } else {
    h = el.scrollHeight;
  }
  if (max && h > max) {
    el.style.height = max + 'px';
    el.style.overflowY = 'auto';
  } else {
    el.style.height = h + 'px';
    el.style.overflowY = 'hidden';
  }
};

const isEnter = (e) => e.key === 'Enter' && !e.altKey && !e.metaKey && !e.ctrlKey && !e.isComposing && e.keyCode !== 229;
const isBreak = (e) => e.inputType === 'insertParagraph' || e.inputType === 'insertLineBreak';
const startOf = (b) => (b.type === 'item' ? b.lineStart : b.start);
const endOf = (b) => (b.type === 'item' ? b.lineEnd : b.end);

const COPY = ['boxSizing', 'fontFamily', 'fontSize', 'fontWeight', 'lineHeight', 'letterSpacing', 'wordSpacing', 'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft', 'borderTopWidth', 'borderLeftWidth', 'borderRightWidth', 'tabSize'];
function caretXY(el, off) {
  const cs = getComputedStyle(el), m = document.createElement('div');
  for (const k of COPY) m.style[k] = cs[k];
  Object.assign(m.style, { position: 'absolute', visibility: 'hidden', top: '0', left: '0', width: el.offsetWidth + 'px', whiteSpace: 'pre-wrap', overflowWrap: 'break-word', borderStyle: 'solid', borderColor: 'transparent' });
  m.textContent = el.value.slice(0, off);
  const mark = document.createElement('span'); mark.textContent = '\u200b'; m.append(mark);
  el.parentNode.append(m);
  const at = { x: mark.offsetLeft + el.offsetLeft, y: mark.offsetTop + el.offsetTop - el.scrollTop, h: parseFloat(cs.lineHeight) || 24 };
  m.remove();
  return at;
}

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
  useEffect(() => {
    const el = ref.current; if (!el || !el.parentNode) return undefined;
    const ro = new ResizeObserver(() => grow(el));
    ro.observe(el.parentNode);
    return () => ro.disconnect();
  }, []);
  const [marks, setMarks] = useState([]);
  const sig = carets ? carets.map((c) => c.name + ':' + c.off).join() : '';
  useLayoutEffect(() => {
    const el = ref.current;
    setMarks(el && sig ? carets.map((c) => ({ ...c, ...caretXY(el, Math.min(c.off, el.value.length)) })) : []);
  }, [sig, value]);
  return (
    <span class="cv-field">
      <textarea ref={ref} rows={1} class={'cv-input' + (kept ? ' kept' : '')} data-ts={ts} spellcheck aria-label={label} defaultValue={value} enterKeyHint={kept ? undefined : 'next'}
        onInput={(e) => { if (!composing.current && !e.isComposing) onText(e.currentTarget); grow(e.currentTarget); }}
        onBeforeInput={onBefore}
        onCompositionStart={() => { composing.current = true; }}
        onCompositionEnd={(e) => { composing.current = false; onText(e.currentTarget); }}
        onKeyDown={onKey} onPaste={onPaste} onBlur={onBlur} onFocus={onFocus}
        onSelect={onCaret} onKeyUp={onCaret} onPointerUp={onCaret} />
      {marks.map((c) => (
        <i key={c.name} class={'rcaret pc' + c.pc + (c.y < 18 ? ' below' : '')} style={{ transform: `translate(${c.x}px,${c.y}px)`, height: c.h + 'px' }} aria-hidden="true">
          <span class="rflag">{c.name}</span>
        </i>
      ))}
    </span>
  );
}

function PhotoLine({ d, text }) {
  const app = useApp(), m = S.PHOTO.exec(text.trim());
  const [url, setUrl] = useState(null);
  useEffect(() => {
    let live = true;
    if (m && d.id) fileUrl(app, d.id, m[2]).then((u) => live && setUrl(u), () => {});
    return () => { live = false; };
  }, [m && m[2], d.id]);
  return (
    <span class="cv-photo">
      <span class="cv-thumb">{url ? <img src={url} alt="" /> : <span class="skel" />}</span>
      <span class="cv-cap">{(m && m[1]) || 'Photo'}</span>
    </span>
  );
}

function RouteChips({ sections, cur, sure, open, onOpen, onPick, label = 'Goes under', idPrefix = 'cv-route' }) {
  if (!cur) return null;
  if (sure && !open) {
    return (
      <span class="cv-route cv-chip-in">
        <span class="cv-route-lbl">{label}</span>
        <button type="button" class="cv-pill on" aria-label={`${label} ${short(cur)}. Change section`} onClick={onOpen}>
          <span>{short(cur)}</span>{ICON.down}
        </button>
      </span>
    );
  }
  return (
    <span class="cv-route cv-chip-in">
      <span class="cv-route-lbl" id={idPrefix + '-l'}>{label}</span>
      <span class="cv-pills" role="group" aria-labelledby={idPrefix + '-l'}>
        {sections.map((c) => (
          <button key={c.key} type="button" class={'cv-pill' + (c.key === cur.key ? ' on' : '')} aria-pressed={c.key === cur.key} onClick={() => onPick(c)}>
            {short(c)}
          </button>
        ))}
      </span>
    </span>
  );
}

// Viewport-safe inline popover for a line's actions powered by @floating-ui/dom. Never a modal.
function LinePopover({ anchorRef, menu, sections, canPhoto, onClose, onMove, onAsk, onPhoto, onDelete }) {
  const box = useRef(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useFloat(anchorRef, box, true, { placement: 'bottom-end', gap: 6, padding: 10 });
  useEffect(() => {
    const first = box.current && box.current.querySelector('button');
    if (first) first.focus();
    const off = (e) => {
      if (box.current && !box.current.contains(e.target) && !(anchorRef.current && anchorRef.current.contains(e.target))) {
        closeRef.current(false);
      }
    };
    const esc = (e) => { if (e.key === 'Escape') { e.stopPropagation(); closeRef.current(true); } };
    document.addEventListener('pointerdown', off);
    document.addEventListener('keydown', esc, true);
    return () => { document.removeEventListener('pointerdown', off); document.removeEventListener('keydown', esc, true); };
  }, []);
  return (
    <div ref={box} class="cv-pop float-pop" role="menu" aria-label="Line actions">
      <p class="cv-pop-head">Move to</p>
      <div class="cv-pop-moves">
        {sections.filter((c) => c.key !== menu.sec).map((c) => (
          <button key={c.key} type="button" role="menuitem" class="cv-pop-chip" onClick={() => onMove(c)}>{short(c)}</button>
        ))}
      </div>
      {(menu.sec === 'problems' || menu.sec === 'blocked' || (canPhoto && (menu.sec === 'results' || menu.sec === 'result'))) && (
        <div class="cv-pop-sep">
          {(menu.sec === 'problems' || menu.sec === 'blocked') && (
            <button type="button" role="menuitem" class="cv-pop-item" onClick={onAsk}>{ICON.request}<span>Ask a team for help</span></button>
          )}
          {canPhoto && (menu.sec === 'results' || menu.sec === 'result') && (
            <button type="button" role="menuitem" class="cv-pop-item" onClick={onPhoto}>{ICON.photo}<span>Add a photo under it</span></button>
          )}
        </div>
      )}
      <div class="cv-pop-sep">
        <button type="button" role="menuitem" class="cv-pop-item danger" onClick={onDelete}>{ICON.trash}<span>Delete line</span></button>
      </div>
    </div>
  );
}

// Inline review card inside the canvas (for multi-line pastes or Claude's Tidy up). Never a modal.
function InlineReview({ review, sections, onClose, onAdd, onTidyRaw, tidyBusy }) {
  const [items, setItems] = useState([]);
  useEffect(() => {
    if (review) setItems(review.items.map((x) => ({ ...x, keep: true, open: false })));
  }, [review]);
  const set = (i, v) => setItems((prev) => prev.map((x, j) => (j === i ? { ...x, ...v } : x)));
  const keep = items.filter((x) => x.keep && x.text.trim());
  const tidy = review && review.why === 'tidy';
  return (
    <section class="cv-card cv-help-in" aria-label={tidy ? 'Check sorted lines' : 'Split pasted lines'}>
      <header class="cv-card-head">
        <h3>{tidy ? 'Check the sorted lines' : `Split into ${items.length} lines?`}</h3>
        <IconBtn label="Cancel" onClick={onClose}>{ICON.x}</IconBtn>
      </header>
      <p class="hint">
        {tidy
          ? "Claude sorted what you wrote. Fix any line or heading, untick what you don't want, then add them."
          : 'Each pasted line becomes its own item. Tap any heading to change where it goes.'}
      </p>
      <ul class="cv-review-list">
        {items.map((x, i) => (
          <li key={i}>
            <input type="checkbox" class="cv-box" checked={x.keep} onChange={(e) => set(i, { keep: e.currentTarget.checked })} aria-label={`Keep line ${i + 1}`} />
            <div class="cv-review-main">
              <textarea rows={1} value={x.text} aria-label={`Line ${i + 1}`} ref={grow}
                onInput={(e) => { set(i, { text: e.currentTarget.value.replace(/\n/g, ' ') }); grow(e.currentTarget); }} />
              <div class="cv-review-route">
                <RouteChips sections={sections} cur={x.sec} sure open={x.open} label="Under" idPrefix={'cv-rev-' + i}
                  onOpen={() => set(i, { open: true })} onPick={(c) => set(i, { sec: c, open: false })} />
              </div>
            </div>
          </li>
        ))}
      </ul>
      <div class="cv-card-acts">
        <button type="button" class="btn primary sm" disabled={!keep.length} onClick={() => { onAdd(keep); onClose(); }}>
          {keep.length === 1 ? 'Add 1 line' : `Add ${keep.length} lines`}
        </button>
        {!tidy && review.raw && onTidyRaw && (
          <button type="button" class="btn sm" disabled={tidyBusy} aria-busy={tidyBusy} onClick={() => onTidyRaw(review.raw)}>
            <BusyLabel busy={tidyBusy} idle="Tidy with Claude" doing="Sorting…" />
          </button>
        )}
        <button type="button" class="btn text sm" onClick={onClose}>Cancel</button>
      </div>
    </section>
  );
}

// Inline Tidy-up panel (when someone wants to paste a rough dump and let Claude split it).
function InlineTidy({ initialText, onClose, onRun, st }) {
  const [text, setText] = useState(initialText || '');
  const ref = useRef(null);
  useEffect(() => { if (ref.current) ref.current.focus(); }, []);
  const submit = (e) => { e.preventDefault(); if (text.trim()) onRun(text); };
  return (
    <form class="cv-card cv-help-in" onSubmit={submit} aria-label="Tidy up a long update">
      <header class="cv-card-head">
        <h3>Tidy up a long update</h3>
        <IconBtn label="Close" onClick={onClose}>{ICON.x}</IconBtn>
      </header>
      <p class="hint">Paste or type everything from today. Claude sorts it into lines under each heading, and you check them before anything is added.</p>
      <textarea ref={ref} rows={5} value={text} maxLength={TIDY_MAX} aria-label="Long update to sort"
        placeholder="e.g. Wired the LDR divider, got 5.8 V under the lamp, the base mount still wobbles past 70 deg, next we need to reprint the top bracket"
        onInput={(e) => setText(e.currentTarget.value)} />
      {text.length > TIDY_MAX - 500 && <small class="hint">{text.length.toLocaleString()} of {TIDY_MAX.toLocaleString()} characters</small>}
      <div class="cv-card-acts">
        <button type="submit" class="btn primary sm" disabled={st.s === 'busy' || !text.trim()} aria-busy={st.s === 'busy'}>
          <BusyLabel busy={st.s === 'busy'} idle="Sort into sections" doing="Sorting…" />
        </button>
        <button type="button" class="btn text sm" onClick={onClose}>Cancel</button>
        <ActNote st={st} />
      </div>
    </form>
  );
}

// Live section outline with quiet core-section completeness bar (laptop) or compact pill strip (phone).
function CanvasOutline({ sections, counts, activeSec, phone, onPickSection, onPhoto, onTidy, canPhoto }) {
  const prevCounts = useRef({});
  const popped = new Set();
  for (const s of sections) {
    const n = counts[s.key] || 0;
    const prev = prevCounts.current[s.key];
    if (prev !== undefined && prev === 0 && n > 0) popped.add(s.key);
    prevCounts.current[s.key] = n;
  }
  const core = sections.filter((s) => !['problems', 'blocked'].includes(s.key));
  const coreFilled = core.filter((s) => (counts[s.key] || 0) > 0).length;
  const pct = core.length ? coreFilled / core.length : 0;

  if (phone) {
    return (
      <div class="cv-outline-bar" role="navigation" aria-label="Note sections">
        <div class="cv-outline-chips">
          {sections.map((s) => {
            const n = counts[s.key] || 0;
            return (
              <button key={s.key} type="button"
                class={'cv-out-chip' + (n > 0 ? ' filled' : '') + (activeSec === s.key ? ' active' : '')}
                onClick={() => onPickSection(s)}>
                <span class={'cv-out-dot' + (popped.has(s.key) ? ' cv-dot-pop' : '')} aria-hidden="true" />
                <span>{compactLabel(s)}</span>
              </button>
            );
          })}
        </div>
      </div>
    );
  }

  return (
    <aside class="cv-outline" aria-label="In this note">
      <div class="cv-outline-top">
        <p class="cv-outline-head">In this note</p>
      </div>
      {coreFilled > 0 && core.length > 0 && (
        <div class="cv-prog-track" aria-hidden="true">
          <span class="cv-prog-fill" style={{ transform: `scaleX(${pct})` }} />
        </div>
      )}
      <ul class="cv-outline-list">
        {sections.map((s) => {
          const n = counts[s.key] || 0;
          return (
            <li key={s.key}>
              <button type="button"
                class={'cv-out-row' + (n > 0 ? ' filled' : '') + (activeSec === s.key ? ' active' : '')}
                onClick={() => onPickSection(s)}>
                <span class={'cv-out-dot' + (popped.has(s.key) ? ' cv-dot-pop' : '')} aria-hidden="true">
                  {n > 0 ? ICON.check : null}
                </span>
                <span class="cv-out-name">{short(s)}</span>
              </button>
            </li>
          );
        })}
      </ul>
      <div class="cv-outline-tools">
        {canPhoto && (
          <button type="button" class="cv-tool-btn" onClick={onPhoto}>
            {ICON.photo}<span>Add a photo</span>
          </button>
        )}
        <button type="button" class="cv-tool-btn" aria-label="Tidy up a long update" onClick={onTidy}>
          {ICON.tidy}<span>Tidy up</span>
        </button>
      </div>
    </aside>
  );
}

// ---------- The open writing area: cursor lands right here, help appears only as useful.
function OpenWriter({
  kind, sections, inputRef, pinnedSec, onClearPin, onFile, onSplitPaste, onTidyDirect, tidySt,
  onPhoto, canPhoto, onOpenTidy, note, onUndo, others, phone, narrow, hasLines,
  pausePrompt, onAcceptPrompt, onDismissPrompt, onTypingChange, initialText = '',
}) {
  const [text, setText] = useState(initialText);
  const [guess, setGuess] = useState(null);
  const [picked, setPicked] = useState(null);
  const [openPicker, setOpenPicker] = useState(false);
  const [longHintOff, setLongHintOff] = useState(false);
  const classifyT = useRef(0);

  useEffect(() => {
    if (initialText) {
      setText(initialText);
      onTypingChange(!!initialText.trim());
    }
  }, []);

  const blankPhone = phone && !hasLines;
  const maxGrow = blankPhone ? 0 : 220;

  useLayoutEffect(() => {
    const el = inputRef.current;
    if (!el) return undefined;
    grow(el, maxGrow);
    if (!el.parentNode || typeof ResizeObserver !== 'function') return undefined;
    const ro = new ResizeObserver(() => grow(el, maxGrow));
    ro.observe(el.parentNode);
    return () => ro.disconnect();
  }, [phone, hasLines, pinnedSec && pinnedSec.key, !text]);

  useEffect(() => {
    if (pinnedSec) { setPicked(pinnedSec); setOpenPicker(false); }
  }, [pinnedSec]);

  const guessed = (v) => {
    if (kind !== 'progress') return { sec: pinnedSec || sections[0], sure: true };
    const c = classify(v);
    if (!c.cat) return null;
    const mapped = sections.find((s) => s.key === (c.cat === 'decision' ? 'did' : c.cat)) || sections[0];
    return { sec: mapped, sure: c.sure };
  };

  const reclass = (v) => {
    clearTimeout(classifyT.current);
    const trimmed = v.trim();
    if (!trimmed) { setGuess(null); setLongHintOff(false); return; }
    if (/[\s.,!?;:]$/.test(v)) setGuess(guessed(v));
    else classifyT.current = setTimeout(() => setGuess(guessed(v)), CLASSIFY_MS);
  };
  useEffect(() => () => clearTimeout(classifyT.current), []);

  const cur = picked || (guess && guess.sec) || pinnedSec || (kind !== 'progress' ? sections[0] : null);
  const isSure = !!picked || !!pinnedSec || (guess && guess.sure);
  const trimmed = text.trim();
  const isLongSingle = trimmed.length >= LONG_PASTE && !longHintOff;

  const file = () => {
    const raw = text.trim();
    if (!raw) return;
    const many = splitPaste(raw);
    if (many) {
      onSplitPaste(many, raw);
      setText(''); setGuess(null); setPicked(null); setOpenPicker(false); setLongHintOff(false);
      onTypingChange(false);
      if (inputRef.current) inputRef.current.style.height = '';
      return;
    }
    const target = picked || pinnedSec || (guessed(raw) && guessed(raw).sec) || sections[0];
    onFile(target, formatLine(raw));
    setText('');
    setGuess(null);
    setOpenPicker(false);
    setLongHintOff(false);
    if (kind === 'progress') { setPicked(null); onClearPin(); }
    onTypingChange(false);
    if (inputRef.current) { inputRef.current.style.height = ''; inputRef.current.focus(); }
  };

  const handleInput = (e) => {
    const v = e.currentTarget.value;
    setText(v);
    reclass(v);
    grow(e.currentTarget, maxGrow);
    onTypingChange(!!v.trim());
  };

  const placeholder = pinnedSec
    ? (pinnedSec.key === 'next' || pinnedSec.key === 'actions'
      ? "What's next? One thing someone can pick up."
      : `Add to ${short(pinnedSec)}…`)
    : !hasLines
      ? (phone ? 'Start typing what happened…' : 'Start typing what you worked on, measured, or need to do next…')
      : (phone ? 'Write a line…' : 'Keep typing…');

  const adding = others.filter((p) => p.section === '+add');

  return (
    <div class={'cv-writer' + (!hasLines ? ' is-blank' : '') + (phone && hasLines ? ' is-dock' : '')}
      onClick={(e) => { if (!hasLines && !e.target.closest('button, a, textarea, input') && inputRef.current) inputRef.current.focus(); }}>
      <form class="cv-write-form" onSubmit={(e) => { e.preventDefault(); file(); }}>
        <div class="cv-write-row">
          {pinnedSec && !trimmed && (
            <button type="button" class="cv-pin-tag cv-chip-in" onClick={() => { setPicked(null); onClearPin(); if (inputRef.current) inputRef.current.focus(); }}
              title="Clear section filter" aria-label={`Writing in ${short(pinnedSec)}. Clear`}>
              <span>{short(pinnedSec)}</span>{ICON.x}
            </button>
          )}
          <textarea ref={inputRef} rows={1} class="cv-write-input" value={text}
            aria-label="Write a line for this note" aria-describedby={trimmed && cur ? 'cv-route-live' : undefined}
            enterKeyHint="send" spellcheck placeholder={placeholder}
            onInput={handleInput}
            onKeyDown={(e) => {
              if (isEnter(e) && !e.shiftKey) { e.preventDefault(); file(); }
              else if (e.key === 'Escape' && openPicker) { e.preventDefault(); setOpenPicker(false); }
            }}
            onBeforeInput={(e) => { if (isBreak(e)) { e.preventDefault(); file(); } }}
            onPaste={(e) => {
              const raw = e.clipboardData && e.clipboardData.getData('text/plain');
              const many = splitPaste(raw);
              if (many) { e.preventDefault(); onSplitPaste(many, raw); }
            }} />
          {!blankPhone && (
            <div class="cv-write-acts">
              {narrow && canPhoto && !trimmed && (
                <IconBtn cls="cv-mini-btn" label="Add a photo" onClick={onPhoto}>{ICON.photo}</IconBtn>
              )}
              {narrow && !trimmed && (
                <IconBtn cls="cv-mini-btn" label="Tidy up a long update" onClick={onOpenTidy}>{ICON.tidy}</IconBtn>
              )}
              {(trimmed || !phone) && (
                <button type="submit" class={'cv-send-btn' + (trimmed ? ' ready' : '')} disabled={!trimmed} aria-label="Add line">
                  {phone ? ICON.up : 'Add'}
                </button>
              )}
            </div>
          )}
        </div>

        <div class="cv-assist" id="cv-route-live" aria-live="polite">
          {trimmed && cur && (
            <RouteChips sections={sections} cur={cur} sure={isSure} open={openPicker}
              label={phone ? 'Under' : 'Goes under'}
              onOpen={() => setOpenPicker(true)}
              onPick={(c) => { setPicked(c); setOpenPicker(false); if (inputRef.current) inputRef.current.focus(); }} />
          )}
          {trimmed && !phone && !hasLines && <span class="cv-enter-hint" aria-hidden="true">Enter to add</span>}
        </div>

        {isLongSingle && (
          <div class="cv-helper cv-help-in" role="status">
            <span>Long update. Split into sections with Claude?</span>
            <button type="button" class="link-btn" disabled={tidySt.s === 'busy'} onClick={async () => {
              const ok = await onTidyDirect(trimmed);
              if (ok) {
                setText(''); setGuess(null); setOpenPicker(false); setLongHintOff(false);
                onTypingChange(false);
                if (inputRef.current) inputRef.current.style.height = '';
              }
            }}>
              {tidySt.s === 'busy' ? 'Sorting…' : 'Tidy up'}
            </button>
            <IconBtn label="Dismiss suggestion" onClick={() => setLongHintOff(true)}>{ICON.x}</IconBtn>
            {tidySt.s === 'error' && <p class="act-error" role="alert">{tidySt.msg}</p>}
          </div>
        )}

        {blankPhone && (
          <div class="cv-blank-bar">
            <div class="cv-blank-tools">
              {canPhoto && <button type="button" class="btn text sm" onClick={onPhoto}>{ICON.photo}Photo</button>}
              <button type="button" class="btn text sm" aria-label="Tidy up a long update" onClick={onOpenTidy}>{ICON.tidy}Tidy up</button>
            </div>
            {trimmed && <button type="submit" class="btn primary sm cv-blank-add">Add</button>}
          </div>
        )}
      </form>

      <div class="cv-live-slot" aria-live="polite">
        {!trimmed && pausePrompt && (
          <div class="cv-pause-prompt cv-help-in">
            <button type="button" class="cv-prompt-btn" onClick={() => onAcceptPrompt(pausePrompt.sec)}>
              <span class="cv-prompt-dot" aria-hidden="true" />
              <span>{pausePrompt.text}</span>
            </button>
            <IconBtn label="Hide writing prompts for this note" onClick={onDismissPrompt}>{ICON.x}</IconBtn>
          </div>
        )}
        {note && (
          <p class="cv-status cv-help-in" role="status">
            <span>{note.text}</span>
            {note.undo && <button type="button" class="link-btn" onClick={onUndo}>Undo</button>}
          </p>
        )}
        {!note && adding.length > 0 && (
          <p class="cv-here"><Faces list={adding} size={20} still /><span>{saying(adding, 'writing')}</span></p>
        )}
      </div>
    </div>
  );
}

// ---------- Main NoteCanvas component (works on both live Yjs docs and instant unsaved #/new drafts)
export function NoteCanvas({ d, body, room, here = [], up, photoRef, placeRef, initialWriterText = '', initialWriterSel = null, onRequestPhoto }) {
  const app = useApp();
  const narrow = useMedia('(max-width: 859px)');
  const phone = useMedia('(max-width: 760px)');
  const kind = d.kind;
  const v = useYVersion(body);
  const text = body.toString();
  const doc = useMemo(() => S.parse(text, kind), [v, body, kind]);

  const TYPE = useMemo(() => ({}), []), FILE = useMemo(() => ({}), []);
  const um = useMemo(() => new Y.UndoManager(body, { trackedOrigins: new Set([TYPE, FILE]) }), [body]);
  useEffect(() => () => um.destroy(), [um]);

  const pending = useRef(null), root = useRef(null), writeRef = useRef(null), photoIn = useRef(null), photoAfter = useRef(null);
  const rels = useRef(new Map());
  const [focusKey, setFocusKey] = useState(null);
  const [writerHasText, setWriterHasText] = useState(!!initialWriterText.trim());
  const [pinnedSec, setPinnedSec] = useState(null);
  const left = useRef(new Set());
  const [agedKeys, setAgedKeys] = useState(() => new Set());
  const [recentProblem, setRecentProblem] = useState(null);
  const [hidden, setHidden] = useState(readHidden);
  const [pauseOff, setPauseOff] = useState(() => readPauseOff(d.id || 'new'));
  const [pauseReady, setPauseReady] = useState(false);
  const [pend, setPend] = useState(null);
  const [note, setNote] = useState(null);
  const [asking, setAsking] = useState(null);
  const [tidyOpen, setTidyOpen] = useState(false);
  const [tidySeed, setTidySeed] = useState('');
  const [review, setReview] = useState(null);
  const [menu, setMenu] = useState(null);
  const [freshKey, setFreshKey] = useState(null);
  const [kb, setKb] = useState(0);
  const [runTidy, tidySt] = useAct();
  const noteT = useRef(0), freshT = useRef(0), pauseT = useRef(0), ageT = useRef(new Map());
  const menuBtnRef = useRef(null);

  useEffect(() => () => {
    clearTimeout(noteT.current);
    clearTimeout(freshT.current);
    clearTimeout(pauseT.current);
    ageT.current.forEach((t) => clearTimeout(t));
  }, []);

  // Reset pin when kind changes on #/new.
  useEffect(() => { setPinnedSec(null); }, [kind]);

  // Animate newly landed line with spring physics.
  useLayoutEffect(() => {
    if (!freshKey || !root.current) return;
    const el = root.current.querySelector('.cv-line.cv-land');
    if (el) springLand(el);
  }, [freshKey]);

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
  const say = (t, undo) => { clearTimeout(noteT.current); setNote({ text: t, undo }); noteT.current = setTimeout(() => setNote(null), 5000); };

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

  // Presence & remote carets
  const others = here.filter((p) => p.via === 'person' && p.editing);
  const caretsAt = useMemo(() => {
    const out = [];
    for (const p of others) {
      if (!p.caret || !p.caret.head) continue;
      try {
        const at = abs(Y.createRelativePositionFromJSON(p.caret.head));
        if (at !== null) out.push({ name: p.name, pc: personColor(p.name), at });
      } catch { /* older client */ }
    }
    return out;
  }, [others.map((p) => p.name + JSON.stringify(p.caret || null)).join(), v]);
  const caretsIn = (b) => caretsAt
    .filter((c) => c.at >= startOf(b) && c.at <= endOf(b))
    .map((c) => ({ ...c, off: b.type === 'item' ? Math.max(0, Math.min(c.at - b.textStart, b.text.length)) : c.at - b.start }));
  const typingIn = (...blocks) => caretsAt.find((c) => blocks.some((b) => b && c.at >= startOf(b) && c.at <= endOf(b)));

  // Focus placement after Yjs edits and initial focus on open
  useLayoutEffect(() => {
    const p = pending.current; if (!p || !root.current) return;
    pending.current = null;
    if (p.write) { if (writeRef.current) writeRef.current.focus(); return; }
    if (p.pend) { const el = root.current.querySelector('[data-pend]'); if (el) el.focus(); return; }
    const at = abs(p.rel); if (at === null) return;
    for (const el of root.current.querySelectorAll('[data-ts]')) {
      const ts = Number(el.dataset.ts);
      if (at >= ts && at <= ts + el.value.length) { el.focus(); el.setSelectionRange(at - ts, at - ts); return; }
    }
  });
  const [, redraw] = useState(0);
  const focusLater = (p) => { pending.current = p; redraw((n) => n + 1); };
  useEffect(() => {
    if (placeRef && placeRef.current && writeRef.current) {
      placeRef.current = false;
      writeRef.current.focus({ preventScroll: true });
      if (initialWriterSel && writeRef.current.value.length) {
        const [a, b] = initialWriterSel;
        writeRef.current.setSelectionRange(Math.min(a, writeRef.current.value.length), Math.min(b, writeRef.current.value.length));
      }
    }
  }, []);

  // Phone virtual keyboard height (visualViewport)
  useEffect(() => {
    const vv = window.visualViewport; if (!vv) return undefined;
    const f = () => { const gap = Math.max(0, window.innerHeight - vv.height - vv.offsetTop); setKb(gap > 80 ? Math.round(gap) : 0); };
    vv.addEventListener('resize', f); vv.addEventListener('scroll', f); f();
    return () => { vv.removeEventListener('resize', f); vv.removeEventListener('scroll', f); };
  }, []);

  // Broadcast section + caret awareness
  const sendT = useRef(0);
  const shareCaret = (el, key, field) => {
    if (!aw) return;
    clearTimeout(sendT.current);
    sendT.current = setTimeout(() => {
      if (document.activeElement !== el) return;
      const f = fresh(key); if (!f) return;
      const start = field === 'text' ? f.block.textStart : f.block.start;
      const json = (i) => Y.relativePositionToJSON(rel(i));
      setAware(aw, { caret: { anchor: json(start + el.selectionStart), head: json(start + el.selectionEnd) } });
    }, 50);
  };
  const enter = (where) => { if (aw) setAware(aw, { section: where }); };
  useEffect(() => () => { clearTimeout(sendT.current); if (aw && aw.getLocalState()) setAware(aw, { section: null, caret: null }); }, [aw]);
  const onFocusOut = (e) => { if (aw && !(e.relatedTarget && root.current && root.current.contains(e.relatedTarget))) setAware(aw, { section: null, caret: null }); };
  const onFocusIn = (e) => { if (aw && e.target === writeRef.current) setAware(aw, { section: '+add', caret: null }); };
  const onKeyDown = (e) => {
    const mod = /Mac|iPhone|iPad/.test(navigator.platform || '') ? e.metaKey : e.ctrlKey;
    if (mod && !e.altKey && e.key.toLowerCase() === 'z' && e.target !== writeRef.current) { e.preventDefault(); if (e.shiftKey) um.redo(); else um.undo(); }
    else if (mod && !e.altKey && e.key.toLowerCase() === 'y' && e.target !== writeRef.current) { e.preventDefault(); um.redo(); }
  };

  // Section counts & presence checks
  const counts = {};
  for (const s of doc.sections) {
    counts[s.key] = s.blocks.filter((b) => (b.type === 'item' ? !b.placeholder && !!b.text.trim() : !!b.text.trim())).length;
  }
  const hasLines = Object.values(counts).some((n) => n > 0);

  // Pause prompt timer: after 2200ms of quiet with an empty open line and >= 1 line in the note.
  const pausePrompt = useMemo(() => {
    if (!hasLines || draft || pauseOff) return null;
    const findEmpty = (k) => sections.find((s) => s.key === k && !(counts[s.key] > 0));
    const nextSec = findEmpty('next') || findEmpty('actions');
    if (nextSec) return { sec: nextSec, text: "What's next? One thing someone can pick up." };
    const resSec = findEmpty('results') || findEmpty('result');
    if (resSec) return { sec: resSec, text: 'Add a result? Like a reading, measurement, or how it turned out.' };
    const didSec = findEmpty('did');
    if (didSec) return { sec: didSec, text: 'What did you work on?' };
    const otherEmpty = sections.find((s) => !['problems', 'blocked'].includes(s.key) && !(counts[s.key] > 0));
    if (otherEmpty) return { sec: otherEmpty, text: `Still empty: ${short(otherEmpty)}.` };
    return null;
  }, [hasLines, draft, pauseOff, sections.map((s) => `${s.key}:${counts[s.key] || 0}`).join()]);

  useEffect(() => {
    clearTimeout(pauseT.current);
    setPauseReady(false);
    if (!pausePrompt || writerHasText || focusKey || tidyOpen || review || pinnedSec) return undefined;
    pauseT.current = setTimeout(() => setPauseReady(true), PAUSE_PROMPT_MS);
    return () => clearTimeout(pauseT.current);
  }, [pausePrompt && pausePrompt.sec.key, writerHasText, focusKey, tidyOpen, !!review, pinnedSec && pinnedSec.key, v]);

  // ---------- Editing existing lines
  const editLine = (key, el) => { const f = fresh(key); if (f && f.block.type === 'item') run(S.editItem(f.block, el.value)); };
  const editKept = (key, el) => { const f = fresh(key); if (f && f.block.type === 'raw') run(S.editRaw(f.block, el.value)); };
  const focusNextField = (el) => {
    const all = [...root.current.querySelectorAll('.cv-input')];
    const i = all.indexOf(el);
    if (all[i + 1]) all[i + 1].focus();
    else if (writeRef.current) writeRef.current.focus();
  };
  const enterIn = (key, el) => {
    const f = fresh(key); if (!f || f.block.type !== 'item') return;
    if (f.block.label) { focusNextField(el); return; }
    if (!f.block.text.trim()) {
      const who = typingIn(f.block); if (who) { say(`${who.name} is typing in that line. Try again when they're done.`); return; }
      run(S.removeItem(body.toString(), f.part, f.block));
      focusLater({ write: true });
      return;
    }
    if (el.selectionStart >= f.block.text.length) { setPend({ key }); focusLater({ pend: true }); return; }
    const r = S.splitItem(f.part, f.block, el.selectionStart);
    run(r.ops, r.textAt);
  };
  const lineKey = (key, e) => {
    const el = e.currentTarget;
    if (isEnter(e)) { e.preventDefault(); enterIn(key, el); return; }
    if (e.key === 'Backspace' && el.selectionStart === 0 && el.selectionEnd === 0 && !e.isComposing) {
      const f = fresh(key); if (!f || f.block.type !== 'item' || f.block.label) return;
      const prev = f.prev && f.prev.type === 'item' && !f.prev.label && !S.PHOTO.test(f.prev.text.trim()) ? f.prev : null;
      if (!prev && f.block.text) return;
      e.preventDefault();
      const who = typingIn(f.block, prev); if (who) { say(`${who.name} is typing in that line. Try again when they're done.`); return; }
      if (prev) { const j = S.joinUp(body.toString(), f.part, f.block, prev); run(j.ops, prev.textStart + j.caret); }
      else { run(S.removeItem(body.toString(), f.part, f.block)); focusLater({ write: true }); }
    }
  };
  const toLines = (items) => items.map((x) => ({
    sec: sections.find((s) => s.key === (x.cat === 'decision' ? 'did' : x.cat)) || sections[0],
    text: formatLine(x.text),
    done: x.done,
  }));
  const onPasteLines = (e) => {
    const raw = e.clipboardData && e.clipboardData.getData('text/plain');
    const many = splitPaste(raw);
    if (!many) return;
    e.preventDefault();
    setReview({ why: 'paste', items: toLines(many), raw });
  };
  const tick = (key) => { const f = fresh(key); if (f && f.block.type === 'item') run(S.toggle(f.block)); };
  const typePend = (el) => {
    const val = el.value.replace(/\n/g, ' ');
    if (!val || !pend) return;
    const f = fresh(pend.key);
    setPend(null); el.value = '';
    if (!f || f.block.type !== 'item') return;
    const r = S.insertAfter(f.part, f.block, val);
    run(r.ops, r.textAt + val.length);
  };

  // ---------- Filing lines, photos, and Tidy up
  const filed = (t) => { um.stopCapturing(); say(t, true); };
  const markFresh = (at) => {
    clearTimeout(freshT.current);
    const k = keyOf(at);
    setFreshKey(k);
    freshT.current = setTimeout(() => setFreshKey(null), 550);
    return k;
  };
  const fileOne = (sec, value) => {
    const now = body.toString(), r = S.addItem(now, S.parse(now, kind), sec.key, value);
    run(r.ops, null, FILE);
    if (r && typeof r.textAt === 'number') {
      const after = body.toString();
      const lineStart = after.lastIndexOf('\n', Math.max(0, r.textAt - 1)) + 1;
      const k = markFresh(lineStart);
      if (sec.key === 'results' || sec.key === 'result') {
        const old = ageT.current.get(k); if (old) clearTimeout(old);
        ageT.current.set(k, setTimeout(() => setAgedKeys((prev) => new Set([...prev, k])), FILED_NUDGE_MS));
      }
      if (sec.key === 'problems' || sec.key === 'blocked') setRecentProblem(k);
      else setRecentProblem(null);
    }
    filed(`Added under ${short(sec)}.`);
  };
  const fileMany = (list) => {
    um.stopCapturing();
    body.doc.transact(() => {
      for (const x of list) {
        const now = body.toString();
        apply(S.addItem(now, S.parse(now, kind), x.sec.key, formatLine(x.text), { done: !!x.done }).ops);
      }
    }, FILE);
    filed(list.length === 1 ? 'Added 1 line.' : `Added ${list.length} lines.`);
  };
  const undo = () => { um.undo(); say('Undone.'); };

  const callTidy = (rawText) => runTidy(async () => {
    const r = await fetch(`${app.relay}/api/p/${app.project.id}/tidy`, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + app.api.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind, text: rawText }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || `The relay answered ${r.status}.`);
    setTidyOpen(false);
    setReview({
      why: 'tidy',
      items: (j.items || []).map((x) => ({
        sec: sections.find((s) => s.name === x.section) || sections[0],
        text: formatLine(x.text),
      })),
    });
    return true;
  });

  const resultsSec = sections.find((s) => s.key === 'results' || s.key === 'result');
  const canPhoto = !!(resultsSec && (up || onRequestPhoto));
  const photoMd = (f) => `![${(f.caption || f.name.replace(/\.[^.]+$/, '')).replace(/[[\]]/g, '')}](attachment:${f.id})`;
  const insertPhoto = (f, afterKey) => {
    if (!isImage(f.type) || !resultsSec) return;
    const at = afterKey && fresh(afterKey), now = body.toString();
    run(at && at.block.type === 'item'
      ? S.insertAfter(at.part, at.block, photoMd(f)).ops
      : S.addItem(now, S.parse(now, kind), resultsSec.key, photoMd(f)).ops, null, FILE);
    filed(`Added a photo under ${short(resultsSec)}.`);
  };
  if (photoRef) photoRef.current = (f, docId) => { if (docId === d.id) insertPhoto(f); };
  const pickPhoto = (afterKey) => {
    if (!up && onRequestPhoto) { onRequestPhoto(); return; }
    photoAfter.current = afterKey || null;
    if (photoIn.current) photoIn.current.click();
  };
  const onPhotos = (e) => {
    const list = [...e.currentTarget.files], after = photoAfter.current; e.currentTarget.value = '';
    if (list.length && up) up.add(list, (f, docId) => { if (docId === d.id) insertPhoto(f, after); });
  };

  // ---------- Line actions (floating popover) & Ask a team
  const closeMenu = (restoreFocus) => {
    setMenu(null);
    if (restoreFocus && menuBtnRef.current) menuBtnRef.current.focus();
  };
  const moveTo = (sec) => {
    const m = menu; setMenu(null);
    const f = fresh(m.key); if (!f) return;
    const who = typingIn(f.block); if (who) { say(`${who.name} is typing in that line. Try again when they're done.`); return; }
    const movedText = f.block.text;
    const r = S.moveItem(body.toString(), kind, f.block, f.part.key, sec.key);
    if (!r) return;
    run(r.ops, null, FILE);
    const dest = S.sectionOf(S.parse(body.toString(), kind), sec.key);
    const landed = dest && S.itemsOf(dest).filter((i) => !i.placeholder && i.text === movedText).pop();
    if (landed) markFresh(landed.lineStart);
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
    const f = asking && fresh(asking.key);
    setAsking(null);
    setRecentProblem(null);
    if (f && f.block.type === 'item') {
      run([{ at: f.block.lineEnd, del: 0, ins: ` ([asked ${team(app, q.to).name}](#/request/${q.id}))` }], null, FILE);
    }
    say(`Sent to ${team(app, q.to).name}.`);
  };
  const ask = (key, t) => setAsking({ key, text: t, to: guessTeam(app, t) });

  // ---------- Line nudges: max 1 per section, never on unchecked Discord drafts, permanently dismissible.
  const hideNudge = (k) => { const next = new Set(hidden); next.add(k); setHidden(next); saveHidden(next); };
  const hasPhoto = (d.attached && d.attached.photos > 0) || /\]\(attachment:/.test(text);
  const nudgeFor = (sec, b, key) => {
    if (draft || (sec.key !== 'results' && sec.key !== 'result') || b.label || !b.text.trim() || S.PHOTO.test(b.text.trim()) || focusKey === key) return null;
    if (!left.current.has(key) && !agedKeys.has(key)) return null;
    const nid = d.id || 'new';
    if (!S.hasNumber(b.text) && !hidden.has(`${nid}:num:${b.text}`)) return 'num';
    if (VISIBLE.test(b.text) && !hasPhoto && canPhoto && !hidden.has(`${nid}:photo:${b.text}`)) return 'photo';
    return null;
  };

  const pickOutlineSection = (sec) => {
    setPinnedSec(sec);
    if (writeRef.current) {
      writeRef.current.focus();
      writeRef.current.scrollIntoView({ block: 'nearest' });
    }
  };

  // ---------- Rendering blocks and sections
  const kept = (b, where) => {
    const key = keyOf(b.start);
    return (
      <li key={key} class="cv-kept">
        <p class="cv-kept-label" aria-hidden="true">Kept as written</p>
        <Field value={b.text} ts={b.start} kept label="Text kept as written, in markdown"
          onText={(el) => editKept(key, el)}
          onCaret={(e) => shareCaret(e.currentTarget, key, 'start')}
          onFocus={(e) => { setFocusKey(key); enter(where); shareCaret(e.currentTarget, key, 'start'); }}
          onBlur={() => setFocusKey(null)}
          carets={caretsIn(b)} />
      </li>
    );
  };

  const renderLine = (sec, b, visible, nudged) => {
    const key = keyOf(b.lineStart);
    const n = visible.indexOf(b) + 1;
    const photo = S.PHOTO.test(b.text.trim());
    const nudge = nudged.done ? null : nudgeFor(sec, b, key);
    if (nudge) nudged.done = true;
    const links = focusKey === key ? [] : S.linksIn(b.text);
    const showAsk = (sec.key === 'problems' || sec.key === 'blocked') && !draft && b.text.trim()
      && !/\(\[asked /.test(b.tail || '') && (focusKey === key || recentProblem === key);
    const isMenuOpen = menu && menu.key === key;
    const nid = d.id || 'new';

    const out = [
      <li key={key} class={'cv-line' + (b.check !== null ? ' cv-check' : '') + (b.check === 'x' ? ' is-done' : '') + (b.label ? ' labeled' : '') + (freshKey === key ? ' cv-land' : '')}>
        <div class="cv-row">
          {b.check !== null
            ? <label class="cv-boxwrap"><input type="checkbox" class="cv-box" checked={b.check === 'x'} onChange={() => tick(key)} aria-label={`Done: ${b.text.trim().slice(0, 80)}`} /></label>
            : b.num !== null ? <span class="cv-num" aria-hidden="true">{b.num}.</span>
            : !b.label && <span class="cv-dot" aria-hidden="true" />}
          {b.label && <span class="cv-label">{b.label}</span>}
          {photo
            ? <PhotoLine d={d} text={b.text} />
            : <Field value={b.text} ts={b.textStart} label={b.label || `${short(sec)}, line ${n} of ${visible.length}`}
                onText={(el) => editLine(key, el)}
                onKey={(e) => lineKey(key, e)}
                onPaste={onPasteLines}
                onBefore={(e) => { if (isBreak(e)) { e.preventDefault(); enterIn(key, e.currentTarget); } }}
                onCaret={(e) => shareCaret(e.currentTarget, key, 'text')}
                onFocus={(e) => { setFocusKey(key); enter(sec.key); shareCaret(e.currentTarget, key, 'text'); }}
                onBlur={() => { left.current.add(key); setFocusKey(null); }}
                carets={caretsIn(b)} />}
          {!b.label && sec.key !== 'top' && (
            <div class="cv-more-wrap">
              <IconBtn cls="cv-more" label="Line actions" expanded={isMenuOpen}
                onClick={(e) => {
                  menuBtnRef.current = e.currentTarget;
                  setMenu(isMenuOpen ? null : { key, sec: sec.key, text: b.text.trim() });
                }}>
                {ICON.more}
              </IconBtn>
              {isMenuOpen && (
                <LinePopover anchorRef={menuBtnRef} menu={menu} sections={sections} canPhoto={canPhoto}
                  onClose={closeMenu} onMove={moveTo} onDelete={del}
                  onAsk={() => { const m = menu; setMenu(null); ask(m.key, m.text); }}
                  onPhoto={() => { const m = menu; setMenu(null); pickPhoto(m.key); }} />
              )}
            </div>
          )}
        </div>
        {(b.tail || links.length > 0) && (
          <div class="cv-links">
            {links.map((u) => <a key={u} href={u} target="_blank" rel="noopener noreferrer">{hostOf(u)}</a>)}
            {tailLinks(b.tail).map((l) => (
              <a key={l.url} href={l.url} {...(l.url.startsWith('#') ? {} : { target: '_blank', rel: 'noopener noreferrer' })}>{l.label}</a>
            ))}
          </div>
        )}
        {showAsk && (
          <div class="cv-nudge cv-help-in" role="status">
            <button type="button" class="link-btn" onMouseDown={(e) => e.preventDefault()} onClick={() => ask(key, b.text.trim())}>Ask a team for help</button>
          </div>
        )}
        {nudge === 'num' && (
          <div class="cv-nudge cv-help-in" role="status">
            <button type="button" class="link-btn" onClick={() => {
              const el = root.current && root.current.querySelector(`[data-ts="${b.textStart}"]`);
              if (el) { el.focus(); el.setSelectionRange(el.value.length, el.value.length); }
            }}>Add the number?</button>
            <span>Like volts, degrees, or seconds.</span>
            <IconBtn label="Hide this tip" onClick={() => hideNudge(`${nid}:num:${b.text}`)}>{ICON.x}</IconBtn>
          </div>
        )}
        {nudge === 'photo' && (
          <div class="cv-nudge cv-help-in" role="status">
            <button type="button" class="link-btn" onClick={() => pickPhoto(key)}>Add a photo?</button>
            <span>Like the wiring or the print.</span>
            <IconBtn label="Hide this tip" onClick={() => hideNudge(`${nid}:photo:${b.text}`)}>{ICON.x}</IconBtn>
          </div>
        )}
      </li>,
    ];

    if (pend && pend.key === key) {
      out.push(
        <li key={key + '-new'} class={'cv-line' + (sec.check ? ' cv-check' : '')}>
          <div class="cv-row">
            {sec.check
              ? <span class="cv-boxwrap"><input type="checkbox" class="cv-box" disabled aria-hidden="true" tabIndex={-1} /></span>
              : sec.numbered ? <span class="cv-num" aria-hidden="true">{(b.num || 0) + 1}.</span>
              : <span class="cv-dot" aria-hidden="true" />}
            <span class="cv-field">
              <textarea rows={1} class="cv-input" data-pend aria-label={`New line in ${short(sec)}`} enterKeyHint="next"
                onInput={(e) => { if (!e.isComposing) typePend(e.currentTarget); }}
                onCompositionEnd={(e) => typePend(e.currentTarget)}
                onBeforeInput={(e) => { if (isBreak(e)) { e.preventDefault(); setPend(null); focusLater({ write: true }); } }}
                onKeyDown={(e) => {
                  if (isEnter(e)) { e.preventDefault(); setPend(null); focusLater({ write: true }); }
                  else if (e.key === 'Backspace' && !e.currentTarget.value) { e.preventDefault(); setPend(null); focusLater({ rel: rel(b.textEnd) }); }
                }}
                onBlur={(e) => { const el = e.currentTarget; setTimeout(() => { if (document.activeElement !== el && !el.value) setPend(null); }, 0); }} />
            </span>
          </div>
        </li>,
      );
    }
    return out;
  };

  const renderSection = (sec) => {
    const visibleItems = sec.blocks.filter((b) => b.type === 'item' && !b.placeholder);
    const hasRaw = sec.blocks.some((b) => b.type === 'raw');
    const people = others.filter((p) => p.section === sec.key);
    if (!visibleItems.length && !hasRaw && !people.length) return null;
    const nudged = { done: false };
    const hid = 'cv-h-' + sec.key;
    return (
      <section key={'s-' + sec.key} class="cv-sec cv-sec-in" aria-labelledby={hid}>
        <header class="cv-sec-head">
          <h2 id={hid}>{sec.name}</h2>
          {people.length > 0 && <span class="cv-here"><Faces list={people} size={18} still /><span>{saying(people, 'editing')}</span></span>}
        </header>
        <ul class="cv-lines">
          {sec.blocks.map((b) => (b.type === 'raw' ? kept(b, sec.key) : b.placeholder ? null : renderLine(sec, b, visibleItems, nudged)))}
        </ul>
      </section>
    );
  };

  const renderOther = (part) => {
    const name = part.type === 'footer' ? 'From Discord' : part.type === 'top' ? 'Details' : part.title;
    const blocks = part.blocks || [{ type: 'raw', start: part.start, end: part.end, text: part.text }];
    const visibleItems = blocks.filter((x) => x.type === 'item' && !x.placeholder);
    if (!visibleItems.length && !blocks.some((b) => b.type === 'raw')) return null;
    const list = (
      <ul class="cv-lines">
        {blocks.map((b) => (b.type === 'raw' ? kept(b, null) : b.placeholder ? null : renderLine({ key: 'top', name, check: false }, b, visibleItems, { done: true })))}
      </ul>
    );
    if (part.type === 'footer') return <details key="footer" class="fold cv-fold"><summary>From Discord</summary>{list}</details>;
    return (
      <section key={'k-' + keyOf(blocks[0] ? startOf(blocks[0]) : 0)} class="cv-sec other" aria-label={name}>
        {part.type !== 'top' && <header class="cv-sec-head"><h2>{name}</h2></header>}
        {list}
      </section>
    );
  };

  const activeSec = pinnedSec ? pinnedSec.key : null;

  return (
    <div class={'cv' + (kb ? ' kb' : '') + (phone && hasLines ? ' has-dock' : '') + (phone && focusKey ? ' editing-line' : '')}
      ref={root} onFocusOut={onFocusOut} onFocusIn={onFocusIn} onKeyDown={onKeyDown}
      style={kb ? { '--kb': kb + 'px' } : undefined}>

      {narrow && (
        <CanvasOutline sections={sections} counts={counts} activeSec={activeSec} phone
          onPickSection={pickOutlineSection} onPhoto={() => pickPhoto(null)}
          onTidy={() => { setTidySeed(''); setTidyOpen(true); }} canPhoto={canPhoto} />
      )}

      <div class="cv-grid">
        <div class="cv-main">
          {doc.parts
            .filter((p) => p.type !== 'top' || p.blocks.length)
            .map((p) => (p.type === 'section' ? renderSection(p) : renderOther(p)))}

          {review && (
            <InlineReview review={review} sections={sections} onClose={() => setReview(null)} onAdd={fileMany}
              onTidyRaw={callTidy} tidyBusy={tidySt.s === 'busy'} />
          )}
          {tidyOpen && !review && (
            <InlineTidy initialText={tidySeed} onClose={() => setTidyOpen(false)} onRun={callTidy} st={tidySt} />
          )}

          <OpenWriter
            kind={kind} sections={sections} inputRef={writeRef} pinnedSec={pinnedSec}
            onClearPin={() => setPinnedSec(null)} onFile={fileOne}
            onSplitPaste={(many, raw) => setReview({ why: 'paste', items: toLines(many), raw })}
            onTidyDirect={callTidy} tidySt={tidySt}
            onPhoto={() => pickPhoto(null)} canPhoto={canPhoto}
            onOpenTidy={() => { setTidySeed(''); setTidyOpen(true); }}
            note={note} onUndo={undo} others={others} phone={phone} narrow={narrow} hasLines={hasLines}
            pausePrompt={pauseReady ? pausePrompt : null}
            onAcceptPrompt={(sec) => { setPinnedSec(sec); setPauseReady(false); if (writeRef.current) writeRef.current.focus(); }}
            onDismissPrompt={() => { setPauseOff(true); setPauseReady(false); savePauseOff(d.id || 'new'); }}
            onTypingChange={setWriterHasText}
            initialText={initialWriterText}
          />
        </div>

        {!narrow && (
          <CanvasOutline sections={sections} counts={counts} activeSec={activeSec} phone={false}
            onPickSection={pickOutlineSection} onPhoto={() => pickPhoto(null)}
            onTidy={() => { setTidySeed(''); setTidyOpen(true); }} canPhoto={canPhoto} />
        )}
      </div>

      <input ref={photoIn} type="file" accept="image/*" multiple hidden onChange={onPhotos} />
      <NewRequestDialog open={!!asking} onClose={() => setAsking(null)}
        to={asking ? asking.to : ''} title={asking ? asking.text.slice(0, 140) : ''}
        text={asking ? `From ${d.title || 'this note'}, under Problems and blockers.` : ''} onSent={asked} />
    </div>
  );
}

export { NoteCanvas as SectionEditor };
