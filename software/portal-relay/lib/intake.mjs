// The #updates intake (PORTAL.md "Discord"): Cloud Scheduler calls POST /api/p/<project>/discord/sync
// (every 10 minutes is the recommended schedule). Each run reads the new messages in #updates, plus the
// threads where the bot asked someone a question, and has Claude (organize.mjs) turn whatever is ready
// into items for each team's draft progress note of the day. The relay inserts the items itself, through
// apply() as the Discord bot (an agent, never a person), reacts ✅ to each message it filed, and opens a
// thread on an update only when it needs to ask about it (💬 until the answer is filed).
//
// What happened to each message is kept in the message log (discordpeople.mjs), so nothing is filed twice
// and an edit made within a day is seen. A person's messages wait until they have been quiet for
// DISCORD_QUIET_MS (5 minutes), so a burst is read together; the cursor (index meta `discordAfter`) only
// moves past messages that were dealt with, so nothing is skipped. A failure before the drafts are written
// keeps the cursor. Inserting items only adds lines (portaldoc mergeLines {append}), so nothing a person
// wrote in a draft is dropped.
import * as D from './portaldoc.mjs';
import * as P from './projects.mjs';
import * as discord from './discord.mjs';
import * as R from './discordpeople.mjs';
import * as files from './files.mjs';
import * as M from './metrics.mjs';
import { createHash } from 'node:crypto';
import { organize, OrganizeError, SECTIONS } from './organize.mjs';

const MAX_PER_RUN = 300;
const FOOTER = '## From Discord';
const QUESTION_TTL = 3 * 86400000;
const CHECK = '✅', TALK = '💬';
// The first-time question, with the project's last team as the example ("For example: CAD, Kai").
export const welcome = (p) => `Welcome! Which team are you on, and what name should notes use? For example: ${p.teams[p.teams.length - 1].name}, Kai`;
// Said once in a thread on the update of someone the intake matched to a portal person by name.
export const matchNotice = (name) => `I matched you to ${name} in the portal, so your updates use that name and your teams. Reply "not me" if that's wrong.`;
const NOT_ME = /\bnot me\b/i;
// 'partial': some teams written. 'not_me': a "not me" reply to a name match, handled by the relay.
const FINAL = new Set(['filed', 'offtopic', 'already_in_draft', 'refused_as_written', 'answer', 'not_me']);
const running = new Set();
const quietMs = () => Math.max(0, Number(process.env.DISCORD_QUIET_MS ?? 300000));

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
// A message Discord sent with nothing in it: without the Message Content intent every one looks like this.
const hasBody = (m) => !!(m.content || (m.attachments || []).length || (m.embeds || []).length || (m.sticker_items || []).length || m.poll || (m.message_snapshots || []).length);
const isPerson = (m) => (m.type === 0 || m.type === 19) && m.author && !m.author.bot;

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

export async function sync(p) {
  if (running.has(p.id)) return { busy: true };
  running.add(p.id);
  try { return await run(p); } finally { running.delete(p.id); }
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

async function run(p) {
  const c = discord.config(p), who = botWho(p), started = new Date().toISOString(), now = Date.now();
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
      if (q.about) await discord.unreact(p, c.updates, q.about, TALK).catch(() => {});
      patch.openQuestion = null;
    }
    if (Object.keys(patch).length) R.setPerson(ix, uid, patch);
  }

  // Read: new #updates messages, the last day again (only to see edits), and every thread the bot started
  // in the last 3 days. One run reads at most 300 new #updates messages; the next run picks up the rest.
  let fresh, recent = [];
  try {
    fresh = await readChannel(p, c.updates, cursor, MAX_PER_RUN);
    if (fresh.more) console.log(`discord sync ${p.id}: over ${MAX_PER_RUN} new messages; the next run reads the rest`);
    const dayAgo = discord.snowflakeAt(now - 86400000);
    if (BigInt(dayAgo) < BigInt(cursor)) recent = (await readChannel(p, c.updates, dayAgo, MAX_PER_RUN)).list.filter((m) => BigInt(m.id) <= BigInt(cursor));
  } catch (e) { return done({ error: 'Reading #updates failed: ' + e.message }); }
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
  const blocked = new Set(work.filter((w) => now - newest[w.uid] < quietMs()).map((w) => w.m.id));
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
    stop = await sortChunk(p, { c, ix, who, today, chunk: chunks[k], summary, note, log, started });
    if (stop) break;
  }
  for (let j = k; j < chunks.length; j++) for (const w of chunks[j]) blocked.add(w.m.id);

  // Cursors stop just before the first message still waiting (quiet window, or a chunk not filed). The
  // log keeps anything filed after that point from being filed again.
  const upTo = (list, from) => { let at = from; for (const m of list) { if (blocked.has(m.id)) break; at = m.id; } return at; };
  await setCursor(p, upTo(fresh.list, cursor));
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
async function sortChunk(p, { c, ix, who, today, chunk, summary, note, log, started }) {
  const roster = R.roster(ix);
  const msgOf = (w) => ({ id: w.m.id, author: R.whoIs(ix, w.uid, w.m.author).name, at: w.m.timestamp, channel: w.m.channel, text: textOf(w.m), files: filesOf(w.m) });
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
    const x = { id: w.m.id, time: timeOf(p, w.m.timestamp), text: textOf(w.m), files: filesOf(w.m) };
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
    await D.apply(p, who, { op: 'activity', doing: 'Sorting #updates into draft notes' }).catch(() => {});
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
  for (const id of out.asWritten) { const m = byId.get(id); if (m && !m.w.edit) out.items.push({ team: 'unsorted', section: 'did', text: asWrittenText(m), from: [id], raw: true }); }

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
    await log({ id, uid: w.uid, author: m.author, at: m.at, edited: w.m.edited_timestamp || null, text: m.text, files: m.files, channel: m.channel, thread: w.m.channel !== c.updates ? w.m.channel : null, status, teams: [...new Set([...(w.done || []), ...((w.log && w.log.teams) || []), ...(teamsOf.get(id) || [])])], docs, run: started });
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
      await discord.unreact(p, c.updates, q.about, TALK).catch(() => {});
      await discord.react(p, c.updates, q.about, CHECK).catch(() => {});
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
    if (!m || m.w.uid !== q.uid || m.channel !== c.updates || m.w.answer || m.w.edit || questions.has(q.uid) || answered.has(q.uid)) continue;
    const r = R.roster(ix)[q.uid];
    if (r && r.openQuestion) continue;
    questions.set(q.uid, { about: q.about, text: oneLine(q.text, 300), name: oneLine(q.thread_name, 60) });
  }
  // A first-timer is welcomed on their first update that was filed (or asked about), not on a "thanks".
  for (const pe of people.filter((x) => x.new_person)) {
    const r = R.roster(ix)[pe.uid];
    if (r && (r.prompted || r.openQuestion)) continue;
    const first = chunk.find((w) => w.uid === pe.uid && w.m.channel === c.updates && !w.answer && filedIn.has(w.m.id));
    const q = questions.get(pe.uid);
    if (!first && !q) continue;
    const at = q ? q.about : first.m.id;
    const u = byId.get(at).w.m.author;
    questions.set(pe.uid, q ? { ...q, text: `${welcome(p)}. Also: ${q.text}`, welcome: true } : { about: at, text: welcome(p), name: `Welcome, ${oneLine(pe.author, 40)}`, welcome: true });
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
    const first = chunk.find((w) => w.uid === pe.uid && w.m.channel === c.updates && !w.answer && !w.edit);
    if (!q && !first) continue;   // only thread replies this time: wait for their next update
    const notice = matchNotice(linked.name);
    questions.set(pe.uid, q ? { ...q, post: `${notice} Also: ${q.text}`, match: r.key } : { about: first.m.id, text: null, post: notice, name: `Matched to ${oneLine(linked.name, 40)} in the portal`, match: r.key, notice: true });
  }
  for (const [uid, q] of questions) {
    let thread = null, post = null, err = null;
    const at = new Date().toISOString();
    try { const th = await discord.threadFromMessage(p, q.about, q.name || 'A question about this update'); thread = th && th.id; }
    catch (e) { err = e; }
    // Any thread made is watched for 3 days, even if the question then went out another way.
    const said = q.post || q.text;
    if (thread) {
      const r = R.roster(ix)[uid] || {};
      R.setPerson(ix, uid, { watch: [...(r.watch || []).filter((x) => x.thread !== thread), { thread, about: q.about, at, after: q.about, ...(q.match ? { match: q.match } : {}) }] });
      try { const sent = await discord.postNow(p, thread, `<@${uid}> ${said}`, { users: [uid] }); post = sent && sent.id; }
      catch (e) { err = e; thread = null; }
    }
    if (!post) {
      if (!err || (err.status !== 403 && err.status !== 400)) { note(`The bot couldn't ask its question about an update: ${err ? err.message : 'no answer from Discord'}`); continue; }
      try { const sent = await discord.postNow(p, c.updates, `<@${uid}> ${said}`, { users: [uid], replyTo: q.about }); post = sent && sent.id; }
      catch (e2) { note(`The bot couldn't ask its question about an update: ${e2.message}`); continue; }
      note(NO_THREADS);
    }
    if (q.match) R.setPerson(ix, uid, { tellMatch: false });
    if (q.notice) continue;
    R.setPerson(ix, uid, { openQuestion: { text: q.text, thread, about: q.about, post, at, welcome: !!q.welcome } });
    await log({ id: q.about, question: { text: q.text, thread, at } });
    await discord.react(p, c.updates, q.about, TALK).catch(() => {});
    asked.add(q.about);
    summary.questions++;
    M.record(p, { ...MX, key: keyOf(ix, uid), op: M.DISCORD.questionAsked, teams: teamsOf.get(q.about) || [] });
  }

  // One line per new draft, in its team's channel only (the one to sort goes to the shared channel).
  for (const { team, d } of created) {
    discord.notify(p, { teams: team === 'unsorted' ? [] : [team], all: false, text: `Draft from #updates ready to check: **${d.title}**\n<${p.site}#/doc/${d.id}>` });
  }
  // ✅ on each #updates message that was filed and has no question waiting.
  for (const id of filedIn.keys()) {
    const m = byId.get(id);
    if (m.channel !== c.updates || asked.has(id) || m.w.edit) continue;
    try { await discord.react(p, c.updates, id, CHECK); }
    catch (e) { console.error('discord react', id, e.message); if (e.status === 401) break; }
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
    let u; try { u = new URL(a.url); } catch { continue; }
    if (u.protocol !== 'https:' && process.env.DISCORD_CDN_TEST_HTTP !== '1') continue;
    if (!discord.cdnHosts().includes(u.host)) { console.error('discord photo from an unknown host', u.host); continue; }
    if (Number(a.size) > files.MAX_BYTES) continue;
    const r = await fetch(u, { signal: AbortSignal.timeout(30000), redirect: 'error' });
    if (!r.ok) throw new Error(`the photo answered ${r.status}`);
    const parts = []; let size = 0;
    for await (const chunk of r.body) { size += chunk.length; if (size > files.MAX_BYTES) break; parts.push(chunk); }
    if (size > files.MAX_BYTES) continue;
    const buf = Buffer.concat(parts.map((x) => Buffer.from(x)));
    const type = files.typeOf(a.filename);
    if (!buf.length || !files.looksLike(type, buf)) continue;
    const id = D.newFileId(), path = D.filePath(p, docId, id);
    await files.put(path, (async function* () { yield buf; })(), type);
    try {
      await D.attachFile(p, who, docId, { id, name: plain(a.filename).slice(0, 140) || 'photo.jpg', type, size: buf.length, caption: `From ${plain(m.author)} in #updates, ${timeOf(p, m.at)}`, w: Number(a.width) || null, h: Number(a.height) || null });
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
      R.setPerson(ix, uid, { openQuestion: { text, thread: t.wt.thread, about: t.wt.about, post: sent && sent.id, at, welcome: true }, watch: (cur.watch || []).map((x) => (x.thread === t.wt.thread ? { ...x, match: null, at } : x)) });
      await discord.react(p, c.updates, t.wt.about, TALK).catch(() => {});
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
