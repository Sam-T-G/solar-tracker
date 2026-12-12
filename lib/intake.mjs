// The Discord intake (PORTAL.md "Discord"): reads the intake channels, #updates and each team's own
// channel (discord.intakeChannels), into draft notes. A run starts two ways: Cloud Scheduler calls
// POST /api/p/<project>/discord/sync every 10 minutes, and the chat bridge's listener calls
// POST /discord/intake (bridge.mjs) about 30 seconds after the last new message in an intake channel.
// Each run reads the new messages, plus the threads where the bot asked someone a question, and has
// Claude (organize.mjs) turn whatever is ready into items for each team's draft progress note of the day.
// A message in a team channel defaults to that team. The relay inserts the items itself, through apply()
// as the Discord bot (an agent, never a person).
//
// Reactions on each person's message in an intake channel: 👀 as soon as the listener hands it to the
// relay (seen()), then at the end of the run that sorts it ✅ when it was filed, 💬 when the bot opened a
// thread to ask about it, and nothing more when Claude skipped it; 👀 comes off in all three. A message a
// run couldn't finish (Claude or Discord failed, or the person isn't quiet yet) keeps 👀 for the next run.
//
// What happened to each message is kept in the message log (discordpeople.mjs), so nothing is filed twice
// and an edit made within a day is seen. A person's messages wait until they have been quiet for
// DISCORD_QUIET_MS (5 minutes; a run the listener starts uses DISCORD_FAST_QUIET_MS, 20 seconds, since the
// listener already waited for quiet), so a burst is read together. Each channel's cursor (index meta
// `discordAfter` for #updates, `discordAfterTeams` for team channels) only moves past messages that were
// dealt with, so nothing is skipped. A team channel's cursor starts at the first run that sees the channel
// (or the first message the listener hands over), so older team chat is never read. A failure before the
// drafts are written keeps the cursor. Inserting items only adds lines (portaldoc mergeLines {append}), so
// nothing a person wrote in a draft is dropped. One run at a time per project (sync()).
import * as D from './portaldoc.mjs';
import * as P from './projects.mjs';
import * as discord from './discord.mjs';
import * as R from './discordpeople.mjs';
import * as files from './files.mjs';
import * as M from './metrics.mjs';
import * as A from './access.mjs';
import { createHash } from 'node:crypto';
import { organize, OrganizeError, SECTIONS } from './organize.mjs';

const MAX_PER_RUN = 300;
const FOOTER = '## From Discord';
const QUESTION_TTL = 3 * 86400000;
const CHECK = '✅', TALK = '💬', EYES = '👀';
// The first-time question, with the project's last team as the example ("For example: CAD, Kai").
export const welcome = (p) => `Welcome! Which team are you on, and what name should notes use? For example: ${p.teams[p.teams.length - 1].name}, Kai`;
// Said once in a thread on the update of someone the intake matched to a portal person by name.
export const matchNotice = (name) => `I matched you to ${name} in the portal, so your updates use that name and your teams. Reply "not me" if that's wrong.`;
const NOT_ME = /\bnot me\b/i;
// 'partial': some teams written. 'not_me': a "not me" reply to a name match, handled by the relay.
const FINAL = new Set(['filed', 'offtopic', 'already_in_draft', 'refused_as_written', 'answer', 'not_me']);
const running = new Map();   // project id -> the run in progress
const quietMs = () => Math.max(0, Number(process.env.DISCORD_QUIET_MS ?? 300000));
export const fastQuietMs = () => Math.max(0, Number(process.env.DISCORD_FAST_QUIET_MS ?? 20000));

export const botWho = (p) => ({ email: D.botEmail(p), name: 'Discord', via: 'agent', label: '#updates' });
export const busy = (p) => running.has(p.id);

const monthDay = (ymd) => new Date(ymd + 'T12:00:00Z').toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
const dayBefore = (ymd) => new Date(Date.parse(ymd + 'T12:00:00Z') - 86400000).toISOString().slice(0, 10);
const timeOf = (p, iso) => new Date(iso).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: p.timeZone });
const plain = (s) => String(s || '').replace(/[[\]()<>\n\r]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
const oneLine = (s, n) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, n);
const teamKey = (d) => (d.teams && d.teams.length ? d.teams[0] : 'unsorted');
const teamName = (p, t) => (t === 'unsorted' ? 'to sort' : (p.teams.find((x) => x.id === t) || { name: t }).name);
const NO_INTENT = 'Discord sent the messages with no text. Turn on Message Content in the Discord developer portal (Bot page), then the next sync reads them.';
const NO_THREADS = 'The bot needs Create Public Threads and Send Messages in Threads to ask about an update, so it asked in a reply instead.';
// A person's message, never a bot's (ours posts alerts and questions) or a webhook's (the chat bridge's
// copies of portal chat, or anyone else's integration).
// A message Discord sent with nothing in it: without the Message Content intent every one looks like this.
const hasBody = (m) => !!(m.content || (m.attachments || []).length || (m.embeds || []).length || (m.sticker_items || []).length || m.poll || (m.message_snapshots || []).length);
const isPerson = (m) => !!m && (m.type === 0 || m.type === 19) && !!m.author && !m.author.bot && !m.webhook_id;
// Where a message was posted, in words, for a photo's caption and the logs.
const placeOf = (p, team) => (team ? `the ${(p.teams.find((x) => x.id === team) || { name: team }).name} channel` : '#updates');
// The channel of the message a question or watched thread is about. The roster (index meta, which members
// can read) keeps the team (`aboutIn`), never the channel id; no team means #updates, as before.
const aboutCh = (c, x) => (x && x.aboutIn && c.teams[x.aboutIn]) || c.updates;

// The body without the footer, and the message ids the footer links. The footer is the last
// "## From Discord" heading, and only lines that link a message in this project's Discord server count,
// so a look-alike section in the text can't mark messages as filed.
export function splitFooter(text, c) {
  const i = text.lastIndexOf('\n' + FOOTER + '\n'), at = i >= 0 ? i + 1 : (text.startsWith(FOOTER + '\n') ? 0 : -1);
  if (at < 0) return { body: text, footer: [], ids: new Set() };
  const re = new RegExp(`^- \\[[^\\]]*\\]\\(https://discord\\.com/channels/${c ? c.guild : '\\d+'}/\\d{17,20}/(\\d{17,20})\\)`);
  const footer = [], ids = new Set();
  for (const l of text.slice(at + FOOTER.length + 1).split('\n')) { const m = re.exec(l); if (m) { footer.push(l); ids.add(m[1]); } }
  return { body: text.slice(0, at).replace(/\s+$/, ''), footer, ids };
}
const emptyItem = (l) => /^\s*[-*+]\s*(\[[ xX]?\])?\s*$/.test(l);
// A draft's own lines, for Claude: no footer, no empty template items, no source links.
function itemsOnly(text, c) {
  return splitFooter(text, c).body.split('\n').filter((l) => !emptyItem(l)).map((l) => l.replace(/\s*\(\[[^\]]*\]\(https:\/\/discord\.com\/[^)]*\)\)/g, '')).join('\n').replace(/\n{3,}/g, '\n\n').trim();
}
// For "is this item already there": no bullet, checkbox, source links, case, or spacing.
const norm = (l) => String(l).replace(/\s*\(\[[^\]]*\]\([^)]*\)\)/g, '').replace(/\\(.)/g, '$1').replace(/^\s*[-*+]\s*(\[[ xX]?\]\s*)?/, '').replace(/[.\s]+$/, '').replace(/\s+/g, ' ').trim().toLowerCase();

// Items go under their headings: into the heading's empty "- " if it has one, otherwise after its last
// line. A heading that isn't there is added at the end.
export function insertItems(body, bySection) {
  let L = body.replace(/\s+$/, '').split('\n');
  for (const [sec, heading] of Object.entries(SECTIONS)) {
    const lines = bySection[sec] || [];
    if (!lines.length) continue;
    let h = L.findIndex((l) => l.trim().toLowerCase() === heading.toLowerCase());
    if (h < 0) { L.push('', heading, '', ...lines); continue; }
    let end = L.findIndex((l, i) => i > h && /^#{1,6}\s/.test(l)); if (end < 0) end = L.length;
    const ph = L.findIndex((l, i) => i > h && i < end && emptyItem(l));
    if (ph >= 0) { L.splice(ph, 1, ...lines); continue; }
    let last = end - 1; while (last > h && !L[last].trim()) last--;
    if (last === h) L.splice(h + 1, 0, '', ...lines);
    else L.splice(last + 1, 0, ...lines);
  }
  return L.join('\n');
}

function footerLine(p, c, m) {
  const files = m.files.length ? `, attached ${m.files.map(plain).join(', ')}` : '';
  return `- [${plain(m.author)}, ${timeOf(p, m.at)}](${discord.jumpLink(c, m.channel, m.id)})${files}`;
}

// Messages after `after`, oldest first, at most `cap`. `more` when there were more than that.
async function readChannel(p, channel, after, cap) {
  const out = []; let cursor = after;
  if (cap <= 0) return { list: out, more: true };
  for (;;) {
    const page = await discord.rest(p, 'GET', `/channels/${channel}/messages?after=${cursor}&limit=100`);
    const list = (Array.isArray(page) ? page : []).sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
    out.push(...list.map((m) => ({ ...m, channel })));
    if (list.length < 100 || out.length >= cap) break;
    cursor = list[list.length - 1].id;
  }
  const more = out.length > cap;
  if (more) out.length = cap;
  return { list: out, more };
}

// Discord drafts dated on one of `days`, by team key ('unsorted' for the one with no team), newest first.
function draftsOn(ix, days, { archived = false } = {}) {
  const by = {};
  ix.docs.forEach((d) => {
    if (!d || !d.source || d.source.kind !== 'discord' || !days.includes(d.date) || (d.archived && !archived)) return;
    (by[teamKey(d)] ||= []).push(d);
  });
  for (const k of Object.keys(by)) by[k].sort((a, b) => b.created.localeCompare(a.created));
  return by;
}
const isOpen = (d) => !!(d && !d.archived && !(d.source && d.source.checked));

// ---------- Slash commands (interactions.mjs answers them). Registered for the project's server when the
// command list changes: one PUT, remembered by its hash in index meta `discordCommands`.
export function commands(p) {
  const choices = p.teams.map((t) => ({ name: t.name, value: t.id }));
  return [
    { name: 'join', type: 1, description: 'Tell the bot your name and team, so your updates go to the right team', options: [
      { type: 3, name: 'name', description: 'Your name as teammates know it', required: true, max_length: 60 },
      { type: 3, name: 'team', description: 'Your team', required: true, choices },
      { type: 3, name: 'team2', description: 'A second team, if you are on more than one', required: false, choices },
      { type: 3, name: 'team3', description: 'A third team, if you are on three', required: false, choices },
    ] },
    { name: 'link', type: 1, description: 'Link your Discord account to the portal', options: [
      { type: 3, name: 'code', description: 'The 8 character code on your portal Profile page', required: true, min_length: 8, max_length: 9 },
    ] },
    { name: 'me', type: 1, description: 'Show the name and teams the bot uses for you' },
    { name: 'access', type: 1, description: 'Get into the portal with your Google email', options: [
      { type: 3, name: 'email', description: 'The Google email you will sign in with', required: true, min_length: 6, max_length: 254 },
    ] },
  ];
}
async function ensureCommands(p, ix, c) {
  // The interactions route checks signatures with this key, so it never has to ask Discord in its 3 seconds.
  try {
    const app = await discord.appInfo(p), key = app.verify_key;
    if (/^[0-9a-f]{64}$/i.test(String(key || '')) && ix.meta.get('discordVerifyKey') !== key) ix.doc.transact(() => ix.meta.set('discordVerifyKey', key), { portal: true });
    // The application id is also the OAuth2 client id for Connect Discord (discordoauth.mjs).
    if (/^\d{17,20}$/.test(String(app.id || '')) && ix.meta.get('discordAppId') !== app.id) ix.doc.transact(() => ix.meta.set('discordAppId', String(app.id)), { portal: true });
  } catch { /* the commands below report it */ }
  const list = commands(p), hash = createHash('sha256').update(c.guild + JSON.stringify(list)).digest('hex').slice(0, 16);
  if (ix.meta.get('discordCommands') === hash) return null;
  try {
    const app = await discord.appInfo(p);
    await discord.rest(p, 'PUT', `/applications/${app.id}/guilds/${c.guild}/commands`, list);
    ix.doc.transact(() => ix.meta.set('discordCommands', hash), { portal: true });
    return null;
  } catch (e) { return 'The slash commands did not register: ' + e.message; }
}

// One run at a time per project: a second call while one runs gets {busy: true} and does nothing, so two
// runs never read the same messages. `quiet` overrides the quiet window (ms).
export function sync(p, { quiet = null } = {}) {
  if (running.has(p.id)) return Promise.resolve({ busy: true });
  const r = run(p, { quiet }).finally(() => running.delete(p.id));
  running.set(p.id, r);
  return r;
}
// For the listener's call: when a run is already going, wait for it to finish and then run, since the
// messages that started this call may have come in after that run read the channels.
export async function syncWhenFree(p, opts = {}) {
  for (let i = 0; i < 3; i++) {
    const cur = running.get(p.id);
    if (!cur) return sync(p, opts);
    await cur.catch(() => {});
  }
  return { busy: true };
}

// ---------- Team channel cursors: index meta `discordAfterTeams` {team: {ch, after}}, with `ch` a short
// hash of the Discord channel id (members can read the index, so no channel ids go in it). A team whose
// channel changed starts over from now.
const chTag = (id) => createHash('sha256').update('discord-channel:' + id).digest('hex').slice(0, 12);
function teamCursor(ix, team, ch) { const x = (ix.meta.get('discordAfterTeams') || {})[team]; return x && x.ch === chTag(ch) ? String(x.after) : null; }
// `start`: only when the team has no cursor for this channel yet.
function setTeamCursor(ix, team, ch, after, { start = false } = {}) {
  const all = { ...(ix.meta.get('discordAfterTeams') || {}) }, cur = all[team];
  const same = !!cur && cur.ch === chTag(ch);
  if (start ? same : (same && BigInt(cur.after) >= BigInt(after))) return;
  all[team] = { ch: chTag(ch), after: String(after) };
  ix.doc.transact(() => ix.meta.set('discordAfterTeams', all), { portal: true });
}

// The listener just handed over message `d` (bridge.mjs, POST /discord/events). When it is a person's
// message in an intake channel and the intake can sort it, 👀 goes on it right away, so the person knows
// the bot read it. A team channel seen for the first time starts its cursor just before this message. A
// message the log already finished (a run read it first) gets nothing, so 👀 never comes back after ✅.
// Returns what happened, in words, or null when the message isn't for the intake.
export async function seen(p, d) {
  if (!d || !discord.botReady(p) || !discord.aiKey()) return null;
  const chans = discord.intakeChannels(p), ch = String(d.channel_id || '');
  if (!chans.has(ch)) return null;
  const c = discord.config(p);
  if (d.guild_id && c.guild && String(d.guild_id) !== c.guild) return null;
  if (!/^\d{17,20}$/.test(String(d.id || '')) || !isPerson({ type: 0, ...d }) || !hasBody(d)) return 'not for the intake';
  const team = chans.get(ch), ix = await D.index(p);
  if (team && !teamCursor(ix, team, ch)) setTeamCursor(ix, team, ch, String(BigInt(d.id) - 1n), { start: true });
  const lg = await R.logGet(p, d.id);
  if (lg && FINAL.has(lg.status)) return 'already sorted';
  // A message the cursor already passed with nothing in the log is one no run will read (a team channel
  // that started from a run just after it was posted), so 👀 would never come off.
  const at = team ? teamCursor(ix, team, ch) : ix.meta.get('discordAfter');
  if (!lg && at && BigInt(d.id) <= BigInt(at)) return 'before the cursor';
  try { await discord.react(p, ch, d.id, EYES); return 'seen'; }
  catch (e) { console.error('discord react 👀', e.message); return 'seen, but the reaction failed'; }
}

// One Claude call takes at most this many messages, and about this many characters of message text;
// bigger batches are cut into chunks, and a chunk Claude can't finish is split again.
const CHUNK_MSGS = () => Math.max(1, Number(process.env.DISCORD_CHUNK_MSGS ?? 40));
const CHUNK_CHARS = 24000;
// Text from a message, forwarded ones included (Discord puts a forward's text in message_snapshots).
const textOf = (m) => [m.content, ...(m.message_snapshots || []).map((x) => x && x.message && x.message.content)].filter(Boolean).join('\n').slice(0, 4000);
const filesOf = (m) => [...(m.attachments || []), ...(m.message_snapshots || []).flatMap((x) => (x && x.message && x.message.attachments) || [])].map((a) => String(a.filename || 'file').slice(0, 120));
// Text from Discord or from Claude's reading of it goes into a draft as plain text: no images, links, or
// HTML that a message could slip in.
const mdSafe = (s) => String(s).replace(/[\\[\]!<`]/g, '\\$&');
const LOG_FULL = 'The message log for this month is full, so the bot may send some messages to Claude a second time. Tell the project admin.';

async function run(p, { quiet = null } = {}) {
  const c = discord.config(p), who = botWho(p), started = new Date().toISOString(), now = Date.now();
  const chans = discord.intakeChannels(p), quietFor = quiet ?? quietMs();
  const summary = { read: 0, filed: 0, teams: [], skipped: 0, reasons: {}, held: 0, questions: 0 };
  const notes = [];
  const note = (n) => { if (n && !notes.includes(n)) notes.push(n); };
  const done = async (extra = {}) => {
    const error = extra.error || notes.join(' ') || null;
    summary.teams = [...new Set(summary.teams)];
    const result = { ...summary, ...extra, ...(error ? { error } : {}) };
    // A good run clears the last error, so the Profile page never shows an old one as current.
    await discord.setStatus(p, { lastSync: started, lastSyncResult: result, lastError: error, lastErrorAt: error ? new Date().toISOString() : null });
    if (error) console.error('discord sync', p.id, error);
    return result;
  };
  const ix = await D.index(p);
  const cursor = String(ix.meta.get('discordAfter') || discord.snowflakeAt(now - 86400000));
  const log = async (entry) => { if (!(await R.logPut(p, entry))) note(LOG_FULL); };

  // Whether Message Content is on (an "on" is remembered for a day; asked again after an empty message).
  let intent;
  try { intent = await discord.messageContentOn(p); } catch (e) { return done({ error: 'Reading #updates failed: ' + e.message }); }
  if (intent === false) return done({ error: NO_INTENT });
  note(await ensureCommands(p, ix, c));

  // Questions older than three days are dropped (the 💬 comes off), and their threads stop being read.
  for (const [uid, r] of Object.entries(R.roster(ix))) {
    if (!r) continue;
    const q = r.openQuestion, watch = (r.watch || []).filter((x) => now - Date.parse(x.at) <= QUESTION_TTL);
    const patch = {};
    if (watch.length !== (r.watch || []).length) patch.watch = watch;
    if (q && now - Date.parse(q.at) > QUESTION_TTL) {
      if (q.about) await discord.unreact(p, aboutCh(c, q), q.about, TALK).catch(() => {});
      patch.openQuestion = null;
    }
    if (Object.keys(patch).length) R.setPerson(ix, uid, patch);
  }

  // Read: new messages in each intake channel, the last day again (only to see edits), and every thread
  // the bot started in the last 3 days. One run reads at most 300 new messages per channel; the next run
  // picks up the rest. A team channel with no cursor yet starts from now and is read from the next run
  // on, so its older chat never becomes notes. #updates failing stops the run; a team channel failing is
  // noted and tried again next run.
  const sources = [];   // {ch, team, cursor, list}
  for (const [ch, team] of chans) {
    if (team === null) { sources.push({ ch, team, cursor }); continue; }
    const at = teamCursor(ix, team, ch);
    if (!at) { setTeamCursor(ix, team, ch, discord.snowflakeAt(now), { start: true }); continue; }
    sources.push({ ch, team, cursor: at });
  }
  const dayAgo = discord.snowflakeAt(now - 86400000);
  let recent = [];
  for (const s of sources) {
    try {
      const got = await readChannel(p, s.ch, s.cursor, MAX_PER_RUN);
      s.list = got.list;
      if (got.more) console.log(`discord sync ${p.id}: over ${MAX_PER_RUN} new messages in ${placeOf(p, s.team)}; the next run reads the rest`);
      if (BigInt(dayAgo) < BigInt(s.cursor)) recent = recent.concat((await readChannel(p, s.ch, dayAgo, MAX_PER_RUN)).list.filter((m) => BigInt(m.id) <= BigInt(s.cursor)));
    } catch (e) {
      if (s.team === null) return done({ error: 'Reading #updates failed: ' + e.message });
      s.list = null;
      note(`Reading ${placeOf(p, s.team)} failed, so it's tried again next sync: ${e.message}`);
    }
  }
  const read = sources.filter((s) => s.list);
  const fresh = { list: read.flatMap((s) => s.list) };
  // One thread that can't be read never stops the run: a thread that's gone or closed to the bot (404,
  // 403) stops being watched, and any other failure is tried again next run.
  const threads = [];
  for (const [uid, r] of Object.entries(R.roster(ix))) {
    for (const wt of (r && r.watch) || []) {
      try {
        const got = await readChannel(p, wt.thread, wt.after || wt.about, 100);
        threads.push({ uid, wt, list: got.list });
      } catch (e) {
        if (e.status === 404 || e.status === 403) {
          const cur = R.roster(ix)[uid] || {}, patch = { watch: (cur.watch || []).filter((x) => x.thread !== wt.thread) };
          if (cur.openQuestion && cur.openQuestion.thread === wt.thread) patch.openQuestion = null;
          R.setPerson(ix, uid, patch);
        } else note(`A question thread couldn't be read, so it's tried again next sync: ${e.message}`);
      }
    }
  }
  summary.read = fresh.list.length + threads.reduce((n, t) => n + t.list.filter(isPerson).length, 0);

  // Never move the cursor past a person's message that came back empty unless Discord said Message
  // Content is on: even one could be a lost update.
  const peopleMsgs = [...fresh.list, ...threads.flatMap((t) => t.list)].filter(isPerson);
  if (peopleMsgs.some((m) => !hasBody(m))) {
    const on = intent === true ? await discord.messageContentOn(p, { fresh: true }).catch(() => null) : intent;
    if (on !== true) { summary.skipped = summary.read; return done({ error: NO_INTENT }); }
  }

  // Which messages are new work. The log says what happened to each message already read; links in
  // today's and yesterday's drafts cover messages filed before the log existed.
  const today = P.today(p);
  const filedBefore = new Set();
  for (const list of Object.values(draftsOn(ix, [today, dayBefore(today)], { archived: true }))) {
    for (const d of list) splitFooter((await D.readDoc(p, d.id)).body, c).ids.forEach((id) => filedBefore.add(id));
  }
  const work = [];   // {m, uid, log, edit, answer, done}
  const consider = async (m, { old = false, thread = null } = {}) => {
    if (!isPerson(m) || !hasBody(m)) return;
    const lg = await R.logGet(p, m.id), edited = m.edited_timestamp || null;
    if (lg && FINAL.has(lg.status)) {
      if (lg.status === 'filed' && edited && edited !== lg.edited) work.push({ m, uid: m.author.id, log: lg, edit: true });
      return;
    }
    // Filed for some teams before a run stopped: only the other teams' items go in this time (team ids
    // logged before a rename count as the new team).
    if (lg && lg.status === 'partial') { work.push({ m, uid: m.author.id, log: lg, done: (lg.teams || []).map((t) => (t === 'unsorted' ? t : P.renameTeam(p, t))).filter(Boolean) }); return; }
    if (old || (!lg && filedBefore.has(m.id))) return;   // read before the log existed
    const q = thread && (R.roster(ix)[m.author.id] || {}).openQuestion;
    work.push({ m, uid: m.author.id, log: lg, answer: q && q.thread === thread ? q : null });
  };
  for (const m of fresh.list) await consider(m);
  for (const m of recent) await consider(m, { old: true });
  for (const t of threads) {
    for (const m of t.list) {
      if (!m.author || m.author.id !== t.uid) continue;
      // "not me" in the thread where the bot said whose name it matched: handled here, never sent to Claude.
      if (t.wt.match && isPerson(m) && NOT_ME.test(textOf(m))) { await notMe(p, { c, ix, t, m, log, started }); continue; }
      await consider(m, { thread: t.wt.thread });
    }
  }

  // The quiet window: a person's messages wait until their newest is DISCORD_QUIET_MS old.
  const newest = {};
  for (const w of work) newest[w.uid] = Math.max(newest[w.uid] || 0, Date.parse(w.m.edited_timestamp || w.m.timestamp));
  const blocked = new Set(work.filter((w) => now - newest[w.uid] < quietFor).map((w) => w.m.id));
  summary.held = blocked.size;
  const ready = work.filter((w) => !blocked.has(w.m.id));

  // Authors not linked to a portal person yet: try their names against the portal's people.
  for (const uid of new Set(ready.map((w) => w.uid))) await matchAuthor(p, { c, ix, uid, user: ready.find((w) => w.uid === uid).m.author });

  // Chunks: each person's messages stay together where they fit.
  const chunks = [];
  {
    const order = [], by = new Map();
    for (const w of ready) { if (!by.has(w.uid)) { by.set(w.uid, []); order.push(w.uid); } by.get(w.uid).push(w); }
    let cur = [], chars = 0;
    const size = (w) => textOf(w.m).length + (w.edit ? String(w.log.text || '').length : 0) + 200;
    for (const uid of order) {
      const mine = by.get(uid);
      if (cur.length && (cur.length + mine.length > CHUNK_MSGS() || chars + mine.reduce((n, w) => n + size(w), 0) > CHUNK_CHARS)) { chunks.push(cur); cur = []; chars = 0; }
      for (const w of mine) {
        if (cur.length && (cur.length >= CHUNK_MSGS() || chars + size(w) > CHUNK_CHARS)) { chunks.push(cur); cur = []; chars = 0; }
        cur.push(w); chars += size(w);
      }
    }
    if (cur.length) chunks.push(cur);
  }
  let stop = null, k = 0;
  for (; k < chunks.length; k++) {
    stop = await sortChunk(p, { c, chans, ix, who, today, chunk: chunks[k], summary, note, log, started });
    if (stop) break;
  }
  for (let j = k; j < chunks.length; j++) for (const w of chunks[j]) blocked.add(w.m.id);

  // Cursors stop just before the first message still waiting (quiet window, or a chunk not filed). The
  // log keeps anything filed after that point from being filed again.
  const upTo = (list, from) => { let at = from; for (const m of list) { if (blocked.has(m.id)) break; at = m.id; } return at; };
  for (const s of read) {
    if (s.team === null) await setCursor(p, upTo(s.list, s.cursor));
    else setTeamCursor(ix, s.team, s.ch, upTo(s.list, s.cursor));
  }
  for (const t of threads) {
    const r = R.roster(ix)[t.uid]; if (!r) continue;
    const after = upTo(t.list, t.wt.after || t.wt.about);
    R.setPerson(ix, t.uid, { watch: (r.watch || []).map((x) => (x.thread === t.wt.thread ? { ...x, after } : x)) });
  }
  summary.skipped = Math.max(0, summary.read - summary.filed - blocked.size);
  // Send the draft lines before answering the scheduler: Cloud Run may take the CPU away once it has
  // its answer.
  await discord.drain(p, 20000);
  return done(stop ? { error: stop } : {});
}

// Claude reads the people in `input`; a batch too big for one answer is split in half and each half tried
// again, down to one message, which then goes into the draft to sort as written.
async function sortSome(p, input) {
  try { return { ...(await organize(p, input)), asWritten: [] }; }
  catch (e) {
    if (!(e instanceof OrganizeError && e.tooBig)) throw e;
    const all = input.people.flatMap((pe) => pe.messages.map((m) => ({ pe, m })));
    if (all.length <= 1) return { items: [], skipped: [], questions: [], roster: [], asWritten: all.map((x) => x.m.id) };
    const half = (list) => { const out = []; for (const { pe, m } of list) { let x = out.find((y) => y.uid === pe.uid); if (!x) { x = { ...pe, messages: [] }; out.push(x); } x.messages.push(m); } return { ...input, people: out }; };
    const mid = Math.ceil(all.length / 2), a = await sortSome(p, half(all.slice(0, mid))), b = await sortSome(p, half(all.slice(mid)));
    return { items: [...a.items, ...b.items], skipped: [...a.skipped, ...b.skipped], questions: [...a.questions, ...b.questions], roster: [...a.roster, ...b.roster], asWritten: [...a.asWritten, ...b.asWritten] };
  }
}

// One chunk: Claude, then the drafts, the log, names, answers, questions, reactions, and photos. Returns
// an error to stop the run on, or null.
async function sortChunk(p, { c, chans, ix, who, today, chunk, summary, note, log, started }) {
  const roster = R.roster(ix);
  const inChannel = (m) => chans.has(m.channel);   // posted in an intake channel, not in a question thread
  const msgOf = (w) => ({ id: w.m.id, author: R.whoIs(ix, w.uid, w.m.author).name, at: w.m.timestamp, channel: w.m.channel, team: chans.get(w.m.channel) || null, text: textOf(w.m), files: filesOf(w.m) });
  const byId = new Map(chunk.map((w) => [w.m.id, { ...msgOf(w), w }]));
  const people = [];
  for (const w of chunk) {
    let pe = people.find((x) => x.uid === w.uid);
    if (!pe) {
      const me = R.whoIs(ix, w.uid, w.m.author), r = roster[w.uid];
      pe = { uid: w.uid, author: me.name, author_teams: me.teams, open_question: r && r.openQuestion ? r.openQuestion.text : null, messages: [] };
      if (!r || !r.prompted) pe.new_person = true;
      people.push(pe);
    }
    const x = { id: w.m.id, time: timeOf(p, w.m.timestamp), channel: chans.has(w.m.channel) ? (chans.get(w.m.channel) || 'updates') : 'thread', text: textOf(w.m), files: filesOf(w.m) };
    if (w.edit) { x.edit_of = true; x.previous_text = String(w.log.text || ''); }
    if (w.answer) { const orig = w.answer.about ? await R.logGet(p, w.answer.about) : null; x.answer_to = { question: w.answer.text, original_text: orig ? orig.text : '' }; }
    pe.messages.push(x);
  }

  // Today's open drafts (read again per chunk: an earlier chunk may have made one).
  const open = {}, base = {};
  const drafts = draftsOn(ix, [today], { archived: true });
  for (const [k, list] of Object.entries(drafts)) {
    const d = list.find(isOpen);
    if (d) { open[k] = d; base[k] = (await D.readDoc(p, d.id)).body; }
  }

  let out, refusedNote = null;
  const asWrittenText = (m) => `${plain(m.author)} (${timeOf(p, m.at)}): ${oneLine(m.text, 500)}${m.files.length ? ` (attached ${m.files.map(plain).join(', ')})` : ''}`;
  try {
    await D.apply(p, who, { op: 'activity', doing: 'Sorting Discord updates into draft notes' }).catch(() => {});
    const draftLines = {}; for (const [k, t] of Object.entries(base)) draftLines[k] = itemsOnly(t, c);
    out = await sortSome(p, { today, drafts: draftLines, people });
    if (out.asWritten.length) note('One message was too long for Claude to sort, so it went into the draft to sort as written.');
  } catch (e) {
    const first = discord.jumpLink(c, chunk[0].m.channel, chunk[0].m.id);
    if (!(e instanceof OrganizeError && e.refusal)) return e instanceof OrganizeError ? e.message : 'Sorting the updates failed: ' + e.message;
    // A refusal: the first time, stop and try again next run. The second time in a row for the same
    // messages, file them as written into the draft to sort, so one message Claude won't touch can't
    // hold up every later update. Edits of filed messages are left as they were.
    const prev = ix.meta.get('discordRefused'), times = prev && prev.first === chunk[0].m.id ? prev.count + 1 : 1;
    if (times < 2) {
      ix.doc.transact(() => ix.meta.set('discordRefused', { first: chunk[0].m.id, count: times }), { portal: true });
      return `${e.message} The next sync tries again, and if Claude declines again the messages go into the draft to sort as written. The first one is ${first}`;
    }
    out = { items: [], skipped: [], questions: [], roster: [], asWritten: chunk.filter((w) => !w.edit).map((w) => w.m.id) };
    refusedNote = `Claude declined to sort the same messages twice${e.category ? ` (category: ${e.category})` : ''}, so they went into the draft to sort as written. The first one is ${first}`;
  } finally { await D.apply(p, who, { op: 'activity', doing: '' }).catch(() => {}); }
  for (const id of out.asWritten) { const m = byId.get(id); if (m && !m.w.edit) out.items.push({ team: m.team || 'unsorted', section: 'did', text: asWrittenText(m), from: [id], raw: true }); }

  // Items for each team, each line ending with links to its source messages.
  const ok = new Set([...P.teamIds(p), 'unsorted']);
  const link = (id) => { const m = byId.get(id); return `([${timeOf(p, m.at)}](${discord.jumpLink(c, m.channel, id)}))`; };
  const byTeam = new Map();
  for (const it of out.items) {
    // A team already filed for a message (a run that stopped partway) doesn't get its items again.
    const from = [...new Set((it.from || []).filter((id) => byId.has(id) && !(byId.get(id).w.done || []).includes(it.team)))];
    const text = mdSafe(oneLine(it.text, 600).replace(/^[-*+]\s*(\[[ xX]?\]\s*)?/, ''));
    if (!ok.has(it.team) || !from.length || !text || !SECTIONS[it.section]) continue;
    const t = byTeam.get(it.team) || { lines: {}, ids: new Set() };
    t.lines[it.section] = [...(t.lines[it.section] || []), `${it.section === 'next' ? '- [ ] ' : '- '}${text} ${from.map(link).join(' ')}`];
    from.forEach((id) => t.ids.add(id));
    byTeam.set(it.team, t);
  }
  const filedIn = new Map(), teamsOf = new Map(), created = [];   // message id -> doc ids / teams
  const add = (map, id, v) => (map.get(id) || map.set(id, []).get(id)).push(v);
  try {
    for (const [team, t] of byTeam) {
      let prev = open[team];
      // Someone may have marked the draft checked or archived it while Claude worked: then the items
      // start the next part instead of landing in a draft nobody will check again.
      if (prev && !isOpen((await D.index(p)).docs.get(prev.id))) prev = null;
      const ids = [...t.ids];
      let docId;
      if (prev) {
        const cur = (await D.readDoc(p, prev.id)).body, parts = splitFooter(cur, c);
        const have = new Set(parts.body.split('\n').map(norm));
        const keep = {};
        for (const [sec, lines] of Object.entries(t.lines)) { const kk = lines.filter((l) => !have.has(norm(l))); if (kk.length) keep[sec] = kk; }
        const newLinks = ids.filter((id) => !parts.ids.has(id)).map((id) => footerLine(p, c, byId.get(id)));
        docId = prev.id;
        if (Object.keys(keep).length || newLinks.length) {
          const text = `${insertItems(parts.body, keep)}\n\n${FOOTER}\n\n${[...parts.footer, ...newLinks].join('\n')}\n`;
          await D.apply(p, who, { op: 'doc_write', id: prev.id, base: cur, text }, { lines: 'append' });
        }
      } else {
        const n = (drafts[team] || []).length;
        const text = `${insertItems(D.TEMPLATES.progress, t.lines)}\n\n${FOOTER}\n\n${ids.map((id) => footerLine(p, c, byId.get(id))).join('\n')}\n`;
        const title = (team === 'unsorted' ? `Updates from Discord to sort, ${monthDay(today)}` : `${p.teams.find((x) => x.id === team).name} updates from Discord, ${monthDay(today)}`) + (n ? `, part ${n + 1}` : '');
        const d = await D.apply(p, who, { op: 'doc_create', kind: 'progress', title, teams: team === 'unsorted' ? [] : [team], date: today, body: text }, { source: true });
        created.push({ team, d });
        (drafts[team] ||= []).push(d);
        docId = d.id;
      }
      // Each team is noted in the log as soon as it's written, so a run that stops here doesn't lose the
      // other teams' items or file this team's twice.
      for (const id of ids) {
        add(filedIn, id, docId); add(teamsOf, id, team);
        const w = byId.get(id).w;
        if (!w.edit) await log({ id, status: 'partial', teams: [...new Set([...(w.done || []), ...teamsOf.get(id)])], docs: [...new Set([...((w.log && w.log.docs) || []), ...filedIn.get(id)])] });
      }
      summary.teams.push(team);
    }
  } catch (e) {
    summary.filed += filedIn.size;
    return 'Writing the drafts failed: ' + e.message;
  }

  // The log: what happened to each message this run. An edit that added nothing stays filed.
  const skippedWhy = new Map((out.skipped || []).filter((s) => byId.has(s.id)).map((s) => [s.id, s.reason]));
  for (const [id, m] of byId) {
    const w = m.w, isFiled = filedIn.has(id) || (w.done && w.done.length) || w.edit;
    let status = isFiled ? (out.asWritten.includes(id) ? 'refused_as_written' : 'filed') : (skippedWhy.get(id) || 'offtopic');
    if (w.answer && !isFiled) status = 'answer';
    if (w.answer) summary.reasons.answer = (summary.reasons.answer || 0) + 1;
    if (!filedIn.has(id)) summary.reasons[w.edit ? 'edit_no_change' : status] = (summary.reasons[w.edit ? 'edit_no_change' : status] || 0) + 1;
    const docs = [...new Set([...((w.log && w.log.docs) || []), ...(filedIn.get(id) || [])])];
    await log({ id, uid: w.uid, author: m.author, at: m.at, edited: w.m.edited_timestamp || null, text: m.text, files: m.files, channel: m.channel, thread: inChannel(m) ? null : w.m.channel, status, teams: [...new Set([...(w.done || []), ...((w.log && w.log.teams) || []), ...(teamsOf.get(id) || [])])], docs, run: started });
  }
  summary.filed += filedIn.size;
  if (ix.meta.get('discordRefused')) ix.doc.transact(() => ix.meta.delete('discordRefused'), { portal: true });
  if (refusedNote) note(refusedNote);

  // Names and teams people told the bot.
  const teamIds = new Set(P.teamIds(p));
  for (const r of out.roster || []) {
    if (!people.some((x) => x.uid === r.uid)) continue;
    const patch = {};
    const name = oneLine(r.name, 60); if (name) patch.name = name;
    const teams = [...new Set((r.teams || []).filter((t) => teamIds.has(t)))]; if (teams.length) patch.teams = teams;
    if (Object.keys(patch).length) { R.setPerson(ix, r.uid, patch); M.record(p, { ...MX, key: keyOf(ix, r.uid), op: M.DISCORD.join, teams: patch.teams || [] }); }
  }

  // Answers: an open question is closed once the person's answer (in its thread, or any later message
  // when the question went out as a reply) was read. 💬 comes off the update and ✅ goes on. The thread
  // stays watched for the rest of its 3 days, so a follow-up there isn't lost.
  const answered = new Set();
  for (const pe of people) {
    const r = R.roster(ix)[pe.uid], q = r && r.openQuestion;
    if (!q) continue;
    const theirs = chunk.filter((w) => w.uid === pe.uid && (q.thread ? w.answer : Date.parse(w.m.timestamp) > Date.parse(q.at)));
    if (!theirs.length) continue;
    answered.add(pe.uid);
    R.setPerson(ix, pe.uid, { openQuestion: null });
    M.record(p, { ...MX, key: keyOf(ix, pe.uid), op: M.DISCORD.questionAnswered, teams: [...new Set(theirs.flatMap((w) => teamsOf.get(w.m.id) || []))], ms: Date.now() - Date.parse(q.at) });
    if (q.about) {
      await discord.unreact(p, aboutCh(c, q), q.about, TALK).catch(() => {});
      await discord.react(p, aboutCh(c, q), q.about, CHECK).catch(() => {});
    }
    const into = [...new Set(theirs.flatMap((w) => teamsOf.get(w.m.id) || []))];
    if (q.thread && into.length) {
      try { await discord.reopenThread(p, q.thread); await discord.postNow(p, q.thread, `Added to the ${into.map((t) => teamName(p, t)).join(' and ')} notes.`); }
      catch (e) { console.error('discord thread reply', e.message); }
    }
  }

  // Questions, and welcomes for first-timers: a thread on the update it's about, one post that pings only
  // that person, and 💬 on the update instead of ✅.
  const asked = new Set();
  const questions = new Map();
  for (const q of out.questions || []) {
    const m = byId.get(q.about);
    if (!m || m.w.uid !== q.uid || !inChannel(m) || m.w.answer || m.w.edit || questions.has(q.uid) || answered.has(q.uid)) continue;
    const r = R.roster(ix)[q.uid];
    if (r && r.openQuestion) continue;
    questions.set(q.uid, { about: q.about, channel: m.channel, text: oneLine(q.text, 300), name: oneLine(q.thread_name, 60) });
  }
  // A first-timer is welcomed on their first update that was filed (or asked about), not on a "thanks".
  for (const pe of people.filter((x) => x.new_person)) {
    const r = R.roster(ix)[pe.uid];
    if (r && (r.prompted || r.openQuestion)) continue;
    const first = chunk.find((w) => w.uid === pe.uid && chans.has(w.m.channel) && !w.answer && filedIn.has(w.m.id));
    const q = questions.get(pe.uid);
    if (!first && !q) continue;
    const at = q ? q.about : first.m.id;
    const u = byId.get(at).w.m.author;
    questions.set(pe.uid, q ? { ...q, text: `${welcome(p)}. Also: ${q.text}`, welcome: true } : { about: at, channel: first.m.channel, text: welcome(p), name: `Welcome, ${oneLine(pe.author, 40)}`, welcome: true });
    R.setPerson(ix, pe.uid, { prompted: true, discordName: oneLine(u.global_name || u.username, 60) });
  }
  // Someone just matched by name hears it once, in a thread on their update; with a question for them,
  // both go in one post. A notice alone isn't a question: no 💬, and Claude may still ask them things.
  for (const pe of people) {
    const r = R.roster(ix)[pe.uid] || {};
    if (!r.tellMatch) continue;
    const linked = r.linkedBy === 'name' && r.key ? ix.people.get(r.key) : null;
    if (!linked) { R.setPerson(ix, pe.uid, { tellMatch: false }); continue; }
    const q = questions.get(pe.uid);
    const first = chunk.find((w) => w.uid === pe.uid && chans.has(w.m.channel) && !w.answer && !w.edit);
    if (!q && !first) continue;   // only thread replies this time: wait for their next update
    const notice = matchNotice(linked.name);
    questions.set(pe.uid, q ? { ...q, post: `${notice} Also: ${q.text}`, match: r.key } : { about: first.m.id, channel: first.m.channel, text: null, post: notice, name: `Matched to ${oneLine(linked.name, 40)} in the portal`, match: r.key, notice: true });
  }
  // Someone the bot reads who isn't linked to a portal person is asked to link, in the same thread as
  // anything else the bot says to them on this update (a first-timer hears it with the welcome, so they
  // get one message), or alone in a thread on their message. At most 3 asks, 7 days apart (access.mjs,
  // relay-only). Someone with an /access link waiting is told to sign in and confirm it instead. An ask
  // never holds up filing: any failure here only skips the ask.
  try {
    let asked0 = null;
    for (const pe of people) {
      const r = R.roster(ix)[pe.uid] || {};
      if (r.key) continue;
      const first = chunk.find((w) => w.uid === pe.uid && chans.has(w.m.channel) && !w.answer && !w.edit);
      if (!first) continue;
      const q = questions.get(pe.uid);
      if (pe.new_person && !(q && q.welcome)) continue;   // a first-timer is asked with the welcome
      asked0 ||= await A.asks(p);
      if (!A.due(asked0[pe.uid])) continue;
      const text = await A.askFor(p, pe.uid);
      if (q) { const said = q.post || q.text || ''; q.post = `${said}${/[.?!]$/.test(said) ? '' : '.'} ${text}`; q.linkAsk = true; }
      else questions.set(pe.uid, { about: first.m.id, channel: first.m.channel, text: null, post: text, name: 'Getting into the portal', notice: true, linkAsk: true, threadOnly: true });
    }
  } catch (e) { console.error('discord link ask', e.message); }
  for (const [uid, q] of questions) {
    let thread = null, post = null, err = null;
    const at = new Date().toISOString();
    try { const th = await discord.threadFromMessage(p, q.about, q.name || 'A question about this update', q.channel); thread = th && th.id; }
    catch (e) { err = e; }
    // Any thread made is watched for 3 days, even if the question then went out another way.
    const said = q.post || q.text;
    if (thread) {
      const r = R.roster(ix)[uid] || {};
      if (!q.threadOnly) R.setPerson(ix, uid, { watch: [...(r.watch || []).filter((x) => x.thread !== thread), { thread, about: q.about, aboutIn: chans.get(q.channel) || null, at, after: q.about, ...(q.match ? { match: q.match } : {}) }] });
      try { const sent = await discord.postNow(p, thread, `<@${uid}> ${said}`, { users: [uid] }); post = sent && sent.id; }
      catch (e) { err = e; thread = null; }
    }
    // An ask to link alone goes only in a thread, never as a reply in the channel.
    if (!post && q.threadOnly) { console.error('discord link ask', err ? err.message : 'no thread'); continue; }
    if (!post) {
      if (!err || (err.status !== 403 && err.status !== 400)) { note(`The bot couldn't ask its question about an update: ${err ? err.message : 'no answer from Discord'}`); continue; }
      try { const sent = await discord.postNow(p, q.channel, `<@${uid}> ${said}`, { users: [uid], replyTo: q.about }); post = sent && sent.id; }
      catch (e2) { note(`The bot couldn't ask its question about an update: ${e2.message}`); continue; }
      note(NO_THREADS);
    }
    if (q.linkAsk) await A.noteAsked(p, uid, thread ? 'thread' : 'reply').catch((e) => console.error('discord link ask', e.message));
    if (q.match) R.setPerson(ix, uid, { tellMatch: false });
    if (q.notice) continue;
    R.setPerson(ix, uid, { openQuestion: { text: q.text, thread, about: q.about, aboutIn: chans.get(q.channel) || null, post, at, welcome: !!q.welcome } });
    await log({ id: q.about, question: { text: q.text, thread, at } });
    asked.add(q.about);
    summary.questions++;
    M.record(p, { ...MX, key: keyOf(ix, uid), op: M.DISCORD.questionAsked, teams: teamsOf.get(q.about) || [] });
  }

  // One line per new draft, in its team's channel only (the one to sort goes to the shared channel).
  for (const { team, d } of created) {
    discord.notify(p, { teams: team === 'unsorted' ? [] : [team], all: false, text: `Draft from Discord ready to check: **${d.title}**\n<${p.site}#/doc/${d.id}>` });
  }
  // The end state on each message this chunk finished in an intake channel (edits keep what they have):
  // 💬 when the bot asked about it, ✅ when it was filed, nothing new when Claude skipped it, and 👀 off
  // in all three once the new reaction is on. A reaction Discord turned down leaves 👀 on; after a 401
  // (the bot token) the rest are left alone, so the bot doesn't keep calling with a bad token.
  for (const [id, m] of byId) {
    if (!inChannel(m) || m.w.edit || m.w.answer) continue;
    const filed = filedIn.has(id) || !!(m.w.done && m.w.done.length);
    const end = asked.has(id) ? TALK : filed ? CHECK : null;
    try {
      if (end) await discord.react(p, m.channel, id, end);
      await discord.unreact(p, m.channel, id, EYES);
    } catch (e) { console.error('discord react', id, e.message); if (e.status === 401) break; }
  }
  // Metrics (lib/metrics.mjs): one event per newly filed message, with items by section and photos, and
  // one per off-topic message. Counted for the linked portal person, otherwise for the teams only.
  for (const [id, m] of byId) {
    const w = m.w;
    if (filedIn.has(id) && !w.edit && !(w.done && w.done.length)) {
      const items = {};
      for (const it of out.items || []) if ((it.from || []).includes(id)) items[it.section] = (items[it.section] || 0) + 1;
      const photos = (w.m.attachments || []).filter((a) => PHOTO.test(files.typeOf(a.filename) || '')).slice(0, 4).length;
      M.record(p, { ...MX, key: keyOf(ix, w.uid), op: M.DISCORD.update, teams: teamsOf.get(id) || [], doc: filedIn.get(id)[0], n: photos, meta: { items } });
    } else if (!filedIn.has(id) && !w.answer && !w.edit && (skippedWhy.get(id) || 'offtopic') === 'offtopic') {
      M.record(p, { ...MX, key: keyOf(ix, w.uid), op: M.DISCORD.offtopic });
    }
  }
  // Photos from newly filed messages go on the draft (never into the text); an edit doesn't copy them again.
  for (const [id, docs] of filedIn) {
    const m = byId.get(id);
    if (m.w.edit || (m.w.done && m.w.done.length)) continue;
    await copyPhotos(p, who, m, docs[0]).catch((e) => console.error('discord photos', id, e.message));
  }
  return null;
}

// Up to 4 images from one message, copied from Discord's CDN onto the draft with the same checks as an
// upload. The expiring attachment URL is used once and never stored. No redirects (so the host checked
// is the host read), and the download stops at 20 MB.
const PHOTO = /^image\/(jpeg|png|gif|webp)$/;
const MX = { via: 'discord', actor: 'Discord' };
const keyOf = (ix, uid) => (R.roster(ix)[uid] || {}).key || null;
async function copyPhotos(p, who, m, docId) {
  const atts = (m.w.m.attachments || []).filter((a) => PHOTO.test(files.typeOf(a.filename) || '')).slice(0, 4);
  for (const a of atts) {
    const got = await discord.cdnImage(a, { typeOf: files.typeOf, looksLike: files.looksLike, maxBytes: files.MAX_BYTES });
    if (!got) continue;
    const { buf, type } = got;
    const id = D.newFileId(), path = D.filePath(p, docId, id);
    await files.put(path, (async function* () { yield buf; })(), type);
    try {
      await D.attachFile(p, who, docId, { id, name: plain(a.filename).slice(0, 140) || 'photo.jpg', type, size: buf.length, caption: `From ${plain(m.author)} in ${placeOf(p, m.team)}, ${timeOf(p, m.at)}`, w: Number(a.width) || null, h: Number(a.height) || null });
    } catch (e) { await files.del(path).catch(() => {}); throw e; }
  }
}

// ---------- Linking by name (PORTAL.md "People"). An author with no portal link is matched once per
// change in the portal's member count (roster matchTried), against their server nickname (one call:
// GET /guilds/<guild>/members/<user>, which needs no privileged intent; on any failure only the display
// name and username are tried), display name, and username. A match links them (linkedBy 'name'),
// skips the welcome, and leaves tellMatch for the notice in sortChunk.
async function matchAuthor(p, { c, ix, uid, user }) {
  const r = R.roster(ix)[uid] || {};
  if ((r.key && ix.people.get(r.key)) || r.matchTried === ix.people.size) return;
  let nick = null;
  try { const mem = await discord.rest(p, 'GET', `/guilds/${c.guild}/members/${uid}`); nick = (mem && mem.nick) || null; }
  catch (e) { if (e.status === 401) return; }
  const key = R.matchByName(ix, uid, R.candidatesOf(user, nick));
  if (!key) { R.setPerson(ix, uid, { matchTried: ix.people.size }); return; }
  R.link(ix, uid, key, 'name', { matchTried: ix.people.size, prompted: true, tellMatch: true, discordName: oneLine(user.global_name || user.username, 60) });
  M.record(p, { ...MX, key, op: M.DISCORD.linked, meta: { how: 'name' } });
}
// "not me" in the match thread: unlink, never match this person to that portal person again, and ask
// the welcome question in the same thread (with the question that was open there, if any). The reply is
// logged so it is never read again.
async function notMe(p, { c, ix, t, m, log, started }) {
  const lg = await R.logGet(p, m.id);
  if (lg && FINAL.has(lg.status)) return;
  const uid = t.uid, r = R.roster(ix)[uid] || {};
  if (r.key === t.wt.match && r.linkedBy === 'name') {
    const open = r.openQuestion && r.openQuestion.thread === t.wt.thread && !r.openQuestion.welcome ? r.openQuestion : null;
    const text = open ? `${welcome(p)}. Also: ${open.text}` : welcome(p);
    R.setPerson(ix, uid, { key: null, linkedBy: null, linkedAt: null, tellMatch: false, notMe: [...new Set([...(r.notMe || []), r.key])] });
    const at = new Date().toISOString();
    try {
      await discord.reopenThread(p, t.wt.thread);
      const sent = await discord.postNow(p, t.wt.thread, `<@${uid}> ${text}`, { users: [uid] });
      const cur = R.roster(ix)[uid] || {};
      R.setPerson(ix, uid, { openQuestion: { text, thread: t.wt.thread, about: t.wt.about, aboutIn: t.wt.aboutIn || null, post: sent && sent.id, at, welcome: true }, watch: (cur.watch || []).map((x) => (x.thread === t.wt.thread ? { ...x, match: null, at } : x)) });
      await discord.react(p, aboutCh(c, t.wt), t.wt.about, TALK).catch(() => {});
      M.record(p, { ...MX, key: null, op: M.DISCORD.questionAsked });
    } catch (e) { console.error('discord not me', e.message); }
  }
  await log({ id: m.id, uid, author: R.whoIs(ix, uid, m.author).name, at: m.timestamp, edited: m.edited_timestamp || null, text: textOf(m), files: filesOf(m), channel: m.channel, thread: m.channel, status: 'not_me', teams: [], docs: [], run: started });
}

async function setCursor(p, id) {
  const ix = await D.index(p);
  const cur = ix.meta.get('discordAfter');
  if (cur && BigInt(cur) >= BigInt(id)) return;
  ix.doc.transact(() => ix.meta.set('discordAfter', String(id)), { portal: true });
}
