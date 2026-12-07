// The whole deck on one page (?view=review): a thumbnail per slide, who covers it, its open notes,
// and where the speaker changes. Assign speakers by dragging a person onto slides, or by selecting
// slides (click, Shift-click for a range) and clicking a person. Thumbnails are the deck itself in
// small preview frames (?view=mirror), loaded only while on screen.
import { colorOf } from './app.js';
import { view } from './model.js';
import { STYLES } from './styles.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const initial = (n) => (String(n || '?').trim()[0] || '?').toUpperCase();

const BOARD_CSS = `
.board{min-height:100vh;background:var(--bg2);color:var(--fg);padding:24px clamp(16px,3vw,40px) 64px}
.bh{display:flex;flex-wrap:wrap;align-items:flex-end;gap:12px 20px;margin:0 auto 18px;max-width:1500px}
.bh h1{margin:0;font:650 22px/1.2 var(--font);letter-spacing:-.02em}.bh .k{font:600 11px/1 var(--font);text-transform:uppercase;letter-spacing:.07em;color:var(--faint);margin-bottom:6px}
.bh .grow{flex:1}
.tools{position:sticky;top:0;z-index:5;max-width:1500px;margin:0 auto 16px;display:flex;flex-wrap:wrap;align-items:center;gap:8px;padding:10px 12px;border-radius:14px;background:var(--bg);box-shadow:var(--shadow)}
.tools .hint{max-width:none;white-space:normal}
.person{display:inline-flex;align-items:center;gap:7px;height:30px;padding:0 11px 0 4px;border-radius:15px;background:var(--bg);box-shadow:0 0 0 1px var(--line2);font-weight:600;cursor:grab;user-select:none}
.person .av{width:22px;height:22px}.person:active{cursor:grabbing}.person .n{font:600 11px/1 var(--font);color:var(--muted)}
.person.add{cursor:pointer;color:var(--muted);padding:0 11px;box-shadow:0 0 0 1px var(--line2) inset;background:none;border:1px dashed var(--line2)}
.person[aria-pressed="true"]{box-shadow:0 0 0 2px var(--c)}
.grid{max-width:1500px;margin:0 auto;display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:18px 16px}
.card{position:relative;background:var(--bg);border-radius:14px;box-shadow:0 0 0 1px var(--line);overflow:hidden;transition:box-shadow .15s,transform .15s;display:flex;flex-direction:column}
.card:hover{box-shadow:0 0 0 1px var(--line2),0 6px 20px -8px rgb(0 0 0/.25)}
.card.sel{box-shadow:0 0 0 2px var(--accent)}
.card.drop{box-shadow:0 0 0 2px var(--c);transform:translateY(-2px)}
.card .bar{height:5px;background:var(--c,transparent)}
.thumb{position:relative;aspect-ratio:16/9;background:var(--bg3);overflow:hidden}
.thumb iframe{position:absolute;left:0;top:0;width:1920px;height:1080px;border:0;transform-origin:0 0;pointer-events:none}
.thumb .no{position:absolute;inset:0;display:grid;place-items:center;color:var(--faint);font-size:12px}
.meta{display:flex;align-items:center;gap:8px;padding:9px 11px 10px}
.num{font:700 12px/1 var(--mono);color:var(--faint);width:22px}
.title{flex:1;min-width:0;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.spk{display:inline-flex;align-items:center;gap:6px;font-size:12px;font-weight:600;color:var(--muted)}
.spk .av{width:20px;height:20px;font-size:9.5px}
.notes{padding:0 11px 10px;display:grid;gap:4px}
.note{font-size:12px;color:var(--muted);display:flex;gap:6px;align-items:flex-start}.note .av{width:16px;height:16px;font-size:8.5px;margin-top:1px}
.note span:last-child{overflow:hidden;display:-webkit-box;-webkit-line-clamp:1;-webkit-box-orient:vertical}
.hand{position:absolute;left:10px;top:10px;z-index:2;font:600 11px/1 var(--font);padding:5px 8px;border-radius:7px;background:var(--bg);box-shadow:var(--shadow)}
.check{position:absolute;right:10px;top:10px;z-index:2;width:22px;height:22px;border-radius:6px;background:var(--glass);box-shadow:0 0 0 1px var(--line2);display:grid;place-items:center}
.card.sel .check{background:var(--accent);color:#fff}
.open{position:absolute;right:10px;bottom:10px;z-index:2;font:700 11px/1 var(--font);padding:5px 8px;border-radius:9px;background:#ffd166;color:#3a2a00}
`;

export class Board {
  constructor(app) { this.app = app; this.sel = new Set(); this.last = null; this.filter = 'all'; this.frames = new Map(); }
  start() {
    const app = this.app, deck = app.deck;
    document.documentElement.classList.add('pv-tool', 'rvw2-board');
    const hide = document.createElement('style');
    hide.textContent = 'html.rvw2-board,.rvw2-board body{height:auto!important;overflow:auto!important;margin:0}.rvw2-board .deck,.rvw2-board .chrome,.rvw2-board .deck-notes,.rvw2-board .deck-help,.rvw2-board .deck-toast,.rvw2-board #count{display:none!important}';
    document.head.appendChild(hide);
    window.addEventListener('keydown', (e) => { const t = e.composedPath()[0]; if (e.isTrusted && !(t && /^(INPUT|TEXTAREA)$/.test(t.tagName))) e.stopImmediatePropagation(); }, true);
    document.title = deck.title + ' · Board';
    this.host = document.createElement('div'); this.host.className = 'rvw2-host'; document.body.appendChild(this.host);
    for (const t of ['click', 'pointerdown', 'pointerup', 'mousedown', 'mouseup']) this.host.addEventListener(t, (e) => e.stopPropagation());
    this.shadow = this.host.attachShadow({ mode: 'open' });
    this.shadow.innerHTML = `<style>${STYLES}${BOARD_CSS}</style><div class="root"><div class="board"></div><div class="toast" hidden></div><div class="over"></div></div>`;
    app.shadow = this.shadow; app.$ = { toast: this.shadow.querySelector('.toast'), over: this.shadow.querySelector('.over'), bar: { hidden: true }, pop: { hidden: true } };
    app.renderBar = () => this.render(); app.renderMarks = () => {}; app.renderPeople = () => {};
    const redraw = () => { clearTimeout(this.t); this.t = setTimeout(() => this.render(), 60); };
    app.doc.getMap('annotations').observeDeep(redraw); app.doc.getMap('speakers').observe(redraw);
    app.provider.on((w) => { if (w === 'synced' || w === 'status' || w === 'who') redraw(); });
    if (app.session) { app.model.me = app.session; app.provider.awareness.setLocalState({ user: { color: colorOf(app.session.name) }, slide: null, mode: 'board' }); app.provider.connect(app.session.token); }
    this.io = new IntersectionObserver((es) => es.forEach((e) => this.thumb(+e.target.dataset.i, e.isIntersecting)), { rootMargin: '300px' });
    this.render();
  }
  roster() {
    const m = this.app.model, names = new Map();
    const add = (n) => { if (n && !names.has(n)) names.set(n, 0); };
    if (this.app.session) add(this.app.session.name);
    m.speakers.forEach((v) => { add(v.name); names.set(v.name, (names.get(v.name) || 0) + 1); });
    this.app.people().forEach((p) => { if (p.via === 'person') add(p.name); });
    m.all().forEach((a) => { const au = a.get('author'); if (au && au.via === 'person') add(au.name); });
    (this.extra || []).forEach(add);
    return [...names.entries()];
  }
  render() {
    const app = this.app, deck = app.deck, root = this.shadow.querySelector('.board');
    if (!app.session) {
      root.innerHTML = `<div class="bh"><div><div class="k">Board</div><h1>${esc(deck.title)}</h1></div></div><div class="tools"><span class="hint">Sign in to see who covers each slide and the notes on it.</span><button class="btn primary" data-signin>Sign in</button></div>`;
      root.querySelector('[data-signin]').onclick = async () => { await app.signIn(); app.model.me = app.session; app.provider.awareness.setLocalState({ user: { color: colorOf(app.session.name) }, slide: null, mode: 'board' }); this.render(); };
      return;
    }
    const m = app.model, ros = this.roster(), unassigned = deck.ids.filter((id) => !m.speaker(id)).length;
    const scroll = window.scrollY;
    const people = ros.map(([n, k]) => `<span class="person" draggable="true" data-name="${esc(n)}" style="--c:${colorOf(n)}" aria-pressed="${this.filter === 'p:' + n}" title="Drag onto slides, or select slides and click"><span class="av" style="--c:${colorOf(n)}">${esc(initial(n))}</span>${esc(n)}<span class="n">${k}</span></span>`).join('');
    const cards = deck.ids.map((id, i) => {
      const spk = m.speaker(id), prev = i ? m.speaker(deck.ids[i - 1]) : '', open = m.onSlide(id).map(view).filter((v) => v.status !== 'resolved');
      if (this.filter === 'open' && !open.length) return '';
      if (this.filter === 'none' && spk) return '';
      if (this.filter.startsWith('p:') && spk !== this.filter.slice(2)) return '';
      const hand = spk && spk !== prev && i > 0 ? `<span class="hand">${prev ? esc(prev) + ' → ' : ''}${esc(spk)}</span>` : '';
      return `<div class="card${this.sel.has(i) ? ' sel' : ''}" data-i="${i}" style="${spk ? `--c:${colorOf(spk)}` : ''}">
        <div class="bar"></div><div class="thumb" data-i="${i}"><span class="no">Slide ${i + 1}</span></div>${hand}
        <button class="check" data-check="${i}" aria-label="Select slide ${i + 1}">${this.sel.has(i) ? '✓' : ''}</button>${open.length ? `<span class="open">${open.length} open</span>` : ''}
        <div class="meta"><span class="num">${i + 1}</span><span class="title" title="${esc(deck.labels[i])}">${esc(deck.labels[i])}</span>${spk ? `<span class="spk"><span class="av" style="--c:${colorOf(spk)}">${esc(initial(spk))}</span>${esc(spk)}</span>` : '<span class="spk" style="color:var(--faint)">No speaker</span>'}</div>
        ${open.length ? `<div class="notes">${open.slice(0, 2).map((v) => `<div class="note"><span class="av${v.author.via === 'agent' ? ' agent' : ''}" style="--c:${colorOf(v.author.name)}">${esc(initial(v.author.name))}</span><span>${esc(v.body || v.suggestion || '')}</span></div>`).join('')}</div>` : ''}</div>`;
    }).join('');
    const live = (f) => `<button class="chip" data-f="${f[0]}" aria-pressed="${this.filter === f[0]}">${f[1]}</button>`;
    root.innerHTML = `<div class="bh"><div><div class="k">Board · ${deck.slides.length} slides · ${unassigned} without a speaker</div><h1>${esc(deck.title)}</h1></div><span class="grow"></span><span class="dot ${app.provider.status}"></span><span class="hint">${app.provider.status === 'live' ? 'Live' : 'Connecting…'}</span></div>
      <div class="tools">${people}<button class="person add" data-add>+ Person</button><span class="sep" style="width:1px;height:22px;background:var(--line2)"></span>
        ${[['all', 'All'], ['open', 'Open notes'], ['none', 'No speaker']].map(live).join('')}
        ${this.sel.size ? `<span class="sep" style="width:1px;height:22px;background:var(--line2)"></span><span class="hint">${this.sel.size} selected: click a person to give them these slides</span><button class="btn ghost" data-clear>Clear speaker</button><button class="btn ghost" data-none>Deselect</button>` : '<span class="hint">Drag a person onto slides, or select slides first</span>'}</div>
      <div class="grid">${cards}</div>`;
    window.scrollTo(0, scroll);
    this.wire(root);
  }
  assign(indices, name) {
    const m = this.app.model, d = this.app.deck;
    this.app.doc.transact(() => { for (const i of indices) m.setSpeaker(d.ids[i], d.labels[i], name); }, 'local');
  }
  wire(root) {
    const d = this.app.deck;
    root.querySelectorAll('[data-check]').forEach((b) => b.onclick = (e) => {
      const i = +b.dataset.check;
      if (e.shiftKey && this.last != null) { const [a, z] = [Math.min(this.last, i), Math.max(this.last, i)]; for (let k = a; k <= z; k++) this.sel.add(k); }
      else if (this.sel.has(i)) this.sel.delete(i); else this.sel.add(i);
      this.last = i; this.render();
    });
    root.querySelectorAll('.person[data-name]').forEach((p) => {
      p.onclick = () => { const n = p.dataset.name; if (this.sel.size) { this.assign([...this.sel], n); this.sel.clear(); } else this.filter = this.filter === 'p:' + n ? 'all' : 'p:' + n; this.render(); };
      p.addEventListener('dragstart', (e) => { e.dataTransfer.setData('text/plain', p.dataset.name); e.dataTransfer.effectAllowed = 'copy'; });
    });
    root.querySelectorAll('.card').forEach((c) => {
      c.addEventListener('dragover', (e) => { e.preventDefault(); c.classList.add('drop'); });
      c.addEventListener('dragleave', () => c.classList.remove('drop'));
      c.addEventListener('drop', (e) => { e.preventDefault(); c.classList.remove('drop'); const n = e.dataTransfer.getData('text/plain'); if (!n) return; const i = +c.dataset.i; this.assign(this.sel.has(i) ? [...this.sel] : [i], n); this.sel.clear(); });
      c.querySelector('.title').onclick = () => { window.open(location.href.split(/[?#]/)[0] + '#' + (+c.dataset.i + 1), '_blank', 'noopener'); };
      c.querySelector('.title').style.cursor = 'pointer';
    });
    root.querySelectorAll('[data-f]').forEach((b) => b.onclick = () => { this.filter = b.dataset.f; this.render(); });
    const add = root.querySelector('[data-add]'); if (add) add.onclick = () => { const n = (prompt('Name (as people know them):') || '').trim().slice(0, 32); if (n) { this.extra = [...(this.extra || []), n]; this.render(); } };
    const clr = root.querySelector('[data-clear]'); if (clr) clr.onclick = () => { this.assign([...this.sel], ''); this.sel.clear(); this.render(); };
    const none = root.querySelector('[data-none]'); if (none) none.onclick = () => { this.sel.clear(); this.render(); };
    root.querySelectorAll('.thumb').forEach((t) => { this.io.observe(t); const f = this.frames.get(+t.dataset.i); if (f) { t.appendChild(f); this.fit(t, f); } });
    void d;
  }
  // Preview frames: the deck itself at small scale, loaded while on screen, kept once loaded.
  thumb(i, visible) {
    if (!visible || this.frames.has(i)) return;
    const t = this.shadow.querySelector(`.thumb[data-i="${i}"]`); if (!t) return;
    if ([...this.frames.values()].filter((f) => !f.dataset.done).length >= 4) { setTimeout(() => this.thumb(i, true), 400); return; }
    const f = document.createElement('iframe'); f.setAttribute('tabindex', '-1'); f.setAttribute('aria-hidden', 'true'); f.loading = 'lazy';
    f.src = location.href.split(/[?#]/)[0] + '?view=mirror#' + (i + 1);
    f.onload = () => { f.dataset.done = '1'; const beats = window.__deck && window.__deck.slides && window.__deck.slides[i] ? window.__deck.slides[i].beats || 0 : 0; try { f.contentWindow.postMessage({ gdgDeck: this.app.deck.el.getAttribute('data-deck'), t: 'show', i, b: beats }, '*'); } catch { /* fine */ } const no = t.querySelector('.no'); if (no) no.remove(); };
    this.frames.set(i, f); t.appendChild(f); this.fit(t, f);
  }
  fit(t, f) { const w = t.clientWidth || 260; f.style.transform = `scale(${w / 1920})`; }
}
