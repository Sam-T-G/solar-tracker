// A team's page: who is on it (faces in the header), what it is working on and blocked on, and its
// channel, notes, GitHub issues, and requests. The panels stay mounted, so a half-typed message
// survives a switch to Notes. On a wide screen the status sits in a column beside the tabs, so the
// channel gets the full height of the window; on narrower screens it stacks above the tabs.
import { useEffect, useRef, useState } from 'preact/hooks';
import { useApp, useEditingMark, useChanged, liveWith, href, pageOf } from './state.jsx';
import { Avatar, Empty, TeamGlyph, TeamLed, teamLedState, Lockup, Skel, Faces, saying, EditingNote, useAct, ActNote, ICON, arrivedClass, grow } from './ui.jsx';
import { Channel } from './chat.jsx';
import { DocList, startNewDoc } from './docs.jsx';
import { RequestGroup, NewRequestDialog, byUrgency } from './requests.jsx';
import { useFloat } from './float.js';
import { ago, plural } from './util.js';

// The status form, shared with Home's team cells: Working on and Blocked on, the same team_status op,
// and "Ana is editing this too" when someone else has it open. Enter saves (Shift+Enter starts a new
// line) and Esc cancels. inputRef: the caller's ref for the first box, when it moves focus itself.
export function StatusForm({ t, s, onDone, run, st, cls, inputRef, saveLabel = 'Save' }) {
  const app = useApp();
  const [now, setNow] = useState(s.now || ''), [blocked, setBlocked] = useState(s.blocked || '');
  const own = useRef(null), b2 = useRef(null), input = inputRef || own;
  useEffect(() => { if (input.current) { input.current.focus(); grow(input.current, 160); } grow(b2.current, 160); }, []);
  const editors = liveWith(app, 'editing', 'status:' + t.id);
  const save = (e) => { e.preventDefault(); run(async () => { await app.api.op({ op: 'team_status', team: t.id, now, blocked }); onDone(); }, 'Saved'); };
  const enter = (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); e.currentTarget.form.requestSubmit(); } };
  return (
    <form class={(cls ? cls + ' ' : '') + 'fade-in'} onSubmit={save} onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); onDone(); } }} aria-label={`The ${t.name} status`}>
      <EditingNote list={editors} also />
      <label class="field"><span>Working on</span><textarea ref={input} rows={2} value={now} onInput={(e) => { setNow(e.currentTarget.value); grow(e.currentTarget, 160); }} onKeyDown={enter} maxLength={280} placeholder="Wiring the light sensor dividers on the breadboard" /></label>
      <label class="field"><span>Blocked on</span><textarea ref={b2} rows={1} value={blocked} onInput={(e) => { setBlocked(e.currentTarget.value); grow(e.currentTarget, 160); }} onKeyDown={enter} maxLength={280} placeholder="Leave it empty when nothing is in the way" /></label>
      <div class="form-actions"><button type="button" class="btn text" onClick={onDone}>Cancel</button><button type="submit" class="btn primary" disabled={st.s === 'busy'}>{saveLabel}</button></div>
      {st.s === 'error' && <p class="act-error" role="alert">{st.msg}</p>}
    </form>
  );
}

// The team's status card (wide) and compact collapsible bench strip (phones <= 760px, so chat starts
// immediately above the fold). Blocked on shows as one compact red line when collapsed.

function Status({ t, folder }) {
  const app = useApp(), s = app.ix.teams[t.id] || {};
  const [editing, setEditing] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [run, st] = useAct();
  const btn = useRef(null), was = useRef(false);
  useEffect(() => { if (!editing && was.current && btn.current) btn.current.focus(); was.current = editing; }, [editing]);
  useEditingMark('status:' + t.id, editing);
  const editors = liveWith(app, 'editing', 'status:' + t.id);
  const changed = useChanged(s.at, !!s.by && s.by.key !== app.me.key);
  const shown = useRef({ at: s.at, fresh: false });
  if (editing) shown.current.fresh = false;
  else if (shown.current.at !== s.at) shown.current = { at: s.at, fresh: true };
  const fresh = shown.current.fresh ? 'fade-in' : undefined;
  const led = teamLedState(s);
  const ledLabel = led === 'bad' ? 'Blocked' : led === 'ok' ? 'Active this week' : 'No update in the last week';
  const repoLink = app.project.repo && <p class="team-folder"><a href={`https://github.com/${app.project.repo}/tree/main/${folder}`} target="_blank" rel="noopener noreferrer">{folder}/ on GitHub</a></p>;

  if (editing) {
    return (
      <div class="team-side-card is-open">
        <StatusForm t={t} s={s} cls="team-status editing" run={run} st={st} onDone={() => setEditing(false)} />
        {repoLink}
      </div>
    );
  }
  const edit = <button ref={btn} type="button" class={'btn text sm status-edit' + (s.at ? '' : ' is-empty')} onClick={() => { setExpanded(true); setEditing(true); }} aria-label={s.at ? `Update the ${t.name} status` : `Set the ${t.name} status`}>{s.at ? 'Update' : 'Set the status'}</button>;
  const empty = !s.now && !s.blocked;
  return (
    <div class={'team-side-card' + (expanded ? ' is-open' : '') + (s.blocked ? ' has-block' : '')}>
      {/* Phone compact strip: 1-line Working on with tap-to-expand, plus 1 red line if Blocked. Hidden on >760px. */}
      <div class="team-compact">
        <button type="button" class="team-compact-btn" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          <TeamLed state={led} pulse={changed} label={ledLabel} />
          <span class={'team-compact-now' + (s.now ? '' : ' placeholder')}>{s.now || 'No status yet.'}</span>
          <span class="team-compact-chev">{ICON.down}</span>
        </button>
        {s.blocked && !expanded && (
          <button type="button" class="team-compact-block" onClick={() => setExpanded(true)}>
            <Lockup state="blocked"><span class="team-compact-block-txt">{s.blocked}</span></Lockup>
          </button>
        )}
      </div>
      {/* Full status card (always shown >760px; unfolded on tap on phones). */}
      <div class="team-full">
        {empty ? (
          <section class={'team-status empty-status' + (changed && s.by ? arrivedClass(s.by) : '')} aria-label={`The ${t.name} status`}>
            <EditingNote list={editors} />
            <p><TeamLed state={led} pulse={changed} label={ledLabel} /><span class="placeholder">No status yet.</span>{edit}<ActNote st={st} /></p>
          </section>
        ) : (
          <section class={'team-status' + (changed && s.by ? arrivedClass(s.by) : '')} aria-label={`The ${t.name} status`}>
            <EditingNote list={editors} />
            <dl key={s.at} class={fresh}>
              <div><dt><TeamLed state={led} pulse={changed} label={ledLabel} />Working on</dt><dd title={s.now || undefined}><span class="clamp">{s.now || <span class="placeholder">Not set</span>}</span></dd></div>
              {s.blocked && <div class="blocked"><dt>Blocked on</dt><dd title={s.blocked}><Lockup state="blocked"><span class="clamp">{s.blocked}</span></Lockup></dd></div>}
            </dl>
            <p class="status-meta"><span>{s.at ? <>{s.by ? s.by.name : 'Someone'}, {ago(s.at)}</> : ''}</span>{edit}<ActNote st={st} /></p>
          </section>
        )}
        {repoLink}
      </div>
    </div>
  );
}

// Compact channel switcher for narrow screens (<= 1023px): lives in the team header so all four team
// tabs keep the full width of a 360px phone screen.
function ChannelSwitch({ current }) {
  const app = useApp();
  const [open, setOpen] = useState(false);
  const box = useRef(null), btn = useRef(null), pop = useRef(null);
  useFloat(btn, pop, open, { placement: 'bottom-end', gap: 6 });
  const seen = (app.ix.seen[app.me.key] || {}).ch || {};
  const myName = (app.ix.people[app.me.key] || {}).name || app.me.name;
  const unread = (ch) => { const c = app.ix.channels[ch]; return !!(c && c.last && c.lastBy !== myName && (!seen[ch] || c.last > seen[ch])); };
  useEffect(() => {
    if (!open) return undefined;
    const off = (e) => { if (box.current && !box.current.contains(e.target)) setOpen(false); };
    const esc = (e) => { if (e.key === 'Escape') { e.stopPropagation(); setOpen(false); if (btn.current) btn.current.focus(); } };
    document.addEventListener('pointerdown', off); document.addEventListener('focusin', off); document.addEventListener('keydown', esc, true);
    return () => { document.removeEventListener('pointerdown', off); document.removeEventListener('focusin', off); document.removeEventListener('keydown', esc, true); };
  }, [open]);
  return (
    <div class="chan-switch" ref={box}>
      <button ref={btn} type="button" class="icon-btn chan-switch-btn" aria-expanded={open} aria-haspopup="menu" aria-label="Switch channel" title="Switch channel" onClick={() => setOpen(!open)}>
        {ICON.chat}
      </button>
      {open && (
        <div ref={pop} class="chan-pop float-pop" role="menu" aria-label="Channels">
          <a href={href('chat/all')} role="menuitem" class={current === 'all' ? 'on' : ''} onClick={() => setOpen(false)}>
            {ICON.chat}<span>Everyone</span>{unread('all') && <span class="chan-dot" aria-hidden="true" />}
          </a>
          {app.project.teams.map((x) => (
            <a key={x.id} href={href('team/' + x.id + '/chat')} role="menuitem" class={current === x.id ? 'on' : ''} onClick={() => setOpen(false)}>
              <TeamGlyph id={x.id} size={18} /><span>{x.name}</span>{unread(x.id) && <span class="chan-dot" aria-hidden="true" />}
            </a>
          ))}
        </div>
      )}
    </div>
  );
}

// Members as a row of faces in the header. The button opens the list with names, and Leave for
// someone on the team. Faces of members on this page right now are in their person color.
function Members({ t, members, mine, onLeave, busy }) {
  const app = useApp();
  const [open, setOpen] = useState(false);
  const box = useRef(null), btn = useRef(null), pop = useRef(null);
  useFloat(btn, pop, open, { placement: 'bottom-end', gap: 6 });
  const here = new Map();
  // Presence names people by their sign-in name, so they are matched to members by key (app.keyOf).
  for (const p of app.live) if (pageOf(p.route) === 'team/' + t.id && p.via !== 'agent') { const k = app.keyOf(p.name); if (k && !here.has(k)) here.set(k, p.name); }
  const list = [...members].sort((a, b) => (a.key === app.me.key ? -1 : b.key === app.me.key ? 1 : a.name.localeCompare(b.name)));
  useEffect(() => {
    if (!open) return undefined;
    // A press outside, or Tab moving focus out, closes the list; Esc closes it and returns to the button.
    const off = (e) => { if (box.current && !box.current.contains(e.target)) setOpen(false); };
    const esc = (e) => { if (e.key === 'Escape') { e.stopPropagation(); setOpen(false); if (btn.current) btn.current.focus(); } };
    document.addEventListener('pointerdown', off); document.addEventListener('focusin', off); document.addEventListener('keydown', esc, true);
    return () => { document.removeEventListener('pointerdown', off); document.removeEventListener('focusin', off); document.removeEventListener('keydown', esc, true); };
  }, [open]);
  const names = list.map((p) => (p.key === app.me.key ? 'you' : p.name));
  return (
    <div class="team-members" ref={box}>
      <button ref={btn} type="button" class="members-btn" aria-expanded={open} aria-controls={'tm-' + t.id} onClick={() => setOpen(!open)}
        aria-label={list.length ? `${plural(list.length, 'member')}: ${names.join(', ')}` : `Nobody has joined ${t.name} yet`}>
        {list.length ? <span class="faces">{list.slice(0, 4).map((p) => <Avatar key={p.key} name={p.name} size={28} live={here.has(p.key)} liveName={here.get(p.key)} />)}</span> : null}
        <span class="members-n">{list.length > 4 ? `+${list.length - 4}` : list.length ? '' : 'No members yet'}</span>
      </button>
      {open && (
        <div ref={pop} class="members-pop float-pop" id={'tm-' + t.id} role="group" aria-label={`${t.name} members`}>
          {list.length ? <ul>{list.map((p) => <li key={p.key}><Avatar name={p.name} size={24} live={here.has(p.key)} liveName={here.get(p.key)} /><span>{p.name}{p.key === app.me.key && <small> (you)</small>}</span></li>)}</ul>
            : <p class="placeholder">Nobody has joined {t.name} yet.</p>}
          {mine && <button type="button" class="btn text sm team-leave" onClick={() => { onLeave(); setOpen(false); }} disabled={busy}>Leave {t.name}</button>}
        </div>
      )}
    </div>
  );
}

// Who else is on this page and isn't on the team. Members who are here already light up on the faces
// button, so they aren't shown a second time.
function Visitors({ t, members }) {
  const app = useApp();
  const keys = new Set(members.map((p) => p.key)), seen = new Set();
  const people = app.live.filter((p) => {
    if (pageOf(p.route) !== 'team/' + t.id || (p.via !== 'agent' && keys.has(app.keyOf(p.name)))) return false;
    const k = p.name + p.via; if (seen.has(k)) return false; seen.add(k); return true;
  });
  if (!people.length) return null;
  return <p class="page-here" title={saying(people, 'on this page')}><Faces list={people} /><span>{saying(people, 'here')}</span></p>;
}

export function TeamPage({ id, tab, focus }) {
  const app = useApp();
  const t = app.project.teams.find((x) => x.id === id);
  const [asking, setAsking] = useState(false);
  const [run, st] = useAct();
  if (!t) return <main class="page" id="main" tabindex="-1"><Empty title="There's no team by that name.">The project has {app.project.teams.map((x) => x.name).join(', ')}. <a href={href('')}>Go to Home</a></Empty></main>;
  const members = Object.values(app.ix.people).filter((p) => (p.teams || []).includes(t.id));
  const mine = app.myTeams.includes(t.id);
  const join = () => run(() => app.api.op({ op: 'profile', teams: mine ? app.myTeams.filter((x) => x !== t.id) : [...app.myTeams, t.id] }), mine ? `You left ${t.name}` : `You joined ${t.name}`);
  const docs = Object.values(app.ix.docs).filter((d) => !d.archived && d.teams.includes(t.id)).sort((a, b) => b.updated.localeCompare(a.updated));
  const issues = app.github.data ? app.github.data.issues.filter((i) => i.labels.includes(t.label)) : null;
  const openIssues = issues ? issues.filter((i) => i.state === 'open').length : null;
  const reqs = Object.values(app.ix.requests).filter((q) => q.status !== 'resolved' && (q.to === t.id || q.from === t.id));
  const askedOf = reqs.filter((q) => q.to === t.id).sort(byUrgency), asked = reqs.filter((q) => q.to !== t.id).sort(byUrgency);
  const tabs = [['chat', 'Channel', 'Channel', null], ['notes', 'Notes', 'Notes', docs.length], ['issues', 'GitHub issues', 'Issues', openIssues], ['requests', 'Requests', 'Requests', reqs.length]];
  const folder = t.id;   // the repo has a folder per team id (software/, circuitry/, cad/)
  return (
    <main class={'page team-page tab-' + tab} id="main" tabindex="-1" style={{ '--team': t.color }}>
      <header class="team-head stage-1" style={{ viewTransitionName: 'team-head-' + t.id }}>
        <TeamGlyph id={t.id} size={40} />
        <div class="team-title">
          <h1>{t.name}</h1>
          <p class="team-owns">{t.owns}</p>
        </div>
        <div class="team-join">
          <Visitors t={t} members={members} />
          <Members t={t} members={members} mine={mine} onLeave={join} busy={st.s === 'busy'} />
          {tab === 'chat' && <ChannelSwitch current={t.id} />}
          {!mine && <button type="button" class="btn sm" aria-label={`Join ${t.name}`} onClick={join} disabled={st.s === 'busy'}>Join</button>}
          <ActNote st={st} />
        </div>
      </header>
      <div class="team-body">
        <aside class="team-side stage-3" aria-label={`${t.name} status`}>
          <Status t={t} folder={folder} />
        </aside>
        <div class="team-main stage-2">
          <nav class="tabs" aria-label={`${t.name} sections`}>
            {tabs.map(([k, l, short, n]) => <a key={k} href={href(`team/${t.id}/${k}`)} class={tab === k ? 'on' : ''} aria-current={tab === k ? 'page' : undefined}>
              <span class="tab-long">{l}</span><span class="tab-short" aria-hidden="true">{short}</span>{n ? <span class="tab-n">{n}</span> : null}</a>)}
          </nav>
          <section class="team-panel panel-chat" hidden={tab !== 'chat'} aria-label={`${t.name} channel`}><Channel channel={t.id} focus={focus} /></section>
          <section class="team-panel" hidden={tab !== 'notes'} aria-label={`${t.name} notes`}>
            <div class="section-actions"><button type="button" class="btn primary" onClick={() => startNewDoc({ kind: 'progress', teams: [t.id] })}>Write a progress note</button></div>
            {docs.length ? <DocList docs={docs} /> : <Empty title={`No notes from ${t.name} yet.`} />}
          </section>
          <section class="team-panel" hidden={tab !== 'issues'} aria-label={`${t.name} GitHub issues`}>
            {!issues ? (app.github.error ? <p class="load-error" role="alert">Issues didn't load from GitHub: {app.github.error}</p> : <div aria-busy="true"><Skel h={44} /><Skel h={44} /><Skel h={44} /></div>) : issues.length ? (
              <ul class="rows">{[...issues].sort((a, b) => (a.state === b.state ? a.number - b.number : a.state === 'open' ? -1 : 1)).map((i) => (
                <li key={i.number}><a class="row" href={i.url} target="_blank" rel="noopener noreferrer" title={i.milestone ? `Milestone: ${i.milestone}` : undefined}>
                  <Lockup state={i.state === 'open' ? 'open' : 'done'}><span class="sr-only">{i.state === 'open' ? 'Open' : 'Closed'}</span></Lockup>
                  <span class="row-main"><b class={i.state === 'closed' ? 'closed' : ''}>{i.title}</b><small>#{i.number}{i.pr ? ', pull request' : ''}{i.assignees.length ? `, assigned to ${i.assignees.join(', ')}` : ''}{i.milestone ? <span class="sr-only">, {i.milestone}</span> : null}</small></span>
                  {ICON.external}
                </a></li>
              ))}</ul>
            ) : <Empty title={`No GitHub issues have the "${t.label}" label.`} action={app.project.repo ? <a class="btn sm" href={`https://github.com/${app.project.repo}/issues/new/choose`} target="_blank" rel="noopener noreferrer">Open an issue on GitHub</a> : null} />}
          </section>
          <section class="team-panel" hidden={tab !== 'requests'} aria-label={`${t.name} requests`}>
            <div class="section-actions"><button type="button" class="btn primary" onClick={() => setAsking(true)}>Ask {t.name} for something</button></div>
            {reqs.length ? <>
              <RequestGroup id="tr-of" title={`Asked of ${t.name}`} list={askedOf} />
              <RequestGroup id="tr-by" title={`${t.name} is waiting on`} list={asked} />
            </> : <Empty title={`No open requests to or from ${t.name}.`} />}
            <NewRequestDialog open={asking} onClose={() => setAsking(false)} to={t.id} />
          </section>
          {openIssues !== null && tab === 'issues' && <p class="sr-only">{plural(openIssues, 'open issue')}</p>}
        </div>
      </div>
    </main>
  );
}
