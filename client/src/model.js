// Reading and changing the deck's shared document from the browser. Same shape and rules as the
// relay's lib/deckdoc.mjs (SCHEMA.md), applied straight to the live Yjs document.
import * as Y from 'yjs';

const now = () => new Date().toISOString();
const rid = () => { const a = new Uint8Array(6); crypto.getRandomValues(a); return btoa(String.fromCharCode(...a)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); };

export class Model {
  constructor(doc, me) {
    this.doc = doc; this.me = me;
    this.anns = doc.getMap('annotations'); this.speakers = doc.getMap('speakers');
    this.activity = doc.getMap('activity'); this.meta = doc.getMap('meta');
  }
  author() { return { email: this.me.email, name: this.me.name, via: 'person', label: '' }; }
  tx(fn) { let out; this.doc.transact(() => { out = fn(); }, 'local'); return out; }

  // ---------- Reading.
  all() { const out = []; this.anns.forEach((a) => out.push(a)); return out.sort((x, y) => (x.get('created') < y.get('created') ? -1 : 1)); }
  onSlide(slideId) { return this.all().filter((a) => a.get('slide') === slideId); }
  get(id) { return this.anns.get(id); }
  speaker(slideId) { const s = this.speakers.get(slideId); return s ? s.name : ''; }
  agents() { const out = [], cut = Date.now() - 120000; this.activity.forEach((v) => { if (v && Date.parse(v.at) > cut) out.push(v); }); return out; }

  // ---------- Changes.
  annotate({ slide, label, n, kind, text, suggestion, target }) {
    return this.tx(() => {
      const id = rid(), a = new Y.Map(), t = now();
      this.anns.set(id, a);
      a.set('id', id); a.set('slide', slide); a.set('label', label || ''); a.set('n', n || null); a.set('kind', kind || 'comment');
      a.set('target', target || null); a.set('status', 'open'); a.set('author', this.author());
      a.set('created', t); a.set('updated', t); a.set('claim', null); a.set('resolved', null); a.set('accepted', null);
      const body = new Y.Text(); a.set('body', body); if (text) body.insert(0, text);
      if (kind === 'suggestion') { const s = new Y.Text(); a.set('suggestion', s); s.insert(0, suggestion || ''); }
      a.set('replies', new Y.Array());
      return id;
    });
  }
  reply(id, text) {
    const a = this.get(id); if (!a) return null;
    return this.tx(() => {
      const r = new Y.Map(), b = new Y.Text(), k = rid();
      r.set('id', k); r.set('author', this.author()); r.set('at', now()); r.set('body', b);
      a.get('replies').push([r]); b.insert(0, text); a.set('updated', now());
      return k;
    });
  }
  resolve(id, note) { const a = this.get(id); if (!a) return; this.tx(() => { a.set('resolved', { name: this.me.name, email: this.me.email, via: 'person', at: now(), note: note || null, commit: null }); a.set('status', 'resolved'); a.set('claim', null); a.set('updated', now()); }); }
  reopen(id) { const a = this.get(id); if (!a) return; this.tx(() => { a.set('resolved', null); a.set('status', 'open'); a.set('updated', now()); }); }
  claim(id, release) { const a = this.get(id); if (!a) return; this.tx(() => { a.set('claim', release ? null : { name: this.me.name, email: this.me.email, via: 'person', at: now() }); a.set('status', release ? 'open' : 'claimed'); a.set('updated', now()); }); }
  // Accepting a suggestion asks whoever edits the deck (usually an agent) to apply it.
  accept(id) { const a = this.get(id); if (!a) return; this.tx(() => { a.set('accepted', { name: this.me.name, email: this.me.email, at: now() }); a.set('updated', now()); }); }
  remove(id) { const a = this.get(id); if (!a || a.get('author').email !== this.me.email) return false; this.tx(() => this.anns.delete(id)); return true; }
  setSpeaker(slide, label, name) { this.tx(() => { if (!name) this.speakers.delete(slide); else this.speakers.set(slide, { name, label: label || '', by: this.me.name, via: 'person', at: now() }); }); }
  publishMeta(deck) {
    const slides = deck.ids.map((id, i) => ({ id, n: i + 1, label: deck.labels[i] }));
    const next = { title: deck.title, liveUrl: deck.liveUrl || null, slides };
    const cur = this.meta.toJSON();
    if (JSON.stringify({ title: cur.title, liveUrl: cur.liveUrl, slides: cur.slides }) === JSON.stringify(next)) return;
    this.tx(() => { for (const [k, v] of Object.entries(next)) this.meta.set(k, v); this.meta.set('seen', now()); });
  }
}

// Plain values from a live annotation, for drawing.
export function view(a) {
  if (!a) return null;
  return {
    id: a.get('id'), slide: a.get('slide'), label: a.get('label'), n: a.get('n'), kind: a.get('kind'), status: a.get('status'),
    author: a.get('author') || {}, created: a.get('created'), updated: a.get('updated'), target: a.get('target'),
    claim: a.get('claim'), resolved: a.get('resolved'), accepted: a.get('accepted') || null,
    body: a.get('body') ? a.get('body').toString() : '', suggestion: a.get('suggestion') ? a.get('suggestion').toString() : null,
    replies: (a.get('replies') ? a.get('replies').toArray() : []).map((r) => ({ id: r.get('id'), author: r.get('author') || {}, at: r.get('at'), body: r.get('body') ? r.get('body').toString() : '', y: r.get('body') })),
  };
}
