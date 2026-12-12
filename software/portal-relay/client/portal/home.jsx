// Home, in order of how often the club uses it: write a progress note (instant zero-dialog canvas)
// or ask a team, what is waiting on this person's teams, the 3-team photovoltaic light-sensor array,
// live Riverside sun telemetry, recent team activity, and milestones toward Demo Day.
import { useEffect, useRef, useState } from 'preact/hooks';
import { useApp, useEditingMark, useChanged, useArrived, liveWith, href } from './state.jsx';
import { panelLayout } from './glyph.js';
import { Avatar, TeamGlyph, TeamLed, teamLedState, Lockup, Empty, Skel, PageHere, EditingNote, useAct, ActNote, ICON, team, arrivedClass } from './ui.jsx';
import { startNewDoc, draftsToCheck } from './docs.jsx';
import { NewRequestDialog } from './requests.jsx';
import { StatusForm } from './team.jsx';
import { SkyCard, sunDotOffset } from './sun.jsx';
import { goSmooth } from './motion.js';
import { ago, dateLabel, daysUntil, plural } from './util.js';

function useMedia(q) {
  const [m, setM] = useState(() => typeof matchMedia === 'function' && matchMedia(q).matches);
  useEffect(() => {
    const mq = matchMedia(q), f = () => setM(mq.matches);
    f(); mq.addEventListener('change', f);
    return () => mq.removeEventListener('change', f);
  }, [q]);
  return m;
}

function useFocusSwap(open) {
  const input = useRef(null), btn = useRef(null), was = useRef(false);
  useEffect(() => { if (open && input.current) input.current.focus(); else if (was.current && btn.current) btn.current.focus(); was.current = open; }, [open]);
  return [input, btn];
}

function InlineEdit({ value, placeholder, onSave, type = 'text', label, show, editLabel = 'Edit', addLabel = 'Add', live }) {
  const app = useApp();
  const [editing, setEditing] = useState(false);
  useEditingMark(live, editing && !!live);
  const editors = live ? liveWith(app, 'editing', live) : [];
  const [v, setV] = useState(value || '');
  const [run, st] = useAct();
  const [input, btn] = useFocusSwap(editing);
  if (!editing) return <span class="inline-edit">{value ? show(value) : <span class="placeholder">{placeholder}</span>} <EditingNote list={editors} inline /><button ref={btn} type="button" class="btn text sm" onClick={() => { setV(value || ''); setEditing(true); }} aria-label={`${value ? editLabel : addLabel}: ${label}`}>{value ? editLabel : addLabel}</button></span>;
  const save = (e) => { e.preventDefault(); run(async () => { await onSave(v.trim()); setEditing(false); }); };
  return (
    <form class="inline-form" onSubmit={save}>
      <input ref={input} type={type} value={v} onInput={(e) => setV(e.currentTarget.value)} aria-label={label} maxLength={600} onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); setEditing(false); } }} />
      <button class="btn primary" type="submit" disabled={st.s === 'busy'}>Save</button>
      <button class="btn text" type="button" onClick={() => setEditing(false)}>Cancel</button>
      {st.s === 'error' && <p class="act-error" role="alert">{st.msg}</p>}
      <EditingNote list={editors} also inline />
    </form>
  );
}

// ---------- Milestones: current milestone row + disclosure for all and Demo Day date.
function Rung({ m, state, cls }) {
  const total = m.open + m.closed;
  const [code, ...rest] = m.title.split(' ');
  return (
    <li class={'rung ' + state + (cls ? ' ' + cls : '')} aria-current={state === 'now' ? 'step' : undefined}>
      <a href={m.url} target="_blank" rel="noopener noreferrer">
        <span class="rung-track"><i style={{ width: total ? (m.closed / total) * 100 + '%' : '0%' }} /></span>
        <span class="rung-name"><b>{code}</b> {rest.join(' ')}</span>
        <span class="rung-meta">{state === 'done' ? <Lockup state="done">Done</Lockup> : <>{{ now: 'Now', next: 'Next', later: 'Later' }[state]}: </>}{total ? `${m.closed} of ${total} closed` : 'No issues yet'}</span>
      </a>
    </li>
  );
}

function Milestones() {
  const app = useApp(), { github, ix } = app;
  const [all, setAll] = useState(false);
  const ms = (github.data && github.data.milestones) || null;
  const waited = useRef(!ms);
  const [revealed, setRevealed] = useState(null);
  const toggle = () => { setRevealed(all ? null : new Set(ms.filter((m) => m !== one).map((m) => m.number))); setAll(!all); };
  const demo = ix.meta.demo, days = daysUntil(demo);
  const current = ms ? ms.findIndex((m) => m.open > 0 || m.open + m.closed === 0) : -1;
  const stateOf = (m, i) => (m.open + m.closed > 0 && m.open === 0 ? 'done' : i === current ? 'now' : i === current + 1 ? 'next' : 'later');
  const one = ms && ms.length ? ms[current >= 0 ? current : ms.length - 1] : null;
  const shown = ms ? (all ? ms : one ? [one] : []) : [];
  const demoWhen = demo ? `Demo ${dateLabel(demo)}${days > 0 ? `, in ${plural(days, 'day')}` : days === 0 ? ', today' : ''}` : '';
  return (
    <section class="block milestones" aria-labelledby="ms-h">
      <div class="block-head"><h2 id="ms-h">Milestones</h2>{demoWhen && <span class="quiet">{demoWhen}</span>}</div>
      {!ms ? (github.error ? <p class="load-error" role="alert">Milestones didn't load from GitHub: {github.error}. The portal tries again every two minutes.</p>
        : <ol class="rungs" aria-busy="true"><li class="rung"><Skel h={6} /><Skel w="70%" h={14} /><Skel w="45%" h={12} /></li></ol>)
        : <>
          <ol class={'rungs' + (waited.current ? ' fade-in' : '')} id="ms-list">
            {shown.map((m) => <Rung key={m.number} m={m} state={stateOf(m, ms.indexOf(m))} cls={revealed && revealed.has(m.number) ? 'entered' : ''} />)}
            {all && <li class="rung demo entered">
              <span class="rung-track" />
              <span class="rung-name"><b>Demo</b>{days > 0 ? ` in ${plural(days, 'day')}` : days === 0 ? ' today' : ''}</span>
              <span class="rung-meta"><InlineEdit value={demo} type="date" label="Demo date" placeholder="No date yet." addLabel="Set the date" editLabel="Change" live="demo"
                onSave={(v) => app.api.op({ op: 'meta', demo: v })} show={(v) => dateLabel(v)} /></span>
            </li>}
          </ol>
          <p class="ms-more">
            <button type="button" class="btn text sm" aria-expanded={all} aria-controls="ms-list" onClick={toggle}>All milestones<span class="chev">{ICON.down}</span></button>
            <a class="quiet-link" href={app.project.board} target="_blank" rel="noopener noreferrer">Issue board</a>
          </p>
        </>}
    </section>
  );
}

// ---------- The teams in the tracker's photovoltaic light-sensor layout (glyph.js panelLayout)
const keepTogether = (text) => text.split(/(\S+-\S+)/).map((w, i) => (i % 2 ? <span key={i} class="nowrap">{w}</span> : w));

function Cell({ t, place }) {
  const app = useApp(), { ix } = app;
  const s = ix.teams[t.id] || {};
  const mine = app.myTeams.includes(t.id);
  const [editing, setEditing] = useState(false);
  const [run, st] = useAct();
  const [input, btn] = useFocusSwap(editing);
  useEditingMark('status:' + t.id, editing);
  const changed = useChanged(s.at, !!s.by && s.by.key !== app.me.key);
  const editors = liveWith(app, 'editing', 'status:' + t.id);
  const shownAt = useRef(s.at), fadeAt = useRef(null);
  if (editing) fadeAt.current = null;
  else if (s.at !== shownAt.current) { shownAt.current = s.at; fadeAt.current = s.at; }
  const fade = !editing && fadeAt.current === s.at ? ' fade-in' : '';
  const led = teamLedState(s);
  const ledLabel = led === 'bad' ? 'Blocked' : led === 'ok' ? 'Active this week' : 'No update in the last week';
  return (
    <article style={{ '--row': place.row, '--col': place.col }} class={'cell' + (place.cut ? ' ' + place.cut : '') + (place.wide ? ' wide' : '') + (mine ? ' mine' : '') + (s.blocked ? ' is-blocked' : '') + (editing ? ' editing' : '') + (changed && s.by ? arrivedClass(s.by) : '')} role="listitem" aria-labelledby={'cell-' + t.id}>
      <div class="cell-head">
        <h3 id={'cell-' + t.id}><a class="stretch" href={href('team/' + t.id)} onClick={(e) => goSmooth(e, 'team/' + t.id, 'team-head-' + t.id)}><TeamGlyph id={t.id} size={20} /><span>{t.name}</span>{mine && <span class="sr-only"> (your team)</span>}</a></h3>
        <TeamLed state={led} pulse={changed} label={ledLabel} />
        {mine && <span class="cell-mine" aria-hidden="true">Your team</span>}
      </div>
      {editing ? <StatusForm t={t} s={s} cls="cell-form" inputRef={input} saveLabel="Save the status" run={run} st={st} onDone={() => setEditing(false)} /> : <>
        <p key={'now' + s.at} class={'cell-now' + (s.now ? '' : ' placeholder') + fade}>{s.now ? keepTogether(s.now) : 'No status yet.'}</p>
        {s.blocked ? <p key={'blocked' + s.at} class={'cell-blocked' + fade}><Lockup state="blocked">Blocked: {s.blocked}</Lockup></p> : null}
        {(s.at || mine) && <div class="cell-by">
          <span>{s.at ? `${s.by ? s.by.name : 'Someone'}, ${ago(s.at)}` : ''}</span>
          {mine && <button ref={btn} type="button" class={'btn text sm cell-act' + (s.at ? '' : ' is-empty')} onClick={() => setEditing(true)} aria-label={`${s.at ? 'Update' : 'Set'} ${t.name}'s status`}>{s.at ? 'Update' : 'Set the status'}</button>}
          <ActNote st={st} />
        </div>}
        <EditingNote list={editors} />
      </>}
    </article>
  );
}

function Panel() {
  const app = useApp(), teams = app.project.teams, at = panelLayout(teams.length);
  const off = sunDotOffset(app.project.place);
  return (
    <div class={'panel ' + at.cls} role="list" aria-label="Teams">
      {teams.map((t, i) => <Cell key={t.id} t={t} place={at.cells[i]} />)}
      {at.sun && <span class={'panel-sun' + (off.up ? '' : ' night')} style={off.up ? { transform: `translate(${(off.dx * 1.5).toFixed(1)}px, ${(off.dy * 1.5).toFixed(1)}px)` } : undefined} aria-hidden="true" />}
    </div>
  );
}

// ---------- What is waiting on this person's teams
function WaitRequest({ q, lit, cls }) {
  const app = useApp();
  const [run, st] = useAct();
  const take = () => run(() => app.api.op({ op: 'request_claim', id: q.id }), 'You took it');
  const by = q.claim ? (q.claim.key === app.me.key ? "You're on it" : `${q.claim.name} is on it`) : 'Nobody has taken it';
  return (
    <li class={'wait-item' + (cls ? ' ' + cls : '')}>
      <a href={href('request/' + q.id)} class={'row' + lit}>
        <Lockup state={q.status === 'claimed' ? 'claimed' : 'open'}><span class="sr-only">{q.status === 'claimed' ? 'In progress' : 'Open'}</span></Lockup>
        <span class="row-main"><b>{q.title}</b>
          <small>{q.from ? team(app, q.from).name : 'Someone'} asked {team(app, q.to).name}. {by}{q.due ? `, needed by ${dateLabel(q.due)}` : ''}.</small></span>
      </a>
      {(q.status === 'open' || st.s !== 'idle') && <div class="wait-act">
        {q.status === 'open' && <button type="button" class="btn sm" onClick={take} disabled={st.s === 'busy'} aria-label={`I'll take it: ${q.title}`}>I'll take it</button>}
        <ActNote st={st} />
      </div>}
    </li>
  );
}

function Waiting() {
  const app = useApp(), { ix } = app;
  const mine = app.myTeams;
  const forMe = Object.values(ix.requests).filter((q) => q.status !== 'resolved' && mine.includes(q.to)).sort((a, b) => a.created.localeCompare(b.created));
  const decisions = Object.values(ix.docs).filter((d) => d.kind === 'decision' && d.status === 'open' && !d.archived && (!d.teams.length || d.teams.some((t) => mine.includes(t))));
  const drafts = draftsToCheck(app);
  const blocked = app.project.teams.filter((t) => (ix.teams[t.id] || {}).blocked);
  const n = forMe.length + decisions.length + drafts.length + blocked.length;
  const ids = forMe.map((q) => 'q:' + q.id).concat(decisions.map((d) => 'd:' + d.id), drafts.map((d) => 'c:' + d.id), blocked.map((t) => 'b:' + t.id + ':' + ix.teams[t.id].blocked));
  const arrived = useArrived(ids);
  const wasEmpty = useRef(false);
  if (mine.length && !n) { wasEmpty.current = true; return null; }
  return <WaitingList {...{ forMe, decisions, drafts, blocked, n, ids, arrived }} late={wasEmpty.current} />;
}

function WaitingList({ forMe, decisions, drafts, blocked, n, ids, arrived, late: lateNow }) {
  const app = useApp(), { ix } = app;
  const mine = app.myTeams;
  const late = useRef(lateNow).current, opened = useRef(null);
  if (!opened.current) opened.current = new Set(late ? ids : []);
  const rise = (k) => (arrived.has(k) && !opened.current.has(k) ? 'entered' : undefined);
  return (
    <section class={'block waiting' + (late ? ' entered' : '')} aria-labelledby="wait-h">
      <div class="block-head"><h2 id="wait-h">Waiting on you</h2>{n > 0 && <span class="count">{n}</span>}</div>
      {!mine.length ? <Empty title="Pick your teams to see the requests sent to them." action={<a class="btn sm" href={href('me')}>Pick your teams</a>} />
        : (
          <ul class="rows">
            {forMe.map((q) => <WaitRequest key={q.id} q={q} cls={rise('q:' + q.id)} lit={arrived.has('q:' + q.id) && q.author.key !== app.me.key ? arrivedClass(q.author) : ''} />)}
            {decisions.map((d) => (
              <li key={d.id} class={rise('d:' + d.id)}><a href={href('doc/' + d.id)} class="row">
                <Lockup state="open"><span class="sr-only">Open</span></Lockup>
                <span class="row-main"><b>{d.title}</b>
                  <small>Decision for {d.teams.map((t) => team(app, t).name).join(' and ') || 'all teams'}, started {ago(d.created)}{d.comments ? `, ${plural(d.comments, 'comment')}` : ''}.</small></span>
              </a></li>
            ))}
            {drafts.map((d) => (
              <li key={d.id} class={rise('c:' + d.id)}><a href={href('doc/' + d.id)} class="row">
                <Lockup state="open"><span class="sr-only">Not checked yet</span></Lockup>
                <span class="row-main"><b>{d.title}</b>
                  <small>Draft from Discord to check{d.teams.length ? `, for ${d.teams.map((t) => team(app, t).name).join(' and ')}` : ''}. Updated {ago(d.updated)}.</small></span>
              </a></li>
            ))}
            {blocked.map((t) => (
              <li key={t.id} class={rise('b:' + t.id + ':' + ix.teams[t.id].blocked)}><a href={href('team/' + t.id)} class="row">
                <Lockup state="blocked"><span class="sr-only">Blocked</span></Lockup>
                <span class="row-main"><b>{ix.teams[t.id].blocked}</b><small>{t.name} is blocked.</small></span>
              </a></li>
            ))}
          </ul>
        )}
    </section>
  );
}

// ---------- What other people changed, newest first
const and = (parts) => parts.flatMap((p, i) => (i === 0 ? [p] : [i === parts.length - 1 ? (parts.length > 2 ? ', and ' : ' and ') : ', ', p]));
function changes(app, since) {
  const { ix, me, github } = app;
  const mine = (a) => a && (a.key === me.key || a.name === app.myName);
  const items = [];
  for (const d of Object.values(ix.docs)) {
    if (d.archived) continue;
    const kind = app.project.kinds[d.kind].toLowerCase();
    if (d.created > since && !mine(d.author)) items.push({ k: 'doc:' + d.id, at: d.created, who: d.author.name, by: d.author, text: <>started {kind === 'doc' ? 'a doc' : kind === 'meeting notes' ? 'meeting notes' : `a ${kind}`}, <a href={href('doc/' + d.id)}>{d.title}</a></> });
    else if (d.updated > since && d.updatedBy && d.updatedBy.name !== app.myName) items.push({ k: 'edit:' + d.id + ':' + d.updatedBy.name, at: d.updated, who: d.updatedBy.name, by: d.updatedBy, text: <>edited <a href={href('doc/' + d.id)}>{d.title}</a></> });
    if (d.decided && d.decided.at > since && d.decided.name !== app.myName) items.push({ k: 'decided:' + d.id, at: d.decided.at, who: d.decided.name, by: d.decided, text: <>marked <a href={href('doc/' + d.id)}>{d.title}</a> decided</> });
  }
  for (const q of Object.values(ix.requests)) {
    if (q.created > since && !mine(q.author)) items.push({ k: 'asked:' + q.id, at: q.created, who: q.author.name, by: q.author, text: <>asked {q.to ? team(app, q.to).name + ' ' : ''}for <a href={href('request/' + q.id)}>{q.title}</a></> });
    if (q.resolved && q.resolved.at > since && !mine(q.resolved)) items.push({ k: 'resolved:' + q.id + ':' + q.resolved.at, at: q.resolved.at, who: q.resolved.name, by: q.resolved, text: <>resolved <a href={href('request/' + q.id)}>{q.title}</a></> });
  }
  for (const [id, s] of Object.entries(ix.teams)) if (s.at > since && s.by && !mine(s.by)) items.push({ k: 'status:' + id + ':' + s.at, at: s.at, who: s.by.name, by: s.by, text: <>set {team(app, id).name}'s status{s.now ? <>: {s.now}</> : ''}</> });
  const posts = new Map();
  for (const [ch, c] of Object.entries(ix.channels)) {
    if (ch !== 'all' && !app.project.teams.some((t) => t.id === ch)) continue;
    if (!(c.last > since) || !c.lastBy || c.lastBy === app.myName) continue;
    const p = posts.get(c.lastBy) || { at: c.last, chans: [] };
    p.chans.push([c.last, ch]); if (c.last > p.at) p.at = c.last;
    posts.set(c.lastBy, p);
  }
  for (const [who, p] of posts) {
    const links = p.chans.sort((a, b) => b[0].localeCompare(a[0])).map(([, ch]) => <a key={ch} href={href(ch === 'all' ? 'chat/all' : 'team/' + ch)}>{ch === 'all' ? 'Everyone' : team(app, ch).name}</a>);
    items.push({ k: 'posted:' + who + ':' + p.at, at: p.at, who, by: { name: who }, text: <>posted in {and(links)}</> });
  }
  const commits = ((github.data && github.data.commits) || []).filter((c) => c.at > since);
  if (commits.length) items.push({ k: 'pushed:' + commits[0].url, at: commits[0].at, who: commits[0].author, by: { name: commits[0].author, via: 'agent' }, text: <>pushed {commits.length === 1 ? 'a commit' : plural(commits.length, 'commit')} to GitHub, latest <a href={commits[0].url} target="_blank" rel="noopener noreferrer">{commits[0].message}</a></> });
  return items.sort((a, b) => b.at.localeCompare(a.at));
}

const FEED_FIRST = 4;
function Feed({ mode }) {
  const app = useApp();
  const [all, setAll] = useState(false);
  const week = new Date(Date.now() - 7 * 86400000).toISOString();
  const fresh = app.prevVisit ? changes(app, app.prevVisit) : [];
  if (mode.current === null) mode.current = fresh.length ? 'since' : 'week';
  const showWeek = mode.current === 'week';
  const items = showWeek ? changes(app, week) : fresh;
  const shown = all ? items.slice(0, 40) : items.slice(0, FEED_FIRST);
  const arrived = useArrived(items.map((i) => i.k));
  const [revealed, setRevealed] = useState(null);
  const more = () => { setRevealed(all ? null : new Set(items.slice(FEED_FIRST, 40).map((i) => i.k))); setAll(!all); };
  const cls = (i) => (arrived.has(i.k) ? 'entered' + arrivedClass(i.by) : revealed && revealed.has(i.k) ? 'entered' : undefined);
  return (
    <section class="block feed-block" aria-labelledby="feed-h">
      <div class="block-head"><h2 id="feed-h">{showWeek ? 'In the last week' : 'Since your last visit'}</h2>
        {!showWeek && app.prevVisit && <span class="quiet">{ago(app.prevVisit)}</span>}</div>
      {!items.length ? <Empty title="Nothing new from the other teams this week." /> : <>
        <ol class="feed">
          {shown.map((i) => <li key={i.k} class={cls(i)}><Avatar name={i.who} via={i.by && i.by.via} size={24} /><p><b>{i.who}</b> {i.text}</p><time dateTime={i.at}>{ago(i.at)}</time></li>)}
        </ol>
        {items.length > FEED_FIRST && <p class="feed-more"><button type="button" class="btn text sm" aria-expanded={all} onClick={more}>{all ? 'Show fewer' : `Show ${plural(Math.min(items.length, 40) - FEED_FIRST, 'more change')}`}</button></p>}
      </>}
    </section>
  );
}

export function Home() {
  const app = useApp(), { ix, project } = app;
  const wide = useMedia('(min-width: 1181px)');
  const feedMode = useRef(null);
  const [asking, setAsking] = useState(false);
  const first = ((app.me && app.me.name) || app.myName || '').split(' ')[0];
  const teams = (
    <section class="block teams" aria-labelledby="teams-h">
      <h2 id="teams-h">Teams</h2>
      <Panel />
    </section>
  );
  return (
    <main class="page home" id="main" tabindex="-1">
      <header class="home-head stage-1">
        <div class="home-title">
          <h1>{first ? `Hi, ${first}` : project.name}</h1>
          <p class="summary"><InlineEdit value={ix.meta.summary} live="summary" label="One line on what the project is building" placeholder="Add one line on what the project is building."
            onSave={(v) => app.api.op({ op: 'meta', summary: v })} show={(v) => v} /></p>
          <div class="home-actions">
            <button type="button" class="btn primary" onClick={() => startNewDoc({ kind: 'progress' })}>Write a progress note</button>
            <button type="button" class="btn" onClick={() => setAsking(true)}>Ask a team</button>
            <a class="quiet-link home-gh" href={`https://github.com/${project.repo}`} target="_blank" rel="noopener noreferrer" aria-label="Code on GitHub">GitHub</a>
            <PageHere />
          </div>
        </div>
      </header>
      {wide ? (
        <div class="home-grid">
          <div class="home-main stage-2"><Waiting />{teams}</div>
          <div class="home-side stage-3"><SkyCard /><Feed mode={feedMode} /><Milestones /></div>
        </div>
      ) : <div class="home-stack stage-2">
        <Waiting />
        <Feed mode={feedMode} />
        {teams}
        <Milestones />
        <SkyCard />
      </div>}
      <NewRequestDialog open={asking} onClose={() => setAsking(false)} />
    </main>
  );
}
