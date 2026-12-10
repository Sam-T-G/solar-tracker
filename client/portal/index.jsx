// Project portal: boot, sign-in, first-visit setup, the shell (rail, phone bars, find), and routing.
// A project's page sets window.PORTAL = { relay, project } and loads this bundle from the relay.
import { render } from 'preact';
import { useEffect, useMemo, useRef, useState, useErrorBoundary } from 'preact/hooks';
// Styles: base (tokens, controls, shell), one file per area so each area's rules sit together, then
// motion last: its keyframes, entry classes, and the one reduced-motion block have to beat any
// same-specificity rule in an area file.
import BASE from './css/base.css';
import HOME from './css/home.css';
import TEAM from './css/team.css';
import DOCS from './css/docs.css';
import FILES from './css/files.css';
import ACTIVITY from './css/activity.css';
import SECTIONS from './css/sections.css';
import MOTION from './css/motion.css';
const CSS = [BASE, HOME, TEAM, DOCS, FILES, ACTIVITY, SECTIONS, MOTION].join('\n');
import { Api, Rooms, signIn, loadSession, clearSession } from './net.js';
import { Ctx, useRoute, href, go, setAware, editingNow, markNav, scrollTarget, useRose, useLate, settled, presenceEarly } from './state.jsx';
import { panelLayout } from './glyph.js';
import { Avatar, Mark, TeamGlyph, TeamPicker, Skel, ICON, team, useAct, ActNote, Faces, saying, Lockup, assignColors, BusyLabel } from './ui.jsx';
import { sunAt, sunDay, compass } from './sky.js';
import { Home } from './home.jsx';
import { clearFiles } from './files.jsx';
import { ChatPage } from './chat.jsx';
import { TeamPage } from './team.jsx';
import { DocsPage, DocPage, DecisionsPage } from './docs.jsx';
import { RequestsPage, RequestPage } from './requests.jsx';
import { InboxPage, MePage } from './misc.jsx';
import { Find } from './find.jsx';
import { ActivityPage } from './activity.jsx';
import { monthIn, todayIn, applyTheme } from './util.js';

const cfg = window.PORTAL || {};
// The relay can be pointed elsewhere only on a local copy, so a link can never send a session to another server.
const local = /^(localhost|127\.0\.0\.1)$/.test(location.hostname);
const RELAY = ((local && new URLSearchParams(location.search).get('relay')) || cfg.relay || 'https://deck-relay-954308885597.us-west1.run.app').replace(/\/$/, '');
const PROJECT = cfg.project || 'solar';
const TITLE = cfg.title || 'Project portal';

applyTheme();
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => applyTheme());

// What a signed-out visitor sees about a project before the server will say anything. The page can set
// window.PORTAL.about; the Solar Tracker's is built in. Team colors match lib/projects.mjs.
const ABOUT = {
  solar: {
    lede: "The club's three teams building the Arduino solar tracker post their progress here, send each other requests, record decisions and test results, and chat.",
    place: { name: 'Riverside', lat: 33.97, lon: -117.38 }, timeZone: 'America/Los_Angeles',
    teams: [
      { id: 'software', name: 'Software', color: '#0E7C8A', owns: 'Arduino code and other software' },
      { id: 'circuitry', name: 'Circuitry', color: '#B4561C', owns: 'Wiring, schematics, and power' },
      { id: 'cad', name: 'CAD', color: '#9A3A86', owns: 'CAD models and printed parts' },
    ],
  },
};
const about = cfg.about || ABOUT[PROJECT] || null;

function Gate({ children, wide, side }) {
  return (
    <main class={'gate' + (wide ? ' wide' : '') + (side ? ' has-side' : '')} id="main" tabindex="-1">
      <div class="gate-brand"><Mark size={28} /><span>{TITLE}</span></div>
      <div class="gate-grid"><div class="gate-col">{children}</div>{side && <aside class="gate-side">{side}</aside>}</div>
    </main>
  );
}

// Where the sun is over the project's site right now, in one line.
function sunLine(place, tz) {
  if (!place) return '';
  const now = Date.now(), { el, az } = sunAt(now, place.lat, place.lon);
  const hm = (ms) => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', timeZone: tz });
  if (el > 0) return `Right now the sun is ${Math.round(el)}° above the horizon in ${place.name}, toward the ${DIR[compass(az)]}.`;
  let { rise } = sunDay(now, place.lat, place.lon);
  if (rise && rise < now) rise = sunDay(now + 86400000, place.lat, place.lon).rise;
  return rise ? `The sun is down in ${place.name}. It comes up at ${hm(rise)}.` : `The sun is down in ${place.name}.`;
}
const DIR = { N: 'north', NE: 'northeast', E: 'east', SE: 'southeast', S: 'south', SW: 'southwest', W: 'west', NW: 'northwest' };

// The teams in the tracker's light-sensor layout (glyph.js panelLayout), with the sun where the cells meet.
function TeamPanel({ teams, place, tz }) {
  const app = { project: { teams } }, at = panelLayout(teams.length);
  const [, tick] = useState(0);
  useEffect(() => { const t = setInterval(() => tick((x) => x + 1), 60000); return () => clearInterval(t); }, []);
  return (
    <Ctx.Provider value={app}>
      <div class="gate-panel">
        <ul class="gate-cells" aria-label={`The ${teams.length} teams`}>
          {teams.map((t, i) => <li key={t.id} class={'gate-cell' + (at.cells[i].cut ? ' ' + at.cells[i].cut : '') + (at.cells[i].wide ? ' wide' : '')}><TeamGlyph id={t.id} size={28} /><b>{t.name}</b><span>{t.owns}</span></li>)}
        </ul>
        {at.sun && <span class="gate-sun" aria-hidden="true" />}
      </div>
      {place && <p class="gate-sky">{sunLine(place, tz)}</p>}
    </Ctx.Provider>
  );
}

function SignIn({ onSession, note }) {
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const start = async () => {
    setBusy(true); setErr('');
    try { onSession(await signIn(RELAY, TITLE)); } catch (e) { setErr(e.message); } finally { setBusy(false); }
  };
  return (
    <Gate side={about && <TeamPanel teams={about.teams} place={about.place} tz={about.timeZone} />}>
      <h1>{TITLE} team portal</h1>
      <p class="gate-lede">{(about && about.lede) || "The club's teams post their progress here, send each other requests, record decisions, and chat."}</p>
      <div class="gate-actions">
        <button class="btn primary lg" type="button" onClick={start} disabled={busy} aria-busy={busy}>{GOOGLE}<BusyLabel busy={busy} idle="Sign in with Google" doing="Waiting for Google…" /></button>
        <p class="gate-note">{busy ? 'Finish signing in with the Google window that opened.' : 'Use the Google account the project admin added to the member list.'}</p>
      </div>
      {err ? <p class="act-error" role="alert">{err}</p> : note ? <p class="gate-notice" role="status">{note}</p> : null}
    </Gate>
  );
}
const GOOGLE = <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true" class="g-logo"><path fill="#4285F4" d="M17.64 9.2c0-.64-.06-1.25-.16-1.84H9v3.48h4.84a4.14 4.14 0 0 1-1.8 2.72v2.26h2.92c1.7-1.57 2.68-3.88 2.68-6.62z"/><path fill="#34A853" d="M9 18c2.43 0 4.47-.8 5.96-2.18l-2.92-2.26c-.8.54-1.84.86-3.04.86-2.34 0-4.32-1.58-5.03-3.7H.96v2.33A9 9 0 0 0 9 18z"/><path fill="#FBBC05" d="M3.97 10.72A5.4 5.4 0 0 1 3.68 9c0-.6.1-1.18.29-1.72V4.95H.96A9 9 0 0 0 0 9c0 1.45.35 2.83.96 4.05l3.01-2.33z"/><path fill="#EA4335" d="M9 3.58c1.32 0 2.5.45 3.44 1.35l2.58-2.58A9 9 0 0 0 .96 4.95l3.01 2.33C4.68 5.16 6.66 3.58 9 3.58z"/></svg>;

function Setup({ app, onDone }) {
  const [name, setName] = useState(app.me.name);
  const [teams, setTeams] = useState([]);
  const [run, st] = useAct();
  const save = (e) => { e.preventDefault(); run(async () => { await app.api.op({ op: 'profile', name: name.trim(), teams }); onDone(); }); };
  const names = app.project.teams.filter((t) => teams.includes(t.id)).map((t) => t.name);
  const join = names.length ? 'Join ' + (names.length < 3 ? names.join(' and ') : names.slice(0, -1).join(', ') + ', and ' + names[names.length - 1]) : 'Start without a team';
  const first = (name.trim() || app.me.name).split(/\s+/)[0];
  const people = app.online;
  return (
    <Gate wide>
      <h1>Welcome, {first}</h1>
      <p class="gate-lede">Pick the teams you work on. Requests sent to them come to your inbox, and you can change your teams later on your profile.</p>
      <form onSubmit={save} class="gate-form">
        <label class="field"><span>Your name, as the team sees it</span><input value={name} onInput={(e) => setName(e.currentTarget.value)} maxLength={32} required autoComplete="name" /></label>
        <fieldset class="field"><legend>Your teams</legend><TeamPicker value={teams} onChange={setTeams} people /></fieldset>
        <div class="gate-actions gate-inline"><button class="btn primary lg" type="submit" disabled={st.s === 'busy' || !name.trim()} aria-busy={st.s === 'busy'}><BusyLabel busy={st.s === 'busy'} idle={join} doing="Saving…" /></button><ActNote st={st} /></div>
      </form>
      {people.length > 0 && <p class="gate-here"><Faces list={people} size={24} /><span>{saying(people, 'here now')}.</span></p>}
    </Gate>
  );
}

// The server refused this account for this project, or didn't answer at all.
function NotMember({ email, onSignOut }) {
  return (
    <Gate><h1>This account isn't on the member list</h1>
      <p class="gate-lede">{email ? <b>{email}</b> : 'This Google account'} signed in, but it isn't on the {TITLE} member list. Ask the project admin to add it, or sign in with the account they already added.</p>
      <div class="gate-actions"><button class="btn primary lg" type="button" onClick={onSignOut}>Use a different account</button></div></Gate>
  );
}
function Down({ detail, onRetry }) {
  const [busy, setBusy] = useState(false);
  const retry = async () => { setBusy(true); try { await onRetry(); } finally { setBusy(false); } };
  // Try again on its own every 15 seconds while the tab is in front, so a server that comes back up
  // lets people in without a click.
  useEffect(() => { const t = setInterval(() => { if (document.visibilityState === 'visible') retry(); }, 15000); return () => clearInterval(t); }, []);
  return (
    <Gate><h1>Can't reach the portal right now</h1>
      <p class="gate-lede">Your browser couldn't reach the portal's server. Everything your teams wrote is still saved there. Check your internet connection and try again. This page also tries again every 15 seconds.</p>
      <div class="gate-actions"><button class="btn primary lg" type="button" onClick={retry} disabled={busy} aria-busy={busy}><BusyLabel busy={busy} idle="Try again" doing="Trying…" /></button><p class="gate-note">What the browser said: {detail}</p></div></Gate>
  );
}

// Where someone is and what they are doing, in words, from the route and fields their browser
// reports. The name beside it comes from the relay.
function placeOf(app, p) {
  const [a, b] = (p.route || '').split('/');
  const title = (map, id, none) => (map[id] || {}).title || none;
  const [what, id] = (p.typing || p.editing || '').split(':');
  if (p.typing && what === 'req') return 'replying to ' + title(app.ix.requests, id, 'a request');
  if (p.typing && what === 'cmt') return 'commenting on ' + title(app.ix.docs, id, 'a doc');
  if (p.editing && what === 'status') return `updating ${team(app, id).name}'s status`;
  if (p.editing === 'summary') return 'editing the project summary';
  if (p.editing === 'demo') return 'changing the demo date';
  if (p.editing && what === 'doc') return 'editing ' + title(app.ix.docs, id, 'a doc');
  if (!a) return 'on Home';
  if (a === 'team') return 'in ' + team(app, b).name;
  if (a === 'chat') return 'in ' + (b && b !== 'all' ? team(app, b).name : 'Everyone');
  if (a === 'doc') return (p.route.endsWith('/edit') ? 'editing ' : 'in ') + title(app.ix.docs, b, 'a doc');
  if (a === 'request') return 'in ' + title(app.ix.requests, b, 'a request');
  return { inbox: 'in their inbox', requests: 'on Requests', decisions: 'on Notes', notes: 'on Notes', me: 'on their profile', activity: 'on Activity' }[a] || 'on Home';
}
// Where a Here now link goes: the page that person is on. Their inbox and profile are their own, so
// those have no link. A doc they are editing opens to read (following someone shouldn't start an
// editor), and a chat link leaves out the message they jumped to.
const followable = (route) => !/^(inbox|me)(\/|$)/.test(route || '');
const followRoute = (route) => { const p = (route || '').split('/'); return (p[0] === 'doc' || p[0] === 'chat' ? p.slice(0, 2) : p).join('/'); };

function Rail({ app, route, open, onClose, onFind }) {
  const { ix, me } = app;
  const mine = app.myTeams;
  const seen = ix.seen[me.key] || {};
  const myName = (ix.people[me.key] || {}).name || me.name;
  const unread = (ch) => { const c = ix.channels[ch]; return !!(c && c.last && c.lastBy !== myName && (!seen.ch || !seen.ch[ch] || c.last > seen.ch[ch])); };
  const inbox = (ix.inbox[me.key] || []).filter((i) => !seen.inbox || i.at > seen.inbox).length;
  const forMe = Object.values(ix.requests).filter((q) => q.status !== 'resolved' && mine.includes(q.to)).length;
  const here = route.join('/');
  const inboxUp = useRose(inbox), forMeUp = useRose(forMe);
  const is = (r) => (r === '' ? here === '' : here === r || here.startsWith(r + '/') || (r.startsWith('team/') && here.startsWith('chat/' + r.slice(5))));
  // Plain functions (not components), so the links keep their DOM between updates.
  const item = ({ to, icon, label, badge, up, fresh, sub, on = is(to) }) => (
    <li key={to}>
      <a href={href(to)} class={'nav-item' + (on ? ' on' : '') + (fresh ? ' fresh' : '')} aria-current={on ? 'page' : undefined} onClick={onClose}>
        {icon}<span class="nav-label">{label}</span>
        {sub && <span class="sr-only">, {sub}</span>}
        {fresh && <span class="sr-only">, new messages</span>}
        {badge ? <Badge key={'b' + badge} n={badge} up={up} /> : fresh ? <Dot /> : null}
      </a>
    </li>
  );
  // Your own teams first, then the rest after a small gap. Order and the gap say which are yours.
  const teams = app.project.teams, ours = teams.filter((t) => mine.includes(t.id)), rest = teams.filter((t) => !mine.includes(t.id));
  const teamItem = (t) => item({ to: 'team/' + t.id, icon: <TeamGlyph id={t.id} size={20} />, label: t.name, fresh: unread(t.id), sub: mine.includes(t.id) ? 'your team' : '' });
  const agents = Object.values(ix.activity || {});
  return (
    <nav class={'rail' + (open ? ' open' : '')} aria-label="Portal">
      <div class="rail-top">
        <div class="rail-brand"><a class="brand" href={href('')} onClick={onClose}><Mark size={24} /><span>{app.project.name}</span></a>
          <button type="button" class="icon-btn rail-close" onClick={onClose} aria-label="Close the menu">{ICON.x}</button></div>
        <button type="button" class="find-btn" onClick={() => { onClose(); onFind(); }} aria-keyshortcuts="/ Control+K Meta+K">{ICON.search}<span>Find</span><kbd>/</kbd></button>
      </div>
      <ul class="nav nav-main">
        {item({ to: '', icon: ICON.home, label: 'Home' })}
        {item({ to: 'inbox', icon: ICON.inbox, label: 'Inbox', badge: inbox, up: inboxUp })}
        {item({ to: 'chat/all', icon: ICON.chat, label: 'Chat', fresh: unread('all') })}
        {item({ to: 'requests', icon: ICON.request, label: 'Requests', badge: forMe, up: forMeUp })}
        {item({ to: 'notes', icon: ICON.notes, label: 'Notes', on: is('notes') || is('decisions') })}
      </ul>
      <h2 class="sr-only">Teams</h2>
      <ul class="nav nav-teams">
        {ours.map(teamItem)}
        {ours.length > 0 && rest.length > 0 && <li class="nav-gap" role="presentation" aria-hidden="true" />}
        {rest.map(teamItem)}
      </ul>
      <div class="rail-foot">
        {agents.length > 0 && <ul class="agents" aria-label="Agents at work">{agents.map((a) => <li key={a.name + a.label}><Avatar name={a.name} via="agent" size={20} /><span><b>{a.name}'s agent</b> {a.doing}</span></li>)}</ul>}
        {app.online.length > 0 && (
          <div class="here-now">
            <h2 class="nav-head">Here now</h2>
            <ul>{app.online.slice(0, 6).map((p) => <HereRow key={p.name} p={p} where={placeOf(app, p)} onClose={onClose} />)}</ul>
            {app.online.length > 6 && <p class="here-more">{app.online.length - 6} more</p>}
          </div>
        )}
        <p class="conn" role="status">{app.status === 'live' ? '' : <Lockup state="pending">{app.status === 'connecting' ? 'Connecting…' : 'Offline. Trying to reconnect…'}</Lockup>}</p>
        <a class={'foot-link' + (is('activity') ? ' on' : '')} href={href('activity')} onClick={onClose} aria-current={is('activity') ? 'page' : undefined}>Activity</a>
        <a class={'me-link' + (is('me') ? ' on' : '')} href={href('me')} onClick={onClose} aria-current={is('me') ? 'page' : undefined}><Avatar name={myName} size={24} /><span><b>{myName}</b><small>Profile</small></span></a>
      </div>
    </nav>
  );
}

// One person under Here now. A row for someone who arrives after the page has shown fades in; the
// rows there at first (including anyone there before the index synced), and rows that only change
// order, don't move.
function HereRow({ p, where, onClose }) {
  const late = useState(() => !p.early && settled())[0];
  const line = `${p.name} ${where}`;
  const inner = <><Avatar name={p.name} size={20} live /><span><b>{p.name}</b> {where}</span></>;
  return <li class={late ? 'fade-in' : undefined}>{followable(p.route) ? <a href={href(followRoute(p.route))} onClick={onClose} title={`${line}. Go to that page.`}>{inner}</a> : <span class="here-row" title={line}>{inner}</span>}</li>;
}
// A count on the rail or the phone bar. Callers key it on the count, so when it goes up (up) the new number
// pops once; going down or clearing just changes.
const Badge = ({ n, up }) => <b class={'badge' + (up ? ' popped' : '')} aria-label={`${n} waiting`}>{n}</b>;
// The new-messages dot pops in when it shows up after the page has shown.
function Dot() { const late = useLate(); return <span class={'dot' + (late ? ' pop-in' : '')} aria-hidden="true" />; }

// Phones: a bar with the five places people go most. Teams, Here now, and the profile are in the menu,
// which leaves these five out. Team pages and team channels light up Chat.
function BottomBar({ app, route, inert }) {
  const { ix, me } = app;
  const seen = ix.seen[me.key] || {};
  const inbox = (ix.inbox[me.key] || []).filter((i) => !seen.inbox || i.at > seen.inbox).length;
  const forMe = Object.values(ix.requests).filter((q) => q.status !== 'resolved' && app.myTeams.includes(q.to)).length;
  const here = route[0] || '';
  const myName = app.myName;
  const c = ix.channels.all, fresh = !!(c && c.last && c.lastBy !== myName && (!seen.ch || !seen.ch.all || c.last > seen.ch.all));
  const up = { Inbox: useRose(inbox), Requests: useRose(forMe) };
  const tab = (to, icon, label, badge, isNew, also = []) => {
    const at = to.split('/')[0];
    const on = to === '' ? here === '' : (here === at && (at !== 'chat' || !route[1] || route[1] === 'all')) || also.includes(here);
    return <a key={label} href={href(to)} class={(on ? 'on' : '') + (isNew ? ' fresh' : '')} aria-current={on ? 'page' : undefined}>{icon}<span class="tab-label" data-label={label}>{label}</span>{isNew && <span class="sr-only">, new messages</span>}{badge ? <Badge key={'b' + badge} n={badge} up={up[label]} /> : isNew ? <Dot /> : null}</a>;
  };
  return (
    <nav class="bottom-bar" aria-label="Main places" inert={inert || undefined}>
      {tab('', ICON.home, 'Home')}
      {tab('inbox', ICON.inbox, 'Inbox', inbox)}
      {tab('chat/all', ICON.chat, 'Chat', 0, fresh, ['chat', 'team'])}
      {tab('requests', ICON.request, 'Requests', forMe, false, ['request'])}
      {tab('notes', ICON.notes, 'Notes', 0, false, ['decisions', 'doc'])}
    </nav>
  );
}

// One page failing shows a message in its place; the rail and everything else keep working.
function Safe({ children }) {
  const [error, reset] = useErrorBoundary((e) => console.error(e));
  if (error) return (
    <main class="page" id="main" tabindex="-1"><h1>This page didn't load</h1>
      <p class="lede">{String(error.message || error)}. Everything is still saved, so reloading the page usually fixes it.</p>
      <p class="row-actions"><button type="button" class="btn primary" onClick={() => { reset(); location.reload(); }}>Reload</button><a class="btn" href={href('')}>Go to Home</a></p></main>
  );
  return children;
}

function Page({ route }) {
  const [a, b, c] = route;
  if (!a) return <Home />;
  if (a === 'inbox') return <InboxPage />;
  if (a === 'chat') return b && b !== 'all' ? <TeamPage id={b} tab="chat" focus={c} /> : <ChatPage focus={c} />;
  if (a === 'team' && b) return <TeamPage id={b} tab={c || 'chat'} />;
  if (a === 'requests') return <RequestsPage />;
  if (a === 'request' && b) return <RequestPage id={b} />;
  if (a === 'decisions') return <DecisionsPage />;
  if (a === 'notes') return <DocsPage />;
  if (a === 'docs') { location.replace(href('notes')); return null; }   // an easy mistake for Notes and docs
  if (a === 'doc' && b) return <DocPage id={b} mode={c} />;
  if (a === 'me') return <MePage />;
  if (a === 'activity') return <ActivityPage person={b} />;
  return <main class="page" id="main" tabindex="-1"><h1>There's no page here</h1><p class="lede">The link may be from an older version of the portal. <a href={href('')}>Go to Home</a></p></main>;
}

// Back or Forward: scroll to y once the page is tall enough, trying for a moment while it renders.
// A scroll, wheel, key, or touch from the person stops it. y null means the top.
let restoring = 0;
function restoreScroll(y) {
  cancelAnimationFrame(restoring);
  if (y == null || y <= 0) { window.scrollTo(0, 0); return; }
  const until = performance.now() + 1000;
  const stop = () => { cancelAnimationFrame(restoring); off(); };
  const off = () => ['wheel', 'touchstart', 'keydown'].forEach((e) => window.removeEventListener(e, stop));
  ['wheel', 'touchstart', 'keydown'].forEach((e) => window.addEventListener(e, stop, { passive: true, once: true }));
  const step = () => {
    window.scrollTo(0, y);
    if (Math.abs(window.scrollY - y) < 2 || performance.now() > until) { off(); return; }
    restoring = requestAnimationFrame(step);
  };
  step();
}

function Loading({ label }) {
  return (
    <div class="shell loading" aria-busy="true">
      <div class="rail"><div class="rail-top"><span class="brand"><Mark size={26} /><span>{TITLE}</span></span></div>
        <div class="nav">{[70, 55, 62, 58, 64].map((w, i) => <div class="nav-item" key={i}><Skel w="20px" h={20} /><Skel w={w + '%'} h={12} /></div>)}</div></div>
      <main class="page" id="main" tabindex="-1">
        <p class="loading-note" role="status">{label}</p>
        <Skel w="38%" h={40} /><div class="sp-16" /><Skel w="64%" h={14} /><div class="sp-8" /><Skel w="52%" h={14} />
        <div class="sp-48" /><div class="skel-panel">{panelLayout(about ? about.teams.length : 4).cells.map((c, i) => <div key={i} class={c.wide ? 'wide' : ''}><Skel h={150} /></div>)}</div>
      </main>
    </div>
  );
}

function Portal({ session, info, onSignOut }) {
  const route = useRoute();
  const api = useMemo(() => new Api(RELAY, PROJECT, session.token), [session.token]);
  const rooms = useMemo(() => new Rooms(RELAY, info.project.club, session.token, onSignOut), [session.token]);
  const [index, setIndex] = useState(null);
  const [mine, setMine] = useState(null);       // this person's own room: inbox and read markers
  const [version, setVersion] = useState(0);
  const [meSynced, setMeSynced] = useState(false);
  const [, setTick] = useState(0);
  const [status, setStatus] = useState('connecting');
  const [synced, setSynced] = useState(false);
  const [github, setGithub] = useState({ data: null, error: null });
  const [snack, setSnack] = useState(null);
  const [live, setLive] = useState([]);       // others in the index's presence: where they are, what they type or edit
  const [drawer, setDrawer] = useState(false);
  const [finding, setFinding] = useState(false);
  const [setupDone, setSetupDone] = useState(false);
  const menuBtn = useRef(null);
  const prevVisit = useRef(undefined);
  const snackT = useRef(0);
  const ready = useRef(false);
  const arrived = useRef(new Map());          // verified name -> the order they first showed up in, for person colors
  const shown = useRef(false);                // the shell has shown once (motion gating starts here)

  useEffect(() => {
    const r = rooms.open('p-index'); setIndex(r);
    const bump = () => setVersion((v) => v + 1);
    r.doc.on('update', bump);
    const m = rooms.open('p-me-' + info.me.key); setMine(m);
    m.doc.on('update', bump);
    const offMe = m.provider.on((w) => { if (w === 'synced') { setMeSynced(true); bump(); } });
    // The clock moves on while the page stays open: the sun, "2 min ago", and the chat month.
    const clock = setInterval(() => setTick((t) => t + 1), 60000);
    const off = r.provider.on((w) => { if (w === 'status') setStatus(r.provider.status); if (w === 'synced') { setSynced(true); bump(); } });
    setStatus(r.provider.status);
    const aw = r.provider.awareness;
    // Everyone else in the index's presence, named only from what the relay verified (never from the
    // state a browser sends). Agents stay in the list for pages that show them; Here now lists people.
    // early: there before the index synced (or resynced after a dropped connection), so Here now and
    // the faces show them without the arrival motion.
    let last = '';
    const early = presenceEarly(r.provider);
    const readOnline = () => {
      const isEarly = early(aw.getStates().keys());
      const out = [];
      aw.getStates().forEach((s, id) => {
        const who = r.provider.identity(id);
        if (id === r.doc.clientID || !who || (who.via === 'person' && who.name === info.me.name)) return;
        out.push({ id, name: who.name, via: who.via, label: who.label || '', route: (s && typeof s.route === 'string') ? s.route : '', typing: (s && typeof s.typing === 'string') ? s.typing : null, editing: (s && typeof s.editing === 'string') ? s.editing : null, early: isEarly(id) });
      });
      out.sort((a, b) => a.id - b.id);
      const key = JSON.stringify(out); if (key === last) return; last = key;
      setLive(out);
    };
    aw.on('change', readOnline); const offWho = r.provider.on((w) => { if (w === 'who' || w === 'synced') readOnline(); });
    return () => { r.doc.off('update', bump); m.doc.off('update', bump); off(); offMe(); offWho(); aw.off('change', readOnline); clearInterval(clock); rooms.closeAll(); };
  }, []);
  // A new page starts at the top; Back or Forward goes to where that page was scrolled (state.jsx
  // scrollTarget). Focus moves to the page so a screen reader starts there too.
  useEffect(() => { restoreScroll(scrollTarget()); const m = document.getElementById('main'); if (m && document.activeElement && document.activeElement.closest('.rail, .bottom-bar')) m.focus({ preventScroll: true }); setDrawer(false); }, [route[0], route[1]]);
  // Tell the room where this person is, so others see it under "Here now" and on the page. Only the
  // route field changes; typing and editing set elsewhere stay. A page restored from the back-forward
  // cache had its presence cleared when it was hidden, so it says where it is again.
  useEffect(() => { if (index) setAware(index.provider.awareness, { route: route.join('/') }); }, [index, route.join('/')]);
  useEffect(() => {
    if (!index) return undefined;
    const f = (e) => { if (e.persisted) setAware(index.provider.awareness, { route: location.hash.replace(/^#\/?/, ''), editing: editingNow() }); };
    window.addEventListener('pageshow', f); return () => window.removeEventListener('pageshow', f);
  }, [index]);
  // Find: "/" when not typing, or Cmd/Ctrl+K anywhere.
  useEffect(() => {
    const onKey = (e) => {
      const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName) || e.target.isContentEditable;
      if (ready.current && ((e.key === 'k' && (e.metaKey || e.ctrlKey)) || (e.key === '/' && !typing && !e.metaKey && !e.ctrlKey && !e.altKey))) { e.preventDefault(); setFinding(true); }
      if (e.key === 'Escape' && drawer) setDrawer(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [drawer]);

  // The phone menu: focus moves into it when it opens and back to the menu button when it closes.
  const drawerWas = useRef(false);
  useEffect(() => {
    let t = 0;
    if (drawer) { const b = document.querySelector('.rail .rail-close'); if (b) b.focus(); }
    // A link in the menu moves focus to the new page first (above), so this waits a moment and only
    // takes focus back when it is still in the closed menu.
    else if (drawerWas.current) t = setTimeout(() => { const a = document.activeElement; if (menuBtn.current && (!a || a === document.body || a.closest('.rail'))) menuBtn.current.focus(); }, 60);
    drawerWas.current = drawer;
    if (!drawer) return () => clearTimeout(t);
    // Growing the window past phone width closes the menu, so nothing stays inert.
    const mq = matchMedia('(min-width: 1024px)'), f = () => { if (mq.matches) setDrawer(false); };
    mq.addEventListener('change', f); return () => { clearTimeout(t); mq.removeEventListener('change', f); };
  }, [drawer]);
  useEffect(() => {
    let stop = false;
    const load = () => api.get('/github').then((data) => !stop && setGithub({ data, error: null })).catch((e) => !stop && setGithub((g) => ({ data: g.data, error: e.message })));
    load(); const t = setInterval(load, 120000);
    return () => { stop = true; clearInterval(t); };
  }, [api]);

  const ix = useMemo(() => {
    if (!index) return null;
    const d = index.doc, out = {};
    for (const k of ['meta', 'people', 'teams', 'docs', 'requests', 'channels', 'activity']) out[k] = d.getMap(k).toJSON();
    const me = mine ? mine.doc.getMap('me') : null;
    out.seen = { [info.me.key]: (me && me.get('seen')) || {} };
    out.inbox = { [info.me.key]: (me && me.get('items')) || [] };
    return out;
  }, [index, mine, version]);

  // The relay names people in presence by their sign-in name, and a profile name can differ from it.
  // Authors in the index carry both that name and the person's key, so this maps a name in presence to
  // the person (profile names first), for matching faces in member lists.
  const keyByName = useMemo(() => {
    const m = new Map();
    if (!ix) return m;
    for (const p of Object.values(ix.people)) if (p && p.name && !m.has(p.name)) m.set(p.name, p.key);
    const add = (a) => { if (a && a.key && a.name && a.via !== 'agent' && !m.has(a.name)) m.set(a.name, a.key); };
    for (const d of Object.values(ix.docs)) add(d.author);
    for (const q of Object.values(ix.requests)) { add(q.author); add(q.claim); (q.replies || []).forEach((r) => add(r.author)); }
    for (const t of Object.values(ix.teams)) add(t.by);
    return m;
  }, [ix]);

  // On a reload (or any first load) the page shows only once the rooms sync, so the scroll is put back again then.
  const up = !!(ix && synced && meSynced);
  useEffect(() => { if (up) restoreScroll(scrollTarget()); }, [up]);
  // "Since you were last here" uses the visit before this one; this visit is recorded after a few seconds.
  useEffect(() => {
    if (!synced || !meSynced || prevVisit.current !== undefined) return undefined;
    prevVisit.current = (ix.seen[info.me.key] || {}).at || null;
    const t = setTimeout(() => api.op({ op: 'seen' }).catch(() => {}), 6000);
    return () => clearTimeout(t);
  }, [synced, meSynced]);

  // For failures that have no button to show them next to (a reaction, a background save).
  const toast = (text, kind = 'error') => { clearTimeout(snackT.current); setSnack({ text, kind }); snackT.current = setTimeout(() => setSnack(null), kind === 'error' ? 9000 : 4000); };
  if (!ix || !synced || !meSynced) return <Loading label={status === 'offline' ? "Can't reach the portal's server yet. Retrying…" : `Loading ${info.project.name}…`} />;

  const tz = info.project.timeZone;
  const myName = (ix.people[info.me.key] || {}).name || info.me.name;
  // People only, one line each, for Here now.
  const online = []; for (const p of live) if (p.via === 'person' && !online.some((o) => o.name === p.name)) online.push(p);
  // Person colors for this screen: in the order people arrived, so nobody's color changes while they stay.
  for (const p of online) if (!arrived.current.has(p.name)) arrived.current.set(p.name, arrived.current.size);
  assignColors(online.map((p) => p.name).sort((x, y) => arrived.current.get(x) - arrived.current.get(y)));
  const here = (fields) => setAware(index.provider.awareness, fields);
  const app = { project: { ...info.project, month: monthIn(tz), today: todayIn(tz) }, me: info.me, myName, api, rooms, ix, index, github, toast, online, live, here, route, status, prevVisit: prevVisit.current, relay: RELAY, signOut: onSignOut,
    myTeams: (ix.people[info.me.key] || {}).teams || [], find: () => setFinding(true), keyOf: (name) => keyByName.get(name) || null };
  ready.current = !!(ix.people[info.me.key] || setupDone);
  if (!shown.current) { shown.current = true; markNav(); }
  if (!ready.current) return <Ctx.Provider value={app}><Setup app={app} onDone={() => setSetupDone(true)} /></Ctx.Provider>;
  return (
    <Ctx.Provider value={app}>
      <a class="skip" href="#main" onClick={(e) => { e.preventDefault(); const m = document.getElementById('main'); if (m) m.focus(); }}>Skip to the page</a>
      <div class="shell fade-in">
        <header class="topbar" inert={drawer || undefined}>
          <button class="icon-btn" type="button" ref={menuBtn} onClick={() => setDrawer(true)} aria-label="Open the menu" aria-expanded={drawer}>{ICON.menu}</button>
          <a class="brand" href={href('')}><Mark size={24} /><span>{info.project.name}</span></a>
          <span class="spacer" />
          {status !== 'live' && <span class="conn" role="status">{status === 'connecting' ? 'Connecting…' : 'Offline'}</span>}
          {/* Always in the page (hidden when nobody is here), so the first face to arrive pops in. */}
          <button type="button" class="top-here" hidden={!online.length} onClick={() => setDrawer(true)} aria-label={online.length ? `${saying(online, 'here now')}. Open the menu to see where.` : undefined}><Faces list={online} size={24} max={3} />{online.length > 3 && <span>+{online.length - 3}</span>}</button>
          <button class="icon-btn" type="button" onClick={() => setFinding(true)} aria-label="Find">{ICON.search}</button>
        </header>
        <Rail app={app} route={route} open={drawer} onClose={() => setDrawer(false)} onFind={() => setFinding(true)} />
        <div class={'scrim' + (drawer ? ' on' : '')} onClick={() => setDrawer(false)} aria-hidden="true" />
        <div class="main" inert={drawer || undefined}><Safe key={route[0] + '/' + (route[1] || '')}><Page route={route} /></Safe></div>
        <BottomBar app={app} route={route} inert={drawer} />
        <Find open={finding} onClose={() => setFinding(false)} />
        <div class="snack-slot" aria-live="polite">{snack && <div class={'snack ' + snack.kind} role={snack.kind === 'error' ? 'alert' : 'status'}>{snack.kind === 'error' ? <Lockup state="fail">{snack.text}</Lockup> : <span>{snack.text}</span>}<button type="button" class="btn text" onClick={() => setSnack(null)}>Dismiss</button></div>}</div>
      </div>
    </Ctx.Provider>
  );
}

function App() {
  const [session, setSession] = useState(loadSession());
  const [info, setInfo] = useState(null);
  const [problem, setProblem] = useState(null);   // a note for the sign-in page, or { notMember } or { down }
  // Ask the server who this is. A retry keeps the current screen up until the answer comes back.
  const check = (s) => new Api(RELAY, PROJECT, s.token).get('')
    .then((i) => { setProblem(null); setInfo(i); })
    .catch((e) => {
      if (e.status === 401) { clearSession(); clearFiles(); setSession(null); setProblem('Your sign-in expired. Sign in again to pick up where you left off.'); }
      else if (e.status === 403) setProblem({ notMember: e.message });
      else setProblem({ down: e.message });
    });
  useEffect(() => { if (session) check(session); }, [session]);
  const signOut = () => { clearSession(); clearFiles(); setSession(null); setInfo(null); setProblem(null); };
  if (!session) return <SignIn onSession={(s) => { setProblem(null); setSession(s); }} note={typeof problem === 'string' ? problem : ''} />;
  if (problem && problem.notMember) return <NotMember email={session.email} onSignOut={() => { signOut(); setProblem(`Signed out${session.email ? ' of ' + session.email : ''}. Sign in with the account the project admin added.`); }} />;
  if (problem && problem.down) return <Down detail={problem.down} onRetry={() => check(session)} />;
  if (!info) return <Loading label="Signing you in…" />;
  document.title = info.project.name;
  return <Portal session={session} info={info} onSignOut={signOut} />;
}

const style = document.createElement('style'); style.textContent = CSS; document.head.appendChild(style);
if (!document.querySelector('link[data-portal-font]')) {
  const l = document.createElement('link'); l.rel = 'stylesheet'; l.dataset.portalFont = '';
  l.href = 'https://fonts.googleapis.com/css2?family=Overpass:ital,wght@0,400..800;1,400..800&family=Overpass+Mono:wght@400..700&display=swap';
  document.head.appendChild(l);
}
const root = document.getElementById('portal') || document.body.appendChild(Object.assign(document.createElement('div'), { id: 'portal' }));
root.replaceChildren();
render(<App />, root);
export { team, go };
