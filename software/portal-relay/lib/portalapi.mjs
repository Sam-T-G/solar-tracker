// HTTP API for project portals (PORTAL.md). Bearer token: a person's session or an agent token,
// for someone on the project's member list.
//
//   GET  /api/p/<project>                   the project, and who you are on it
//   POST /api/p/<project>                   {op, ...} one change (portaldoc.apply)
//   GET  /api/p/<project>/index             the shared index as JSON (people, teams, docs, requests, channels)
//   GET  /api/p/<project>/brief?since=ISO   what changed since then (default: the last 7 days)
//   GET  /api/p/<project>/doc/<id>          one doc with its body and comments
//   GET  /api/p/<project>/chat/<channel>    ?month=YYYYMM&since=ISO&limit=N
//   GET  /api/p/<project>/github            milestones, issues, recent commits (cached, public data)
//   GET  /api/p/<project>/publish           decisions and test records marked ready, as repo markdown
//   GET  /api/p/<project>/me                your own inbox and read markers
//   POST /api/p/<project>/file?doc=&name=&caption=&w=&h=   the raw bytes of a photo or file for a doc
//   GET  /api/p/<project>/file/<doc>/<file> the file's bytes (members only, like everything else here)
//   POST /api/p/<project>/tidy              {kind, text}: Claude splits pasted notes into section items (tidy.mjs)
//   POST /api/p/<project>/discord/sync      Cloud Scheduler: read #updates and the team channels into drafts,
//                                           then catch up the chat bridge (X-Sync-Key, no Bearer)
//   POST /api/p/<project>/discord/connect   a person (not an agent) gets Discord's authorize URL (discordoauth.mjs)
//   POST /api/p/<project>/discord/access    {yes} a person (not an agent) answers the Discord link /access left (access.mjs)
//   GET  /api/p/<project>/metrics           ?from=&to=&by=person|team|day&person= contribution counts (metrics.mjs)
//   GET  /api/p/<project>/metrics/events    ?date=YYYY-MM-DD that day's raw events as NDJSON (admins only)
import { timingSafeEqual, createHash } from 'node:crypto';
import * as auth from './auth.mjs';
import * as P from './projects.mjs';
import * as D from './portaldoc.mjs';
import * as github from './github.mjs';
import * as discord from './discord.mjs';
import * as intake from './intake.mjs';
import * as files from './files.mjs';
import { linkCode } from './discordpeople.mjs';
import * as M from './metrics.mjs';
import * as tidy from './tidy.mjs';
import * as oauth from './discordoauth.mjs';
import * as bridge from './bridge.mjs';
import * as access from './access.mjs';

const MAX_BODY = 262144;
function json(res, code, obj) { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); }
function body(req) {
  return new Promise((ok, no) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > MAX_BODY) { no(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { ok(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch { no(new Error('body must be JSON')); } });
    req.on('error', no);
  });
}

export function publicProject(p) {
  return { id: p.id, club: p.club, name: p.name, repo: p.repo, site: p.site, board: p.board, teams: p.teams, kinds: P.KINDS, reactions: D.REACTIONS, discord: discord.enabled(p), discordSetup: discord.setup(p), timeZone: p.timeZone, place: p.place || null, month: P.monthOf(p), today: P.today(p) };
}

// Uploads stream through: at most a few at once on this instance, each counted as it passes, so a
// burst of big files can't run the relay (and every deck on it) out of memory.
const UPLOADS = { active: 0, max: 3, waiting: [] };
const slot = () => (UPLOADS.active < UPLOADS.max ? (UPLOADS.active++, Promise.resolve()) : new Promise((ok) => UPLOADS.waiting.push(ok)));
const free = () => { const next = UPLOADS.waiting.shift(); if (next) next(); else UPLOADS.active--; };
const TOO_BIG = `Files can be up to ${files.MAX_BYTES / 1048576} MB.`;
function refuse(req, res, code, error) {
  // Answer, then stop reading: the browser sees the reason instead of a reset connection.
  // A body with a declared length (up to 64 MB) is read and thrown away so the client gets to read the
  // answer; anything else is cut off once the answer is sent.
  const len = Number(req.headers['content-length'] || 0), drain = len > 0 && len <= 64 * 1048576;
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...(drain ? {} : { Connection: 'close' }) });
  res.end(JSON.stringify({ error }), () => { if (!drain) req.destroy(); });
  req.resume();
}
async function upload(p, who, req, res, url) {
  const q = url.searchParams, full = String(q.get('name') || '').replace(/[\u0000-\u001f\u007f/\\]/g, ' ').trim(), type = files.typeOf(full);
  if (!type) return refuse(req, res, 400, `${full.slice(0, 140) || 'That file'} isn't a type the portal keeps. Photos, PDFs, office files, CSV and text, code, ZIP, and CAD files (STL, STEP, 3MF) work.`);
  const ext = full.slice(full.lastIndexOf('.')), name = full.length > 140 ? full.slice(0, 140 - ext.length) + ext : full;
  const len = Number(req.headers['content-length'] || 0);
  if (len > files.MAX_BYTES) return refuse(req, res, 413, TOO_BIG);
  const docId = String(q.get('doc') || ''), ix = await D.index(p);
  if (!/^[0-9a-f]{12}$/.test(docId) || !ix.docs.get(docId)) return refuse(req, res, 404, 'no such doc');
  if (len > D.fileBudget(ix)) return refuse(req, res, 400, 'The project has used its file space. Remove old files first, or ask the project admin.');
  await slot();
  const id = D.newFileId(), path = D.filePath(p, docId, id);
  let size = 0, stored = false;
  try {
    // The first bytes decide whether the file is what its name says, before anything is stored.
    const it = req[Symbol.asyncIterator](), first = [];
    let head = Buffer.alloc(0);
    while (head.length < 16) { const n = await it.next(); if (n.done) break; first.push(n.value); head = Buffer.concat([head, n.value]); }
    if (!head.length) return refuse(req, res, 400, 'That file is empty.');
    if (!files.looksLike(type, head)) return refuse(req, res, 400, `${name} doesn't look like the kind of file its name says.`);
    let over = false;
    async function* body() {
      const count = (c) => { size += c.length; if (size > files.MAX_BYTES) { over = true; throw new Error('too large'); } return c; };
      for (const c of first) yield count(c);
      for (;;) { const n = await it.next(); if (n.done) return; yield count(n.value); }
    }
    try { await files.put(path, body(), type); stored = true; }
    catch (e) { if (over) return refuse(req, res, 413, TOO_BIG); console.error('file put', path, e.message); return refuse(req, res, 502, "The file didn't save. Try again in a minute."); }
    const dim = (k) => Math.max(0, Math.min(20000, parseInt(q.get(k), 10) || 0)) || null;
    const entry = await D.attachFile(p, who, docId, { id, name, type, size, caption: q.get('caption') || '', w: dim('w'), h: dim('h') });
    json(res, 200, { ok: true, result: entry });
  } catch (e) {
    if (stored) await files.del(path).catch(() => {});
    if (e instanceof D.PortalError) json(res, 400, { error: e.message }); else throw e;
  } finally { free(); }
}
async function download(p, req, res, docId, fileId) {
  // A doc's attachment, or a photo the chat bridge copied from Discord (docId is then its channel's holder id).
  const ok = /^[0-9a-f]{12}$/.test(docId || '') && /^[0-9a-f]{16}$/.test(fileId || '');
  const f = ok ? (await D.attachedFile(p, docId, fileId)) || (await bridge.chatFile(p, docId, fileId)) : null;
  if (!f) { json(res, 404, { error: 'no such file' }); return; }
  let got;
  try { got = await files.open(D.filePath(p, docId, fileId)); } catch (e) { console.error('file get', docId, fileId, e.message); json(res, 502, { error: "The file didn't load. Try again in a minute." }); return; }
  if (!got) { json(res, 404, { error: 'the file is listed but its bytes are missing' }); return; }
  const inline = /^image\/(jpeg|png|gif|webp)$|^application\/pdf$/.test(f.type);
  res.writeHead(200, {
    'Content-Type': f.type, ...(got.size ? { 'Content-Length': got.size } : {}), 'Cache-Control': 'private, max-age=86400', 'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox", 'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(f.name)}`,
  });
  got.stream.on('error', (e) => { console.error('file stream', docId, fileId, e.message); res.destroy(); });
  got.stream.pipe(res);
}

// The scheduler's sync call: its own shared key (compared in constant time), never a member's token.
const digest = (s) => createHash('sha256').update(String(s)).digest();
async function discordSync(p, req, res) {
  req.resume();
  const key = discord.syncKey(p);
  if (!key) { json(res, 503, { error: 'the Discord sync key is not set' }); return; }
  if (!timingSafeEqual(digest(req.headers['x-sync-key'] || ''), digest(key))) { json(res, 401, { error: 'wrong sync key' }); return; }
  if (!discord.botReady(p)) { json(res, 503, { error: 'the Discord bot is not set up (token and channel ids)' }); return; }
  // A run the listener started may be going (intake.mjs runs one at a time): then this call skips the
  // intake, which that run covers, and still does the chat bridge's catch-up.
  const out = await intake.sync(p);
  // The chat bridge's catch-up: Discord messages the listener missed, and portal messages that didn't
  // reach Discord. A failure here is recorded on the Profile page and never fails the intake's answer.
  try { const b = await bridge.catchUp(p); if (b) out.bridge = b; } catch (e) { console.error('bridge catch-up', e.message); out.bridge = { error: e.message }; }
  json(res, 200, out);
}

export async function handle(req, res, url) {
  const parts = url.pathname.split('/').filter(Boolean);
  if (parts[0] !== 'api' || parts[1] !== 'p') return false;
  try {
    const p = P.project(parts[2] || '');
    if (!p) { json(res, 404, { error: 'no such project' }); return true; }
    if (parts[3] === 'discord' && parts[4] === 'sync' && parts.length === 5) {
      if (req.method !== 'POST') { json(res, 405, { error: 'method not allowed' }); return true; }
      await discordSync(p, req, res); return true;
    }
    const who = await auth.identify(auth.tokenFrom(req, url));
    if (!who) { json(res, 401, { error: 'sign in first (a session or agent token)' }); return true; }
    if (!who.clubs.includes(p.club)) { json(res, 403, { error: `${who.name} is not on the ${p.name} member list. Ask an admin to add you.` }); return true; }
    const [, , , what, arg] = parts;
    if (!what && req.method === 'GET') {
      // A person opening the portal has signed in (access.mjs never replaces them), and sees the
      // Discord link /access left for them to confirm, if any.
      let discordAsk = null;
      if (who.via === 'person') {
        try { await auth.markSignedIn(who.email, [p.club]); discordAsk = await access.promptFor(p, who); } catch (e) { console.error('portal sign-in', e.message); }
      }
      json(res, 200, { project: { ...publicProject(p), discordBridge: await bridge.status(p) }, me: { key: D.keyOf(who.email), name: who.name, via: who.via, label: who.label || '', admin: auth.isAdmin(who.email), ...(who.via === 'person' && discord.botReady(p) ? { discordCode: linkCode(p, D.keyOf(who.email)) } : {}), ...(discordAsk ? { discordAsk } : {}) } });
      return true;
    }
    if (what === 'discord' && arg === 'access' && parts.length === 5 && req.method === 'POST') { const out = await access.answer(p, who, await body(req)); json(res, out.status, out.body); return true; }
    if (what === 'discord' && arg === 'connect' && parts.length === 5 && req.method === 'POST') { req.resume(); const out = await oauth.connect(p, who, req); json(res, out.status, out.body); return true; }
    if (what === 'tidy' && req.method === 'POST') { const out = await tidy.request(who, await body(req)); json(res, out.status, out.body); return true; }
    if (what === 'file' && req.method === 'POST') { await upload(p, who, req, res, url); return true; }
    if (what === 'file' && req.method === 'GET') { await download(p, req, res, parts[4], parts[5]); return true; }
    if (!what && req.method === 'POST') {
      const b = await body(req);
      try { json(res, 200, { ok: true, result: await D.apply(p, who, b) }); }
      catch (e) { if (e instanceof D.PortalError) json(res, 400, { error: e.message }); else throw e; }
      return true;
    }
    if (req.method !== 'GET') { json(res, 405, { error: 'method not allowed' }); return true; }
    // ---------- Metrics (metrics.mjs): every member and agent may read the counts; raw events are for admins.
    if (what === 'metrics') { const r = await M.route(p, who, url, arg, auth.isAdmin(who.email)); res.writeHead(r.status, { 'Content-Type': r.type, 'Cache-Control': 'no-store' }); res.end(r.body); return true; }
    if (what === 'index') { json(res, 200, await D.snapshot(p)); return true; }
    if (what === 'me') { json(res, 200, await D.readMe(p, who)); return true; }
    if (what === 'brief') { json(res, 200, await D.brief(p, url.searchParams.get('since'))); return true; }
    if (what === 'github') {
      try { json(res, 200, await github.summary(p.repo)); } catch (e) { json(res, 502, { error: 'GitHub did not answer: ' + e.message }); }
      return true;
    }
    if (what === 'publish') {
      const roster = (await auth.members(p.club)).map((m) => m.name);
      json(res, 200, await D.publishQueue(p, roster));
      return true;
    }
    try {
      if (what === 'doc' && arg) { json(res, 200, await D.readDoc(p, arg)); return true; }
      if (what === 'chat' && arg) {
        json(res, 200, await D.readChannel(p, arg, { month: url.searchParams.get('month'), since: url.searchParams.get('since'), limit: Number(url.searchParams.get('limit')) || 50 }));
        return true;
      }
    } catch (e) { if (e instanceof D.PortalError) { json(res, 404, { error: e.message }); return true; } throw e; }
    json(res, 404, { error: 'not found' });
  } catch (e) {
    console.error('portal api', url.pathname, e.message);
    json(res, e.message === 'too large' ? 413 : e.message === 'body must be JSON' ? 400 : 500, { error: e.message });
  }
  return true;
}
