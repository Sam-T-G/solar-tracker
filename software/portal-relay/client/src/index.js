// Entry: the relay serves this bundle at /client/v1/annotate.js. A deck loads it through its small
// review.js loader. Views:
//   (none)      the deck window: annotate mode (A), notes inbox (I), presence
//   review      the whole-deck board
//   presenter, remote, runsheet   read-only: speakers and open notes for presenter.js
//   mirror      a preview frame: nothing
// window.__review is the interface presenter.js reads; it works before sign-in from the speakers
// baked into the deck at publish time (data-owner).
import { readDeck } from './deck.js';
import { App, colorOf } from './app.js';
import { Board } from './board.js';
import { view } from './model.js';
import * as session from './session.js';

const SCRIPT = document.currentScript;
const RELAY = (SCRIPT && SCRIPT.src && new URL(SCRIPT.src).origin) || 'https://deck-relay-954308885597.us-west1.run.app';

function boot() {
  if (window.__review && window.__review.v === 2) return;
  const deck = readDeck(); if (!deck) return;
  const VIEW = (/[?&]view=(\w+)/.exec(location.search) || [])[1] || '';
  if (VIEW === 'mirror') return;
  const app = new App(deck, RELAY, VIEW);
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  window.__review = {
    v: 2,
    ownerOf(i) { const id = deck.ids[i]; if (!id) return ''; return app.provider.synced ? app.model.speaker(id) : deck.slides[i].getAttribute('data-owner') || ''; },
    idOf(i) { return deck.ids[i]; },
    openCount(i) { return app.model.onSlide(deck.ids[i]).filter((a) => a.get('status') !== 'resolved').length; },
    threadsOf(i) { return app.model.onSlide(deck.ids[i]).map(view).filter((v) => v.status !== 'resolved'); },
    on(fn) { app.fns.add(fn); },
    live() { return app.provider.status === 'live'; },
    chip(name, cls) { return name ? `<span class="rvw-who${cls ? ' ' + cls : ''}" style="--c:${colorOf(name)}"><b>${esc(String(name).charAt(0).toUpperCase())}</b>${esc(name)}</span>` : ''; },
    color: colorOf,
    app,
  };
  if (VIEW === 'review') { new Board(app).start(); return; }
  if (VIEW) { if (session.load()) { app.mountQuiet(); app.connect(); } return; }
  app.start();
}
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => setTimeout(boot, 0)); else setTimeout(boot, 0);
