// Pages the relay serves itself.
//   /auth        the sign-in popup a deck opens: Google's button on the relay's own origin (the one
//                origin the OAuth client allows), then the session goes back to the deck that opened
//                it with postMessage, so it works from the live site, localhost, or a file.
//   /auth/check  a bare Google button, for checking the OAuth client's authorized origin.
//   noticePage() one short message in the same card, for the Connect Discord return page
//                (discordoauth.mjs).
import { createHash } from 'node:crypto';
import { GOOGLE_CLIENT_ID } from './auth.mjs';

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export function pages(allowedOrigin) {
  function html(res, body) { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY' }); res.end(body); }
  return {
    check(res) {
      html(res, `<!doctype html><meta charset="utf-8"><title>Sign-in check</title>
<script src="https://accounts.google.com/gsi/client" async onload="google.accounts.id.initialize({client_id:'${GOOGLE_CLIENT_ID}',callback:function(){}});google.accounts.id.renderButton(document.getElementById('b'),{theme:'outline',size:'large'});"></script>
<p>Google sign-in check for the deck relay.</p><div id="b"></div>`);
    },
    signIn(res) {
      html(res, `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Sign in · Deck review</title>
<meta name="color-scheme" content="light dark">
<style>
:root{--bg:#f6f6f3;--dot:#e2e2dc;--card:#fff;--fg:#1c1c1a;--muted:#62625c;--line:#e4e4de;--soft:#f1f1ec;--ok:#1e7d3a;--warn:#a1420a;--ring:#1a73e8;
  --gdg:#188038;--acm:#e8590c;--explorai:#a8487a;--solar:#b07d00;--shadow:0 1px 2px rgb(0 0 0/.04),0 8px 28px rgb(0 0 0/.07)}
@media (prefers-color-scheme:dark){:root{--bg:#121211;--dot:#24241f;--card:#1b1b19;--fg:#ecece6;--muted:#a3a39b;--line:#2f2f2a;--soft:#24241f;--ok:#7fd093;--warn:#f0a26b;--ring:#8ab4f8;
  --gdg:#81c995;--acm:#ff9a5c;--explorai:#e7a6c6;--solar:#f2c14e;--shadow:0 1px 2px rgb(0 0 0/.3),0 12px 32px rgb(0 0 0/.35)}}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px 16px;background:var(--bg);background-image:radial-gradient(var(--dot) 1px,transparent 1px);background-size:22px 22px;
  color:var(--fg);font:15px/1.5 ui-sans-serif,-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;-webkit-font-smoothing:antialiased}
.card{width:min(392px,100%);min-width:0;max-width:100%;background:var(--card);border:1px solid var(--line);border-radius:22px;box-shadow:var(--shadow);padding:28px 28px 22px}
.brand{display:flex;align-items:center;gap:10px;margin-bottom:22px}
.brand svg{width:30px;height:30px;flex:none}.brand b{font-weight:600;letter-spacing:-.01em}.brand span{color:var(--muted);font-size:13px;margin-left:auto}
h1{font-size:22px;line-height:1.25;letter-spacing:-.02em;font-weight:650;margin:0 0 6px}
.lede{margin:0 0 18px;color:var(--muted)}
.from{display:flex;align-items:center;gap:8px;margin:0 0 18px;padding:10px 12px;border-radius:12px;background:var(--soft);font-size:13.5px;color:var(--muted)}
.from strong{color:var(--fg);font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.from[hidden],[hidden]{display:none!important}
#b{display:flex;justify-content:center;min-height:44px;color-scheme:light}#b iframe{color-scheme:light}
@media (max-width:420px){.card{padding:22px 18px 18px;border-radius:18px}h1{font-size:20px}}
.state{display:flex;flex-direction:column;align-items:center;text-align:center;gap:10px;padding:6px 0 4px}
.spin{width:28px;height:28px;border-radius:50%;border:3px solid var(--line);border-top-color:var(--fg);animation:s .8s linear infinite}@keyframes s{to{transform:rotate(1turn)}}
@media (prefers-reduced-motion:reduce){.spin{animation-duration:2.4s}}
.avatar{width:56px;height:56px;border-radius:50%;object-fit:cover;background:var(--soft);display:grid;place-items:center;font-weight:650;font-size:22px;position:relative}
.badge{position:absolute;right:-2px;bottom:-2px;width:22px;height:22px;border-radius:50%;background:var(--ok);display:grid;place-items:center;border:2px solid var(--card)}
.state h2{margin:4px 0 0;font-size:17px;font-weight:650}.state p{margin:0;color:var(--muted)}
.clubs{display:flex;gap:6px;flex-wrap:wrap;justify-content:center;margin-top:2px}
.club{font-size:12.5px;font-weight:600;padding:3px 10px;border-radius:999px;background:var(--soft);display:inline-flex;align-items:center;gap:6px}
.club i{width:7px;height:7px;border-radius:50%;background:var(--c)}
.icon{width:44px;height:44px;border-radius:50%;display:grid;place-items:center;background:var(--soft);color:var(--warn)}
.btn{font:inherit;font-weight:600;font-size:14px;border:1px solid var(--line);background:var(--card);color:var(--fg);border-radius:999px;padding:8px 16px;cursor:pointer;margin-top:6px}
.btn:hover{background:var(--soft)}.btn:focus-visible{outline:3px solid var(--ring);outline-offset:2px}
.fine{margin:20px 0 0;padding-top:14px;border-top:1px solid var(--line);font-size:12.5px;color:var(--muted)}
code{font:12.5px ui-monospace,SFMono-Regular,Menlo,monospace}
</style>
<main class="card" aria-live="polite">
  <div class="brand"><svg viewBox="0 0 32 32" aria-hidden="true"><rect x="2" y="5" width="28" height="19" rx="5" fill="none" stroke="currentColor" stroke-width="2"/><rect x="7" y="10" width="11" height="4" rx="2" fill="#f2c94c"/><rect x="7" y="16" width="16" height="3" rx="1.5" fill="currentColor" opacity=".25"/><circle cx="24" cy="24" r="6" fill="#1a73e8"/><path d="M21.6 24.2l1.6 1.6 3.2-3.4" fill="none" stroke="#fff" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg><b>Deck review</b><span>RCC clubs</span></div>
  <section id="ready">
    <h1 id="title">Sign in to review decks</h1>
    <p class="lede" id="lede">Highlight anything on a slide, leave notes, and see who is covering what, live with your club and its agents.</p>
    <p class="from" id="from" hidden>From <strong id="fromName"></strong></p>
    <div id="b"></div>
  </section>
  <section class="state" id="checking" hidden><div class="spin" role="img" aria-label="Checking"></div><p>Checking your club access…</p></section>
  <section class="state" id="done" hidden>
    <div class="avatar" id="avatar"><span class="badge"><svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><path d="M2.5 6.2l2.2 2.2 4.8-5" fill="none" stroke="#fff" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg></span></div>
    <h2 id="doneName"></h2><div class="clubs" id="clubs"></div><p id="doneNext"></p>
  </section>
  <section class="state" id="denied" hidden>
    <div class="icon"><svg width="22" height="22" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="2"/><path d="M12 7v6M12 16.5v.5" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg></div>
    <h2 id="deniedTitle">Not on a club list yet</h2><p id="deniedText"></p><button class="btn" type="button" id="again">Use a different account</button>
  </section>
  <p class="fine">Only people on a club's list can sign in. Your email is used only to check that list; sessions last 30 days.</p>
</main>
<script>
var ALLOWED = ${JSON.stringify(allowedOrigin.map(String))};
var q = new URLSearchParams(location.search), target = q.get('origin') || '', deckName = (q.get('deck') || '').slice(0, 80);
var CLUBS = { gdg: ['GDG', 'var(--gdg)'], acm: ['ACM', 'var(--acm)'], explorai: ['ExplorAI', 'var(--explorai)'], solar: ['Solar Tracker', 'var(--solar)'] };
// A project portal (app=portal) opens the same popup; only the heading and lede change.
var portal = q.get('app') === 'portal';
function ok(o) { return ALLOWED.some(function (re) { return new RegExp(re.slice(1, re.lastIndexOf('/'))).test(o); }); }
function $(id) { return document.getElementById(id); }
function show(id) { ['ready', 'checking', 'done', 'denied'].forEach(function (k) { $(k).hidden = k !== id; }); }
if (deckName) { $('fromName').textContent = deckName; $('from').hidden = false; }
if (portal) {
  document.title = 'Sign in \u00b7 ' + (deckName || 'Project portal');
  $('title').textContent = 'Sign in to ' + (deckName || 'the project portal');
  $('lede').textContent = 'Team notes, requests between teams, decisions, and chat for the project. Only people on the project\u2019s member list can sign in.';
}
function signedIn(data) {
  var av = $('avatar');
  if (data.picture) { var img = document.createElement('img'); img.src = data.picture; img.alt = ''; img.className = 'avatar'; img.referrerPolicy = 'no-referrer'; av.style.background = 'none'; av.insertBefore(img, av.firstChild); }
  else av.insertBefore(document.createTextNode((data.name || '?').charAt(0).toUpperCase()), av.firstChild);
  $('doneName').textContent = 'Signed in as ' + data.name;
  $('clubs').innerHTML = '';
  (data.clubs || []).forEach(function (c) { var s = document.createElement('span'), k = CLUBS[c] || [c, 'var(--muted)']; s.className = 'club'; s.style.setProperty('--c', k[1]); s.innerHTML = '<i></i>'; s.appendChild(document.createTextNode(k[0])); $('clubs').appendChild(s); });
  show('done');
  if (!window.opener) { $('doneNext').textContent = portal ? 'Go back to the portal and press Sign in again.' : 'Go back to the deck and press Sign in again.'; return; }
  if (!ok(target)) { $('doneNext').textContent = 'This sign-in came from a page the relay does not serve, so it was not passed on.'; return; }
  // A page opened as a local file has the origin "null", and postMessage could only reach it with "*",
  // which would hand the session to any page that opened this window. So a file never gets one.
  if (target === 'null') { $('doneNext').textContent = 'This page was opened as a file. Open it from its live site or a local server (like npx serve) to sign in.'; return; }
  window.opener.postMessage({ type: 'rcc-review-session', session: data }, target);
  $('doneNext').textContent = 'You are all set. This window closes itself.';
  setTimeout(function () { window.close(); }, 1400);
}
function denied(title, text) { $('deniedTitle').textContent = title; $('deniedText').textContent = text; show('denied'); }
function onCredential(r) {
  show('checking');
  fetch('/auth/google', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ credential: r.credential }) })
    .then(function (x) { return x.json().then(function (j) { return { s: x.status, j: j }; }); })
    .then(function (x) {
      if (x.s === 200) signedIn(x.j);
      else if (x.s === 403) denied('Not on a club list yet', (x.j.email || 'This account') + ' is not on any club\u2019s list. Ask a club admin to add it, or use the Google account your club has on file.');
      else denied('Sign-in did not go through', x.j.error || 'Try again in a moment.');
    })
    .catch(function () { denied('Could not reach the review relay', 'Check this computer’s connection, then try again.'); });
}
$('again').addEventListener('click', function () { show('ready'); if (window.google) google.accounts.id.prompt(); });
</script>
<script src="https://accounts.google.com/gsi/client" async onload="google.accounts.id.initialize({client_id:'${esc(GOOGLE_CLIENT_ID)}',callback:onCredential,auto_select:true,itp_support:true});google.accounts.id.renderButton(document.getElementById('b'),{theme:matchMedia('(prefers-color-scheme: dark)').matches?'filled_black':'outline',size:'large',shape:'pill',text:'continue_with',width:Math.max(200,Math.min(320,document.getElementById('b').clientWidth))});google.accounts.id.prompt();"></script>
</html>`);
    },
  };
}

// A one-line page in the sign-in popup's card and colors: a heading, a line, and a link. With `go`, the
// page replaces itself with that address (location.replace, so the address with Discord's code and
// state leaves the history), with a meta refresh in case scripts are off. No outside resources: the
// policy allows only this page's own style and its one script, by hash.
export function noticePage({ title, text, link = null, linkText = 'Back to the portal', go = null }) {
  const script = go ? `location.replace(${JSON.stringify(go).replace(/</g, '\\u003c')});` : '';
  const hash = script ? createHash('sha256').update(script).digest('base64') : '';
  const html = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title>
<meta name="color-scheme" content="light dark">${go ? `\n<meta http-equiv="refresh" content="2;url=${esc(go)}">` : ''}
<style>
:root{--bg:#f6f6f3;--dot:#e2e2dc;--card:#fff;--fg:#1c1c1a;--muted:#62625c;--line:#e4e4de;--ring:#1a73e8;--shadow:0 1px 2px rgb(0 0 0/.04),0 8px 28px rgb(0 0 0/.07)}
@media (prefers-color-scheme:dark){:root{--bg:#121211;--dot:#24241f;--card:#1b1b19;--fg:#ecece6;--muted:#a3a39b;--line:#2f2f2a;--ring:#8ab4f8;--shadow:0 1px 2px rgb(0 0 0/.3),0 12px 32px rgb(0 0 0/.35)}}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px 16px;background:var(--bg);background-image:radial-gradient(var(--dot) 1px,transparent 1px);background-size:22px 22px;
  color:var(--fg);font:15px/1.5 ui-sans-serif,-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;-webkit-font-smoothing:antialiased}
.card{width:min(392px,100%);background:var(--card);border:1px solid var(--line);border-radius:22px;box-shadow:var(--shadow);padding:28px 28px 22px}
h1{font-size:22px;line-height:1.25;letter-spacing:-.02em;font-weight:650;margin:0 0 6px}
p{margin:0 0 14px;color:var(--muted)}
a{color:var(--fg);font-weight:600}a:focus-visible{outline:3px solid var(--ring);outline-offset:2px;border-radius:4px}
@media (max-width:420px){.card{padding:22px 18px 18px;border-radius:18px}h1{font-size:20px}}
</style>
<main class="card"><h1>${esc(title)}</h1><p>${esc(text)}</p>${link ? `<a href="${esc(link)}">${esc(linkText)}</a>` : ''}</main>${script ? `\n<script>${script}</script>` : ''}
</html>`;
  const csp = `default-src 'none'; style-src 'unsafe-inline'; ${hash ? `script-src 'sha256-${hash}'; ` : ''}base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;
  return { html, csp };
}
