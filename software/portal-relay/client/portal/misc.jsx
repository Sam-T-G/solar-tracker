// The inbox (mentions, requests for your teams, replies, decisions) and the profile page.
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { WeekLine } from './activity.jsx';
import { useApp, href, useArrived } from './state.jsx';
import { Avatar, Empty, TeamPicker, TeamGlyph, Lockup, ICON, team, useAct, ActNote, BusyLabel } from './ui.jsx';
import { mintAgentToken } from './net.js';
import { setupOf, botOn, connectOn, summaryLine, teamChannelsSays, errorNow, syncSays, rosterRows, myDiscord, HOW, ACCESS, bridgeLines } from './discord.js';
import { ago, plural, dayLabel, mdInline, themeChoice, switchTheme } from './util.js';
import { applySkyTint } from './motion.js';

// What each kind of inbox item says after the sender's name.
const KIND = { mention: 'mentioned you', request: 'asked', claimed: 'took your request', resolved: 'resolved your request', reply: 'replied', comment: 'commented', decided: 'decided', published: 'published to the repo' };
// The relay writes "<where>: <what>" ("In Everyone: ...", "On Panel size: ...", "Software asks CAD: ...").
// The where joins the verb as one plain line ("Kai mentioned you in Everyone", "Ana from Software asked
// CAD"). Kinds whose verb already says it ("Resolved: ...") drop it.
const SAYS_WHERE = new Set(['mention', 'request', 'reply', 'comment']);
function split(i) {
  const t = String(i.text || ''), at = t.indexOf(': ');
  if (at < 1 || at > 60) return [KIND[i.kind] || i.kind, t];
  const where = t.slice(0, at).replace(/^Replied in /, 'In '), what = t.slice(at + 2);
  if (!SAYS_WHERE.has(i.kind)) return [KIND[i.kind] || i.kind, what];
  if (i.kind === 'request') {
    const asks = where.match(/^(.+) asks (.+)$/), bare = where.match(/^New request for (.+)$/);
    if (asks) return [`from ${asks[1]} asked ${asks[2]}`, what];
    if (bare) return [`asked ${bare[1]}`, what];
    return ['sent a request', what];
  }
  return [`${KIND[i.kind] || i.kind} ${where.replace(/^(In|On) /, (m) => m.toLowerCase())}`, what];
}

function InboxRow({ i, fresh, names, me, entered }) {
  const [says, what] = split(i);
  const html = useMemo(() => mdInline(what, names, me), [what, me]);
  return (
    <li class={entered ? 'entered' : undefined}><a class={'inbox-row' + (fresh ? ' unread' : '')} href={href(i.route || '')}>
      <span class="inbox-face"><Avatar name={i.from} size={32} /></span>
      <span class="inbox-main">
        <span class="inbox-line"><span class="inbox-who"><b>{i.from}</b> {says}{fresh && <span class="sr-only">, new</span>}</span><span class="inbox-when">{fresh && <span class="dot" aria-hidden="true" />}<time dateTime={i.at} title={new Date(i.at).toLocaleString()}>{ago(i.at)}</time></span></span>
        <span class="inbox-text" dangerouslySetInnerHTML={{ __html: html }} />
      </span>
    </a></li>
  );
}

// Things that aren't inbox items but are still waiting: chats with messages you haven't read (one row
// for all of them), and requests for your teams that nobody has taken. A chat or request that a new
// inbox item already points to is left out, so the same thing doesn't show twice.
function AlsoNew({ app, fresh }) {
  const { ix, me } = app, seen = ix.seen[me.key] || {};
  const routes = fresh.map((i) => i.route || '');
  const rows = [];
  const chans = [];
  for (const ch of ['all', ...app.project.teams.map((t) => t.id)]) {
    const c = ix.channels[ch];
    if (!c || !c.last || c.lastBy === app.myName || (seen.ch && seen.ch[ch] && c.last <= seen.ch[ch])) continue;
    if (routes.some((r) => r === 'chat/' + ch || r.startsWith('chat/' + ch + '/'))) continue;
    chans.push({ ch, c, name: ch === 'all' ? 'Everyone' : team(app, ch).name });
  }
  if (chans.length) {
    chans.sort((x, y) => y.c.last.localeCompare(x.c.last));
    const top = chans[0];
    rows.push(<li key="ch"><a class="also-row" href={href('chat/' + top.ch)}>{chans.length === 1 && top.ch !== 'all' ? <TeamGlyph id={top.ch} size={20} /> : ICON.chat}
      <span><b>New messages in {andList(chans.map((x) => x.name))}</b><small>{top.c.lastBy}, {ago(top.c.last)}</small></span></a></li>);
  }
  const open = Object.values(ix.requests).filter((q) => q.status === 'open' && app.myTeams.includes(q.to) && !routes.includes('request/' + q.id)).sort((x, y) => (y.created || '').localeCompare(x.created || ''));
  if (open.length) rows.push(<li key="req"><a class="also-row" href={href(open.length === 1 ? 'request/' + open[0].id : 'requests')}>{ICON.request}
    <span><b>{open.length === 1 ? '1 request for your team that nobody has taken' : `${open.length} requests for your teams that nobody has taken`}</b><small>{open.slice(0, 2).map((q) => q.title).join(', ')}{open.length > 2 ? ', and more' : ''}</small></span></a></li>);
  if (!rows.length) return null;
  return <section class="also" aria-labelledby="also-h"><h2 id="also-h" class="inbox-group">Also waiting for you</h2><ul class="also-list">{rows}</ul></section>;
}

export function InboxPage() {
  const app = useApp();
  const items = app.ix.inbox[app.me.key] || [];
  const lastRead = useRef(((app.ix.seen[app.me.key] || {}).inbox) || '').current;
  // Opening the inbox marks it read, but only while the tab is in front: items that arrive in a
  // background tab stay new until the person looks.
  const [visible, setVisible] = useState(document.visibilityState === 'visible');
  useEffect(() => { const f = () => setVisible(document.visibilityState === 'visible'); document.addEventListener('visibilitychange', f); return () => document.removeEventListener('visibilitychange', f); }, []);
  useEffect(() => { if (!visible) return undefined; const t = setTimeout(() => app.api.op({ op: 'seen', inbox: true }).catch(() => {}), 1200); return () => clearTimeout(t); }, [items.length ? items[0].at : '', visible]);
  const names = useMemo(() => [...Object.values(app.ix.people).map((p) => p.name), ...app.project.teams.map((t) => t.name), 'everyone'], [app.ix.people]);
  const fresh = items.filter((i) => i.at > lastRead);
  // Older items by day: Today, Yesterday, then the date.
  const days = [];
  for (const i of items.filter((x) => !(x.at > lastRead))) { const d = dayLabel(i.at); if (!days.length || days[days.length - 1][0] !== d) days.push([d, []]); days[days.length - 1][1].push(i); }
  // An item that lands while the inbox is open rises in; what was there when it opened doesn't move.
  const arrived = useArrived(items.map((i) => i.id));
  const row = (i, f) => <InboxRow key={i.id} i={i} fresh={f} names={names} me={app.myName} entered={arrived.has(i.id)} />;
  return (
    <main class="page narrow inbox-page" id="main" tabindex="-1">
      <header class="page-head stage-1"><h1>Inbox</h1></header>
      <div class="stage-2">
        {fresh.length > 0 && <section class="inbox-section" aria-labelledby="new-h"><h2 id="new-h" class="inbox-group">New <span class="count" aria-hidden="true">{fresh.length}</span><span class="sr-only">, {plural(fresh.length, 'item')}</span></h2><ol class="inbox-list">{fresh.map((i) => row(i, true))}</ol></section>}
        <AlsoNew app={app} fresh={fresh} />
        {days.map(([d, list]) => <section class="inbox-section" key={d} aria-label={d}><h2 class="inbox-group">{d}</h2><ol class="inbox-list">{list.map((i) => row(i, false))}</ol></section>)}
        {items.length >= 50 && <p class="hint inbox-foot">The inbox keeps your newest 60 items.</p>}
        {!items.length && <Empty title="Nothing in your inbox yet.">@mentions of you, requests for your teams, and replies to what you started show up here.</Empty>}
      </div>
    </main>
  );
}

const andList = (n) => (n.length < 3 ? n.join(' and ') : n.slice(0, -1).join(', ') + ', and ' + n[n.length - 1]);
const LOOKS = [['system', 'Same as this device'], ['light', 'Light'], ['dark', 'Dark']];

export function MePage() {
  const app = useApp();
  const p = app.ix.people[app.me.key] || {};
  const savedName = p.name || app.me.name, savedTeams = p.teams || [];
  const [name, setName] = useState(savedName), [teams, setTeams] = useState(savedTeams);
  const [theme, setTheme] = useState(themeChoice());
  const [label, setLabel] = useState('Claude Code on my laptop'), [token, setToken] = useState('');
  const [save, saveSt] = useAct(), [mint, mintSt] = useAct(), [copy, copySt] = useAct();
  const changed = name.trim() !== savedName || [...teams].sort().join() !== [...savedTeams].sort().join();
  const onSave = (e) => { e.preventDefault(); save(() => app.api.op({ op: 'profile', name: name.trim(), teams }), 'Saved'); };
  const cmd = token ? `claude mcp add --transport http ${app.project.id}-portal ${app.relay}/portal/mcp --header "Authorization: Bearer ${token}"` : '';
  const mine = app.project.teams.filter((t) => savedTeams.includes(t.id));
  return (
    <main class="page narrow me-page" id="main" tabindex="-1">
      <header class="me-head stage-1">
        <Avatar name={savedName} size={48} />
        <div><h1>{savedName}</h1>
          <p class="quiet">Signed in with Google as {app.me.name}. {mine.length ? `You're ${app.me.admin ? 'a project admin and ' : ''}on ${andList(mine.map((t) => t.name))}.` : `${app.me.admin ? "You're a project admin. " : ''}You haven't picked a team yet.`}</p></div>
        <button type="button" class="btn sm" onClick={app.signOut}>Sign out</button>
      </header>
      <WeekLine />
      <form class="me-sec form" onSubmit={onSave} aria-labelledby="you-h">
        <h2 id="you-h">Name and teams</h2>
        <label class="field"><span>Your name, as the team sees it</span><input value={name} onInput={(e) => setName(e.currentTarget.value)} maxLength={32} required autoComplete="name" /></label>
        <fieldset class="field"><legend>Your teams</legend><TeamPicker value={teams} onChange={setTeams} name="me-teams" people />
          {!savedTeams.length && <p class="hint">Requests sent to your teams come to your inbox.</p>}</fieldset>
        <div class="form-actions start"><button class="btn primary" type="submit" disabled={saveSt.s === 'busy' || !changed || !name.trim()} aria-busy={saveSt.s === 'busy'}><BusyLabel busy={saveSt.s === 'busy'} idle="Save" doing="Saving…" /></button><ActNote st={saveSt} /></div>
      </form>
      <section class="me-sec" aria-labelledby="look-h">
        <h2 id="look-h">Light or dark</h2>
        <div class="looks" role="radiogroup" aria-labelledby="look-h">
          {LOOKS.map(([k, l]) => (
            <label key={k} class={'look' + (theme === k ? ' on' : '')}>
              <input type="radio" name="theme" checked={theme === k} onChange={() => { setTheme(k); switchTheme(k); applySkyTint(); }} />
              <span class={'look-swatch ' + k} aria-hidden="true"><i /><i /><i /></span><span>{l}</span>
            </label>
          ))}
        </div>
      </section>
      <DiscordSec app={app} />
      <section class="me-sec" aria-label="Connect Claude">
        <details class="fold me-fold" open={!!token || undefined}>
          <summary>Connect Claude</summary>
          <div class="me-fold-body">
            <p class="hint">Claude Code can read the portal, write progress notes, answer requests, and publish decisions to the repo. Name where it runs, create a token, and run the command in a terminal.</p>
            {!token ? (
              <div class="inline-form"><input value={label} onInput={(e) => setLabel(e.currentTarget.value)} maxLength={60} aria-label="Where this agent runs" /><button type="button" class="btn" onClick={() => mint(async () => setToken(await mintAgentToken(app.relay, app.api.token, label)))} disabled={mintSt.s === 'busy' || !label.trim()} aria-busy={mintSt.s === 'busy'}><BusyLabel busy={mintSt.s === 'busy'} idle="Create a token" doing="Creating…" /></button><ActNote st={mintSt} /></div>
            ) : (
              <div class="token">
                <p><b>Copy this now. It isn't shown again.</b> Anyone who has it can act as you in this portal and in deck review, so keep it out of repos and chats.</p>
                <pre><code>{cmd}</code></pre>
                <p class="row-actions"><button type="button" class="btn" onClick={() => copy(() => navigator.clipboard.writeText(cmd), 'Copied')}>Copy the command</button><ActNote st={copySt} /></p>
              </div>
            )}
          </div>
        </details>
      </section>
    </main>
  );
}

// ---------- Discord: what the relay has set up for this project (discord.js reads GET /api/p/<project>),
// and how the last read of #updates went (index meta discord: { lastSync, lastSyncResult, lastError,
// lastErrorAt }). Admins see each piece; everyone else sees one line.
const PIECES = [['bot', 'Bot'], ['channels', 'Channels'], ['syncKey', 'Sync key'], ['ai', 'Claude API key']];
function DiscordSec({ app }) {
  const cfg = setupOf(app.project);
  if (cfg === null) return null;
  const line = summaryLine(cfg);
  const m = (app.ix.meta && app.ix.meta.discord) || {};
  const admin = typeof cfg === 'object' && app.me.admin;
  const missing = admin && PIECES.some(([k]) => !cfg[k]);
  const chat = bridgeLines(app.project, (iso) => new Date(iso).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }));
  const needsAdminLook = admin && (missing || errorNow(m));
  return (
    <section class="me-sec" aria-labelledby="discord-h">
      <h2 id="discord-h">Discord</h2>
      {botOn(cfg) && app.me.discordCode && <MyDiscord app={app} cfg={cfg} />}
      <details class="fold me-fold" open={needsAdminLook || undefined}>
        <summary>{admin ? 'Bot and chat bridge status' : 'How Discord connects to this portal'}</summary>
        <div class="me-fold-body">
          <p class="hint">{line}</p>
          {chat && <><p class="hint">{chat.what}</p><p class="hint">{chat.status}</p></>}
          {admin && <>
            <dl class="facts discord-facts">
              {PIECES.map(([k, label]) => <div key={k}><dt>{label}</dt><dd><Lockup state={cfg[k] ? 'done' : 'open'}>{cfg[k] ? 'Set up' : 'Not set up'}</Lockup></dd></div>)}
              <div><dt>Last read of #updates</dt><dd>{m.lastSync ? <><time dateTime={m.lastSync} title={new Date(m.lastSync).toLocaleString()}>{ago(m.lastSync)}</time>{syncSays(m.lastSyncResult) ? `: ${syncSays(m.lastSyncResult)}` : ''}</> : <span class="placeholder">Not yet</span>}</dd></div>
              {botOn(cfg) && <div><dt>Team channels</dt><dd>{teamChannelsSays(app.project, cfg)}</dd></div>}
              {errorNow(m) && <div><dt>Last error</dt><dd><Lockup state="fail">{m.lastError}{m.lastErrorAt && <> <time class="quiet" dateTime={m.lastErrorAt} title={new Date(m.lastErrorAt).toLocaleString()}>{ago(m.lastErrorAt)}</time></>}</Lockup></dd></div>}
            </dl>
            {missing && <p class="hint">To set up a missing piece, follow "Set up the Discord bot" in PORTAL.md in the relay's repo.</p>}
          </>}
        </div>
      </details>
      {admin && botOn(cfg) && <DiscordPeople app={app} />}
    </section>
  );
}

// Your link: who you're connected as, with Disconnect; or Connect Discord (Discord's sign-in, when the
// relay has the OAuth2 client secret) with /link and the daily code as the other way in.
function MyDiscord({ app, cfg }) {
  const mine = myDiscord(app.ix, app.me.key);
  const [run, st] = useAct(), busy = st.s === 'busy';
  if (mine) return (
    <>
      <div class="discord-me">
        <p>Discord: connected as {mine.discordName || 'your Discord account'}.</p>
        <button type="button" class="btn sm" disabled={busy} aria-busy={busy} onClick={() => run(() => app.api.op({ op: 'discord_unlink' }), 'Disconnected')}><BusyLabel busy={busy} idle="Disconnect" doing="Disconnecting…" /></button>
        <ActNote st={st} />
      </div>
      <p class="hint">Notes from your Discord updates use your portal name and teams.</p>
    </>
  );
  if (!connectOn(cfg)) return <p class="hint">Type <code>/link {app.me.discordCode}</code> in the club Discord server so your Discord updates use your portal name and teams. The code changes daily.</p>;
  // The relay answers with Discord's sign-in page; the browser goes there and Discord sends it back to
  // Profile (lib/discordoauth.mjs).
  const connect = () => run(async () => { const { url } = await app.api.post('/discord/connect'); location.assign(url); });
  return (
    <>
      <div class="discord-me">
        <button type="button" class="btn" disabled={busy} aria-busy={busy} onClick={connect}><BusyLabel busy={busy} idle="Connect Discord" doing="Opening Discord…" /></button>
        <ActNote st={st} />
      </div>
      <p class="hint">Link your Discord account so updates you post there use your portal name and teams. You can also type <code>/link {app.me.discordCode}</code> in Discord (changes daily).</p>
    </>
  );
}

// Admins: every Discord account the bot knows, the name and teams notes use for it, and the portal person
// it's linked to.
function DiscordPeople({ app }) {
  const rows = rosterRows(app.ix, app.project);
  const [act, st] = useAct();
  const people = Object.values(app.ix.people || {}).sort((a, b) => a.name.localeCompare(b.name));
  const needsConfirm = rows.some((r) => r.how === 'name');
  return (
    <details class="fold me-fold" open={needsConfirm || undefined}>
      <summary>People on Discord{rows.length ? ` (${rows.length})` : ''}</summary>
      <div class="me-fold-body">
        {!rows.length ? <p class="hint">Nobody has posted in #updates or used /join yet.</p> : (
          <ul class="discord-people">
            {rows.map((r) => (
              <li key={r.uid}>
                <span class="dp-name"><b>{r.name}</b>{r.discordName && r.discordName !== r.name && <span class="quiet"> (Discord: {r.discordName})</span>}{r.teams.length ? <span class="quiet">, {r.teams.join(' and ')}</span> : <span class="quiet">, no team yet</span>}{r.how && HOW[r.how] && <span class="quiet">, {HOW[r.how]}</span>}{r.access && <span class="quiet">, {ACCESS[r.access]}</span>}{r.asking && <span class="quiet">, waiting on an answer</span>}</span>
                <div class="dp-controls">
                  {r.how === 'name' && <span class="dp-match">
                    <button type="button" class="btn sm" aria-label={`Confirm that ${r.discordName || 'this Discord account'} is ${r.name}`} onClick={() => act(() => app.api.op({ op: 'discord_person', uid: r.uid, confirm: true }), 'Confirmed')}>Confirm</button>
                    <button type="button" class="btn sm" aria-label={`Undo the name match with ${r.name}`} onClick={() => act(() => app.api.op({ op: 'discord_person', uid: r.uid, key: null }), 'Undone')}>Undo</button>
                  </span>}
                  <label class="dp-link">Linked to <select value={r.key || ''} onChange={(e) => act(() => app.api.op({ op: 'discord_person', uid: r.uid, key: e.currentTarget.value || null }), 'Saved')}>
                    <option value="">Nobody</option>
                    {people.map((p) => <option key={p.key} value={p.key}>{p.name}</option>)}
                  </select></label>
                  <button type="button" class="btn sm" onClick={() => act(() => app.api.op({ op: 'discord_person', uid: r.uid, remove: true }), 'Removed')}>Remove</button>
                </div>
              </li>
            ))}
          </ul>
        )}
        <ActNote st={st} />
      </div>
    </details>
  );
}
