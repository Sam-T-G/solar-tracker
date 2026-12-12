// HTTP API for review v2: sign-in, agent tokens, members, and deck reads and changes for agents
// and scripts (scripts/review.mjs). Browsers edit decks over the Yjs WebSocket (rooms.mjs); this API
// applies the same changes (deckdoc.mjs) to the same live documents.
//
//   GET  /auth                       sign-in popup page (Google), posts a session back to the deck
//   POST /auth/google                {credential} -> {token, name, email, clubs}
//   POST /auth/agent-token           {label} -> {token}           (a signed-in person, for one agent)
//   GET  /api/me                     who the token belongs to
//   GET  /api/decks                  decks you can see, with open counts
//   GET  /api/d/<club>/<deck>        the deck: meta, annotations, speakers, agents' status, presence
//   POST /api/d/<club>/<deck>        {op, ...} one change (deckdoc.apply)
//   GET  /api/d/<club>/<deck>/watch  Server-Sent Events: the deck again after each change (debounced)
//   GET  /api/members/<club>         admins: the allowlist     POST {email, name, remove}
import * as auth from './auth.mjs';
import { room, deckIndex, presence } from './rooms.mjs';
import { apply, snapshot, OpError } from './deckdoc.mjs';
import { byClub } from './projects.mjs';

export const DECK = /^[a-z0-9][a-z0-9-]{2,63}$/;
const MAX_BODY = 32768;

function json(res, code, obj) { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); }
function body(req) {
  return new Promise((ok, no) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > MAX_BODY) { no(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { ok(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch { no(new Error('body must be JSON')); } });
    req.on('error', no);
  });
}
export async function deckView(club, deck) {
  const r = await room(club, deck);
  return { club, deck, meta: r.doc.getMap('meta').toJSON(), ...snapshot(r.doc), presence: presence(r) };
}

export async function handle(req, res, url, pages) {
  const path = url.pathname, parts = path.split('/').filter(Boolean);
  if (parts[0] !== 'api' && parts[0] !== 'auth') return false;
  try {
    // ---------- Sign-in.
    if (path === '/auth' && req.method === 'GET') { pages.signIn(res); return true; }
    if (path === '/auth/google' && req.method === 'POST') {
      const { credential } = await body(req);
      let g; try { g = await auth.verifyGoogle(credential); } catch (e) { json(res, 401, { error: 'Google sign-in did not verify: ' + e.message }); return true; }
      const clubs = await auth.clubsOf(g.email);
      if (!clubs.length) { json(res, 403, { error: `${g.email} is not on any club's list yet. Ask a club admin to add you.`, email: g.email }); return true; }
      try { await auth.markSignedIn(g.email, clubs); } catch (e) { console.error('sign-in mark', e.message); }
      const name = await auth.nameIn(clubs[0], g.email, g.name);
      json(res, 200, { token: auth.mintSession(g.email, name), name, email: g.email, clubs, picture: g.picture });
      return true;
    }
    const who = await auth.identify(auth.tokenFrom(req, url));
    if (!who) { json(res, 401, { error: 'sign in first (a session or agent token)' }); return true; }
    if (path === '/auth/agent-token' && req.method === 'POST') {
      if (who.via !== 'person') { json(res, 403, { error: 'only a signed-in person can connect an agent' }); return true; }
      const { label } = await body(req);
      json(res, 200, { token: await auth.mintAgent(who.email, who.name, label), name: who.name, label: String(label || 'agent').slice(0, 60) });
      return true;
    }
    if (path === '/api/me') { json(res, 200, who); return true; }
    if (path === '/api/decks') {
      const all = await deckIndex();
      json(res, 200, Object.values(all).filter((d) => who.clubs.includes(d.club)));
      return true;
    }
    if (parts[1] === 'members' && parts[2]) {
      if (!auth.isAdmin(who.email) || who.via !== 'person') { json(res, 403, { error: 'admins only' }); return true; }
      if (req.method === 'POST') { const b = await body(req); await auth.setMember(parts[2], b.email, b.name, who.email, !!b.remove); }
      json(res, 200, await auth.members(parts[2]));
      return true;
    }
    if (parts[1] === 'd' && parts.length >= 4) {
      const [, , club, deck, tail] = parts;
      // A project's member list has portal rooms, not decks: the deck API never touches them (PORTAL.md).
      if (!auth.CLUBS.includes(club) || byClub(club) || !DECK.test(deck) || (tail && tail !== 'watch')) { json(res, 404, { error: 'no such deck path' }); return true; }
      if (!who.clubs.includes(club)) { json(res, 403, { error: `you are not on ${club}'s list` }); return true; }
      if (req.method === 'GET' && !tail) { json(res, 200, await deckView(club, deck)); return true; }
      if (req.method === 'POST' && !tail) {
        const b = await body(req);
        const r = await room(club, deck);
        let out;
        try { out = apply(r.doc, who, b); } catch (e) { if (e instanceof OpError) { json(res, 400, { error: e.message }); return true; } throw e; }
        json(res, 200, { ok: true, ...out });
        return true;
      }
      if (req.method === 'GET' && tail === 'watch') {
        const r = await room(club, deck);
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no', Connection: 'keep-alive' });
        const push = async () => res.write('data: ' + JSON.stringify(await deckView(club, deck)) + '\n\n');
        await push();
        let t = 0;
        const stop = r.watch(() => { clearTimeout(t); t = setTimeout(push, 1200); });   // typing settles before agents hear it
        const beat = setInterval(() => res.write(': keepalive\n\n'), 20000);
        req.on('close', () => { stop(); clearInterval(beat); clearTimeout(t); });
        return true;
      }
    }
    json(res, 404, { error: 'not found' });
  } catch (e) {
    console.error('api', path, e.message);
    json(res, e.message === 'too large' ? 413 : e.message === 'body must be JSON' ? 400 : 500, { error: e.message });
  }
  return true;
}
