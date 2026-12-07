// The deck review client: annotate mode (A), pins and threads on the slide, live presence, the inbox
// (I), and the agent-connect dialog. Everything draws in one shadow root over the page; the deck
// itself is never modified. Nothing shows while presenting unless annotate mode is on.
import * as Y from 'yjs';
import { state, go, frame } from './deck.js';
import * as anchor from './anchor.js';
import * as session from './session.js';
import { Provider } from './provider.js';
import { Model, view } from './model.js';
import { bindText } from './textbind.js';
import { STYLES, GLOBAL } from './styles.js';

export const hue = (name) => { let h = 0; for (const c of String(name || '?')) h = (h * 31 + c.charCodeAt(0)) % 360; return h; };
// Ten well-separated colors that hold white text; a person's is picked from their name, the same everywhere.
const PALETTE = ['#2f6fec', '#d9480f', '#2b8a3e', '#ae3ec9', '#0c8599', '#c2255c', '#e8590c', '#5f3dc4', '#1971c2', '#a61e4d'];
export const colorOf = (name) => { let h = 7; for (const c of String(name || '?')) h = (h * 33 + c.charCodeAt(0)) >>> 0; return PALETTE[h % PALETTE.length]; };
const initial = (name) => (String(name || '?').trim()[0] || '?').toUpperCase();
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const ago = (iso) => { const s = (Date.now() - Date.parse(iso)) / 1000; if (!(s >= 0)) return ''; if (s < 45) return 'now'; if (s < 3600) return Math.round(s / 60) + 'm'; if (s < 86400) return Math.round(s / 3600) + 'h'; return new Date(iso).toLocaleDateString([], { month: 'short', day: 'numeric' }); };
const KIND = { comment: 'Comment', task: 'Task', suggestion: 'Suggestion' };
const ICON = {
  pen: '<svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M10.5 2.5l3 3L6 13H3v-3z"/></svg>',
  inbox: '<svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"><path d="M2 9l1.5-5.5h9L14 9v3.5H2z"/><path d="M2 9h3.5l1 1.5h3l1-1.5H14"/></svg>',
  grid: '<svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6"><rect x="2" y="2" width="5" height="5" rx="1"/><rect x="9" y="2" width="5" height="5" rx="1"/><rect x="2" y="9" width="5" height="5" rx="1"/><rect x="9" y="9" width="5" height="5" rx="1"/></svg>',
  x: '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M4 4l8 8M12 4l-8 8"/></svg>',
  check: '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M3 8.5l3.2 3L13 4.5"/></svg>',
  dots: '<svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor"><circle cx="3.5" cy="8" r="1.4"/><circle cx="8" cy="8" r="1.4"/><circle cx="12.5" cy="8" r="1.4"/></svg>',
  cursor: (c) => `<svg width="18" height="20" viewBox="0 0 18 20"><path d="M2 1.5l13.5 9-6.2 1.2L6 18z" fill="${c}" stroke="#fff" stroke-width="1.4" stroke-linejoin="round"/></svg>`,
};

export class App {
  constructor(deck, relay, view_) {
    this.deck = deck; this.relay = relay; this.viewMode = view_;
    this.doc = new Y.Doc();
    this.provider = new Provider(relay, deck.club, deck.id, this.doc);
    this.session = session.load();
    this.model = new Model(this.doc, this.session || { name: '', email: '' });
    this.mode = 'view'; this.i = 0; this.b = 0;
    this.nodes = new Map(); this.resolved = new Map(); this.used = new Set(); this.remote = new Map();
    this.pop = null; this.drawer = null; this.filter = 'open'; this.showResolved = false;
    this.hover = null; this.draft = null; this.drag = null; this.pendingThread = null; this.fns = new Set();
  }

  // ---------- Setup.
  mount() {
    const g = document.createElement('style'); g.textContent = GLOBAL; document.head.appendChild(g);
    this.host = document.createElement('div'); this.host.className = 'rvw2-host';
    this.host.setAttribute('data-review-skip', '');
    document.body.appendChild(this.host);
    this.shadow = this.host.attachShadow({ mode: 'open' });
    this.shadow.innerHTML = `<style>${STYLES}</style><div class="root"><div class="layer"><div class="marks"></div><div class="capture" hidden></div><div class="people"></div></div>
      <div class="bar" hidden></div><div class="pop" hidden></div><aside class="drawer" hidden></aside><div class="toast" hidden></div><div class="over"></div></div>`;
    const q = (s) => this.shadow.querySelector(s);
    this.$ = { root: q('.root'), marks: q('.marks'), capture: q('.capture'), people: q('.people'), bar: q('.bar'), pop: q('.pop'), drawer: q('.drawer'), toast: q('.toast'), over: q('.over') };
    // Keys typed in our boxes and clicks on our UI stay ours: the deck listens on document and window.
    for (const t of ['keydown', 'keyup', 'keypress']) this.host.addEventListener(t, (e) => { const p = e.composedPath()[0]; if (p && (p.tagName === 'TEXTAREA' || p.tagName === 'INPUT' || p.isContentEditable)) e.stopPropagation(); if (t === 'keydown') this.uiKey(e, p); });
    for (const t of ['click', 'pointerdown', 'pointerup', 'mousedown', 'mouseup', 'touchstart', 'touchend', 'wheel']) this.host.addEventListener(t, (e) => e.stopPropagation());
    this.wireCapture();
    document.addEventListener('keydown', (e) => this.deckKey(e));
    window.addEventListener('resize', () => this.frameChanged());
  }

  start() {
    this.mount();
    this.doc.getMap('annotations').observeDeep((events, tr) => this.docChanged(events, tr));
    this.doc.getMap('speakers').observe(() => this.changed());
    this.doc.getMap('activity').observe(() => this.renderBar());
    this.provider.on((what) => {
      if (what === 'synced') { if (this.session) this.model.publishMeta(this.deck); this.changed(); }
      if (what === 'status' || what === 'who') this.renderBar();
      if (what === 'signed-out') { session.clear(); this.session = null; this.toast('Your review session ended. Sign in again to keep annotating.'); this.renderBar(); }
    });
    this.provider.awareness.on('change', () => { this.renderBar(); this.renderPeople(); if (this.pop && this.pop.kind === 'thread') this.renderTyping(); });
    // Connect only while review is in use (annotate mode, the inbox, a thread): an open socket keeps the
    // relay's instance running, so a deck left open all day must not hold one.
    this.lastActive = Date.now();
    setInterval(() => this.idleCheck(), 30000);
    document.addEventListener('visibilitychange', () => { this.hiddenAt = document.hidden ? Date.now() : 0; if (!document.hidden && this.inUse()) this.ensureLive(); });
    setInterval(() => this.tick(), 150);
    // Redraw the overlay at most 30 times a second, and only while something is showing: positions
    // follow the slide as it animates, but nothing heavy runs per frame.
    let lastDraw = 0;
    const loop = (t) => { if ((this.mode === 'annotate' || this.pop) && t - lastDraw > 32) { lastDraw = t; this.renderMarks(); } requestAnimationFrame(loop); };
    requestAnimationFrame(loop);
  }

  // Presenter view, remote, run sheet: the live data for presenter.js, no UI, not shown as present.
  mountQuiet() {
    this.quiet = true;
    this.doc.getMap('annotations').observeDeep(() => this.changed());
    this.doc.getMap('speakers').observe(() => this.changed());
    this.provider.on((w) => { if (w === 'synced') this.changed(); });
  }
  inUse() { return this.mode === 'annotate' || !!this.drawer || !!this.pop; }
  ensureLive() {
    this.lastActive = Date.now();
    if (this.session && (this.provider.status === 'off' || this.provider.status === 'signed-out')) this.connect();
  }
  idleCheck() {
    if (this.quiet || this.provider.status === 'off') return;
    const idle = !this.inUse() && Date.now() - this.lastActive > 600000;
    const away = this.hiddenAt && Date.now() - this.hiddenAt > 300000;
    // The relay drops this browser's presence when the socket closes.
    if (idle || away) { this.provider.close(); this.renderBar(); }
  }
  connect() {
    this.model.me = this.session;
    if (!this.quiet) this.provider.awareness.setLocalState({ user: { color: colorOf(this.session.name) }, slide: this.deck.ids[this.i], beat: this.b, mode: this.mode, cursor: null, selection: null, typing: false });
    this.provider.connect(this.session.token);
  }
  async signIn() {
    try { this.session = await session.signIn(this.relay, this.deck.title); this.connect(); this.renderBar(); this.toast(`Signed in as ${this.session.name}.`); }
    catch (e) { this.toast(e.message); }
  }
  aware(field, v) { if (this.session && this.provider.awareness.getLocalState()) this.provider.awareness.setLocalStateField(field, v); }

  // ---------- Following the deck.
  tick() {
    const s = state();
    if (s.i !== this.i || s.b !== this.b) {
      const slideChanged = s.i !== this.i;
      this.i = s.i; this.b = s.b;
      this.aware('slide', this.deck.ids[this.i]); this.aware('beat', this.b);
      if (slideChanged) {
        this.resolved.clear(); this.remote.clear(); this.hover = null;
        if (this.pop && this.pop.kind === 'composer') this.closePop();
        if (this.pop && this.pop.kind === 'thread' && this.pop.slide !== this.deck.ids[this.i]) this.closePop();
        if (this.pendingThread) { const id = this.pendingThread; this.pendingThread = null; setTimeout(() => this.openThread(id), 350); }
        this.renderBar();
      }
    }
  }
  frameChanged() { this.resolved.clear(); this.remote.clear(); }
  slideEl() { return this.deck.slides[this.i]; }
  f() { return frame(this.slideEl()); }

  docChanged(events, tr) {
    // Re-anchor only when annotations come or go or a target changes; typing in a note does not.
    let structural = false;
    for (const ev of events) {
      if (ev.path.length === 0) { structural = true; break; }
      if (ev.path.length === 1 && ev.keysChanged && (ev.keysChanged.has('target') || ev.keysChanged.has('status'))) structural = true;
    }
    if (structural) { this.resolved.clear(); this.remote.clear(); }
    // A note someone else just added on this slide, or a reply on a thread I started: say so.
    // Never while presenting: only when this person is annotating or has the notes open.
    // Nor for the first sync, when every existing note arrives at once.
    if (this.provider.synced && tr.origin !== 'local' && !tr.local && (this.mode === 'annotate' || this.drawer)) for (const ev of events) {
      if (ev.path.length === 0) ev.changes.keys.forEach((c, id) => {
        if (c.action !== 'add') return;
        const a = view(this.model.get(id)); if (!a || !this.session || a.author.email === this.session.email && a.author.via === 'person') return;
        const who = a.author.name + (a.author.via === 'agent' ? "'s agent" : '');
        this.toast(`${who} added a ${KIND[a.kind].toLowerCase()} on slide ${a.n || '?'}`, { label: 'View', fn: () => this.jumpTo(id) });
      });
    }
    if (this.pop && this.pop.kind === 'thread') {
      const onlyText = events.every((ev) => ev instanceof Y.YTextEvent);
      if (!onlyText) this.renderThread();
    }
    if (this.drawer) this.renderDrawer();
    this.changed();
  }
  // Tell presenter.js and the toolbar.
  changed() {
    this.renderBar();
    clearTimeout(this.chT); this.chT = setTimeout(() => { for (const f of this.fns) { try { f(); } catch { /* listener */ } } try { window.dispatchEvent(new CustomEvent('deck-review')); } catch { /* old browser */ } }, 120);
  }

  // ---------- Keys.
  deckKey(e) {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    // A held key repeats: A and I are toggles, so only a fresh press counts, and not twice within 250 ms.
    if (e.repeat && /^[aAiI]$/.test(e.key)) { e.preventDefault(); e.stopImmediatePropagation(); return; }
    if (/^[aAiI]$/.test(e.key) && Date.now() - (this.lastToggle || 0) < 250) { e.preventDefault(); e.stopImmediatePropagation(); return; }
    const t = e.target; if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName)) || t === this.host) return;
    if (e.key === 'a' || e.key === 'A') { e.preventDefault(); e.stopImmediatePropagation(); this.lastToggle = Date.now(); this.toggleAnnotate(); }
    else if ((e.key === 'i' || e.key === 'I') && this.session) { e.preventDefault(); e.stopImmediatePropagation(); this.lastToggle = Date.now(); this.toggleDrawer(); }
    else if (e.key === 'Escape') { if (this.pop) this.closePop(); else if (this.drawer) this.toggleDrawer(false); else if (this.mode === 'annotate') this.toggleAnnotate(false); }
  }
  uiKey(e, p) {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    if (p && p.tagName === 'TEXTAREA' && p.value && this.pop && this.pop.kind === 'composer') return;   // keep a half-written note
    if (this.pop) this.closePop(); else if (this.drawer) this.toggleDrawer(false); else if (this.mode === 'annotate') this.toggleAnnotate(false);
  }

  toggleAnnotate(on = this.mode !== 'annotate') {
    this.mode = on ? 'annotate' : 'view';
    if (on) this.ensureLive(); else this.lastActive = Date.now();
    document.documentElement.classList.toggle('rvw2-annotating', on);
    this.$.capture.hidden = !on || !this.session;
    if (!on) { this.hover = null; this.draft = null; if (this.pop && this.pop.kind === 'composer') this.closePop(); this.aware('cursor', null); this.aware('selection', null); }
    this.aware('mode', this.mode);
    this.renderBar(); this.renderMarks(); this.renderPeople();
  }

  // ---------- The capture layer: pointing, clicking, and dragging on the slide.
  hitTest(x, y) {
    const cap = this.$.capture; cap.style.pointerEvents = 'none';
    try {
      const slide = this.slideEl();
      const els = document.elementsFromPoint(x, y).filter((el) => el !== this.host && slide.contains(el) && el !== slide);
      let textHit = false;
      const cr = document.caretPositionFromPoint ? document.caretPositionFromPoint(x, y) : document.caretRangeFromPoint && document.caretRangeFromPoint(x, y);
      const node = cr && (cr.offsetNode || cr.startContainer), off = cr && (cr.offset ?? cr.startOffset);
      if (node && node.nodeType === 3 && slide.contains(node) && !node.parentElement.closest('.notes')) {
        const r = document.createRange(), k = Math.min(off, node.nodeValue.length - 1);
        if (k >= 0 && /\S/.test(node.nodeValue[k] || '')) { r.setStart(node, k); r.setEnd(node, k + 1); const b = r.getBoundingClientRect(); textHit = x >= b.left - 2 && x <= b.right + 2 && y >= b.top - 2 && y <= b.bottom + 2; }
      }
      return { el: els[0] || null, textHit };
    } finally { cap.style.pointerEvents = ''; }
  }
  wireCapture() {
    const cap = this.$.capture;
    cap.addEventListener('pointermove', (e) => {
      this.lastActive = Date.now();
      const f = this.f(), p = { x: Math.round((e.clientX - f.left) / f.k), y: Math.round((e.clientY - f.top) / f.k) };
      clearTimeout(this.curT); this.curT = setTimeout(() => this.aware('cursor', p), 40);
      if (this.drag) { this.dragMove(e); return; }
      const h = this.hitTest(e.clientX, e.clientY);
      cap.classList.toggle('is-text', h.textHit && !e.shiftKey);
      this.hover = h.el ? anchor.pick(h.el, this.slideEl(), e.altKey) : null;
    });
    cap.addEventListener('pointerleave', () => { this.hover = null; this.aware('cursor', null); });
    cap.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault(); cap.setPointerCapture(e.pointerId);
      const h = this.hitTest(e.clientX, e.clientY);
      this.drag = { x0: e.clientX, y0: e.clientY, moved: false, kind: e.shiftKey ? 'box' : h.textHit ? 'text' : 'box', alt: e.altKey, el: h.el };
      if (this.pop && this.pop.kind === 'composer') this.closePop();
    });
    cap.addEventListener('pointerup', (e) => {
      const d = this.drag; this.drag = null; if (!d) return;
      const slide = this.slideEl(), f = this.f();
      if (!d.moved) {
        const el = d.el && anchor.pick(d.el, slide, d.alt);
        if (!el) return;
        // A click on an existing note's element opens that note.
        const hit = this.annotationAtElement(el); if (hit) { this.openThread(hit); return; }
        this.openComposer({ type: 'element', el, target: anchor.describeElement(el, slide, f, this.b), rects: () => [el.getBoundingClientRect()] });
        return;
      }
      if (d.kind === 'text' && d.range) {
        const r = d.range;
        this.openComposer({ type: 'text', range: r, target: anchor.describeRange(r, slide, f, this.b), rects: () => [...r.getClientRects()] });
      } else if (d.kind === 'box' && d.box) {
        const b = d.box, s = { x: Math.round((b.left - f.left) / f.k), y: Math.round((b.top - f.top) / f.k), w: Math.round(b.width / f.k), h: Math.round(b.height / f.k) };
        if (s.w < 8 || s.h < 8) { this.draft = null; return; }
        const under = this.hitTest(b.left + b.width / 2, b.top + b.height / 2).el;
        const t = anchor.describeBox(s, slide, f, this.b, under && anchor.pick(under, slide));
        this.openComposer({ type: 'box', target: t, rects: () => { const g = this.f(); return [{ left: g.left + s.x * g.k, top: g.top + s.y * g.k, width: s.w * g.k, height: s.h * g.k }]; } });
      }
    });
  }
  dragMove(e) {
    const d = this.drag;
    if (!d.moved && Math.hypot(e.clientX - d.x0, e.clientY - d.y0) < 5) return;
    d.moved = true; this.hover = null;
    if (d.kind === 'text') {
      const cap = this.$.capture; cap.style.pointerEvents = 'none';
      try { d.range = anchor.rangeFromPoints(this.slideEl(), d.x0, d.y0, e.clientX, e.clientY); } finally { cap.style.pointerEvents = ''; }
      this.draft = d.range ? { rects: () => [...d.range.getClientRects()], cls: 'tx' } : null;
    } else {
      d.box = { left: Math.min(d.x0, e.clientX), top: Math.min(d.y0, e.clientY), width: Math.abs(e.clientX - d.x0), height: Math.abs(e.clientY - d.y0) };
      const b = d.box; this.draft = { rects: () => [b], cls: 'bx' };
    }
  }
  annotationAtElement(el) {
    for (const a of this.model.onSlide(this.deck.ids[this.i])) {
      if (a.get('status') === 'resolved') continue;
      const r = this.resolveAnn(a); if (r && r.el === el && a.get('target') && a.get('target').type === 'element') return a.get('id');
    }
    return null;
  }

  // ---------- Drawing marks, pins, and other people.
  resolveAnn(a) {
    const id = a.get('id');
    if (!this.resolved.has(id)) { let r; try { r = anchor.resolve(a.get('target'), this.slideEl(), () => this.f()); } catch { r = { status: 'orphaned', rects: () => [] }; } this.resolved.set(id, r); }
    return this.resolved.get(id);
  }
  node(key, cls, parent = this.$.marks, tag = 'div') {
    let n = this.nodes.get(key);
    if (!n) { n = document.createElement(tag); this.nodes.set(key, n); parent.appendChild(n); }
    if (n.className !== cls) n.className = cls;
    this.used.add(key); return n;
  }
  place(n, r) { n.style.left = r.left + 'px'; n.style.top = r.top + 'px'; n.style.width = r.width + 'px'; n.style.height = r.height + 'px'; }
  renderMarks() {
    this.used = new Set();
    const show = this.session && (this.mode === 'annotate' || this.pop);
    if (show) {
      const slideId = this.deck.ids[this.i], f = this.f(), pins = [];
      // My hover and my draft selection.
      if (this.mode === 'annotate' && this.hover && !this.drag) { const n = this.node('hover', 'mark hover'); this.place(n, this.hover.getBoundingClientRect()); }
      const sel = this.draft || (this.pop && this.pop.kind === 'composer' ? { rects: this.pop.sel.rects, cls: this.pop.sel.type === 'text' ? 'tx' : this.pop.sel.type === 'box' ? 'bx' : 'el' } : null);
      if (sel) sel.rects().forEach((r, k) => { const n = this.node('draft' + k, 'mark ' + sel.cls); n.style.setProperty('--c', 'var(--accent)'); this.place(n, r); });
      let orphanRow = 0;
      for (const a of this.model.onSlide(slideId)) {
        const st = a.get('status'), id = a.get('id'), open = this.pop && this.pop.kind === 'thread' && this.pop.id === id;
        if (st === 'resolved' && !this.showResolved && !open) continue;
        if (this.mode !== 'annotate' && !open) continue;
        const res = this.resolveAnn(a), t = a.get('target'), author = a.get('author') || {}, c = colorOf(author.name);
        if (res.hidden && !open) continue;
        const rects = res.rects();
        const cls = res.status === 'orphaned' ? 'orphan' : !t ? null : t.type === 'text' ? 'tx' : t.type === 'box' ? 'bx' : 'el';
        if (cls) rects.forEach((r, k) => { const n = this.node('m' + id + k, `mark ${cls}${open || st === 'resolved' ? '' : ' dim'}`); n.style.setProperty('--c', c); this.place(n, r); });
        let px, py;
        if (rects.length && res.status !== 'orphaned') { const r = rects[0]; px = r.left + r.width; py = r.top; }
        else { px = f.left + f.width - 24; py = f.top + 24 + 32 * orphanRow++; }
        pins.push({ a, id, px, py, c, author, st, open });
      }
      // Spread pins that land on the same spot.
      pins.sort((p, q) => p.py - q.py || p.px - q.px);
      for (let k = 1; k < pins.length; k++) for (let j = 0; j < k; j++) if (Math.hypot(pins[k].px - pins[j].px, pins[k].py - pins[j].py) < 24) pins[k].px = pins[j].px + 26;
      for (const p of pins) {
        const n = this.node('p' + p.id, `pin${p.author.via === 'agent' ? ' agent' : ''}${p.st === 'claimed' ? ' claimed' : ''}${p.st === 'resolved' ? ' resolved' : ''}${p.open ? ' open' : ''}`, this.$.marks, 'button');
        const replies = p.a.get('replies') ? p.a.get('replies').length : 0;
        const html = esc(initial(p.author.name)) + (replies ? `<span class="n">${replies + 1}</span>` : '');
        if (n._h !== html) { n.innerHTML = html; n._h = html; n.onclick = () => this.openThread(p.id); n.setAttribute('aria-label', `${KIND[p.a.get('kind')] || 'Note'} by ${p.author.name}`); }
        n.style.setProperty('--c', p.c); n.style.left = p.px + 'px'; n.style.top = p.py + 'px';
      }
      // Other people's selections on this slide.
      if (this.mode === 'annotate') this.provider.awareness.getStates().forEach((s, cid) => {
        if (cid === this.doc.clientID || !s || s.slide !== slideId || !s.selection) return;
        const who = this.provider.identity(cid); if (!who) return;
        // Re-anchor someone's selection only when it, or the slide, changes; not every frame.
        const sig = slideId + '|' + JSON.stringify(s.selection), hit = this.remote.get(cid);
        let res = hit && hit.sig === sig ? hit.res : null;
        if (!res) { try { res = anchor.resolve(s.selection, this.slideEl(), () => this.f()); } catch { return; } this.remote.set(cid, { sig, res }); }
        const c = colorOf(who.name);
        res.rects().forEach((r, k) => { const n = this.node('s' + cid + k, 'mark ' + (s.selection.type === 'text' ? 'tx' : 'el')); n.style.setProperty('--c', c); this.place(n, r); });
        const r0 = res.rects()[0]; if (r0) { const tg = this.node('st' + cid, 'tag'); tg.textContent = who.name + (who.via === 'agent' ? "'s agent" : ''); tg.style.setProperty('--c', c); tg.style.left = r0.left + 'px'; tg.style.top = r0.top + 'px'; }
      });
    }
    for (const [k, n] of this.nodes) if (!this.used.has(k)) { n.remove(); this.nodes.delete(k); }
    if (show && this.mode === 'annotate') { const f = this.f(); const c = this.$.capture; c.style.left = f.left + 'px'; c.style.top = f.top + 'px'; c.style.width = f.width + 'px'; c.style.height = f.height + 'px'; }
    if (this.pop) this.positionPop();
  }
  renderPeople() {
    const box = this.$.people;
    if (this.mode !== 'annotate') { box.innerHTML = ''; return; }
    const f = this.f(), slideId = this.deck.ids[this.i], seen = new Set();
    this.provider.awareness.getStates().forEach((s, cid) => {
      if (cid === this.doc.clientID || !s || s.slide !== slideId || !s.cursor || s.mode !== 'annotate') return;
      const who = this.provider.identity(cid); if (!who) return;
      const key = 'c' + cid; seen.add(key);
      let n = box.querySelector(`[data-k="${key}"]`);
      const c = colorOf(who.name);
      if (!n) { n = document.createElement('div'); n.className = 'cursor'; n.dataset.k = key; n.innerHTML = ICON.cursor(c) + `<span style="--c:${c}">${esc(who.name)}</span>`; box.appendChild(n); }
      n.style.transform = `translate(${f.left + s.cursor.x * f.k}px, ${f.top + s.cursor.y * f.k}px)`;
    });
    box.querySelectorAll('.cursor').forEach((n) => { if (!seen.has(n.dataset.k)) n.remove(); });
  }

  // ---------- Toolbar.
  people() {
    const out = new Map();
    this.provider.awareness.getStates().forEach((s, cid) => {
      if (cid === this.doc.clientID || !s) return;
      const who = this.provider.identity(cid); if (!who) return;
      const k = who.name + '|' + who.via; if (!out.has(k)) out.set(k, { ...who, slide: s.slide });
    });
    return [...out.values()];
  }
  openCount() { return this.model.all().filter((a) => a.get('status') !== 'resolved').length; }
  renderBar() {
    if (!this.$ || this.quiet) return;
    const bar = this.$.bar;
    const visible = this.mode === 'annotate' || !!this.drawer;
    bar.hidden = !visible; if (!visible) return;
    if (!this.session) {
      bar.innerHTML = `<div class="signin"><span class="hint">Sign in to see and leave notes on this deck.</span><button class="btn primary" data-a="signin">Sign in</button><button class="icon" data-a="exit" aria-label="Close">${ICON.x}</button></div>`;
      this.wireBar(); return;
    }
    const st = this.provider.status, open = this.openCount(), ppl = this.people(), agents = this.model.agents();
    const idx = (slide) => this.deck.ids.indexOf(slide) + 1;
    const faces = ppl.slice(0, 5).map((p) => `<button class="face${p.via === 'agent' ? ' agent' : ''}" style="--c:${colorOf(p.name)}" data-a="follow" data-slide="${esc(p.slide || '')}" title="${esc(p.name + (p.via === 'agent' ? "'s agent" : ''))}${p.slide ? ' · slide ' + idx(p.slide) : ''}">${esc(initial(p.name))}${p.slide && idx(p.slide) ? `<small>${idx(p.slide)}</small>` : ''}</button>`).join('') + (ppl.length > 5 ? `<span class="hint">+${ppl.length - 5}</span>` : '');
    const agentChip = agents.length ? `<span class="agentchip" title="${esc(agents.map((x) => `${x.name}'s agent: ${x.doing}`).join('\n'))}"><span class="spark"></span>${esc(agents[0].name)}'s agent: ${esc(agents[0].doing)}</span>` : '';
    const hint = st === 'live' ? 'Click · drag text · Shift-drag a region' : st === 'connecting' ? 'Connecting…' : st === 'signed-out' ? 'Signed out' : 'Offline: reconnecting…';
    bar.innerHTML = `<span class="dot ${st}" title="${esc(st)}"></span>
      <button class="tb${this.mode === 'annotate' ? ' on' : ''}" data-a="annotate">${ICON.pen}Annotate<span class="k">A</span></button>
      <span class="hint">${esc(hint)}</span><span class="sep"></span>
      <button class="tb${this.drawer ? ' on' : ''}" data-a="inbox">${ICON.inbox}Notes<span class="count${open ? ' hot' : ''}">${open}</span></button>
      <a class="tb" data-a="board" href="${esc(location.href.split(/[?#]/)[0])}?view=review" target="_blank" rel="noopener" style="color:inherit;text-decoration:none">${ICON.grid}Board</a>
      ${agentChip ? '<span class="sep"></span>' + agentChip : ''}
      ${ppl.length ? `<span class="sep"></span><span class="faces">${faces}</span>` : ''}
      <span class="sep"></span><button class="face" style="--c:${colorOf(this.session.name)};margin-left:0" data-a="me" title="${esc(this.session.name)}">${esc(initial(this.session.name))}</button>
      <button class="icon" data-a="exit" aria-label="Leave annotate mode (Esc)">${ICON.x}</button>`;
    this.wireBar();
  }
  wireBar() {
    this.$.bar.querySelectorAll('[data-a]').forEach((b) => b.addEventListener('click', (e) => {
      const a = b.dataset.a;
      if (a === 'signin') this.signIn();
      else if (a === 'annotate') this.toggleAnnotate();
      else if (a === 'inbox') this.toggleDrawer();
      else if (a === 'exit') { this.toggleAnnotate(false); this.toggleDrawer(false); }
      else if (a === 'follow') { const k = this.deck.ids.indexOf(b.dataset.slide); if (k >= 0) go(k); }
      else if (a === 'me') this.meMenu(b);
      else return;
      e.preventDefault();
    }));
  }
  meMenu(anchorEl) {
    const r = anchorEl.getBoundingClientRect();
    this.$.over.innerHTML = `<div class="scrim" style="background:none" data-close></div><div class="menu" style="left:${Math.max(8, r.right - 240)}px;bottom:${innerHeight - r.top + 8}px">
      <div class="meta">Signed in as <b>${esc(this.session.name)}</b><br>${esc(this.session.email)}</div>
      <button data-m="agent">Connect an agent…</button><button data-m="resolved">${this.showResolved ? 'Hide' : 'Show'} resolved notes on slides</button><button data-m="out">Sign out</button></div>`;
    const close = () => { this.$.over.innerHTML = ''; };
    this.$.over.querySelector('[data-close]').onclick = close;
    this.$.over.querySelectorAll('[data-m]').forEach((b) => b.onclick = () => {
      close();
      if (b.dataset.m === 'agent') this.agentDialog();
      else if (b.dataset.m === 'resolved') { this.showResolved = !this.showResolved; }
      else if (b.dataset.m === 'out') { session.clear(); this.session = null; this.provider.close(); this.provider.awareness.setLocalState(null); this.renderBar(); this.toggleAnnotate(false); }
    });
  }
  agentDialog() {
    const o = this.$.over;
    o.innerHTML = `<div class="scrim"><div class="modal" role="dialog" aria-label="Connect an agent">
      <h2>Connect an agent</h2><p>An agent token lets a Claude Code session, Claude desktop, or any MCP client read and change this club's deck notes as you, marked agent. It is shown once.</p>
      <input placeholder="Which agent? (Sam's laptop, Claude Code)" maxlength="60" value="${esc(this.session.name)}'s agent">
      <div class="out"></div>
      <div style="display:flex;gap:8px;justify-content:flex-end"><button class="btn ghost" data-x>Close</button><button class="btn primary" data-go>Create token</button></div></div></div>`;
    const inp = o.querySelector('input'), out = o.querySelector('.out');
    o.querySelector('[data-x]').onclick = () => { o.innerHTML = ''; };
    o.querySelector('[data-go]').onclick = async (e) => {
      e.target.disabled = true;
      try {
        const tok = await session.mintAgentToken(this.relay, this.session.token, inp.value.trim() || 'agent');
        const mcp = `claude mcp add --transport http rcc-deck-review ${this.relay}/mcp --header "Authorization: Bearer ${tok}"`;
        out.innerHTML = `<div class="lbl">Token</div><div class="code">${esc(tok)}</div><div class="lbl" style="margin-top:10px">Claude Code (MCP)</div><div class="code">${esc(mcp)}</div><div class="lbl" style="margin-top:10px">Club repo scripts</div><div class="code">node scripts/review.mjs login</div><p style="margin-top:8px">Copy it now. To revoke a token, ask a club admin.</p>`;
      } catch (err) { out.innerHTML = `<p style="color:var(--danger)">${esc(err.message)}</p>`; e.target.disabled = false; }
    };
    inp.focus(); inp.select();
  }

  // ---------- Popovers: composer and thread.
  positionPop() {
    const p = this.$.pop; if (p.hidden || !this.pop) return;
    const rs = this.pop.rects ? this.pop.rects() : [];
    const W = p.offsetWidth || 340, H = p.offsetHeight || 200, m = 12, VW = innerWidth, VH = innerHeight;
    const clampY = (y) => Math.min(VH - H - m, Math.max(m, y)), clampX = (x) => Math.min(VW - W - m, Math.max(m, x));
    let x = VW - W - 24, y = 80;
    if (rs.length) {
      const u = rs.reduce((a, r) => ({ l: Math.min(a.l, r.left), t: Math.min(a.t, r.top), r: Math.max(a.r, r.left + r.width), b: Math.max(a.b, r.top + r.height) }), { l: 1e9, t: 1e9, r: -1e9, b: -1e9 });
      if (u.r + m + W <= VW - m) { x = u.r + m; y = clampY(u.t); }              // right of it
      else if (u.l - m - W >= m) { x = u.l - m - W; y = clampY(u.t); }         // left of it
      else { x = clampX(u.l); y = u.b + m + H <= VH - m ? u.b + m : clampY(u.t - m - H); }   // below, else above
    }
    p.style.left = Math.round(x) + 'px'; p.style.top = Math.round(y) + 'px';
  }
  closePop() {
    if (this.pop && this.pop.unbind) this.pop.unbind.forEach((f) => f());
    this.pop = null; this.draft = null; this.$.pop.hidden = true; this.$.pop.innerHTML = '';
    this.aware('selection', null); this.aware('typing', false);
  }
  openComposer(sel) {
    this.closePop(); this.draft = null;
    const canSuggest = (sel.type === 'text' || sel.type === 'element') && sel.target.text;
    this.pop = { kind: 'composer', sel, rects: sel.rects, kindSel: 'comment' };
    this.aware('selection', sel.target);
    const p = this.$.pop; p.hidden = false;
    const quote = sel.target.text ? `<div class="quote" style="--c:var(--accent)">${esc(sel.target.text.slice(0, 160))}${sel.target.text.length > 160 ? '…' : ''}</div>` : '';
    p.innerHTML = `<div class="ph"><div class="kinds" role="group" aria-label="Kind">
        <button data-k="comment" aria-pressed="true">Comment</button><button data-k="task" aria-pressed="false">Task</button>${canSuggest ? '<button data-k="suggestion" aria-pressed="false">Suggest edit</button>' : ''}</div>
        <span class="grow"></span><button class="icon" data-x aria-label="Cancel">${ICON.x}</button></div>
      <div class="pb">${quote}<textarea class="note" rows="2" placeholder="Add a note…" aria-label="Note"></textarea>
        <div class="sugg" hidden><div class="lbl">Replace with</div><textarea class="rep ins" rows="2" aria-label="Replacement text"></textarea></div></div>
      <div class="pf"><span class="grow">⌘↵ to post · Esc to cancel</span><button class="btn primary" data-post>Post</button></div>`;
    const note = p.querySelector('.note'), rep = p.querySelector('.rep'), sugg = p.querySelector('.sugg');
    p.querySelectorAll('[data-k]').forEach((b) => b.onclick = () => {
      this.pop.kindSel = b.dataset.k; p.querySelectorAll('[data-k]').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
      sugg.hidden = b.dataset.k !== 'suggestion';
      note.placeholder = b.dataset.k === 'task' ? 'What needs doing?' : b.dataset.k === 'suggestion' ? 'Why (optional)' : 'Add a note…';
      if (b.dataset.k === 'suggestion') { if (!rep.value) rep.value = sel.target.text; rep.focus(); rep.select(); }
      else note.focus();
    });
    p.querySelector('[data-x]').onclick = () => this.closePop();
    const post = () => {
      const kind = this.pop.kindSel, text = note.value.trim(), s = rep.value;
      if (!text && kind !== 'suggestion') { note.focus(); return; }
      if (kind === 'suggestion' && (!s.trim() || s === sel.target.text)) { rep.focus(); return; }
      const id = this.model.annotate({ slide: this.deck.ids[this.i], label: this.deck.labels[this.i], n: this.i + 1, kind, text, suggestion: kind === 'suggestion' ? s : null, target: sel.target });
      this.closePop(); this.resolved.delete(id); this.toast('Posted. Everyone on this deck sees it now.');
    };
    p.querySelector('[data-post]').onclick = post;
    for (const ta of [note, rep]) ta.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); post(); } });
    note.focus(); this.positionPop();
  }
  openThread(id) {
    const a = this.model.get(id); if (!a) return;
    const k = this.deck.ids.indexOf(a.get('slide'));
    if (k >= 0 && k !== this.i) { this.pendingThread = id; go(k); return; }
    this.closePop();
    const res = k >= 0 ? this.resolveAnn(a) : null;
    this.pop = { kind: 'thread', id, slide: a.get('slide'), rects: () => (res ? res.rects() : []), unbind: [] };
    this.$.pop.hidden = false;
    this.aware('selection', a.get('target'));
    this.renderThread();
  }
  renderThread() {
    if (!this.pop || this.pop.kind !== 'thread') return;
    const a = this.model.get(this.pop.id); if (!a) { this.closePop(); return; }
    const v = view(a), p = this.$.pop, me = this.session || {};
    // Keep a half-written reply and focus across a redraw.
    const draftEl = p.querySelector('.replybox'), draft = draftEl ? draftEl.value : '', hadFocus = draftEl && this.shadow.activeElement === draftEl;
    this.pop.unbind.forEach((f) => f()); this.pop.unbind = [];
    const av = (au) => `<span class="av${au.via === 'agent' ? ' agent' : ''}" style="--c:${colorOf(au.name)}">${esc(initial(au.name))}</span>`;
    const by = (au) => `<b>${esc(au.name)}</b>${au.via === 'agent' ? ' <span class="badge agent">agent</span>' : ''}`;
    const t = v.target, c = colorOf(v.author.name);
    const res = this.resolved.get(v.id), lost = res && res.status === 'orphaned' ? '<div class="status">This note’s spot on the slide changed. It is shown where it used to be.</div>' : '';
    const state = v.status === 'resolved'
      ? `<div class="status ok">${ICON.check}<span>Resolved by ${esc(v.resolved.name)}${v.resolved.via === 'agent' ? "'s agent" : ''} · ${esc(ago(v.resolved.at))}${v.resolved.commit ? ` · <code>${esc(v.resolved.commit.slice(0, 7))}</code>` : ''}${v.resolved.note ? '<br>' + esc(v.resolved.note) : ''}</span></div>`
      : v.claim ? `<div class="status"><span class="spark"></span><span>${esc(v.claim.name)}${v.claim.via === 'agent' ? "'s agent is" : ' is'} working on this</span></div>` : '';
    const sugg = v.kind === 'suggestion' ? `<div class="diff"><div class="lbl">Suggested edit</div>${t && t.text ? `<div><del>${esc(t.text.slice(0, 240))}</del></div>` : ''}<textarea class="flat ins sugg-y" rows="1" aria-label="Replacement text"></textarea>
        ${v.accepted ? `<div class="status ok">${ICON.check}<span>Accepted by ${esc(v.accepted.name)}. An agent with the repo applies it, then resolves this.</span></div>` : v.status !== 'resolved' ? '<div><button class="btn" data-accept>Accept suggestion</button></div>' : ''}</div>` : '';
    p.innerHTML = `<div class="ph">${av(v.author)}<div class="grow"><div class="who">${by(v.author)}<span>· ${esc(ago(v.created))}</span></div></div>
        <span class="badge ${esc(v.kind)}">${esc(KIND[v.kind] || 'Note')}</span>
        ${v.status === 'resolved' ? `<button class="icon" data-reopen title="Reopen" aria-label="Reopen">${ICON.dots}</button>` : `<button class="icon" data-resolve title="Resolve" aria-label="Resolve">${ICON.check}</button>`}
        <button class="icon" data-x aria-label="Close">${ICON.x}</button></div>
      <div class="pb">${lost}${t && t.text && v.kind !== 'suggestion' ? `<div class="quote" style="--c:${c}">${esc(t.text.slice(0, 200))}${t.text.length > 200 ? '…' : ''}</div>` : ''}
        <textarea class="flat body-y" rows="1" aria-label="Note"></textarea>${sugg}${state}
        <div class="replies">${v.replies.map((r) => `<div class="reply"><div class="who">${av(r.author)}${by(r.author)}<span>· ${esc(ago(r.at))}</span></div><textarea class="flat" data-reply="${esc(r.id)}" rows="1" aria-label="Reply"></textarea></div>`).join('')}</div>
        <div class="typing" hidden></div></div>
      <div class="pf"><textarea class="replybox" rows="1" placeholder="Reply…" aria-label="Reply"></textarea><button class="btn primary" data-send>Send</button></div>
      ${v.author.email === me.email && v.author.via === 'person' ? '' : ''}`;
    const bind = (ta, y) => { if (!ta || !y) return; this.pop.unbind.push(bindText(ta, y)); ta.addEventListener('focus', () => this.aware('typing', v.id)); ta.addEventListener('blur', () => this.aware('typing', false)); };
    bind(p.querySelector('.body-y'), a.get('body'));
    if (v.kind === 'suggestion') bind(p.querySelector('.sugg-y'), a.get('suggestion'));
    v.replies.forEach((r) => bind(p.querySelector(`[data-reply="${CSS.escape(r.id)}"]`), r.y));
    const box = p.querySelector('.replybox'); box.value = draft;
    const send = () => { const txt = box.value.trim(); if (!txt) return; box.value = ''; this.model.reply(v.id, txt); };
    box.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); } });
    box.addEventListener('focus', () => this.aware('typing', v.id)); box.addEventListener('blur', () => this.aware('typing', false));
    p.querySelector('[data-send]').onclick = send;
    p.querySelector('[data-x]').onclick = () => this.closePop();
    const rs = p.querySelector('[data-resolve]'); if (rs) rs.onclick = () => this.model.resolve(v.id);
    const ro = p.querySelector('[data-reopen]'); if (ro) ro.onclick = () => this.model.reopen(v.id);
    const ac = p.querySelector('[data-accept]'); if (ac) ac.onclick = () => this.model.accept(v.id);
    if (hadFocus) box.focus();
    this.renderTyping(); this.positionPop();
  }
  renderTyping() {
    const el = this.$.pop.querySelector('.typing'); if (!el || !this.pop) return;
    const names = [];
    this.provider.awareness.getStates().forEach((s, cid) => { if (cid !== this.doc.clientID && s && s.typing === this.pop.id) { const w = this.provider.identity(cid); if (w) names.push(w.name); } });
    el.hidden = !names.length; el.textContent = names.length ? `${names.join(' and ')} ${names.length > 1 ? 'are' : 'is'} typing…` : '';
  }

  // ---------- Inbox.
  toggleDrawer(on = !this.drawer) {
    this.drawer = on ? {} : null; this.$.drawer.hidden = !on;
    if (on) this.ensureLive();
    if (on) this.renderDrawer();
    this.renderBar();
  }
  renderDrawer() {
    const d = this.$.drawer; if (!this.drawer) return;
    const search = d.querySelector('input') ? d.querySelector('input').value : '';
    const F = { open: (v) => v.status !== 'resolved', mine: (v) => v.author.email === (this.session || {}).email && v.status !== 'resolved', tasks: (v) => v.kind !== 'comment' && v.status !== 'resolved', agents: (v) => v.author.via === 'agent' || (v.claim && v.claim.via === 'agent'), resolved: (v) => v.status === 'resolved' };
    const all = this.model.all().map(view);
    const list = all.filter(F[this.filter]).filter((v) => !search || (v.body + ' ' + (v.target && v.target.text || '') + ' ' + v.author.name).toLowerCase().includes(search.toLowerCase()));
    const groups = new Map();
    for (const v of list) { const k = this.deck.ids.indexOf(v.slide); const key = k >= 0 ? k : 9999; if (!groups.has(key)) groups.set(key, []); groups.get(key).push(v); }
    const count = (f) => all.filter(F[f]).length;
    const chips = [['open', 'Open'], ['mine', 'Mine'], ['tasks', 'Tasks & edits'], ['agents', 'Agents'], ['resolved', 'Resolved']].map(([k, l]) => `<button class="chip" data-f="${k}" aria-pressed="${this.filter === k}">${l}<span>${count(k)}</span></button>`).join('');
    const body = [...groups.keys()].sort((x, y) => x - y).map((k) => `<div class="group">${k === 9999 ? 'Slides that were removed or renamed' : `Slide ${k + 1} · ${esc(this.deck.labels[k])}`}${k !== 9999 && this.model.speaker(this.deck.ids[k]) ? ` · ${esc(this.model.speaker(this.deck.ids[k]))}` : ''}</div>` +
      groups.get(k).map((v) => `<button class="item" data-id="${esc(v.id)}"><span class="av${v.author.via === 'agent' ? ' agent' : ''}" style="--c:${colorOf(v.author.name)}">${esc(initial(v.author.name))}</span>
        <span><span class="t">${v.kind !== 'comment' ? `<span class="badge ${esc(v.kind)}">${esc(KIND[v.kind])}</span> ` : ''}${esc(v.body || (v.suggestion ? '→ ' + v.suggestion : ''))}</span>
        <span class="m">${esc(v.author.name)}${v.author.via === 'agent' ? ' (agent)' : ''} · ${esc(ago(v.updated))}${v.replies.length ? ` · ${v.replies.length} repl${v.replies.length > 1 ? 'ies' : 'y'}` : ''}${v.claim ? ' · <span class="spark"></span> in progress' : ''}${v.accepted ? ' · accepted' : ''}</span></span></button>`).join('')).join('');
    d.innerHTML = `<div class="dh"><div style="display:flex;align-items:center;gap:8px"><h2>Notes</h2><span class="grow" style="flex:1"></span><button class="icon" data-x aria-label="Close">${ICON.x}</button></div>
      <input placeholder="Search notes" aria-label="Search notes" value="${esc(search)}"><div class="chips">${chips}</div></div>
      <div class="list">${body || `<div class="empty">${this.filter === 'open' ? 'No open notes. Press A, then click anything on a slide to start one.' : 'Nothing here.'}</div>`}</div>`;
    const inp = d.querySelector('input');
    inp.addEventListener('input', () => { const pos = inp.selectionStart; this.renderDrawer(); const n = this.$.drawer.querySelector('input'); n.focus(); n.setSelectionRange(pos, pos); });
    d.querySelector('[data-x]').onclick = () => this.toggleDrawer(false);
    d.querySelectorAll('[data-f]').forEach((b) => b.onclick = () => { this.filter = b.dataset.f; this.renderDrawer(); });
    d.querySelectorAll('[data-id]').forEach((b) => b.onclick = () => this.jumpTo(b.dataset.id));
  }
  jumpTo(id) { if (this.mode !== 'annotate') this.toggleAnnotate(true); this.openThread(id); }

  toast(text, action) {
    const t = this.$.toast; clearTimeout(this.toastT);
    t.innerHTML = esc(text) + (action ? `<button>${esc(action.label)}</button>` : ''); t.hidden = false;
    if (action) t.querySelector('button').onclick = () => { t.hidden = true; action.fn(); };
    this.toastT = setTimeout(() => { t.hidden = true; }, action ? 6000 : 2600);
  }
}
