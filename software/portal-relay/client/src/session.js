// Signing in: a popup on the relay (the one origin Google allows) posts the session back here.
// The session lives in this browser's localStorage for this site, 30 days.
const KEY = 'rcc-review-v2-session';

export function load() {
  try { const s = JSON.parse(localStorage.getItem(KEY) || 'null'); if (s && s.token && s.exp > Date.now()) return s; } catch { /* blocked storage */ }
  return null;
}
export function save(s) { try { localStorage.setItem(KEY, JSON.stringify({ ...s, exp: Date.now() + 29 * 86400000 })); } catch { /* private window */ } }
export function clear() { try { localStorage.removeItem(KEY); } catch { /* fine */ } }

export function signIn(relay, deckTitle) {
  return new Promise((resolve, reject) => {
    const url = `${relay}/auth?origin=${encodeURIComponent(location.origin)}&deck=${encodeURIComponent((deckTitle || '').slice(0, 80))}`;
    const w = window.open(url, 'rcc-review-signin', 'popup,width=460,height=640');
    if (!w) { reject(new Error('Your browser blocked the sign-in window. Allow pop-ups for this page, then try again.')); return; }
    const relayOrigin = new URL(relay).origin;
    function onMsg(e) {
      if (e.origin !== relayOrigin || !e.data || e.data.type !== 'rcc-review-session') return;
      cleanup(); save(e.data.session); resolve(load());
    }
    const t = setInterval(() => { if (w.closed) { cleanup(); reject(new Error('Sign-in window closed.')); } }, 500);
    function cleanup() { clearInterval(t); window.removeEventListener('message', onMsg); }
    window.addEventListener('message', onMsg);
  });
}

export async function me(relay, token) {
  const r = await fetch(relay + '/api/me', { headers: { Authorization: 'Bearer ' + token } });
  if (r.status === 401) return null;
  if (!r.ok) throw new Error('relay ' + r.status);
  return r.json();
}

export async function mintAgentToken(relay, token, label) {
  const r = await fetch(relay + '/auth/agent-token', { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify({ label }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || 'Could not create an agent token.');
  return j.token;
}
