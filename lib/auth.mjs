// Who is calling, and may they touch this club's decks?
//
// People sign in with Google (Google Identity Services, client GOOGLE_CLIENT_ID). The relay checks
// the ID token itself (RS256 against Google's published keys, issuer, audience, expiry, verified
// email), then looks the email up in that club's allowlist (store: members/<club>). A signed-in
// person gets a session token (HMAC with SESSION_SECRET, 30 days). Membership is checked on every
// use, so removing someone takes effect at once.
//
// Agents use tokens a signed-in person mints for one machine or one MCP client ("Connect an
// agent"). Only the SHA-256 of a token is stored (agentTokens/<hash>); the agent writes as that
// person, marked agent. ADMINS (comma-separated emails) belong to every club and may manage members.
import { createHash, createHmac, createPublicKey, randomBytes, timingSafeEqual, verify } from 'node:crypto';
import * as store from './store.mjs';

export const CLUBS = ['gdg', 'acm', 'explorai', 'solar'];   // solar: the Solar Tracker project portal's member list (projects.mjs)
export const GOOGLE_CLIENT_ID = '954308885597-kmeh8q5gajj5mh2vhnkgtgfd89e8son4.apps.googleusercontent.com';
const SECRET = process.env.SESSION_SECRET || '';
const ADMINS = (process.env.ADMINS || '').toLowerCase().split(',').map((s) => s.trim()).filter(Boolean);
const SESSION_DAYS = 30;

const b64u = (buf) => Buffer.from(buf).toString('base64url');
const sha = (s) => createHash('sha256').update(s).digest('hex');
const now = () => new Date().toISOString();

// ---------- Google ID tokens.
let jwks = { keys: [], until: 0 };
async function googleKeys() {
  if (Date.now() < jwks.until) return jwks.keys;
  const r = await fetch('https://www.googleapis.com/oauth2/v3/certs');
  if (!r.ok) throw new Error('google certs ' + r.status);
  const age = Number((/max-age=(\d+)/.exec(r.headers.get('cache-control') || '') || [])[1]) || 3600;
  jwks = { keys: (await r.json()).keys, until: Date.now() + age * 1000 };
  return jwks.keys;
}
export async function verifyGoogle(idToken) {
  const parts = String(idToken || '').split('.');
  if (parts.length !== 3) throw new Error('not a token');
  const head = JSON.parse(Buffer.from(parts[0], 'base64url'));
  const body = JSON.parse(Buffer.from(parts[1], 'base64url'));
  if (head.alg !== 'RS256') throw new Error('unexpected algorithm');
  let jwk = (await googleKeys()).find((k) => k.kid === head.kid);
  if (!jwk) { jwks.until = 0; jwk = (await googleKeys()).find((k) => k.kid === head.kid); }   // keys rotate
  if (!jwk) throw new Error('unknown signing key');
  const ok = verify('RSA-SHA256', Buffer.from(parts[0] + '.' + parts[1]), createPublicKey({ key: jwk, format: 'jwk' }), Buffer.from(parts[2], 'base64url'));
  if (!ok) throw new Error('bad signature');
  if (body.iss !== 'accounts.google.com' && body.iss !== 'https://accounts.google.com') throw new Error('wrong issuer');
  if (body.aud !== GOOGLE_CLIENT_ID) throw new Error('wrong audience');
  if (!(body.exp * 1000 > Date.now() - 60000)) throw new Error('expired');
  if (!body.email || body.email_verified !== true) throw new Error('email not verified');
  return { email: body.email.toLowerCase(), name: body.given_name || body.name || body.email.split('@')[0], picture: body.picture || '' };
}

// ---------- Membership.
const cache = new Map();   // club -> { at, doc }
async function roster(club) {
  const c = cache.get(club);
  if (c && Date.now() - c.at < 30000) return c.doc;
  const doc = (await store.get('members', club)) || { people: {} };
  cache.set(club, { at: Date.now(), doc });
  return doc;
}
export async function clubsOf(email) {
  if (ADMINS.includes(email)) return CLUBS.slice();
  const out = [];
  for (const c of CLUBS) if ((await roster(c)).people[email]) out.push(c);
  return out;
}
export async function nameIn(club, email, fallback) {
  const p = (await roster(club)).people[email];
  return (p && p.name) || fallback;
}
export function isAdmin(email) { return ADMINS.includes(email); }
export async function members(club) {
  const doc = await roster(club);
  const people = Object.entries(doc.people).map(([email, p]) => ({ email, name: p.name, role: p.role || 'member', ...(p.via ? { via: p.via, signedIn: !!p.signedIn } : {}) }));
  for (const a of ADMINS) if (!doc.people[a]) people.push({ email: a, name: a.split('@')[0], role: 'admin' });
  return people;
}
// Member writes go one at a time (the relay runs one instance), so a sign-in being recorded and a change
// to the list never overwrite each other.
let writes = Promise.resolve();
const serial = (f) => { const run = writes.then(f); writes = run.catch(() => {}); return run; };
// A club's list straight from the store (not the 30-second cache): {people: {email: record}}.
export async function memberDoc(club) { return (await store.get('members', club)) || { people: {} }; }
export async function memberRecord(club, email) { return (await roster(club)).people[email] || null; }
export async function peopleOf(club) { return { ...(await roster(club)).people }; }
// Add or remove one member. `extra` goes on a new record: /access (access.mjs) marks that it came from
// Discord, by whom, and the Discord link waiting for the person to confirm. An admin adding an email
// writes a plain record, so it is admin-added from then on.
export async function setMember(club, email, name, by, remove = false, extra = {}) {
  if (!CLUBS.includes(club)) throw new Error('unknown club');
  email = String(email).toLowerCase().trim();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new Error('not an email');
  return serial(async () => {
    const doc = await memberDoc(club);
    if (remove) delete doc.people[email];
    else doc.people[email] = { ...extra, name: String(name || email.split('@')[0]).slice(0, 32), role: 'member', added: now(), by };
    await store.put('members', club, doc);
    cache.delete(club);
  });
}
// Change fields on a record that exists (a field set to null is removed). Returns the record, or null
// when the email isn't on the list.
export function patchMember(club, email, patch) {
  return serial(async () => {
    const doc = await memberDoc(club), rec = doc.people[email];
    if (!rec) return null;
    for (const [k, v] of Object.entries(patch)) { if (v === null) delete rec[k]; else rec[k] = v; }
    await store.put('members', club, doc);
    cache.delete(club);
    return rec;
  });
}
// The first sign-in on each list is kept as `signedIn`, so /access never replaces a member who has
// signed in. The cache is checked first, so a sign-in usually writes nothing.
export async function markSignedIn(email, clubs) {
  for (const c of clubs) {
    const rec = (await roster(c)).people[email];
    if (rec && !rec.signedIn) await patchMember(c, email, { signedIn: now() });
  }
}

// ---------- Session tokens: s1.<payload>.<mac>
function mac(s) { if (!SECRET) throw new Error('SESSION_SECRET is not set'); return createHmac('sha256', SECRET).update(s).digest(); }
export function mintSession(email, name) {
  const payload = b64u(JSON.stringify({ e: email, n: name, x: Date.now() + SESSION_DAYS * 86400000 }));
  return 's1.' + payload + '.' + b64u(mac(payload));
}
function readSession(tok) {
  const [v, payload, sig] = tok.split('.');
  if (v !== 's1' || !payload || !sig) return null;
  const want = mac(payload), got = Buffer.from(sig, 'base64url');
  if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
  const p = JSON.parse(Buffer.from(payload, 'base64url'));
  return p.x > Date.now() ? { email: p.e, name: p.n } : null;
}

// ---------- Agent tokens: a1_<random>
export async function mintAgent(email, name, label) {
  const tok = 'a1_' + b64u(randomBytes(32));
  await store.put('agentTokens', sha(tok), { email, name, label: String(label || 'agent').slice(0, 60), created: now(), lastUsed: null, revoked: false });
  return tok;
}
async function readAgent(tok) {
  const rec = await store.get('agentTokens', sha(tok));
  if (!rec || rec.revoked) return null;
  if (!rec.lastUsed || Date.now() - Date.parse(rec.lastUsed) > 3600000) { rec.lastUsed = now(); store.put('agentTokens', sha(tok), rec).catch(() => {}); }
  return rec;
}
export async function revokeAgent(tok, email) {
  const rec = await store.get('agentTokens', sha(tok));
  if (!rec || rec.email !== email) return false;
  rec.revoked = true; await store.put('agentTokens', sha(tok), rec); return true;
}

// The caller behind a token: { email, name, via: 'person' | 'agent', label, clubs } or null.
export async function identify(tok) {
  tok = String(tok || '').replace(/^Bearer\s+/i, '').trim();
  if (!tok) return null;
  let who = null, via = 'person', label = '';
  try {
    if (tok.startsWith('s1.')) who = readSession(tok);
    else if (tok.startsWith('a1_')) { const r = await readAgent(tok); if (r) { who = { email: r.email, name: r.name }; via = 'agent'; label = r.label; } }
  } catch { return null; }
  if (!who) return null;
  const clubs = await clubsOf(who.email);
  if (!clubs.length) return null;
  return { email: who.email, name: who.name, via, label, clubs };
}
export function tokenFrom(req, url) {
  return req.headers.authorization || (url && url.searchParams.get('token')) || '';
}
