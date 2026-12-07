// App-wide state: the context every view reads, and hooks for live rooms, presence, and routes.
import { createContext } from 'preact';
import { useContext, useEffect, useRef, useState } from 'preact/hooks';

export const Ctx = createContext(null);
export const useApp = () => useContext(Ctx);

// Re-render on any change inside a Yjs type.
export function useYVersion(type) {
  const [v, bump] = useState(0);
  useEffect(() => {
    if (!type) return undefined;
    const f = () => bump((n) => n + 1);
    type.observeDeep(f);
    return () => type.unobserveDeep(f);
  }, [type]);
  return v;
}

// Join a live room while the view is open; shared with any other view that has it open.
// A room that is already open (another view has it, or it was left less than a minute ago) is used from
// the first render, so a warm revisit paints no loading frame.
export function useRoom(name) {
  const app = useApp();
  const [state, set] = useState(() => { const r = name ? app.rooms.map.get(name) : null; return { room: r || null, synced: !!(r && r.provider.synced) }; });
  useEffect(() => {
    if (!name) { set({ room: null, synced: false }); return undefined; }
    const r = app.rooms.open(name);
    set({ room: r, synced: r.provider.synced });
    const off = r.provider.on((what) => { if (what === 'synced' || what === 'status') set({ room: r, synced: r.provider.synced }); });
    return () => { off(); app.rooms.release(name); };
  }, [name]);
  return state;
}

// Who else is in a room right now, labeled from what the relay verified (never from a client's claim).
// This person in another tab or on their phone is left out too (the same verified name), the same way
// the project index's presence leaves them out.
// early: they were already there when this view joined (or rejoined after a dropped connection), so
// their face doesn't pop in as if they had just arrived. See presenceEarly.
export function usePresence(room) {
  const app = useApp(), myName = app && app.me ? app.me.name : null;
  const [list, setList] = useState([]);
  useEffect(() => {
    if (!room) return undefined;
    const { provider } = room, aw = provider.awareness, early = presenceEarly(provider);
    const read = () => {
      const isEarly = early(aw.getStates().keys());
      const out = [];
      aw.getStates().forEach((s, id) => {
        if (id === room.doc.clientID || !s) return;
        const who = provider.identity(id);
        if (!who || (who.via === 'person' && who.name === myName)) return;
        out.push({ ...s, id, name: who.name, via: who.via, label: who.label, early: isEarly(id) });   // verified fields last, so a state can't rename anyone
      });
      setList(out);
    };
    read();
    aw.on('change', read);
    const off = provider.on((w) => { if (w === 'who' || w === 'synced') read(); });
    return () => { aw.off('change', read); off(); };
  }, [room]);
  return list;
}

// Which presence entries were there before this view could tell arrivals apart: anyone in the first
// read, and anyone who shows up while the room isn't synced (the relay sends presence on connect,
// before the sync finishes, and on a slow link that can be well after the page settled). People who
// drop out because this browser's connection dropped stay known for a minute, since the relay can
// resend them some seconds after the reconnect. Call the returned function on each read with the
// client ids present; it returns id -> early.
export function presenceEarly(provider) {
  const early = new Map();   // id -> kept until (ms); Infinity while present
  let first = true, last = [];
  return (ids) => {
    const now = new Set(ids), t = performance.now();
    if (first || !provider.synced) for (const id of [...last, ...now]) early.set(id, Infinity);
    for (const [id, until] of early) {
      if (now.has(id)) early.set(id, Infinity);
      else if (until === Infinity) { if (provider.synced) early.delete(id); else early.set(id, t + 60000); }
      else if (until <= t) early.delete(id);
    }
    first = false; last = [...now];
    return (id) => early.has(id);
  };
}

// Change some fields of this browser's presence in a room and keep the rest (route, typing, editing,
// caret). Works after the state was cleared (leaving a doc, or the page being hidden), and sends
// nothing when no field changed.
export function setAware(aw, fields) {
  const cur = aw.getLocalState() || {};
  if (Object.keys(fields).every((k) => (cur[k] ?? null) === (fields[k] ?? null))) return;
  aw.setLocalState({ ...cur, ...fields });
}

// People in the project index's presence with one field set to one value (typing 'req:<id>', editing
// 'status:<team>'), one entry per person. Names come from app.live, which the relay verified.
export function liveWith(app, field, value) {
  const seen = new Map();
  for (const p of app.live) if (p[field] === value && !seen.has(p.name + p.via)) seen.set(p.name + p.via, p);
  return [...seen.values()];
}

// Tell the others "I am typing here" (typing: '<what>:<id>' in the index presence). It clears itself
// four seconds after the last key, when the box loses focus, and when the view closes.
export function useTyping(key) {
  const app = useApp(), ref = useRef(app); ref.current = app;
  const t = useRef(0), on = useRef(false), set = useRef(null);
  // Clear only this box's typing, never one another box set since.
  const clear = () => { on.current = false; const s = ref.current.index.provider.awareness.getLocalState(); if (s && s.typing === key) ref.current.here({ typing: null }); };
  set.current = (v) => {
    clearTimeout(t.current);
    if (v) { on.current = true; ref.current.here({ typing: key }); t.current = setTimeout(() => set.current(false), 4000); }
    else if (on.current) clear();
  };
  useEffect(() => () => { clearTimeout(t.current); if (on.current) clear(); }, [key]);
  return (v) => set.current(v);
}

// Tell the others "I have this open to edit" (editing: 'status:<team>', 'summary', 'demo', or
// 'doc:<id>') while active is true. The presence has one editing field, and a person can have two
// editors open at once (Home can show a status form in two team cells), so the open ones are kept in
// order: the newest is sent, and when it closes the one before it is sent again. It clears on save,
// cancel, and when the view closes; the whole presence clears when the page is hidden (Provider, on
// pagehide) and editingNow() puts it back when the page is shown again.
const openEdits = [];
export const editingNow = () => (openEdits.length ? openEdits[openEdits.length - 1].key : null);
export function useEditingMark(key, active) {
  const app = useApp(), ref = useRef(app); ref.current = app;
  useEffect(() => {
    if (!active) return undefined;
    const mark = { key };
    openEdits.push(mark);
    ref.current.here({ editing: key });
    return () => {
      const i = openEdits.indexOf(mark); if (i >= 0) openEdits.splice(i, 1);
      ref.current.here({ editing: editingNow() });
    };
  }, [key, active]);
}

// Things that just arrived from someone else (a chat message, a request, a reply), so the page can
// tint them for a moment. What is there on the first render counts as already seen.
export const ARRIVE_MS = 1600;
export function useArrived(ids, ready = true) {
  const seen = useRef(null), until = useRef(new Map()), [, tick] = useState(0);
  const now = Date.now();
  if (ready) {
    if (!seen.current) seen.current = new Set(ids);
    else for (const id of ids) if (!seen.current.has(id)) { seen.current.add(id); until.current.set(id, now + ARRIVE_MS); }
  }
  for (const [id, u] of until.current) if (u <= now) until.current.delete(id);
  const n = until.current.size;
  useEffect(() => {
    if (!n) return undefined;
    const t = setTimeout(() => tick((x) => x + 1), Math.max(0, Math.min(...until.current.values()) - Date.now()) + 20);
    return () => clearTimeout(t);
  });
  return new Set(until.current.keys());
}
// One value that someone else just changed (a team's status): true for a moment after it changes.
export function useChanged(stamp, fromOthers) {
  const last = useRef(stamp), [on, setOn] = useState(false), t = useRef(0);
  useEffect(() => () => clearTimeout(t.current), []);
  useEffect(() => {
    if (stamp === last.current) return;
    last.current = stamp;
    if (!fromOthers) return;
    setOn(true); clearTimeout(t.current); t.current = setTimeout(() => setOn(false), ARRIVE_MS);
  }, [stamp]);
  return on;
}

// Which page a route is, for "who else is on this page": a team's tabs and its channel are one page,
// and so is a doc whether it is being read or edited.
export function pageOf(route) {
  const [a = '', b = ''] = (Array.isArray(route) ? route.join('/') : route || '').split('/');
  if (a === 'chat') return b && b !== 'all' ? 'team/' + b : 'chat/all';
  if (['team', 'doc', 'request'].includes(a)) return a + '/' + b;
  return a;
}

// Scroll on Back: each history entry gets a number in history.state. A route change into an entry that
// already has one is Back or Forward, so the page goes back to where that entry was scrolled; a new
// entry (a link, go()) starts at the top. The scroll is saved on hashchange, before the new page renders,
// and on pagehide. It is kept in sessionStorage too, so Back after a reload, and the reload itself, go
// back to where the page was.
const scrolls = new Map(), SCROLL_KEY = 'portal-scroll-';
let entry = null, restoreTo = null;
function saveScroll(n, y) {
  scrolls.set(n, y);
  try { sessionStorage.setItem(SCROLL_KEY + n, String(Math.round(y))); } catch { /* storage off or full */ }
}
function savedScroll(n) {
  if (scrolls.has(n)) return scrolls.get(n);
  try { const v = sessionStorage.getItem(SCROLL_KEY + n); return v == null ? null : Number(v); } catch { return null; }
}
function stamp() {
  const st = history.state;
  if (st && typeof st.portalN === 'number') return st.portalN;
  const n = Date.now() + Math.random();
  try { history.replaceState({ ...(st || {}), portalN: n }, ''); } catch { /* sandboxed page */ }
  return n;
}
// Where the page that just opened should scroll to: a number on Back or Forward, null for the top.
export const scrollTarget = () => restoreTo;

export function useRoute() {
  const read = () => { const h = location.hash.replace(/^#\/?/, ''); let d; try { d = decodeURIComponent(h); } catch { d = h; } return d.split('/').filter(Boolean); };
  const [r, set] = useState(read());
  useEffect(() => {
    if ('scrollRestoration' in history) history.scrollRestoration = 'manual';
    entry = stamp();
    restoreTo = savedScroll(entry);   // a reload of this entry
    const f = () => {
      if (entry !== null) saveScroll(entry, window.scrollY);
      const back = !!(history.state && typeof history.state.portalN === 'number');
      entry = stamp();
      restoreTo = back ? savedScroll(entry) : null;
      markNav(); set(read());
    };
    const hide = () => { if (entry !== null) saveScroll(entry, window.scrollY); };
    window.addEventListener('hashchange', f); window.addEventListener('pagehide', hide);
    return () => { window.removeEventListener('hashchange', f); window.removeEventListener('pagehide', hide); };
  }, []);
  return r;
}

// Motion gating: things only animate when they arrive or change after the page has shown, never on
// first paint or because a page just opened. markNav() runs when the shell first shows and on each
// route change; settled() is true once the page has been up for a moment.
let navAt = Infinity;
export const markNav = () => { navAt = performance.now(); };
export const settled = () => performance.now() - navAt > 800;
// The value from the render before this one (undefined on the first). Changed this session:
// prev !== undefined && prev !== value.
export function usePrev(value) {
  const r = useRef(undefined), prev = r.current;
  r.current = value;
  return prev;
}
// True from a render where a count went up until it changes again (a badge pops on the way up only).
// Key the element on the count so the pop plays once per rise.
export function useRose(n) {
  const r = useRef({ n, up: false });
  if (r.current.n !== n) r.current = { n, up: n > r.current.n };
  return r.current.up;
}
// For an element that should animate only if it appeared after the page settled: decided once, when
// the component mounts, so a later re-render never starts the animation again.
export const useLate = () => useState(settled)[0];
export const go = (route) => { location.hash = '#/' + route; };
export const href = (route) => '#/' + route;
