// Shared parts. The project's own drawings come first:
//   Mark       four solar cells around the sun, the way the tracker's light sensor sees it when the
//              panel points straight at the sun. The portal's logo and favicon.
//   TeamGlyph  the project's teams as cells with one filled (glyph.js lays out 1 to 6): a team is shown
//              by its cell's position (with three teams: Software top left, Circuitry top right, CAD the
//              wide bottom cell) and its color, so color is never the only signal.
//   Avatar     a person is a wafer (a square cell with its corners cut round, the shape of a
//              monocrystalline solar cell); an agent is a round ingot.
// Then the controls every page uses: buttons with in-place results, fields, tabs, dialogs, and the
// composer for chat, replies, and comments.
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { useApp, href, pageOf, settled, useLate } from './state.jsx';
import { initial, ms } from './util.js';
import { glyphCells } from './glyph.js';

// The logo is the tracker's light sensor: four cells in a 32 grid, 12 wide with a 2 gap, each with its
// corner nearest the center cut, so the four leave a diamond where they meet. It stays four cells
// whatever the number of teams.
const CELL = glyphCells(4).map((c) => c[0]);

export function Mark({ size = 28, title }) {
  return (
    <svg class="mark" width={size} height={size} viewBox="0 0 32 32" role={title ? 'img' : undefined} aria-label={title} aria-hidden={title ? undefined : 'true'}>
      {CELL.map((d, i) => <path key={i} d={d} fill="currentColor" />)}
      <circle cx="16" cy="16" r="4.6" fill="var(--sun)" />
    </svg>
  );
}

export function team(app, id) { return app.project.teams.find((t) => t.id === id) || { id, name: id, color: '#888' }; }
const slot = (app, id) => app.project.teams.findIndex((t) => t.id === id);

// One team's cell lit in its color, one cell per team. With all=true every cell is lit in ink: the
// whole project.
export function TeamGlyph({ id, size = 16, all }) {
  const app = useApp(), at = slot(app, id), teams = app.project.teams;
  return (
    <svg class="glyph" width={size} height={size} viewBox="0 0 32 32" aria-hidden="true">
      {glyphCells(teams.length).flatMap((paths, i) => {
        const t = teams[i], on = all || i === at;
        return paths.map((d, j) => <path key={i + '-' + j} d={d} class={on ? 'on' : 'off'} style={on && t && !all ? { '--team': t.color } : undefined} />);
      })}
    </svg>
  );
}

// A team named with its glyph: plain words, no colored pill (the glyph carries the color).
export function TeamTag({ id, link = true }) {
  const app = useApp(), t = team(app, id);
  const inner = <><TeamGlyph id={id} /><span>{t.name}</span></>;
  return link ? <a class="tag" href={href('team/' + t.id)}>{inner}</a> : <span class="tag">{inner}</span>;
}
export function TeamTags({ ids, none = 'All teams', link = false }) {
  if (!ids || !ids.length) return <span class="tag none">{none}</span>;
  return <span class="tags">{ids.map((t) => <TeamTag key={t} id={t} link={link} />)}</span>;
}

// Person colors: four hues that sit between the sun amber, red, green, and the four team colors, so a
// live person's caret, selection, and face never read as a team or a state. Colors are handed out on
// each screen from who is here right now (assignColors, from the project index's presence, in the
// order people arrived): each new person gets the first color nobody here has, and keeps it while they
// stay, so two people here never share one unless more than four are here. Past four, or for someone
// who isn't here (an arrival tint from a person who already left), a hash of the verified name picks.
export const PERSON_COLORS = 4;
function hashColor(name) {
  let h = 2166136261;
  for (const ch of String(name || '')) { h ^= ch.codePointAt(0); h = Math.imul(h, 16777619); }
  return (h >>> 0) % PERSON_COLORS;
}
const given = new Map();     // verified name -> color, for the people here now
export function assignColors(names) {
  const now = new Set(names);
  for (const n of [...given.keys()]) if (!now.has(n)) given.delete(n);
  for (const n of names) {
    if (given.has(n)) continue;
    const used = new Set(given.values());
    let c = 0; while (c < PERSON_COLORS && used.has(c)) c++;
    given.set(n, c < PERSON_COLORS ? c : hashColor(n));
  }
}
export function personColor(name) { return given.has(name) ? given.get(name) : hashColor(name); }

// Class for something an author just added or changed, tinted in their person color for a moment
// (agents' changes get a plain tint).
export const arrivedClass = (a) => ' arrived' + (a && a.via !== 'agent' ? ' pc' + personColor(a.name) : '');

// live: the person is here right now, so the wafer takes their person color (agents stay ink).
// liveName: the verified name their color goes by, when the name shown is their profile name.
export function Avatar({ name, via, size = 28, title, live, liveName, cls = '' }) {
  const pc = live && via !== 'agent' ? ' live pc' + personColor(liveName || name) : '';
  return (
    <span class={'avatar' + (via === 'agent' ? ' agent' : '') + pc + (cls ? ' ' + cls : '')} style={{ '--s': size + 'px' }} title={title || name + (via === 'agent' ? ' (agent)' : '')} aria-hidden={title ? undefined : 'true'}>
      {initial(name)}
    </span>
  );
}

export function Who({ a, short }) {
  if (!a) return null;
  return <span class="who">{a.name}{a.via === 'agent' && <span class="agent-tag" title={a.label ? `Agent: ${a.label}` : 'Agent'}>{short ? 'agent' : `agent${a.label ? ': ' + a.label : ''}`}</span>}</span>;
}

// A state as a glyph before its word, never a colored pill: open, claimed, resolved, decided,
// pending, pass, fail, blocked, archived.
// lk-half, lk-fill, and lk-check are the parts that move when a state changes in front of someone
// (motion.css: the half fill grows from the center, the fill fades in, the check draws).
const LOCK = {
  open: <circle cx="10" cy="10" r="6.25" fill="none" stroke="currentColor" stroke-width="1.75" />,
  claimed: <><circle cx="10" cy="10" r="6.25" fill="none" stroke="currentColor" stroke-width="1.75" /><path class="lk-half" d="M10 3.75a6.25 6.25 0 0 1 0 12.5z" fill="currentColor" /></>,
  done: <><circle class="lk-fill" cx="10" cy="10" r="7" fill="currentColor" /><path class="lk-check" pathLength="1" d="M6.75 10.25l2.25 2.25 4.25-4.75" fill="none" stroke="var(--on-state)" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" /></>,
  fail: <><circle cx="10" cy="10" r="7" fill="currentColor" /><path d="M7.5 7.5l5 5M12.5 7.5l-5 5" fill="none" stroke="var(--on-state)" stroke-width="1.9" stroke-linecap="round" /></>,
  pending: <circle cx="10" cy="10" r="6.25" fill="none" stroke="currentColor" stroke-width="1.75" stroke-dasharray="2.6 2.3" />,
  blocked: <><path d="M7.1 3h5.8L17 7.1v5.8L12.9 17H7.1L3 12.9V7.1z" fill="currentColor" /><path d="M6.75 10h6.5" stroke="var(--on-state)" stroke-width="1.9" stroke-linecap="round" /></>,
  archived: <path d="M3.5 5.5h13v3h-13zM4.75 8.5v7h10.5v-7M8 11.5h4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" />,
};
const TONE = { done: 'ok', fail: 'bad', blocked: 'bad' };
// The glyph animates only when its state changes while it is on screen (open to claimed, claimed to
// done), or when fresh is set (ActNote's "Saved"). The svg is keyed on the state, so it plays once.
export function Lockup({ state, children, fresh }) {
  const was = useRef({ state, moved: false });
  if (was.current.state !== state) was.current = { state, moved: true };
  const moved = fresh || was.current.moved;
  return <span class={'lockup ' + (TONE[state] || '')}><svg key={state} class={moved ? 'lk-in' : undefined} width="20" height="20" viewBox="0 0 20 20" aria-hidden="true">{LOCK[state] || LOCK.open}</svg><span>{children}</span></span>;
}

// A button label that swaps while busy ("Send" to "Sending…") without changing the button's width: both
// labels sit in one grid cell, and the one not shown only holds the space.
export function BusyLabel({ busy, idle, doing }) {
  return <span class="swap"><span>{busy ? doing : idle}</span><span class="swap-hold" aria-hidden="true">{busy ? idle : doing}</span></span>;
}

export function Empty({ title, children, action }) {
  return <div class="empty"><p class="empty-title">{title}</p>{children && <p>{children}</p>}{action}</div>;
}

// Still blocks in the shape of what is loading. No shimmer: the step is named in words beside it.
export function Skel({ w = '100%', h = 12, r }) {
  return <span class={'skel' + (r ? ' round' : '')} style={{ width: w, height: h + 'px' }} aria-hidden="true" />;
}
export function SkelRows({ n = 3, label }) {
  return (
    <div class="skel-rows" aria-busy="true">
      {label && <p class="sr-only">{label}</p>}
      {Array.from({ length: n }, (_, i) => <div class="skel-row" key={i}><Skel w="28px" h={28} r /><div><Skel w={['62%', '48%', '56%'][i % 3]} h={14} /><Skel w={['38%', '30%', '44%'][i % 3]} h={12} /></div></div>)}
    </div>
  );
}

// Run an action and show its result where the person pressed: "Saved" beside the button for three
// seconds, or the error under it until the next try.
export function useAct() {
  const [st, setSt] = useState({ s: 'idle', msg: '' });
  const t = useRef(0);
  useEffect(() => () => clearTimeout(t.current), []);
  const run = async (fn, done = '') => {
    clearTimeout(t.current); setSt({ s: 'busy', msg: '' });
    try {
      const r = await fn();
      setSt({ s: done ? 'done' : 'idle', msg: done });
      if (done) t.current = setTimeout(() => setSt({ s: 'idle', msg: '' }), ms('--note', 3000));
      return r;
    } catch (e) { setSt({ s: 'error', msg: e.message || String(e) }); return undefined; }
  };
  return [run, st];
}
export function ActNote({ st }) {
  if (st.s === 'done') return <span class="act-note ok" role="status"><Lockup state="done" fresh>{st.msg}</Lockup></span>;
  if (st.s === 'error') return <p class="act-error" role="alert">{st.msg}</p>;
  return <span class="act-note" role="status" />;
}

// useLeaving: true while a closed dialog plays its exit, so its contents stay in it instead of the box
// fading out empty. It is decided during render: the render where open turns false still counts as
// leaving, so the contents never unmount for a frame. They go when the dialog's opacity transition
// ends (or --sp-out plus 50ms, if no transitionend comes). With reduced motion --sp-out is 0 and they
// go at once. ref is the <dialog>.
export function useLeaving(open, ref) {
  const [leaving, setLeaving] = useState(false), [, bump] = useState(0), was = useRef(open);
  const closing = !open && was.current;
  useLayoutEffect(() => {
    const wasOpen = was.current; was.current = open;
    if (open || !wasOpen) { setLeaving(false); return undefined; }
    const out = ms('--sp-out'), d = ref && ref.current;
    if (!(out > 0) || !d) { setLeaving(false); bump((n) => n + 1); return undefined; }
    setLeaving(true);
    let t = 0;
    const end = () => { clearTimeout(t); d.removeEventListener('transitionend', onEnd); setLeaving(false); };
    const onEnd = (e) => { if (e.target === d && !e.pseudoElement && e.propertyName === 'opacity') end(); };
    d.addEventListener('transitionend', onEnd);
    t = setTimeout(end, out + 50);
    return () => { clearTimeout(t); d.removeEventListener('transitionend', onEnd); };
  }, [open]);
  return leaving || closing;
}

export function Dialog({ open, onClose, title, children, wide }) {
  const ref = useRef(null), down = useRef(false);
  // Layout effect, so the dialog opens and closes before the next paint.
  useLayoutEffect(() => {
    const d = ref.current; if (!d) return;
    if (open && !d.open) d.showModal();
    if (!open && d.open) d.close();
  }, [open]);
  const leaving = useLeaving(open, ref);
  return (
    <dialog ref={ref} class={'dialog' + (wide ? ' wide' : '')} onClose={onClose} onCancel={(e) => { e.preventDefault(); onClose(); }}
      onPointerDown={(e) => { down.current = e.target === ref.current; }} onClick={(e) => { if (e.target === ref.current && down.current) onClose(); }} aria-labelledby={open ? 'dialog-title' : undefined}>
      {(open || leaving) && <div class="dialog-body">
        <header><h2 id="dialog-title">{title}</h2><IconBtn label="Close" onClick={onClose}>{ICON.x}</IconBtn></header>
        {children}
      </div>}
    </dialog>
  );
}

export function IconBtn({ label, onClick, children, pressed, expanded, cls = '', tabIndex }) {
  return <button type="button" class={'icon-btn ' + cls} aria-label={label} title={label} aria-pressed={pressed} aria-expanded={expanded} tabIndex={tabIndex} onClick={onClick}>{children}</button>;
}

// Text options with an underline on the chosen one (radio buttons underneath, so arrow keys work).
export function Options({ value, onChange, options, label, name }) {
  return (
    <div class="options" role="radiogroup" aria-label={label}>
      {options.map(([k, l]) => (
        <label key={k} class={value === k ? 'on' : ''}>
          <input type="radio" name={name} checked={value === k} onChange={() => onChange(k)} />{l}
        </label>
      ))}
    </div>
  );
}

// people: also list who is on each team already (from the index), to help someone new pick.
export function TeamPicker({ value, onChange, multiple = true, name = 'teams', people }) {
  const app = useApp();
  const members = (id) => (people && app.ix ? Object.values(app.ix.people).filter((p) => (p.teams || []).includes(id)).map((p) => p.name) : []);
  return (
    <div class="team-picker" role="group">
      {app.project.teams.map((t) => {
        const on = value.includes(t.id), who = members(t.id);
        return (
          <label class={'team-option' + (on ? ' on' : '')} key={t.id}>
            <input type={multiple ? 'checkbox' : 'radio'} name={name} checked={on}
              onChange={() => onChange(multiple ? (on ? value.filter((x) => x !== t.id) : [...value, t.id]) : [t.id])} />
            <TeamGlyph id={t.id} size={24} />
            <span class="team-option-text"><b>{t.name}</b><small>{t.owns}</small>
              {people && <small class="team-option-people">{who.length ? `${who.length === 1 ? '1 member' : who.length + ' members'}: ${who.length > 3 ? who.slice(0, 3).join(', ') + ', and more' : who.join(', ')}` : 'No members yet'}</small>}</span>
            <span class="team-check" aria-hidden="true">{ICON.check}</span>
          </label>
        );
      })}
    </div>
  );
}

// Text box with @mention autocomplete. Enter sends, Shift+Enter starts a new line, Esc cancels.
export function Composer({ placeholder, onSend, initial: init = '', submitLabel = 'Send', onCancel, onTyping, autoFocus, compact, label }) {
  const app = useApp();
  const [text, setText] = useState(init);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [menu, setMenu] = useState(null);     // { start, items, at }
  const ta = useRef(null);
  useEffect(() => { if (autoFocus && ta.current) ta.current.focus(); }, []);
  useEffect(() => { grow(ta.current); }, [text]);

  const options = () => {
    const people = Object.values(app.ix.people).filter((p) => p.key !== app.me.key).map((p) => ({ label: p.name, insert: p.name, hint: (p.teams || []).map((t) => team(app, t).name).join(', '), kind: 'person' }));
    const teams = app.project.teams.map((t) => ({ label: t.name, insert: t.name, hint: 'Everyone on ' + t.name, kind: 'team', id: t.id }));
    return [...people, ...teams, { label: 'everyone', insert: 'everyone', hint: 'Everyone on the project', kind: 'all' }];
  };
  const onInput = (e) => {
    const v = e.currentTarget.value; setText(v); setErr('');
    if (onTyping) onTyping(true);
    const caret = e.currentTarget.selectionStart, before = v.slice(0, caret), m = /(^|\s)@([^\s@]{0,24})$/.exec(before);
    if (m) {
      const q = m[2].toLowerCase(), items = options().filter((o) => o.label.toLowerCase().includes(q)).slice(0, 6);
      setMenu(items.length ? { start: caret - m[2].length - 1, items, at: 0 } : null);
    } else setMenu(null);
  };
  // The box and the cursor change together, right now: moving the cursor later (on the next frame)
  // can land it in the wrong place if typing has already continued.
  const pick = (o) => {
    const el = ta.current, caret = el.selectionStart, v = el.value;
    const next = v.slice(0, menu.start) + '@' + o.insert + ' ' + v.slice(caret), pos = menu.start + o.insert.length + 2;
    el.value = next; el.focus(); el.setSelectionRange(pos, pos);
    setText(next); setMenu(null);
  };
  // A new message: the box empties as soon as Send is pressed, so anything typed while it is on its
  // way stays; if the send fails, the message goes back in the box, before whatever was typed since.
  // Editing (the box opened with text in it, like editing your own message): the text stays put and the
  // box is locked until the save finishes. Cancel alone doesn't mean editing: chat's reply box has it.
  const keep = !!init;
  const send = async () => {
    const t = text.trim(); if (!t || busy) return;
    setBusy(true); setErr(''); setMenu(null);
    if (!keep) setText('');
    if (onTyping) onTyping(false);
    try { await onSend(t); }
    catch (e) { setErr(e.message || String(e)); if (!keep) setText((now) => (now.trim() ? t + ' ' + now : t)); }
    finally { setBusy(false); requestAnimationFrame(() => ta.current && ta.current.focus()); }
  };
  const onKeyDown = (e) => {
    if (menu) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); const n = menu.items.length; setMenu({ ...menu, at: (menu.at + (e.key === 'ArrowDown' ? 1 : n - 1)) % n }); return; }
      if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); pick(menu.items[menu.at]); return; }
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setMenu(null); return; }
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); }
    if (e.key === 'Escape' && onCancel) { e.preventDefault(); e.stopPropagation(); onCancel(); }
  };
  const listId = useRef('mention-' + Math.random().toString(36).slice(2, 8)).current;
  return (
    <div class={'composer' + (compact ? ' compact' : '')}>
      {menu && (
        <ul class="menu mention-menu" role="listbox" id={listId}>
          {menu.items.map((o, i) => (
            <li key={o.label} id={listId + '-' + i} role="option" aria-selected={i === menu.at} class={i === menu.at ? 'on' : ''} onMouseDown={(e) => { e.preventDefault(); pick(o); }}>
              {o.kind === 'team' ? <TeamGlyph id={o.id} size={20} /> : o.kind === 'all' ? <TeamGlyph all size={20} /> : <Avatar name={o.label} size={20} />}<b>{o.label}</b><span>{o.hint}</span>
            </li>
          ))}
        </ul>
      )}
      <div class="composer-box">
        <textarea ref={ta} rows={1} value={text} placeholder={placeholder} onInput={onInput} onKeyDown={onKeyDown}
          onBlur={() => { setTimeout(() => setMenu(null), 120); if (onTyping) onTyping(false); }} maxLength={4000} aria-label={label || placeholder} readOnly={keep && busy}
          role="combobox" aria-expanded={!!menu} aria-controls={menu ? listId : undefined} aria-autocomplete="list" aria-activedescendant={menu ? `${listId}-${menu.at}` : undefined} />
        <div class="composer-actions">
          {onCancel && <button type="button" class="btn text" onClick={onCancel}>Cancel</button>}
          <button type="button" class="btn primary" disabled={busy || !text.trim()} aria-busy={busy} onClick={send}><BusyLabel busy={busy} idle={submitLabel} doing={submitLabel === 'Save' ? 'Saving…' : 'Sending…'} /></button>
        </div>
      </div>
      {err && <p class="act-error" role="alert">{err}</p>}
    </div>
  );
}
export function grow(el, max = 260) { if (!el) return; el.style.height = 'auto'; el.style.height = Math.min(el.scrollHeight + 2, max) + 'px'; }

// Names for live lines: "Kai", "Kai's agent (Claude)". Every name here came from the relay.
export const liveName = (p) => (p.via === 'agent' ? `${p.name}'s agent${p.label ? ` (${p.label})` : ''}` : p.name);
export function saying(list, verb) {
  const n = list.map(liveName);
  if (n.length === 1) return `${n[0]} is ${verb}`;
  if (n.length === 2) return `${n[0]} and ${n[1]} are ${verb}`;
  return `${n[0]}, ${n[1]}, and ${n.length - 2 === 1 ? '1 other' : `${n.length - 2} others`} are ${verb}`;
}
function dedupe(list) { const seen = new Map(); list.forEach((p) => { const k = p.name + p.via; if (!seen.has(k)) seen.set(k, p); }); return [...seen.values()]; }

// Faces of people who are live right now, in their person colors.
// A face that shows up after the page has settled pops in (pop-in). Faces there when the page opened,
// faces of people who were there before the room synced (p.early), and faces leaving don't move. still: never pop (a spot where faces come and go as part of something else).
export function Faces({ list, size = 24, max = 4, still }) {
  const late = useRef(new Map()), shown = list.slice(0, max), keys = shown.map((p) => p.name + p.via);
  shown.forEach((p, i) => { if (!late.current.has(keys[i])) late.current.set(keys[i], !still && !p.early && settled()); });
  for (const k of [...late.current.keys()]) if (!keys.includes(k)) late.current.delete(k);
  return <span class="faces">{shown.map((p, i) => <Avatar key={keys[i]} name={p.name} via={p.via} size={size} live cls={late.current.get(keys[i]) ? 'pop-in' : ''} />)}</span>;
}

// Who else has this room open, from what the relay verified.
export function Presence({ list, verb = 'here' }) {
  if (!list.length) return null;
  const people = dedupe(list);
  return <div class="presence" title={saying(people, verb)}><Faces list={people} /><span>{saying(people, verb)}</span></div>;
}

// Who else is on this page right now (from the project index presence), for a page's header.
export function PageHere() {
  const app = useApp(), page = pageOf(app.route);
  const people = dedupe(app.live.filter((p) => pageOf(p.route) === page));
  if (!people.length) return null;
  return <p class="page-here" title={saying(people, 'on this page')}><Faces list={people} /><span>{saying(people, 'here')}</span></p>;
}

// "Kai is typing…" under a thread, from who the relay says is in the room. Always in the page, so a
// screen reader hears it when it changes.
// The words fade in when someone starts typing after the page settled; a change of who is typing
// doesn't fade them again.
export function TypingLine({ list }) {
  const people = dedupe(list);
  return <p class="typing" aria-live="polite">{people.length ? <TypingText text={`${saying(people, 'typing')}…`} /> : ''}</p>;
}
function TypingText({ text }) { const late = useLate(); return <span class={late ? 'fade-in' : undefined}>{text}</span>; }

// "Ana is editing this" on something another person has open to edit.
export function EditingNote({ list, also, inline }) {
  const people = dedupe(list);
  if (!people.length) return null;
  const Tag = inline ? 'span' : 'p';
  return <Tag class="editing-note" role="status"><Faces list={people} size={20} /><span>{saying(people, also ? 'editing this too' : 'editing this')}</span></Tag>;
}

// One construction for every icon: a 20 grid, 1.75 stroke, round caps and joins.
const I = (d, extra) => <svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">{typeof d === 'string' ? <path d={d} /> : d}{extra}</svg>;
export const ICON = {
  x: I('M5 5l10 10M15 5L5 15'),
  home: I('M3.5 9L10 3.75 16.5 9v6.75a.75.75 0 0 1-.75.75H12.5V12h-5v4.5H4.25a.75.75 0 0 1-.75-.75z'),
  inbox: I('M3.5 11.25L5.25 4.5h9.5l1.75 6.75V15.5a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1zM3.5 11.25h4l.75 2h3.5l.75-2h4'),
  chat: I('M4.5 4h11a1 1 0 0 1 1 1v7.5a1 1 0 0 1-1 1H9.25L5.5 16.5v-3h-1a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1z'),
  request: I('M4 7.25h11M12 4.25l3 3-3 3M16 12.75H5M8 9.75l-3 3 3 3'),
  decision: I('M10 17v-6.5M10 10.5L5 4.5M10 10.5l5-6M3.5 4.5h3M13.5 4.5h3'),
  notes: I('M5.5 3h6.25L15 6.25V16.5a.5.5 0 0 1-.5.5h-9a.5.5 0 0 1-.5-.5V3.5a.5.5 0 0 1 .5-.5zM11.5 3v3.5H15M7.75 10.25h4.5M7.75 13.25h4.5'),
  search: I('M8.75 15a6.25 6.25 0 1 0 0-12.5 6.25 6.25 0 0 0 0 12.5zM13.25 13.25L17 17'),
  menu: I('M3.5 6h13M3.5 10h13M3.5 14h13'),
  plus: I('M10 4v12M4 10h12'),
  reply: I('M8 5L4 9l4 4M4.5 9h7a4.5 4.5 0 0 1 4.5 4.5V15'),
  edit: I('M12.5 4.5l3 3L7.25 15.75H4.25v-3z'),
  trash: I('M4 6h12M8 6V4.25h4V6M5.5 6l.75 10h7.5l.75-10'),
  smile: I(<><circle cx="10" cy="10" r="6.75" /><path d="M7.25 11.75c.75 1 1.6 1.5 2.75 1.5s2-.5 2.75-1.5M7.75 8h.01M12.25 8h.01" /></>),
  check: I('M4.5 10.5l3.5 3.5 7.5-8'),
  external: I('M11.5 3.5H16.5V8.5M16.5 3.5L9.5 10.5M14 11.5V15.5a1 1 0 0 1-1 1H4.5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h4'),
  people: I(<><circle cx="7.5" cy="7" r="2.75" /><path d="M2.75 16c.5-2.75 2.4-4.25 4.75-4.25s4.25 1.5 4.75 4.25M13 4.5a2.75 2.75 0 0 1 0 5.25M14.75 11.9c1.4.6 2.3 1.9 2.5 4.1" /></>),
  bold: I('M6 4h4.75a3 3 0 0 1 0 6H6zM6 10h5.5a3 3 0 0 1 0 6H6z'),
  italic: I('M8.5 4h6M5.5 16h6M11.75 4l-3.5 12'),
  heading: I('M5 4v12M15 4v12M5 10h10'),
  list: I('M8 5.5h8.5M8 10h8.5M8 14.5h8.5M4 5.5h.01M4 10h.01M4 14.5h.01'),
  checklist: I('M3.5 5.5l1.5 1.5 2.5-3M3.5 12.5l1.5 1.5 2.5-3M10 6h6.5M10 13h6.5'),
  link: I('M8.25 11.75a3.25 3.25 0 0 0 4.6 0l2.4-2.4a3.25 3.25 0 0 0-4.6-4.6l-.85.85M11.75 8.25a3.25 3.25 0 0 0-4.6 0l-2.4 2.4a3.25 3.25 0 0 0 4.6 4.6l.85-.85'),
  code: I('M7 6l-4 4 4 4M13 6l4 4-4 4'),
  github: <svg width="18" height="18" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M8 .2a8 8 0 0 0-2.5 15.6c.4 0 .5-.2.5-.4v-1.4c-2.2.5-2.7-1-2.7-1-.4-.9-.9-1.2-.9-1.2-.7-.5.1-.5.1-.5.8.1 1.2.8 1.2.8.7 1.3 1.9.9 2.3.7.1-.5.3-.9.5-1.1-1.8-.2-3.6-.9-3.6-4 0-.9.3-1.6.8-2.1-.1-.2-.4-1 .1-2.1 0 0 .7-.2 2.2.8a7.6 7.6 0 0 1 4 0c1.5-1 2.2-.8 2.2-.8.4 1.1.2 1.9.1 2.1.5.6.8 1.3.8 2.1 0 3.1-1.9 3.8-3.6 4 .3.3.6.8.6 1.5v2.2c0 .2.1.5.6.4A8 8 0 0 0 8 .2z" /></svg>,
};
