// Club projects that have a portal (team notes, requests, decisions, chat). Each project signs people
// in against its own member list (a "club" in auth.mjs) and keeps its data in Yjs rooms under that
// club, named p-<...> so they never collide with deck rooms. PORTAL.md is the contract.
//
//   p-index                    the project's shared index: people, team status, docs, requests
//   p-doc-<id>                 one doc's body (Y.Text), typed live by browsers
//   p-cmt-<id>                 one doc's comments and attached files (written only by the relay)
//   p-chan-<channel>-<yyyymm>  one channel's messages for one month (all, or a team id)
//   p-me-<key>                 one person's inbox and read markers (only that person can open it)
import { createHmac } from 'node:crypto';

export const PROJECTS = {
  solar: {
    id: 'solar',
    club: 'solar',
    name: 'Solar Tracker',
    repo: 'Sam-T-G/solar-tracker',
    site: 'https://sam-t-g.github.io/solar-tracker/',
    board: 'https://github.com/users/Sam-T-G/projects/1',
    timeZone: 'America/Los_Angeles',
    // Where the tracker gets tested: Home shows the sun's height and bearing here, and sunrise and sunset.
    place: { name: 'Riverside', lat: 33.97, lon: -117.38 },
    // Team colors: each one stays clear of the sun amber, error red, and done green the portal uses
    // for states, and passes 4.5:1 on white.
    teams: [
      { id: 'firmware', name: 'Firmware', label: 'team: firmware', color: '#0E7C8A', owns: 'Arduino code' },
      { id: 'electrical', name: 'Electrical', label: 'team: electrical', color: '#B4561C', owns: 'Wiring, schematics, power' },
      { id: 'mechanical', name: 'Mechanical', label: 'team: mechanical', color: '#9A3A86', owns: 'CAD and printed parts' },
      { id: 'systems', name: 'Systems', label: 'team: systems', color: '#4B4FC4', owns: 'Requirements, integration, testing' },
    ],
    // Discord (PORTAL.md "Discord"), each from Secret Manager through deploy.sh, each optional:
    // the bot token, the channel ids as JSON ({guild, updates, all, teams: {<team>: id}}), and the key
    // Cloud Scheduler sends to /discord/sync. Without the bot, alerts go to the old webhook if it's set.
    discordBotEnv: 'DISCORD_BOT_SOLAR',
    discordChannelsEnv: 'DISCORD_CHANNELS_SOLAR',
    discordSyncKeyEnv: 'DISCORD_SYNC_KEY_SOLAR',
    discordEnv: 'DISCORD_WEBHOOK_SOLAR',
  },
};

export const KINDS = {
  progress: 'Progress note',
  meeting: 'Meeting notes',
  doc: 'Doc',
  decision: 'Decision',
  test: 'Test record',
};

export const ROOM = /^p-(index|(doc|cmt)-[a-z0-9]{6,24}|chan-[a-z0-9]{2,20}-\d{6}|me-[0-9a-f]{16})$/;
const PROJECT_CLUBS = new Set(Object.values(PROJECTS).map((p) => p.club));

// A person's key in portal documents: a keyed hash of their email, so the email is never in a shared
// document and cannot be confirmed by hashing guesses. The key comes from its own secret
// (PORTAL_KEY_SECRET, Secret Manager portal-key-secret) so rotating the session secret after a leak
// does not change anyone's key; without it (tests, local runs) the session secret is used.
export function keyOf(email) {
  const secret = process.env.PORTAL_KEY_SECRET || process.env.SESSION_SECRET;
  if (!secret) throw new Error('PORTAL_KEY_SECRET or SESSION_SECRET has to be set');
  return createHmac('sha256', secret).update('portal-person:' + String(email).toLowerCase().trim()).digest('hex').slice(0, 16);
}

export function project(id) { return Object.prototype.hasOwnProperty.call(PROJECTS, id) ? PROJECTS[id] : null; }
export function byClub(club) { return Object.values(PROJECTS).find((p) => p.club === club) || null; }
export function isPortalRoom(club, room) { return PROJECT_CLUBS.has(club) && ROOM.test(room); }
export function teamIds(p) { return p.teams.map((t) => t.id); }
export function channels(p) { return ['all', ...teamIds(p)]; }

// The month a message belongs to, in the project's time zone: "202612".
export function monthOf(p, date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: p.timeZone, year: 'numeric', month: '2-digit' }).formatToParts(date);
  const get = (t) => parts.find((x) => x.type === t).value;
  return get('year') + get('month');
}
export function today(p, date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: p.timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}
