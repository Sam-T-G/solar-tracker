// Talking to the relay: sign-in (the same session the deck review uses, so one sign-in covers both),
// the portal API, and the live rooms (Yjs over WebSocket, through the deck client's Provider).
import * as Y from 'yjs';
import { Provider } from '../src/provider.js';
import { load, save, clear, me as whoAmI, mintAgentToken } from '../src/session.js';

export { load as loadSession, clear as clearSession, mintAgentToken };

export function signIn(relay, title) {
  return new Promise((resolve, reject) => {
    const url = `${relay}/auth?origin=${encodeURIComponent(location.origin)}&deck=${encodeURIComponent(title.slice(0, 80))}&app=portal`;
    const w = window.open(url, 'rcc-review-signin', 'popup,width=460,height=660');
    if (!w) { reject(new Error('Your browser blocked the sign-in window. Allow pop-ups for this page, then press Sign in again.')); return; }
    const relayOrigin = new URL(relay).origin;
    function onMsg(e) {
      if (e.origin !== relayOrigin || !e.data || e.data.type !== 'rcc-review-session') return;
      cleanup(); save(e.data.session); resolve(load());
    }
    const t = setInterval(() => { if (w.closed) { cleanup(); reject(new Error('The sign-in window closed before you signed in.')); } }, 500);
    function cleanup() { clearInterval(t); window.removeEventListener('message', onMsg); }
    window.addEventListener('message', onMsg);
  });
}
export { whoAmI };

export class Api {
  constructor(relay, project, token) { this.relay = relay; this.project = project; this.token = token; }
  async get(path = '') {
    const r = await fetch(`${this.relay}/api/p/${this.project}${path}`, { headers: { Authorization: 'Bearer ' + this.token } });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { const e = new Error(j.error || `The relay answered ${r.status}.`); e.status = r.status; throw e; }
    return j;
  }
  async post(path, body = {}) {
    const r = await fetch(`${this.relay}/api/p/${this.project}${path}`, { method: 'POST', headers: { Authorization: 'Bearer ' + this.token, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { const e = new Error(j.error || `The relay answered ${r.status}.`); e.status = r.status; throw e; }
    return j;
  }
  async op(body) {
    const r = await fetch(`${this.relay}/api/p/${this.project}`, { method: 'POST', headers: { Authorization: 'Bearer ' + this.token, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { const e = new Error(j.error || `The relay answered ${r.status}.`); e.status = r.status; throw e; }
    return j.result;
  }
}

// Live rooms, shared by every view that needs them and closed a minute after the last one leaves.
export class Rooms {
  constructor(relay, club, token, onSignedOut) { this.relay = relay; this.club = club; this.token = token; this.map = new Map(); this.onSignedOut = onSignedOut; }
  open(name) {
    let r = this.map.get(name);
    if (!r) {
      const doc = new Y.Doc(), provider = new Provider(this.relay, this.club, name, doc);
      provider.on((what) => { if (what === 'signed-out') this.onSignedOut(); });
      provider.connect(this.token);
      r = { name, doc, provider, refs: 0, closeT: 0 };
      this.map.set(name, r);
    }
    r.refs++; clearTimeout(r.closeT);
    return r;
  }
  release(name) {
    const r = this.map.get(name); if (!r) return;
    r.refs--;
    if (r.refs <= 0) r.closeT = setTimeout(() => { r.provider.close(); r.doc.destroy(); this.map.delete(name); }, 60000);
  }
  closeAll() { for (const r of this.map.values()) { r.provider.close(); r.doc.destroy(); } this.map.clear(); }
}
export { Y };
