// What the portal says about Discord, from GET /api/p/<project> (PORTAL.md "HTTP API"). No imports, so
// test-portal.mjs checks it against the relay's real answer.
//
// project.discordSetup is { webhook, bot, channels, teamChannels, syncKey, ai } (true or false each, and
// the team ids that have a channel; never ids or tokens), and project.discord is whether alerts are on.
// An older relay sends only project.discord, as one true or false for the webhook.
export const setupOf = (project) => (project && (project.discordSetup || project.discord)) ?? null;
export const botOn = (cfg) => !!(cfg && typeof cfg === 'object' && cfg.bot && cfg.channels);

// The one line everyone sees on the Profile page.
export function summaryLine(cfg) {
  if (typeof cfg !== 'object') return cfg ? 'New requests, decisions, @mentions, and published docs also post in the club Discord channel, without pinging anyone.' : 'Posting to Discord is off. A project admin turns it on by giving the relay a Discord webhook.';
  if (botOn(cfg)) return "The Discord bot posts each team's changes in that team's channel and in the shared channel, without pinging anyone. Team chat only goes to the team's channel."
    + (cfg.syncKey && cfg.ai ? ' Every 30 minutes the bot reads #updates and writes a draft progress note here for each team to check.' : '');
  if (cfg.webhook) return 'Portal changes post in the club Discord channel through a webhook, without pinging anyone.';
  return 'Discord is off. A project admin turns it on.';
}

const andList = (a) => (a.length < 2 ? a.join('') : `${a.slice(0, -1).join(', ')} and ${a[a.length - 1]}`);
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
