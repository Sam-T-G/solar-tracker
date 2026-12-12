// /access (PORTAL.md "Getting in through Discord"): anyone in the project's Discord server adds their
// Google email to the project's member list, and their Discord account is linked to them once they sign
// in and say it's theirs. Also the bot's ask to link, said in a thread on the message of someone the
// intake reads who isn't linked.
//
// The member record (auth.mjs, store members/<club>, which holds emails and is never a portal document)
// carries, for an email added this way: via 'discord', discordUid, by 'discord:<uid>', and pendingDiscord
// {uid, name, at}: the link waiting for the person's answer, good for 30 days. The roster (index meta
// discordPeople, which members can read) gets only `access: {at, confirmed, declined}` on that Discord
// account, never the email.
//
// Asks to link are kept in store discordAsks/<project>: {<uid>: {n, at, how}}, relay only.
import * as auth from './auth.mjs';
import * as store from './store.mjs';
import * as D from './portaldoc.mjs';
import * as R from './discordpeople.mjs';
import * as M from './metrics.mjs';
import * as discord from './discord.mjs';

export const PENDING_MS = 30 * 86400000;
export const PER_DAY = 5;
export const ASK_EVERY_MS = 7 * 86400000;
export const ASK_MAX = 3;
const DAY = 86400000;

export const normEmail = (s) => String(s || '').trim().toLowerCase();
// A plain address: one @, a dotted domain, nothing Google wouldn't send back from a sign-in.
export const goodEmail = (e) => e.length <= 254 && /^[a-z0-9._%+-]{1,64}@[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$/.test(e) && !/\.\.|^\.|\.@/.test(e);
const live = (pd, now = Date.now()) => !!(pd && pd.uid && Date.parse(pd.at) + PENDING_MS > now);
const portal = (p) => p.site;

// The name a Discord person goes by: their server nickname, else the name the roster already uses for them.
export function displayName(ix, uid, user = {}, nick = null) {
  const n = String(nick || '').replace(/\s+/g, ' ').trim();
  return (n || R.whoIs(ix, uid, user).name).slice(0, 32);
}

// /access calls per Discord account: 5 in 24 hours, counted in memory (one instance).
const calls = new Map();
function overLimit(uid) {
  const t = (calls.get(uid) || []).filter((x) => Date.now() - x < DAY);
  if (t.length >= PER_DAY) { calls.set(uid, t); return true; }
  calls.set(uid, [...t, Date.now()]);
  return false;
}

// One /access. Returns the reply (seen only by that person).
export async function access(p, ix, { uid, user, nick, email: raw }) {
  if (overLimit(uid)) return `You've run /access ${PER_DAY} times today. Try again tomorrow, or ask a project admin to add you.`;
  const email = normEmail(raw);
  if (!goodEmail(email)) return "That isn't an email address. Run /access again with the Google email you'll sign in with.";
  const name = displayName(ix, uid, user, nick), key = D.keyOf(email), at = new Date().toISOString();
  const r = R.roster(ix)[uid] || {};
  if (r.key === key) return `You're already in, and this Discord account is linked to you in the portal. Sign in at ${portal(p)}`;
  const doc = await auth.memberDoc(p.club);
  // Earlier emails this account added with /access: replaced while nobody has signed in with them.
  // Admin-added emails, and any that have signed in, are never touched.
  let swapped = 0;
  for (const [e, rec] of Object.entries(doc.people)) {
    if (e === email || !rec || rec.via !== 'discord' || rec.discordUid !== uid || rec.signedIn) continue;
    await auth.setMember(p.club, e, '', 'discord:' + uid, true);
    swapped++;
  }
  const pending = { uid, name, at };
  const signIn = `Sign in at ${portal(p)} with Google as ${email}, then press Yes when the page asks if this Discord account is yours.`;
  const existing = doc.people[email];
  if (existing || auth.isAdmin(email)) {
    const set = existing ? await auth.patchMember(p.club, email, { pendingDiscord: pending }) : null;
    R.setPerson(ix, uid, { discordName: name, access: { at, confirmed: false } });
    await noteAsked(p, uid, 'access');
    return set ? `${email} is already on the member list. ${signIn}` : `${email} is already on the member list. Sign in at ${portal(p)} with Google as that email, then press Connect Discord on your profile.`;
  }
  await auth.setMember(p.club, email, name, 'discord:' + uid, false, { via: 'discord', discordUid: uid, pendingDiscord: pending });
  R.setPerson(ix, uid, { discordName: name, access: { at, confirmed: false } });
  await noteAsked(p, uid, 'access');
  discord.notify(p, { text: swapped ? `${name} on Discord changed the email on their portal access with /access.` : `${name} on Discord got portal access with /access.` });
  return swapped ? `I swapped your earlier /access email for this one. You're in. ${signIn}` : `You're in. ${signIn}`;
}

// ---------- The confirm prompt on first sign-in.
// The pending link for a signed-in person's email, or null. An expired one is dropped.
export async function pendingFor(p, email) {
  const rec = await auth.memberRecord(p.club, email);
  const pd = rec && rec.pendingDiscord;
  if (!pd) return null;
  if (!live(pd)) { await auth.patchMember(p.club, email, { pendingDiscord: null }); return null; }
  return pd;
}
// What GET /api/p/<project> tells the page: {name} when there is something to answer.
export async function promptFor(p, who) {
  if (who.via !== 'person') return null;
  const pd = await pendingFor(p, who.email);
  if (!pd) return null;
  const ix = await D.index(p), r = R.roster(ix)[pd.uid] || {};
  if (r.key && r.key === D.keyOf(who.email)) { await auth.patchMember(p.club, who.email, { pendingDiscord: null }); return null; }
  return { name: pd.name };
}
// POST /api/p/<project>/discord/access {yes}. Only the signed-in person, never an agent. Returns {status, body}.
export async function answer(p, who, b) {
  if (who.via !== 'person') return { status: 403, body: { error: 'only the person who signed in can answer this' } };
  const pd = await pendingFor(p, who.email);
  if (!pd) return { status: 404, body: { error: 'nothing is waiting for an answer' } };
  const ix = await D.index(p), key = D.keyOf(who.email), r = R.roster(ix)[pd.uid] || {}, at = new Date().toISOString();
  await auth.patchMember(p.club, who.email, { pendingDiscord: null, ...(b && b.yes === true ? { discordConfirmed: at } : {}) });
  if (b && b.yes === true) {
    R.link(ix, pd.uid, key, 'access', { prompted: true, discordName: r.discordName || pd.name, access: { ...(r.access || {}), confirmed: true, declined: false, at } });
    M.record(p, { via: 'discord', actor: 'Discord', key, op: M.DISCORD.linked, meta: { how: 'access' } });
    return { status: 200, body: { linked: true } };
  }
  R.setPerson(ix, pd.uid, { access: { ...(r.access || {}), confirmed: false, declined: true } });
  return { status: 200, body: { linked: false } };
}

// ---------- Asking unlinked people to link (intake.mjs).
let asking = Promise.resolve();
const serial = (f) => { const run = asking.then(f); asking = run.catch(() => {}); return run; };
export async function asks(p) { return (await store.get('discordAsks', p.id)) || {}; }
// Whether this account is due an ask: never asked, or asked fewer than 3 times and not in the last 7 days.
// Running /access counts as asked (its time, not the count).
export function due(a, now = Date.now()) {
  if (!a) return true;
  return (Number(a.n) || 0) < ASK_MAX && !(Date.parse(a.at) + ASK_EVERY_MS > now);
}
export function noteAsked(p, uid, how) {
  return serial(async () => {
    const all = await asks(p), prev = all[uid] || { n: 0 };
    all[uid] = { n: (Number(prev.n) || 0) + (how === 'access' ? 0 : 1), at: new Date().toISOString(), how };
    await store.put('discordAsks', p.id, all);
  });
}
// A live /access link for this Discord account (some email on the list waits on it), or null.
export async function pendingByUid(p, uid) {
  for (const rec of Object.values(await auth.peopleOf(p.club))) if (rec && rec.pendingDiscord && rec.pendingDiscord.uid === uid && live(rec.pendingDiscord)) return rec.pendingDiscord;
  return null;
}
// What the bot says to get someone linked. A person with an /access link waiting is told to sign in and
// confirm it instead.
export function askText(p) {
  return `To get into the ${p.name} portal, run /access here with the Google email you'll sign in with. If you already use the portal, open your profile at <${p.site}#/me> and ${discord.oauthSecret(p) ? 'press Connect Discord' : 'type the /link code it shows here'}.`;
}
export const remindText = (p) => `You asked for portal access with /access. Sign in at <${p.site}> with Google as that email, then press Yes when the page asks if this Discord account is yours.`;
export async function askFor(p, uid) { return (await pendingByUid(p, uid)) ? remindText(p) : askText(p); }
