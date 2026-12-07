// The deck this page shows, read the same way on the GDG and ACM kits (.deck > .slide, letterboxed
// with CSS) and on ExplorAI (#stage > section, scaled with a transform; explorai-presenter.js marks
// it .deck). Slide ids match scripts/review.mjs exactly: data-id, else the section's id, else its
// aria-label or first heading as a slug, with -2, -3 for repeats.

export function slug(t) {
  return String(t).toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/['’]/g, '')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60).replace(/-+$/, '');
}

export function readDeck() {
  const el = document.querySelector('.deck');
  if (!el) return null;
  const slides = Array.prototype.filter.call(el.children, (c) => c.classList.contains('slide') || c.tagName === 'SECTION');
  const id = (el.getAttribute('data-deck') || '').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64);
  if (!id || !slides.length) return null;
  const club = el.getAttribute('data-club') || (/^(acm|explorai)-/.exec(id) || [])[1] || 'gdg';
  const seen = {};
  const ids = slides.map((s, i) => {
    const h = s.querySelector('h1, h2');
    let k = s.getAttribute('data-id') || s.id || slug(s.getAttribute('aria-label') || (h ? h.textContent : '')) || 'slide-' + (i + 1);
    k = slug(k) || 'slide-' + (i + 1);
    const base = k; let n = 2; while (seen[k]) k = base + '-' + n++;
    seen[k] = true; return k;
  });
  const labels = slides.map((s, i) => {
    const l = s.getAttribute('aria-label'); if (l) return l;
    const h = s.querySelector('h1, h2'); return h ? h.textContent.replace(/\s+/g, ' ').trim() : 'Slide ' + (i + 1);
  });
  const title = el.getAttribute('data-ledger') || document.title;
  const liveUrl = el.getAttribute('data-live-url') || (/^https:/.test(location.protocol) ? location.href.split(/[?#]/)[0] : null);
  return { el, slides, ids, labels, id, club, title, liveUrl };
}

// Where the deck is now: slide index and press. Every deck here exposes window.__deck.state().
export function state() {
  const d = window.__deck;
  const s = d && d.state ? d.state() : null;
  return s ? { i: s.i, b: s.b || 0, busy: !!s.busy } : { i: 0, b: 0, busy: false };
}
export function go(i) { if (location.hash !== '#' + (i + 1)) location.hash = '#' + (i + 1); }

// The slide's box on screen, and the scale from slide coordinates (1920 x 1080) to screen pixels.
export function frame(slideEl) {
  const r = slideEl.getBoundingClientRect();
  const k = r.width / 1920 || 1;
  return { left: r.left, top: r.top, k, width: r.width, height: r.height };
}
export function toSlide(f, x, y) { return { x: (x - f.left) / f.k, y: (y - f.top) / f.k }; }
export function rectToSlide(f, r) { return { x: (r.left - f.left) / f.k, y: (r.top - f.top) / f.k, w: r.width / f.k, h: r.height / f.k }; }
export function rectToScreen(f, r) { return { left: f.left + r.x * f.k, top: f.top + r.y * f.k, width: r.w * f.k, height: r.h * f.k }; }
