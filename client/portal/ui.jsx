// Shared parts. The project's own hardware drawings come first:
//   Mark       four solar cells around the sun, matching the tracker's 4-cell light sensor.
//   TeamGlyph  the project's teams as cells with one lit (glyph.js lays out 1 to 6).
//   TeamLed    calibrated bench status LED (green active, crimson blocked, dim stale).
//   Avatar     monocrystalline solar wafer for people; round ingot for agents.
// Then shared controls: Lockup, Dialog, TeamPicker, Options, Composer (@floating-ui/dom mentions).
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { useApp, href, pageOf, settled, useLate } from './state.jsx';
import { initial, ms } from './util.js';
import { glyphCells } from './glyph.js';
import { sunDotOffset } from './sun.jsx';
import { useFloat } from './float.js';
import { ICON, Lucide } from './icons.jsx';

export { ICON, Lucide };

const CELL = glyphCells(4).map((c) => c[0]);

export function Mark({ size = 28, title, place }) {
  const app = useApp();
  const p = place || (app && app.project && app.project.place) || null;
  const off = sunDotOffset(p);
  return (
    <svg class="mark" width={size} height={size} viewBox="0 0 32 32" role={title ? 'img' : undefined} aria-label={title} aria-hidden={title ? undefined : 'true'}>
      {CELL.map((d, i) => <path key={i} d={d} fill="currentColor" />)}
      <circle cx="16" cy="16" r="4.6" fill="var(--sun)" class={'mark-sun' + (off.up ? '' : ' night')} style={off.dx || off.dy ? { transform: `translate(${off.dx}px, ${off.dy}px)` } : undefined} />
    </svg>
  );
}

export function teamLedState(s) {
  if (!s) return 'dim';
  if (s.blocked) return 'bad';
  if (s.now && s.at && (Date.now() - Date.parse(s.at)) < 7 * 86400000) return 'ok';
  return 'dim';
}
export function TeamLed({ state, pulse, label }) {
  return <span class={'led ' + (state || 'dim') + (pulse ? ' pulse' : '')} title={label} aria-hidden="true" />;
}

export function team(app, id) { return app.project.teams.find((t) => t.id === id) || { id, name: id, color: '#888' }; }
const slot = (app, id) => app.project.teams.findIndex((t) => t.id === id);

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

export function TeamTag({ id, link = true }) {
  const app = useApp(), t = team(app, id);
  const inner = <><TeamGlyph id={id} /><span>{t.name}</span></>;
  return link ? <a class="tag" href={href('team/' + t.id)}>{inner}</a> : <span class="tag">{inner}</span>;
}
export function TeamTags({ ids, none = 'All teams', link = false }) {
  if (!ids || !ids.length) return <span class="tag none">{none}</span>;
  return <span class="tags">{ids.map((t) => <TeamTag key={t} id={t} link={link} />)}</span>;
}

export const PERSON_COLORS = 4;
function hashColor(name) {
  let h = 2166136261;
  for (const ch of String(name || '')) { h ^= ch.codePointAt(0); h = Math.imul(h, 16777619); }
  return (h >>> 0) % PERSON_COLORS;
}
const given = new Map();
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

export const arrivedClass = (a) => ' arrived' + (a && a.via !== 'agent' ? ' pc' + personColor(a.name) : '');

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
  return <span class="who">{a.name}{a.via === 'agent' && <span class="agent-tag" title={a.label ? `Agent: ${a.label}` : 'Agent'}>{short ? 'agent' : `agent${a.label ? ': ' + a.label : ''}`}</span>}{a.via !== 'agent' && a.label === 'Discord' && <span class="agent-tag" title="Sent in Discord">Discord</span>}</span>;
}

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

export function Lockup({ state, children, fresh }) {
  const was = useRef({ state, moved: false });
  if (was.current.state !== state) was.current = { state, moved: true };
  const moved = fresh || was.current.moved;
  return <span class={'lockup ' + (TONE[state] || '')}><svg key={state} class={moved ? 'lk-in' : undefined} width="20" height="20" viewBox="0 0 20 20" aria-hidden="true">{LOCK[state] || LOCK.open}</svg><span>{children}</span></span>;
}

export function BusyLabel({ busy, idle, doing }) {
  return <span class="swap"><span>{busy ? doing : idle}</span><span class="swap-hold" aria-hidden="true">{busy ? idle : doing}</span></span>;
}

export function Empty({ title, children, action }) {
  return <div class="empty"><p class="empty-title">{title}</p>{children && <p>{children}</p>}{action}</div>;
}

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
export function SkelDocRows({ n = 3, label }) {
  return (
    <div class="skel-docs" aria-busy="true">
      {label && <p class="sr-only">{label}</p>}
      {Array.from({ length: n }, (_, i) => (
        <div class="skel-doc-row" key={i}>
          <Skel w={['52%', '40%', '64%'][i % 3]} h={15} />
          <Skel w={['78%', '68%', '74%'][i % 3]} h={12} />
          <Skel w={['36%', '44%', '32%'][i % 3]} h={11} />
        </div>
      ))}
    </div>
  );
}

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

export function IconBtn({ label, onClick, children, pressed, expanded, cls = '', tabIndex, btnRef }) {
  return <button ref={btnRef} type="button" class={'icon-btn ' + cls} aria-label={label} title={label} aria-pressed={pressed} aria-expanded={expanded} tabIndex={tabIndex} onClick={onClick}>{children}</button>;
}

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

// Text box with @mention autocomplete positioned cleanly via @floating-ui/dom.
export function Composer({ placeholder, onSend, initial: init = '', submitLabel = 'Send', onCancel, onTyping, autoFocus, compact, label }) {
  const app = useApp();
  const [text, setText] = useState(init);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [menu, setMenu] = useState(null);
  const ta = useRef(null), boxRef = useRef(null), popRef = useRef(null);
  useEffect(() => { if (autoFocus && ta.current) ta.current.focus(); }, []);
  useEffect(() => { grow(ta.current); }, [text]);
  useFloat(boxRef, popRef, !!menu, { placement: 'top-start', gap: 8, padding: 10 });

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
  const pick = (o) => {
    const el = ta.current, caret = el.selectionStart, v = el.value;
    const next = v.slice(0, menu.start) + '@' + o.insert + ' ' + v.slice(caret), pos = menu.start + o.insert.length + 2;
    el.value = next; el.focus(); el.setSelectionRange(pos, pos);
    setText(next); setMenu(null);
  };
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
        <ul ref={popRef} class="menu mention-menu" role="listbox" id={listId}>
          {menu.items.map((o, i) => (
            <li key={o.label} id={listId + '-' + i} role="option" aria-selected={i === menu.at} class={i === menu.at ? 'on' : ''} onMouseDown={(e) => { e.preventDefault(); pick(o); }}>
              {o.kind === 'team' ? <TeamGlyph id={o.id} size={20} /> : o.kind === 'all' ? <TeamGlyph all size={20} /> : <Avatar name={o.label} size={20} />}<b>{o.label}</b><span>{o.hint}</span>
            </li>
          ))}
        </ul>
      )}
      <div class="composer-box" ref={boxRef}>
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

export const liveName = (p) => (p.via === 'agent' ? `${p.name}'s agent${p.label ? ` (${p.label})` : ''}` : p.name);
export function saying(list, verb) {
  const n = list.map(liveName);
  if (n.length === 1) return `${n[0]} is ${verb}`;
  if (n.length === 2) return `${n[0]} and ${n[1]} are ${verb}`;
  return `${n[0]}, ${n[1]}, and ${n.length - 2 === 1 ? '1 other' : `${n.length - 2} others`} are ${verb}`;
}
function dedupe(list) { const seen = new Map(); list.forEach((p) => { const k = p.name + p.via; if (!seen.has(k)) seen.set(k, p); }); return [...seen.values()]; }

export function Faces({ list, size = 24, max = 4, still }) {
  const late = useRef(new Map()), shown = list.slice(0, max), keys = shown.map((p) => p.name + p.via);
  shown.forEach((p, i) => { if (!late.current.has(keys[i])) late.current.set(keys[i], !still && !p.early && settled()); });
  for (const k of [...late.current.keys()]) if (!keys.includes(k)) late.current.delete(k);
  return <span class="faces">{shown.map((p, i) => <Avatar key={keys[i]} name={p.name} via={p.via} size={size} live cls={late.current.get(keys[i]) ? 'pop-in' : ''} />)}</span>;
}

export function Presence({ list, verb = 'here' }) {
  if (!list.length) return null;
  const people = dedupe(list);
  return <div class="presence" title={saying(people, verb)}><Faces list={people} /><span>{saying(people, verb)}</span></div>;
}

export function PageHere() {
  const app = useApp(), page = pageOf(app.route);
  const people = dedupe(app.live.filter((p) => pageOf(p.route) === page));
  if (!people.length) return null;
  return <p class="page-here" title={saying(people, 'on this page')}><Faces list={people} /><span>{saying(people, 'here')}</span></p>;
}

export function TypingLine({ list }) {
  const people = dedupe(list);
  return <p class="typing" aria-live="polite">{people.length ? <TypingText text={`${saying(people, 'typing')}…`} /> : ''}</p>;
}
function TypingText({ text }) { const late = useLate(); return <span class={late ? 'fade-in' : undefined}>{text}</span>; }

export function EditingNote({ list, also, inline }) {
  const people = dedupe(list);
  if (!people.length) return null;
  const Tag = inline ? 'span' : 'p';
  return <Tag class="editing-note" role="status"><Faces list={people} size={20} /><span>{saying(people, also ? 'editing this too' : 'editing this')}</span></Tag>;
}
