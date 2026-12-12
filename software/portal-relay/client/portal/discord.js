// What the portal says about Discord, from GET /api/p/<project> (PORTAL.md "HTTP API"). No imports, so
// test-portal.mjs checks it against the relay's real answer.
//
// project.discordSetup is { webhook, bot, channels, teamChannels, syncKey, ai, connect, bridge, bridgeKey }
// (true or false each, the team ids that have a channel, and the portal channels the chat bridge mirrors;
// never ids or tokens), and project.discord is whether alerts are on. `connect`: the Connect Discord
// button works. project.discordBridge is the chat bridge's {channels, live, since, listener}, or null.
// An older relay sends only project.discord, as one true or false for the webhook.
export const setupOf = (project) => (project && (project.discordSetup || project.discord)) ?? null;
export const botOn = (cfg) => !!(cfg && typeof cfg === 'object' && cfg.bot && cfg.channels);
export const connectOn = (cfg) => botOn(cfg) && !!cfg.connect;

// The one line everyone sees on the Profile page.
export function summaryLine(cfg) {
  if (typeof cfg !== 'object') return cfg ? 'New requests, decisions, @mentions, and published docs also post in the club Discord channel, without pinging anyone.' : 'Posting to Discord is off. A project admin turns it on by giving the relay a Discord webhook.';
  if (botOn(cfg)) return "The Discord bot posts each team's changes in that team's channel and in the shared channel, without pinging anyone. Team chat only goes to the team's channel."
    + (cfg.syncKey && cfg.ai ? ' Every 10 minutes the bot reads #updates and adds what people posted to a draft progress note for each team to check here. When an update is missing something, like which team or a unit, the bot asks in a thread on that message.' : '');
  if (cfg.webhook) return 'Portal changes post in the club Discord channel through a webhook, without pinging anyone.';
  return 'Discord is off. A project admin turns it on.';
}

const andList = (a) => (a.length < 2 ? a.join('') : `${a.slice(0, -1).join(', ')} and ${a[a.length - 1]}`);

// The chat bridge (project.discordBridge: {channels, live, since} or null; PORTAL.md "Chat bridge"):
// which portal channels mirror Discord, said to everyone because Discord members can read them, and
// whether the listener is up. `when` formats an ISO time for the reader.
export function bridgeLines(project, when = (iso) => new Date(iso).toLocaleString()) {
  const b = project && project.discordBridge;
  if (!b || !Array.isArray(b.channels) || !b.channels.length) return null;
  const names = b.channels.map((c) => (c === 'all' ? 'Everyone' : ((project.teams || []).find((t) => t.id === c) || { name: c }).name));
  return {
    what: `Messages in ${andList(names)} also post in the club Discord under your portal name, and messages sent in those Discord channels show up here. Anyone who can see those Discord channels can read them.`,
    status: b.live ? 'Chat bridge: live' : b.since ? `Chat bridge: listener offline since ${when(b.since)}; messages catch up every 10 minutes` : 'Chat bridge: listener not connected yet; messages catch up every 10 minutes',
  };
}
// Which teams have their own channel, and which post in the shared one (admins only).
export function teamChannelsSays(project, cfg) {
  const have = (cfg && cfg.teamChannels) || [], teams = project.teams || [];
  const yes = teams.filter((t) => have.includes(t.id)).map((t) => t.name), no = teams.filter((t) => !have.includes(t.id)).map((t) => t.name);
  if (!yes.length) return 'None yet. Every team posts in the shared channel.';
  if (!no.length) return `${andList(yes)}.`;
  return `${andList(yes)}. ${andList(no)} ${no.length === 1 ? 'posts' : 'post'} in the shared channel.`;
}

// The end of the new-request hint: the To team's channel with the bot (the shared channel when that team
// has none), the club channel with the old webhook.
export function requestLine(project, to) {
  const cfg = setupOf(project);
  if (botOn(cfg)) {
    if (!to) return ", and it posts in that team's Discord channel";
    const t = (project.teams || []).find((x) => x.id === to);
    return (cfg.teamChannels || []).includes(to) && t ? `, and it posts in the ${t.name} Discord channel` : ', and it posts in the shared Discord channel';
  }
  return project && project.discord ? ', and it goes in the club Discord channel' : '';
}

// Index meta discord's last error, if it is still news: an error from before the last good sync is not.
export function errorNow(m) {
  if (!m || !m.lastError) return false;
  return !m.lastSync || !m.lastErrorAt || m.lastErrorAt >= m.lastSync || !!(m.lastSyncResult && m.lastSyncResult.error);
}

const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
const num = (v) => (Array.isArray(v) ? v.length : Number(v) || 0);
// The last sync's result in words (index meta discord.lastSyncResult).
export function syncSays(r) {
  if (!r || typeof r !== 'object') return '';
  if (r.error && !num(r.filed)) return `stopped: ${r.error}`;
  const read = num(r.read), filed = num(r.filed), drafts = num(r.teams), why = r.reasons || {};
  const parts = [];
  if (read) parts.push(`${plural(read, 'new message')}, ${filed} filed into ${plural(drafts, 'draft')}`);
  if (num(why.offtopic)) parts.push(`${num(why.offtopic)} off topic`);
  if (num(why.already_in_draft)) parts.push(`${num(why.already_in_draft)} already in a draft`);
  if (num(r.held)) parts.push(`${num(r.held)} waiting until the sender is quiet for 5 minutes`);
  if (num(r.questions)) parts.push(`${plural(num(r.questions), 'question')} asked in Discord`);
  return parts.length ? parts.join(', ') : 'no new messages';
}

// How a link was made (roster linkedBy), as the admin roster says it. Links from before linkedBy existed
// say nothing.
export const HOW = { name: 'matched by name', button: 'linked by the person', code: 'linked by the person', admin: 'linked by an admin', access: 'linked by the person' };
// Someone who got portal access with /access (roster `access`), and whether they confirmed their Discord
// account on first sign-in.
export const ACCESS = { waiting: "got access with /access, hasn't confirmed yet", confirmed: 'got access with /access', declined: "got access with /access, said this Discord account isn't theirs" };
const accessOf = (a) => (!a ? null : a.confirmed ? 'confirmed' : a.declined ? 'declined' : 'waiting');
// The Discord roster (index meta discordPeople) as rows for the Profile page: who each Discord account
// is in the notes, whether it's linked to a portal person, and how.
export function rosterRows(ix, project) {
  const all = (ix && ix.meta && ix.meta.discordPeople) || {}, people = (ix && ix.people) || {};
  const teamName = (t) => ((project.teams || []).find((x) => x.id === t) || { name: t }).name;
  // An entry the intake made only to remember it tried a name match (matchTried) isn't anyone yet.
  const known = (r) => r && (r.name || r.key || r.prompted || (r.teams && r.teams.length) || r.openQuestion || r.discordName || r.access);
  return Object.entries(all).filter(([, r]) => known(r)).map(([uid, r]) => {
    const linked = r.key && people[r.key] ? people[r.key] : null;
    const teams = (linked && linked.teams && linked.teams.length ? linked.teams : r.teams) || [];
    return { uid, discordName: r.discordName || '', name: (linked && linked.name) || r.name || r.discordName || 'Not given yet', teams: teams.map(teamName), key: linked ? r.key : null, how: linked ? r.linkedBy || null : null, asking: !!r.openQuestion, access: accessOf(r.access) };
  }).sort((a, b) => a.name.localeCompare(b.name));
}
export const myDiscord = (ix, key) => rosterRows(ix, { teams: [] }).find((r) => r.key === key) || null;
