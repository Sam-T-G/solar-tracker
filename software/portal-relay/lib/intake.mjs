// The #updates intake (PORTAL.md "Discord"): Cloud Scheduler calls POST /api/p/<project>/discord/sync
// every 30 minutes. Each run reads the new messages in the project's #updates channel, has Claude sort
// them into one draft progress note per team per day (organize.mjs), writes the drafts through apply()
// as the Discord bot (an agent, never a person), reacts ✅ to each message it filed, and then moves the
// cursor (index meta `discordAfter`, the largest message id read). A failure before the drafts are
// written keeps the cursor, so the next run reads the same messages again. Merges into an open draft only
// add lines (portaldoc mergeLines {append}), so nothing a person wrote there is dropped.
import * as D from './portaldoc.mjs';
import * as P from './projects.mjs';
import * as discord from './discord.mjs';
import { organize, OrganizeError } from './organize.mjs';

const MAX_PER_RUN = 300;
const FOOTER = '## From Discord';
const running = new Set();

export const botWho = (p) => ({ email: D.botEmail(p), name: 'Discord', via: 'agent', label: '#updates' });
export const busy = (p) => running.has(p.id);

const monthDay = (ymd) => new Date(ymd + 'T12:00:00Z').toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
const dayBefore = (ymd) => new Date(Date.parse(ymd + 'T12:00:00Z') - 86400000).toISOString().slice(0, 10);
const timeOf = (p, iso) => new Date(iso).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: p.timeZone });
const plain = (s) => String(s || '').replace(/[[\]()<>\n\r]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
const teamKey = (d) => (d.teams && d.teams.length ? d.teams[0] : 'unsorted');
const NO_INTENT = 'Discord sent the messages with no text. Turn on Message Content in the Discord developer portal (Bot page), then the next sync reads them.';
// A message Discord sent with nothing in it: without the Message Content intent every one looks like this.
const hasBody = (m) => !!(m.content || (m.attachments || []).length || (m.embeds || []).length || (m.sticker_items || []).length || m.poll || (m.message_snapshots || []).length);

// The body without the footer, and the message ids the footer links. The footer is the last
// "## From Discord" heading, and only lines that link a message in this project's #updates count, so a
// look-alike section in the text can't mark messages as filed.
export function splitFooter(text, c) {
  const i = text.lastIndexOf('\n' + FOOTER + '\n'), at = i >= 0 ? i + 1 : (text.startsWith(FOOTER + '\n') ? 0 : -1);
  if (at < 0) return { body: text, footer: [], ids: new Set() };
  const where = c ? `${c.guild}/${c.updates}` : '\\d+/\\d+';
  const re = new RegExp(`^- \\[[^\\]]*\\]\\(https://discord\\.com/channels/${where}/(\\d{17,20})\\)`);
  const footer = [], ids = new Set();
  for (const l of text.slice(at + FOOTER.length + 1).split('\n')) { const m = re.exec(l); if (m) { footer.push(l); ids.add(m[1]); } }
  return { body: text.slice(0, at).replace(/\s+$/, ''), footer, ids };
}
// Claude's body, cut at any From Discord heading of its own (the relay writes the only real one).
function cleanBody(s) {
  const lines = String(s).split('\n'), i = lines.findIndex((l) => /^\s*#{1,6}\s*From Discord\b/i.test(l));
  return (i >= 0 ? lines.slice(0, i) : lines).join('\n').replace(/\s+$/, '');
}
// The lines of `body` that `old` doesn't have, under their headings; a heading left with nothing gets
// its empty "- " (or "- [ ] " under Next). For a new part when the draft was checked mid-run.
function onlyNew(body, old) {
  const had = new Set(old.split('\n').filter((l) => l.trim() && !/^#{1,6}\s/.test(l)));
  const out = [];
  const close = () => { const h = out.findLastIndex((l) => /^#{1,6}\s/.test(l)); if (h >= 0 && !out.slice(h + 1).some((l) => l.trim())) out.push('', /^##\s*Next\b/i.test(out[h]) ? '- [ ] ' : '- '); };
  for (const l of body.split('\n')) {
    if (/^#{1,6}\s/.test(l)) { close(); while (out.length && !out[out.length - 1].trim()) out.pop(); if (out.length) out.push(''); out.push(l, ''); continue; }
    if (l.trim() && had.has(l)) continue;
    if (!l.trim() && (!out.length || !out[out.length - 1].trim())) continue;
    out.push(l);
  }
  close();
  return out.join('\n').replace(/\s+$/, '');
}
// Lines added under a heading (after any blank lines), replacing its empty "- ".
function addUnder(body, heading, items) {
  const L = body.split('\n'); let i = L.indexOf(heading);
  if (i < 0) return `${body.replace(/\s+$/, '')}\n\n${heading}\n\n${items.join('\n')}`;
  i++; while (i < L.length && !L[i].trim()) i++;
  if (i < L.length && /^\s*-\s*$/.test(L[i])) L.splice(i, 1);
  L.splice(i, 0, ...items);
  return L.join('\n');
}
function footerLine(p, c, m) {
  const files = m.files.length ? `, attached ${m.files.map(plain).join(', ')}` : '';
  return `- [${plain(m.author)}, ${timeOf(p, m.at)}](${discord.jumpLink(c, c.updates, m.id)})${files}`;
}

async function readNew(p, c, after) {
  const out = []; let cursor = after, more = false;
  for (;;) {
    const page = await discord.rest(p, 'GET', `/channels/${c.updates}/messages?after=${cursor}&limit=100`);
    const list = (Array.isArray(page) ? page : []).sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
    out.push(...list);
    if (list.length < 100) break;
    cursor = list[list.length - 1].id;
    if (out.length >= MAX_PER_RUN) { more = true; break; }
  }
  if (out.length > MAX_PER_RUN) { more = true; out.length = MAX_PER_RUN; }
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

export async function sync(p) {
  if (running.has(p.id)) return { busy: true };
  running.add(p.id);
  try { return await run(p); } finally { running.delete(p.id); }
}

async function run(p) {
  const c = discord.config(p), who = botWho(p), started = new Date().toISOString();
  const summary = { read: 0, filed: 0, teams: [], skipped: 0 };
  const done = async (extra = {}) => {
    const result = { ...summary, ...extra };
    // A good run clears the last error, so the Profile page never shows an old one as current.
    const patch = { lastSync: started, lastSyncResult: result, lastError: extra.error || null, lastErrorAt: extra.error ? new Date().toISOString() : null };
    await discord.setStatus(p, patch);
    if (extra.error) console.error('discord sync', p.id, extra.error);
    return result;
  };
  const ix = await D.index(p);
  const after = String(ix.meta.get('discordAfter') || discord.snowflakeAt(Date.now() - 86400000));

  // Ask Discord whether Message Content is on before reading anything.
  let intent;
  try { intent = await discord.messageContentOn(p); } catch (e) { return done({ error: 'Reading #updates failed: ' + e.message }); }
  if (intent === false) return done({ error: NO_INTENT });

  let got;
  try { got = await readNew(p, c, after); } catch (e) { return done({ error: 'Reading #updates failed: ' + e.message }); }
  if (got.more) console.log(`discord sync ${p.id}: over ${MAX_PER_RUN} new messages; the next run reads the rest`);
  const all = got.list;
  summary.read = all.length;
  if (!all.length) return done();
  const lastId = all[all.length - 1].id;

  const people = all.filter((m) => (m.type === 0 || m.type === 19) && m.author && !m.author.bot);
  // Never move the cursor past a person's message that came back empty unless Discord said Message
  // Content is on: even one could be a lost update.
  if (intent !== true && people.some((m) => !hasBody(m))) { summary.skipped = all.length; return done({ error: NO_INTENT }); }

  // Drafts from today and yesterday, archived ones too, say which messages are already filed (a run that
  // wrote drafts but stopped before the cursor moved, even across midnight). Only today's open drafts
  // take new items.
  const today = P.today(p), open = {}, base = {};
  const drafts = draftsOn(ix, [today], { archived: true });
  const recent = draftsOn(ix, [today, dayBefore(today)], { archived: true });
  const filedBefore = new Set();
  for (const list of Object.values(recent)) {
    for (const d of list) {
      const text = (await D.readDoc(p, d.id)).body;
      splitFooter(text, c).ids.forEach((id) => filedBefore.add(id));
      const k = teamKey(d);
      if (d.date === today && isOpen(d) && !open[k]) { open[k] = d; base[k] = text; }
    }
  }
  const fresh = people.filter((m) => (m.content || (m.attachments || []).length) && !filedBefore.has(m.id));
  const msgs = fresh.map((m) => ({
    id: m.id, author: (m.author.global_name || m.author.username || 'someone').slice(0, 60), at: m.timestamp,
    text: String(m.content || '').slice(0, 4000), files: (m.attachments || []).map((a) => String(a.filename || 'file').slice(0, 120)),
  }));
  if (!msgs.length) {
    summary.skipped = all.length;
    await setCursor(p, lastId);
    return done();
  }

  let out, note = null;
  try {
    await D.apply(p, who, { op: 'activity', doing: 'Sorting #updates into draft notes' }).catch(() => {});
    out = await organize(p, { today, drafts: Object.fromEntries(Object.entries(base).map(([k, t]) => [k, splitFooter(t, c).body])), messages: msgs.map(({ id, author, at, text, files }) => ({ id, author, time: timeOf(p, at), text, files })) });
  } catch (e) {
    const first = discord.jumpLink(c, c.updates, msgs[0].id);
    if (!(e instanceof OrganizeError && e.refusal)) {
      summary.skipped = all.length;
      return done({ error: e instanceof OrganizeError ? e.message : 'Sorting the updates failed: ' + e.message });
    }
    // A refusal: the first time, keep the cursor and try again next run. The second time in a row for
    // the same messages, file them as written into the draft to sort, so one message Claude won't
    // touch can't hold up every later update.
    const prev = ix.meta.get('discordRefused'), times = prev && prev.after === after ? prev.count + 1 : 1;
    if (times < 2) {
      ix.doc.transact(() => ix.meta.set('discordRefused', { after, count: times }), { portal: true });
      summary.skipped = all.length;
      return done({ error: `${e.message} The next sync tries again, and if Claude declines again the messages go into the draft to sort as written. The first one is ${first}` });
    }
    const items = msgs.map((m) => `- ${plain(m.author)} (${timeOf(p, m.at)}): ${String(m.text).replace(/\s+/g, ' ').trim().slice(0, 500)}${m.files.length ? ` (attached ${m.files.map(plain).join(', ')})` : ''}`);
    const start = base.unsorted ? splitFooter(base.unsorted, c).body : D.TEMPLATES.progress.replace(/\s+$/, '');
    out = { teams: [{ team: 'unsorted', body: addUnder(start, '## What we did', items), used: msgs.map((m) => m.id) }] };
    note = `Claude declined to sort the same messages twice${e.category ? ` (category: ${e.category})` : ''}, so they went into the draft to sort as written. The first one is ${first}`;
  } finally { await D.apply(p, who, { op: 'activity', doing: '' }).catch(() => {}); }

  const byId = new Map(msgs.map((m) => [m.id, m]));
  const used = new Set(), created = [];
  const ok = new Set([...P.teamIds(p), 'unsorted']);
  // One entry per team: if Claude returned a team twice, the last one wins.
  const entries = new Map();
  for (const t of out.teams) if (ok.has(t.team)) entries.set(t.team, t);
  try {
    for (const [team, t] of entries) {
      const ids = [...new Set(t.used.filter((id) => byId.has(id)))];
      const body = cleanBody(t.body);
      if (!ids.length || !body.trim()) continue;
      let prev = open[team];
      const prevParts = prev ? splitFooter(base[team], c) : { body: '', footer: [], ids: new Set() };
      const newLines = ids.filter((id) => !prevParts.ids.has(id)).map((id) => footerLine(p, c, byId.get(id)));
      // Someone may have marked the draft checked or archived it while Claude worked: then the new items
      // start the next part instead of landing in a draft nobody will check again.
      if (prev && !isOpen((await D.index(p)).docs.get(prev.id))) prev = null;
      if (prev) {
        const text = `${body}\n\n${FOOTER}\n\n${[...prevParts.footer, ...newLines].join('\n')}\n`;
        await D.apply(p, who, { op: 'doc_write', id: prev.id, base: base[team], text }, { lines: 'append' });
      } else {
        const n = (drafts[team] || []).length;
        const fresh = open[team] ? onlyNew(body, prevParts.body) : body;
        const text = `${fresh}\n\n${FOOTER}\n\n${newLines.join('\n')}\n`;
        const title = (team === 'unsorted' ? `Updates from Discord to sort, ${monthDay(today)}` : `${p.teams.find((x) => x.id === team).name} updates from Discord, ${monthDay(today)}`) + (n ? `, part ${n + 1}` : '');
        const d = await D.apply(p, who, { op: 'doc_create', kind: 'progress', title, teams: team === 'unsorted' ? [] : [team], date: today, body: text }, { source: true });
        created.push({ team, d });
      }
      ids.forEach((id) => used.add(id));
      summary.teams.push(team);
    }
  } catch (e) {
    // Some drafts may be written: keep the cursor, and the footer links keep those messages from being
    // filed twice on the next run.
    summary.filed = used.size;
    return done({ error: 'Writing the drafts failed: ' + e.message });
  }
  summary.filed = used.size;
  summary.skipped = all.length - used.size;
  await setCursor(p, lastId);
  if (ix.meta.get('discordRefused')) ix.doc.transact(() => ix.meta.delete('discordRefused'), { portal: true });

  // One line per new draft, in its team's channel only (the one to sort has no team, so it goes to the
  // shared channel).
  for (const { team, d } of created) {
    discord.notify(p, { teams: team === 'unsorted' ? [] : [team], all: false, text: `Draft from #updates ready to check: **${d.title}**\n<${p.site}#/doc/${d.id}>` });
  }
  for (const id of used) {
    try { await discord.rest(p, 'PUT', `/channels/${c.updates}/messages/${id}/reactions/%E2%9C%85/@me`); }
    catch (e) { console.error('discord react', id, e.message); if (e.status === 401) break; }
  }
  // Send the draft lines before answering the scheduler: Cloud Run may take the CPU away once it has
  // its answer.
  await discord.drain(p, 20000);
  return done(note ? { error: note } : {});
}

async function setCursor(p, id) {
  const ix = await D.index(p);
  const cur = ix.meta.get('discordAfter');
  if (cur && BigInt(cur) >= BigInt(id)) return;
  ix.doc.transact(() => ix.meta.set('discordAfter', String(id)), { portal: true });
}
