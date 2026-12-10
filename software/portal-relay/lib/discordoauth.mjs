// Connect Discord (PORTAL.md "People"): a person links their Discord account to the portal in one click,
// with Discord's OAuth2 authorization code flow and the `identify` scope only.
//
//   POST /api/p/<project>/discord/connect   (portalapi.mjs) a signed-in person (never an agent) gets
//                                            Discord's authorize URL, with a signed state
//   GET  /discord/oauth?code&state           Discord sends the browser back here: the relay checks the
//                                            state, trades the code for a token, reads the user id from
//                                            /users/@me, links it, and sends the browser to Profile
//
// The client id is the application id (the bot's /applications/@me, saved in index meta discordAppId);
// the client secret comes from projects.mjs discordOauthEnv. The redirect URI is <relay>/discord/oauth
// and has to be listed under OAuth2 > Redirects in the developer portal. The user's access token is used
// for one /users/@me call, then revoked and dropped: it is never stored or logged.
//
// The state is {project, person key, nonce, expiry, redirect URI}, signed with an HMAC of the session
// secret, good for 10 minutes and once: used nonces are remembered until they expire (in memory; the
// relay runs one instance, and Discord's code is single use too).
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import * as P from './projects.mjs';
import * as D from './portaldoc.mjs';
import * as discord from './discord.mjs';
import * as R from './discordpeople.mjs';
import * as M from './metrics.mjs';
import { noticePage } from './pages.mjs';

const STATE_MS = 600000;
const AUTHORIZE = 'https://discord.com/oauth2/authorize';
const UA = 'DiscordBot (https://github.com/Sam-T-G/solar-tracker, 1.0)';
const apiBase = () => (process.env.DISCORD_API_BASE || 'https://discord.com/api/v10').replace(/\/$/, '');
// https://discord.com/api/oauth2/token (the token URL in Discord's OAuth2 docs), next to the API base.
const tokenUrl = () => apiBase().replace(/\/v\d+$/, '') + '/oauth2/token';

// ---------- The state.
const secret = () => { const s = process.env.SESSION_SECRET; if (!s) throw new Error('SESSION_SECRET is not set'); return s; };
const mac = (payload) => createHmac('sha256', secret()).update('discord-oauth-state:' + payload).digest();
export function makeState(p, key, redirect, now = Date.now()) {
  const payload = Buffer.from(JSON.stringify({ p: p.id, k: key, n: randomBytes(16).toString('base64url'), x: now + STATE_MS, r: redirect })).toString('base64url');
  return payload + '.' + mac(payload).toString('base64url');
}
const used = new Map();   // nonce -> expiry
const sweep = () => { const t = Date.now(); for (const [n, x] of used) if (x < t) used.delete(n); };
// {data} for a good state (and it is now used up), or {why: 'bad' | 'expired' | 'used', data?}. `data`
// on an expired or used state is signed, so its project can be trusted for the link back.
export function takeState(state) {
  const [payload, sig] = String(state || '').split('.');
  if (!payload || !sig || !/^[\w-]+$/.test(payload) || !/^[\w-]+$/.test(sig)) return { why: 'bad' };
  const want = mac(payload), got = Buffer.from(sig, 'base64url');
  if (got.length !== want.length || !timingSafeEqual(got, want)) return { why: 'bad' };
  let data; try { data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')); } catch { return { why: 'bad' }; }
  if (!data || !P.project(data.p) || !/^[0-9a-f]{16}$/.test(String(data.k || '')) || typeof data.n !== 'string') return { why: 'bad' };
  if (!(Number(data.x) > Date.now())) return { why: 'expired', data };
  sweep();
  if (used.has(data.n)) return { why: 'used', data };
  used.set(data.n, Number(data.x));
  return { data };
}

// The relay's own address, as the browser reached it: RELAY_URL if set, else the Host header (https,
// or http for a local relay).
export function relayBase(req) {
  if (process.env.RELAY_URL) return process.env.RELAY_URL.replace(/\/$/, '');
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() || (/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host) ? 'http' : 'https');
  return `${proto}://${host}`;
}

const unverifiedProject = (state) => { try { return String(JSON.parse(Buffer.from(String(state || '').split('.')[0], 'base64url').toString('utf8')).p || ''); } catch { return ''; } };

// ---------- POST /api/p/<project>/discord/connect. Returns {status, body}.
export async function connect(p, who, req) {
  if (who.via !== 'person') return { status: 403, body: { error: 'only a person can connect their own Discord account' } };
  if (!discord.oauthSecret(p) || !discord.botToken(p)) return { status: 503, body: { error: 'Connect Discord is not set up for this project' } };
  const ix = await D.index(p), key = D.keyOf(who.email);
  if (!ix.people.get(key)) return { status: 400, body: { error: 'save your name and teams first' } };
  let clientId = String(ix.meta.get('discordAppId') || '');
  if (!/^\d{17,20}$/.test(clientId)) {
    try { clientId = String((await discord.appInfo(p)).id || ''); } catch { clientId = ''; }
    if (!/^\d{17,20}$/.test(clientId)) return { status: 503, body: { error: "The relay couldn't look up the Discord application. Try again in a minute." } };
  }
  const redirect = relayBase(req) + '/discord/oauth';
  const q = new URLSearchParams({ response_type: 'code', client_id: clientId, scope: 'identify', state: makeState(p, key, redirect), redirect_uri: redirect });
  return { status: 200, body: { url: `${AUTHORIZE}?${q}` } };
}

// ---------- GET /discord/oauth.
function page(res, status, { title, text, link, go }) {
  const { html, csp } = noticePage({ title, text, link, go });
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Security-Policy': csp, 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY', 'X-Content-Type-Options': 'nosniff' });
  res.end(html);
}
class OauthError extends Error {}
async function discordCall(url, init) {
  let r;
  try { r = await fetch(url, { ...init, signal: AbortSignal.timeout(10000), headers: { 'User-Agent': UA, ...(init.headers || {}) } }); }
  catch { throw new OauthError('no answer'); }
  if (!r.ok) throw new OauthError(`answered ${r.status}`);
  return r.json();
}
// Trade the code for a token, read who it is, and revoke the token. Returns the Discord user.
async function whoIsCode(p, clientId, code, redirect) {
  const basic = 'Basic ' + Buffer.from(`${encodeURIComponent(clientId)}:${encodeURIComponent(discord.oauthSecret(p))}`).toString('base64');
  const form = { 'Content-Type': 'application/x-www-form-urlencoded', Authorization: basic };
  const tok = await discordCall(tokenUrl(), { method: 'POST', headers: form, body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirect }).toString() });
  const access = String((tok && tok.access_token) || '');
  if (!access) throw new OauthError('no token');
  try {
    return await discordCall(apiBase() + '/users/@me', { headers: { Authorization: 'Bearer ' + access } });
  } finally {
    // The token was only for that one call.
    fetch(tokenUrl() + '/revoke', { method: 'POST', signal: AbortSignal.timeout(5000), headers: { ...form, 'User-Agent': UA }, body: new URLSearchParams({ token: access, token_type_hint: 'access_token' }).toString() }).catch(() => {});
  }
}

export async function handle(req, res, url) {
  if (url.pathname !== '/discord/oauth') return false;
  if (req.method !== 'GET') { res.writeHead(405, { Allow: 'GET' }); res.end(); return true; }
  const q = url.searchParams, st = takeState(q.get('state'));
  const p = st.data ? P.project(st.data.p) : null;
  // The link back: the state's project, or for a broken state the project it names (or the only one).
  // A project's own site is safe to link to whatever the state says.
  const shown = p || P.project(unverifiedProject(q.get('state'))) || (Object.keys(P.PROJECTS).length === 1 ? Object.values(P.PROJECTS)[0] : null);
  const back = shown ? shown.site + '#/me' : null;
  const fail = (text) => page(res, 400, { title: "Discord isn't connected", text, link: back });
  if (st.why === 'bad') return fail('This link from Discord is broken. Go back to your Profile page and press Connect Discord again.'), true;
  if (st.why === 'expired') return fail('This link from Discord is more than 10 minutes old. Press Connect Discord on your Profile page again.'), true;
  if (st.why === 'used') return fail('This link from Discord was already used. Press Connect Discord on your Profile page again.'), true;
  if (q.get('error')) return fail("You didn't let the portal see your Discord name, so nothing changed."), true;
  const code = String(q.get('code') || '');
  if (!code || code.length > 200) return fail("Discord didn't send a code back. Press Connect Discord on your Profile page again."), true;
  if (!discord.oauthSecret(p)) return fail('Connect Discord is not set up for this project. Use /link in the Discord server instead.'), true;
  let user;
  try {
    const ix = await D.index(p);
    const clientId = String(ix.meta.get('discordAppId') || (await discord.appInfo(p)).id || '');
    user = await whoIsCode(p, clientId, code, st.data.r);
  } catch (e) {
    console.error('discord oauth', p.id, e.message);
    return fail("Discord didn't accept the sign-in. Press Connect Discord on your Profile page again."), true;
  }
  const uid = String((user && user.id) || '');
  if (!/^\d{17,20}$/.test(uid)) return fail("Discord didn't say which account you are. Press Connect Discord on your Profile page again."), true;
  const ix = await D.index(p), key = st.data.k;
  if (!ix.people.get(key)) return fail('Save your name and teams on your Profile page first, then press Connect Discord again.'), true;
  R.link(ix, uid, key, 'button', { prompted: true, tellMatch: false, discordName: String(user.global_name || user.username || '').slice(0, 60) });
  M.record(p, { via: 'discord', actor: 'Discord', key, op: M.DISCORD.linked, meta: { how: 'button' } });
  page(res, 200, { title: 'Discord connected', text: 'Discord connected. Going back to the portal.', link: back, go: back });
  return true;
}
