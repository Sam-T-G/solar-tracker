// Discord slash commands over HTTP (PORTAL.md "Discord"): Discord POSTs each /join, /link, /me, and
// /access to /discord/interactions, signed with the application's Ed25519 key. No gateway connection, so
// the relay can still scale to zero. Every request is checked against the signature (401 if it fails,
// which is also how Discord tests the endpoint when it is set), answered within Discord's 3 seconds, and
// every reply is visible only to the person who ran the command. /access writes the member list in the
// store, so when it takes longer than DISCORD_DEFER_MS (2 seconds) it answers "thinking" (type 5) and
// edits in the reply when it's done (0 defers every /access, for tests).
import { createPublicKey, verify } from 'node:crypto';
import * as P from './projects.mjs';
import * as D from './portaldoc.mjs';
import * as discord from './discord.mjs';
import * as R from './discordpeople.mjs';
import * as M from './metrics.mjs';
import * as A from './access.mjs';

const deferMs = () => Math.max(0, Number(process.env.DISCORD_DEFER_MS ?? 2000));

const MAX_BODY = 65536;
const SPKI = Buffer.from('302a300506032b6570032100', 'hex');   // DER prefix for a raw 32-byte Ed25519 key
const keys = new Map();
const json = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };
const reply = (res, content) => json(res, 200, { type: 4, data: { content, flags: 64, allowed_mentions: { parse: [] } } });

// The public key for a project's bot: DISCORD_PUBLIC_KEY (tests), else the verify_key the sync saved in
// index meta `discordVerifyKey`, else one quick fetch outside the bot's call queue. A failed fetch is
// remembered for a minute, so forged requests can't make the relay ask Discord over and over.
const failedAt = new Map();
async function publicKey(p) {
  let hex = process.env.DISCORD_PUBLIC_KEY || (await D.index(p)).meta.get('discordVerifyKey');
  if (!hex) {
    if (Date.now() - (failedAt.get(p.id) || 0) < 60000) return null;
    try {
      hex = (await discord.appDirect(p, 1500)).verify_key;
      const ix = await D.index(p);
      if (/^[0-9a-f]{64}$/i.test(String(hex || ''))) ix.doc.transact(() => ix.meta.set('discordVerifyKey', hex), { portal: true });
    } catch (e) { failedAt.set(p.id, Date.now()); console.error('discord verify key', e.message); return null; }
  }
  if (!/^[0-9a-f]{64}$/i.test(String(hex || ''))) return null;
  if (!keys.has(hex)) keys.set(hex, createPublicKey({ key: Buffer.concat([SPKI, Buffer.from(hex, 'hex')]), format: 'der', type: 'spki' }));
  return keys.get(hex);
}
export function signed(key, timestamp, raw, signature) {
  if (!/^[0-9a-f]{128}$/i.test(String(signature || '')) || !/^\d{1,12}$/.test(String(timestamp || ''))) return false;
  try { return verify(null, Buffer.concat([Buffer.from(String(timestamp)), raw]), key, Buffer.from(signature, 'hex')); } catch { return false; }
}

function rawBody(req) {
  return new Promise((ok, no) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > MAX_BODY) { no(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => ok(Buffer.concat(chunks)));
    req.on('error', no);
  });
}

// Failed /link tries: 5 an hour per Discord user, and 30 an hour for the whole project, so nobody can
// work through the codes by switching accounts.
const tries = new Map();
const recent = (k) => { const t = (tries.get(k) || []).filter((x) => Date.now() - x < 3600000); if (t.length) tries.set(k, t); else tries.delete(k); return t.length; };
const tooMany = (p, uid) => recent(uid) >= 5 || recent('project:' + p.id) >= 30;
const failed = (p, uid) => { for (const k of [uid, 'project:' + p.id]) tries.set(k, [...(tries.get(k) || []), Date.now()]); };
export async function handle(req, res, url) {
  if (url.pathname !== '/discord/interactions') return false;
  if (req.method !== 'POST') { json(res, 405, { error: 'method not allowed' }); return true; }
  let raw;
  try { raw = await rawBody(req); } catch { json(res, 413, { error: 'too large' }); return true; }
  // The project is the one whose bot can check the signature (one bot per project, so at most one does).
  const ts = req.headers['x-signature-timestamp'], sig = req.headers['x-signature-ed25519'];
  let p = null;
  for (const cand of Object.values(P.PROJECTS)) {
    if (!discord.botReady(cand)) continue;
    let key; try { key = await publicKey(cand); } catch { key = null; }
    if (key && signed(key, ts, raw, sig)) { p = cand; break; }
  }
  if (!p) { json(res, 401, { error: 'invalid request signature' }); return true; }
  if (Math.abs(Date.now() / 1000 - Number(ts)) > 300) { json(res, 401, { error: 'stale request' }); return true; }
  let body; try { body = JSON.parse(raw.toString('utf8')); } catch { json(res, 400, { error: 'body must be JSON' }); return true; }
  if (body.type === 1) { json(res, 200, { type: 1 }); return true; }
  if (body.type !== 2 || !body.data) { json(res, 400, { error: 'unsupported interaction' }); return true; }
  const c = discord.config(p);
  if (body.guild_id !== c.guild) { reply(res, `This bot works in the ${p.name} server.`); return true; }
  const user = (body.member && body.member.user) || body.user || {}, uid = String(user.id || '');
  if (!/^\d{17,20}$/.test(uid)) { json(res, 400, { error: 'no user' }); return true; }
  const opt = (n) => { const o = (body.data.options || []).find((x) => x.name === n); return o ? String(o.value ?? '') : ''; };
  try {
    const ix = await D.index(p);
    const teamName = (t) => (p.teams.find((x) => x.id === t) || { name: t }).name;
    if (body.data.name === 'join') {
      const name = opt('name').replace(/\s+/g, ' ').trim().slice(0, 60);
      const ids = P.teamIds(p), teams = [...new Set([opt('team'), opt('team2'), opt('team3')].filter((t) => ids.includes(t)))];
      if (!name || !teams.length) { reply(res, 'Give your name and pick a team.'); return true; }
      const prev = R.roster(ix)[uid] || {};
      R.setPerson(ix, uid, { name, teams, discordName: String(user.global_name || user.username || '').slice(0, 60), prompted: true });
      // Not linked yet: try the server nickname, display name, and username against the portal's people
      // (the interaction carries the nickname, so this needs no call to Discord).
      let matched = null;
      if (!prev.key || !ix.people.get(prev.key)) {
        const key = R.matchByName(ix, uid, R.candidatesOf(user, body.member && body.member.nick));
        if (key) {
          R.link(ix, uid, key, 'name');
          M.record(p, { via: 'discord', actor: 'Discord', key, op: M.DISCORD.linked, meta: { how: 'name' } });
          matched = ix.people.get(key);
        }
      }
      const linked = matched || (prev.key ? ix.people.get(prev.key) : null);
      M.record(p, { via: 'discord', actor: 'Discord', key: (linked && linked.key) || prev.key || null, op: M.DISCORD.join, teams });
      const saved = `Saved: ${name}, ${teams.map(teamName).join(' and ')}.`;
      reply(res, matched
        ? `${saved} I matched you to ${matched.name} in the portal, so your updates use that name and your teams. If that's not you, ask a project admin to undo it on the portal's Profile page.`
        : linked
          ? `${saved} You're linked to the portal as ${linked.name}, so notes use your portal name and teams. Change those on your portal Profile page.`
          : `${saved} Your updates in #updates will use this name.`);
      return true;
    }
    if (body.data.name === 'access') {
      const work = A.access(p, ix, { uid, user, nick: body.member && body.member.nick, email: opt('email') })
        .catch((e) => { console.error('discord access', e.message); return 'Something went wrong. Try again in a minute.'; });
      let timer = null;
      const ms = deferMs();
      const first = ms > 0 ? await Promise.race([work, new Promise((ok) => { timer = setTimeout(() => ok(null), ms); })]) : null;
      clearTimeout(timer);
      if (first !== null) { reply(res, first); return true; }
      json(res, 200, { type: 5, data: { flags: 64 } });
      work.then((content) => discord.editReply(body.application_id, body.token, content)).catch((e) => console.error('discord access reply', e.message));
      return true;
    }
    if (body.data.name === 'link') {
      if (tooMany(p, uid)) { reply(res, 'Too many wrong codes. Try again in an hour.'); return true; }
      const hits = R.keysForCode(p, ix, opt('code'));
      if (!hits.length) { failed(p, uid); reply(res, "That code didn't match. Copy the code from your portal Profile page; it changes every day."); return true; }
      if (hits.length > 1) { reply(res, "That code matches more than one person, so it can't be used. Try again tomorrow with the new code, or ask a project admin to link you on the Profile page."); return true; }
      const key = hits[0];
      R.link(ix, uid, key, 'code');
      M.record(p, { via: 'discord', actor: 'Discord', key, op: M.DISCORD.linked, meta: { how: 'code' } });
      R.setPerson(ix, uid, { prompted: true, discordName: String(user.global_name || user.username || '').slice(0, 60) });
      reply(res, `Linked to ${ix.people.get(key).name}.`);
      return true;
    }
    if (body.data.name === 'me') {
      const me = R.whoIs(ix, uid, user);
      const teams = me.teams.length ? me.teams.map(teamName).join(' and ') : 'no team yet';
      reply(res, me.linked
        ? `Notes use ${me.name}, ${teams}. You're linked to the portal.`
        : me.entry.name ? `Notes use ${me.name}, ${teams}. You're not linked to the portal; run /link with the code from your Profile page.` : `Notes use your Discord name, ${me.discordName}, with ${teams}. Run /join to set your name and team.`);
      return true;
    }
    reply(res, 'The bot knows /join, /link, /me, and /access.');
  } catch (e) {
    console.error('discord interaction', body.data && body.data.name, e.message);
    reply(res, 'Something went wrong. Try again in a minute.');
  }
  return true;
}
