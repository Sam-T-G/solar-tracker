// Home, in order of how often the team uses it: write a progress note or ask a team (header), what is
// waiting on this person's teams, what changed since their last visit, and the teams laid out like the
// tracker's light sensor. Then the current GitHub milestone (all of them one click away) and, last,
// a small chart of where the sun is over the site. Everyday jobs start here in one click: update your team's
// status (in its cell), take a request (in its row), write a progress note, or ask a team.
import { useEffect, useRef, useState } from 'preact/hooks';
import { useApp, useEditingMark, useChanged, useArrived, liveWith, href } from './state.jsx';
import { panelLayout } from './glyph.js';
import { Avatar, TeamGlyph, Lockup, Empty, Skel, PageHere, EditingNote, useAct, ActNote, ICON, team, arrivedClass } from './ui.jsx';
import { NewDocDialog, draftsToCheck } from './docs.jsx';
import { NewRequestDialog } from './requests.jsx';
import { StatusForm } from './team.jsx';
import { sunAt, sunDay, compass } from './sky.js';
import { ago, dateLabel, daysUntil, plural, todayIn, calm, ms as tokenMs } from './util.js';

// Which layout is showing, so the DOM order matches what you see when the columns stack (for keyboard
// and screen reader users too).
function useMedia(q) {
  const [m, setM] = useState(() => typeof matchMedia === 'function' && matchMedia(q).matches);
  useEffect(() => {
    const mq = matchMedia(q), f = () => setM(mq.matches);
    f(); mq.addEventListener('change', f);
    return () => mq.removeEventListener('change', f);
  }, [q]);
  return m;
}

// Return focus to the button that opened a form once it closes.
function useFocusSwap(open) {
  const input = useRef(null), btn = useRef(null), was = useRef(false);
  useEffect(() => { if (open && input.current) input.current.focus(); else if (was.current && btn.current) btn.current.focus(); was.current = open; }, [open]);
  return [input, btn];
}

// live: the key others see while this is open ('summary', 'demo'), so they get "Ana is editing this".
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

// ---------- The sun over the site, as a sun path chart: compass bearing across, height up. The chart
// is centered on where the sun is at noon (south for Riverside, north south of the equator), so the
// day's path never wraps around the edge. Under it, the numbers a team needs for an outdoor test.
const WORD = { N: 'north', NE: 'northeast', E: 'east', SE: 'southeast', S: 'south', SW: 'southwest', W: 'west', NW: 'northwest' };
const cap = (s) => s[0].toUpperCase() + s.slice(1);
const SW = 320, SH = 128, BASE = 96;

// Once per session, the first time the chart is in view on Home, the solid part of today's path draws
// from sunrise to where the sun is now (over --sp-3), then the sun appears on its spot. How far the line
// travels is how much of today's sun has already passed. With reduced motion, or the sun down, it shows
// finished. Until it plays, the solid line and the sun are hidden (the dashed path and the wash show).
const DRAWN = 'sky-drawn';
const drawn = () => { try { return sessionStorage.getItem(DRAWN) === '1'; } catch { return true; } };
const markDrawn = () => { try { sessionStorage.setItem(DRAWN, '1'); } catch { /* storage blocked: drawn() is true then, so it never plays */ } };
function useSkyDraw(svg, can) {
  const [draw, setDraw] = useState(() => (can && !drawn() && !calm.matches && typeof IntersectionObserver === 'function' ? 'wait' : null));
  useEffect(() => {
    if (draw !== 'wait') { markDrawn(); return undefined; }
    const io = new IntersectionObserver((seen) => {
      if (!seen.some((e) => e.isIntersecting)) return;
      io.disconnect(); markDrawn();
      const line = svg.current && svg.current.querySelector('.sky-done');
      if (line && !calm.matches) {
        const len = line.getTotalLength(), ease = getComputedStyle(document.documentElement).getPropertyValue('--ease').trim() || 'ease-out';
        line.animate([{ strokeDasharray: len, strokeDashoffset: len }, { strokeDasharray: len, strokeDashoffset: 0 }], { duration: tokenMs('--sp-3', 480), easing: ease });
        setDraw('on');
      } else setDraw(null);
    }, { threshold: 0.6 });
    io.observe(svg.current);
    return () => io.disconnect();
  }, []);
  return draw;
}

function Sky() {
  const app = useApp(), p = app.project.place;
  if (!p) return null;
  const now = Date.now(), tz = app.project.timeZone;
  const time = (ms) => new Date(ms).toLocaleTimeString([], { timeZone: tz, hour: 'numeric', minute: '2-digit' });
  const dayOf = (ms) => todayIn(tz, new Date(ms));
  const day = sunDay(now, p.lat, p.lon), sun = sunAt(now, p.lat, p.lon);
  const high = sunAt(day.noon, p.lat, p.lon), center = high.az;
  // Height runs from the horizon to 10 degrees over today's highest sun (at least 40, at most 90), so
  // a low winter sun still fills the chart. The 30 and 60 degree lines show the scale.
  const top = Math.min(90, Math.max(40, Math.ceil((high.el + 10) / 10) * 10));
  const sy = (el) => BASE - (Math.max(0, el) / top) * (BASE - 8);
  const rel = (az) => ((az - center + 540) % 360) - 180;
  // Across: wide enough for today's sunrise and sunset plus a margin, and at least east to west.
  const reach = day.rise ? Math.max(Math.abs(rel(sunAt(day.rise, p.lat, p.lon).az)), Math.abs(rel(sunAt(day.set, p.lat, p.lon).az))) : 135;
  const SPAN = Math.min(330, Math.max(210, 2 * reach + 40));
  const sx = (az) => ((Math.max(-SPAN / 2, Math.min(SPAN / 2, rel(az))) + SPAN / 2) / SPAN) * SW;
  const up = sun.el > -0.83;
  // Today's path: the part the sun has covered is solid, the part still ahead is dashed, and the
  // daylight under the whole arc is a faint wash of the sun's color.
  const pt = (t) => { const s = sunAt(t, p.lat, p.lon); return `${sx(s.az).toFixed(1)},${sy(s.el).toFixed(1)}`; };
  const done = [], ahead = [], all = [];
  if (day.rise) {
    const cut = Math.max(day.rise, Math.min(now, day.set));
    for (let t = day.rise; t < cut; t += 10 * 60000) done.push(pt(t));
    if (cut > day.rise) done.push(pt(cut));
    for (let t = cut; t < day.set; t += 10 * 60000) ahead.push(pt(t));
    ahead.push(pt(day.set));
    for (let t = day.rise; t < day.set; t += 10 * 60000) all.push(pt(t));
    all.push(pt(day.set));
  }
  const ends = day.rise ? [sunAt(day.rise, p.lat, p.lon).az, sunAt(day.set, p.lat, p.lon).az].map(sx) : [];
  // The next sunrise or sunset after now, from today's solar day or the next one.
  const next = (key) => [day, sunDay(now + 86400000, p.lat, p.lon)].map((d) => d[key]).find((t) => t && t > now) || null;
  const when = (t) => `${time(t)}${dayOf(t) === dayOf(now) ? '' : ' tomorrow'}`;
  const toward = (t) => cap(WORD[compass(sunAt(t, p.lat, p.lon).az)]);
  const facts = [];
  if (up) {
    const set = next('set');
    facts.push(['Height', <><b class="num">{Math.round(Math.max(0, sun.el))}°</b> up</>]);
    facts.push(['Direction', <>{cap(WORD[compass(sun.az)])}, <span class="num">{Math.round(sun.az)}°</span></>]);
    facts.push(['Sunset', set ? when(set) : "Doesn't set today"]);
    facts.push(['Panel tilt to face it', <><span class="num">{Math.round(90 - Math.max(0, sun.el))}°</span> from flat</>]);
  } else {
    const rise = next('rise');
    facts.push(['Height', 'Below the horizon']);
    if (day.set && day.set < now) facts.push(['Sunset', time(day.set)]);
    facts.push(['Sunrise', rise ? when(rise) : "Doesn't rise today"]);
    if (rise) facts.push(['Sunrise direction', toward(rise)]);
  }
  const marks = [['N', 0], ['E', 90], ['S', 180], ['W', 270]].filter(([, az]) => Math.abs(rel(az)) <= SPAN / 2);
  const svg = useRef(null);
  const draw = useSkyDraw(svg, up && done.length > 1);
  // The sun pops in near the end of the draw.
  const sunIn = draw === 'on' ? { class: 'pop-in', style: { animationDelay: 'calc(var(--sp-3) * .8)' } } : {};
  const summary = up ? `The sun is ${Math.round(sun.el)} degrees up, toward the ${WORD[compass(sun.az)]}.` : 'The sun is below the horizon.';
  return (
    <section class="sky" aria-labelledby="sky-h">
      <svg ref={svg} class={draw === 'wait' ? 'sky-wait' : undefined} viewBox={`0 0 ${SW} ${SH}`} role="img" aria-label={`${summary} Today's path runs from ${day.rise ? time(day.rise) : 'no sunrise'} to ${day.set ? time(day.set) : 'no sunset'}.`}>
        {all.length > 1 && <polygon points={`${all[0].split(',')[0]},${BASE} ${all.join(' ')} ${all[all.length - 1].split(',')[0]},${BASE}`} class="sky-day" />}
        {ahead.length > 1 && <polyline points={ahead.join(' ')} class="sky-path" />}
        {done.length > 1 && <polyline points={done.join(' ')} class="sky-done" />}
        <line x1="0" x2={SW} y1={BASE} y2={BASE} class="sky-horizon" />
        {ends.map((x, i) => <circle key={i} cx={x} cy={BASE} r="5" class="sky-end" />)}
        {marks.map(([l, az]) => <text key={l} x={sx(az)} y={SH - 2} class="sky-label">{l}</text>)}
        {up && <><circle cx={sx(sun.az)} cy={sy(sun.el)} r="20" class={'sky-halo ' + (sunIn.class || '')} style={sunIn.style} /><circle cx={sx(sun.az)} cy={sy(sun.el)} r="11" class={'sky-sun ' + (sunIn.class || '')} style={sunIn.style} /></>}
      </svg>
      <div class="sky-text">
        <h2 id="sky-h">Sun over {p.name} <span class="quiet">at {time(now)}</span></h2>
        <dl class="sky-facts">{facts.map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}</dl>
      </div>
    </section>
  );
}

// ---------- Milestones: the current one in one row, with every milestone and the demo date behind
// "All milestones". Each rung's track is the share of its GitHub issues that are closed.
const CHEVRON = <svg width="16" height="16" viewBox="0 0 20 20" aria-hidden="true" class="chev"><path d="M6 8l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" /></svg>;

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
  // The list fades in where it replaces the skeleton (only if GitHub answered after the page showed).
  // Rows that All milestones reveals rise in together; the current one stays put.
  const waited = useRef(!ms);
  const [revealed, setRevealed] = useState(null);
  const toggle = () => { setRevealed(all ? null : new Set(ms.filter((m) => m !== one).map((m) => m.number))); setAll(!all); };
  const demo = ix.meta.demo, days = daysUntil(demo);
  const current = ms ? ms.findIndex((m) => m.open > 0 || m.open + m.closed === 0) : -1;
  const stateOf = (m, i) => (m.open + m.closed > 0 && m.open === 0 ? 'done' : i === current ? 'now' : i === current + 1 ? 'next' : 'later');
  // With every milestone done, the last one stands in for "current".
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
            <button type="button" class="btn text sm" aria-expanded={all} aria-controls="ms-list" onClick={toggle}>All milestones{CHEVRON}</button>
            <a class="quiet-link" href={app.project.board} target="_blank" rel="noopener noreferrer">Issue board</a>
          </p>
        </>}
    </section>
  );
}

// ---------- The teams, in the tracker's light sensor layout (glyph.js panelLayout): one cell each in two
// columns, an odd last team across both, and the sun where the cells meet when they meet at one point.
// A team you're on gets an Update button that edits the status right in its cell. Members and open
// issues live on the team page.
// Part numbers like "M-001" stay on one line instead of breaking after the hyphen.
const keepTogether = (text) => text.split(/(\S+-\S+)/).map((w, i) => (i % 2 ? <span key={i} class="nowrap">{w}</span> : w));

function Cell({ t, place }) {
  const app = useApp(), { ix } = app;
  const s = ix.teams[t.id] || {};
  const mine = app.myTeams.includes(t.id);
  const [editing, setEditing] = useState(false);
  const [run, st] = useAct();
  const [input, btn] = useFocusSwap(editing);
  useEditingMark('status:' + t.id, editing);
  // A status someone else just saved lights the cell in their color; someone updating it shows here.
  const changed = useChanged(s.at, !!s.by && s.by.key !== app.me.key);
  const editors = liveWith(app, 'editing', 'status:' + t.id);
  // A status saved while the page is open (here or by someone else) fades in once. The lines are keyed
  // on the save time and keep the class until the next save; opening Update clears it, so Cancel brings
  // the lines back without a fade.
  const shownAt = useRef(s.at), fadeAt = useRef(null);
  if (editing) fadeAt.current = null;
  else if (s.at !== shownAt.current) { shownAt.current = s.at; fadeAt.current = s.at; }
  const fade = !editing && fadeAt.current === s.at ? ' fade-in' : '';
  return (
    <article style={{ '--row': place.row, '--col': place.col }} class={'cell' + (place.cut ? ' ' + place.cut : '') + (place.wide ? ' wide' : '') + (mine ? ' mine' : '') + (s.blocked ? ' is-blocked' : '') + (editing ? ' editing' : '') + (changed && s.by ? arrivedClass(s.by) : '')} role="listitem" aria-labelledby={'cell-' + t.id}>
      <h3 id={'cell-' + t.id}><a class="stretch" href={href('team/' + t.id)}><TeamGlyph id={t.id} size={20} /><span>{t.name}</span>{mine && <span class="sr-only"> (your team)</span>}</a></h3>
      {editing ? <StatusForm t={t} s={s} cls="cell-form" inputRef={input} saveLabel="Save the status" run={run} st={st} onDone={() => setEditing(false)} /> : <>
        <p key={'now' + s.at} class={'cell-now' + (s.now ? '' : ' placeholder') + fade}>{s.now ? keepTogether(s.now) : 'No status yet.'}</p>
        {s.blocked ? <p key={'blocked' + s.at} class={'cell-blocked' + fade}><Lockup state="blocked">Blocked: {s.blocked}</Lockup></p> : null}
        {(s.at || mine) && <div class="cell-by">
          <span>{s.at ? `${s.by ? s.by.name : 'Someone'}, ${ago(s.at)}` : ''}</span>
          {mine && <button ref={btn} type="button" class="btn text sm cell-act" onClick={() => setEditing(true)} aria-label={`${s.at ? 'Update' : 'Set'} ${t.name}'s status`}>{ICON.edit}{s.at ? 'Update' : 'Set the status'}</button>}
          <ActNote st={st} />
        </div>}
        <EditingNote list={editors} />
      </>}
    </article>
  );
}

function Panel() {
  const app = useApp(), teams = app.project.teams, at = panelLayout(teams.length);
  return (
    <div class={'panel ' + at.cls} role="list" aria-label="Teams">
      {teams.map((t, i) => <Cell key={t.id} t={t} place={at.cells[i]} />)}
      {at.sun && <span class="panel-sun" aria-hidden="true" />}
    </div>
  );
}

// ---------- What is waiting on this person's teams. A request nobody has taken can be taken right here.
// Each row: the thing itself, then one line on who and when.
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

// Shows only when something is waiting, or when the person hasn't picked a team yet.
function Waiting() {
  const app = useApp(), { ix } = app;
  const mine = app.myTeams;
  const forMe = Object.values(ix.requests).filter((q) => q.status !== 'resolved' && mine.includes(q.to)).sort((a, b) => a.created.localeCompare(b.created));
  const decisions = Object.values(ix.docs).filter((d) => d.kind === 'decision' && d.status === 'open' && !d.archived && (!d.teams.length || d.teams.some((t) => mine.includes(t))));
  const drafts = draftsToCheck(app);
  const blocked = app.project.teams.filter((t) => (ix.teams[t.id] || {}).blocked);
  const n = forMe.length + decisions.length + drafts.length + blocked.length;
  // What arrived while the page is open. A team blocked on something new counts as new.
  const ids = forMe.map((q) => 'q:' + q.id).concat(decisions.map((d) => 'd:' + d.id), drafts.map((d) => 'c:' + d.id), blocked.map((t) => 'b:' + t.id + ':' + ix.teams[t.id].blocked));
  const arrived = useArrived(ids);
  // The block rises in only when it appears after showing nothing. A remount with rows already there
  // (the layout switching at the 1180px breakpoint) doesn't count.
  const wasEmpty = useRef(false);
  if (mine.length && !n) { wasEmpty.current = true; return null; }
  return <WaitingList {...{ forMe, decisions, drafts, blocked, n, ids, arrived }} late={wasEmpty.current} />;
}

// Mounted only while something is waiting. When it appears after Waiting showed nothing, the whole
// block rises in once, and the rows it opened with don't rise again on their own.
function WaitingList({ forMe, decisions, drafts, blocked, n, ids, arrived, late: lateNow }) {
  const app = useApp(), { ix } = app;
  const mine = app.myTeams;
  const late = useRef(lateNow).current, opened = useRef(null);
  if (!opened.current) opened.current = new Set(late ? ids : []);
  const rise = (k) => (arrived.has(k) && !opened.current.has(k) ? 'entered' : undefined);
  return (
    <section class={'block waiting' + (late ? ' entered' : '')} aria-labelledby="wait-h">
      <div class="block-head"><h2 id="wait-h">Waiting on you</h2>{n > 0 && <b class="badge">{n}</b>}</div>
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

// ---------- What other people changed, newest first. Chat posts by one person fold into one line.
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
    // A dropped or renamed team's old chat stays in the index's channel list but isn't a channel any more.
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

const FEED_FIRST = 5;
// "Nothing new since your last visit 2 h ago", or "...on Dec 1" for older visits, and no time at all
// when the visit was seconds ago.
function sinceVisit(at) {
  const a = ago(at);
  return `Nothing new since your last visit${a === 'just now' ? '' : / ago$/.test(a) ? ' ' + a : ' on ' + a}`;
}
function Feed({ mode }) {
  const app = useApp();
  const [all, setAll] = useState(false);
  const week = new Date(Date.now() - 7 * 86400000).toISOString();
  const fresh = app.prevVisit ? changes(app, app.prevVisit) : [];
  // Nothing new since the last visit: show the last week instead, and say so. Home picks this once per
  // visit, so a change that lands while the page is open joins the week list instead of swapping it out.
  if (mode.current === null) mode.current = fresh.length ? 'since' : 'week';
  const showWeek = mode.current === 'week';
  const items = showWeek ? changes(app, week) : fresh;
  const shown = all ? items.slice(0, 40) : items.slice(0, FEED_FIRST);
  // A change that lands while the page is open rises in with the person's color; rows that Show more
  // reveals rise in together. Keys stay with their item, so a row moving down never replays either.
  const arrived = useArrived(items.map((i) => i.k));
  const [revealed, setRevealed] = useState(null);
  const more = () => { setRevealed(all ? null : new Set(items.slice(FEED_FIRST, 40).map((i) => i.k))); setAll(!all); };
  const cls = (i) => (arrived.has(i.k) ? 'entered' + arrivedClass(i.by) : revealed && revealed.has(i.k) ? 'entered' : undefined);
  return (
    <section class="block feed-block" aria-labelledby="feed-h">
      <div class="block-head"><h2 id="feed-h">{showWeek ? 'In the last week' : 'Since your last visit'}</h2>
        {app.prevVisit && <span class="quiet">{showWeek ? sinceVisit(app.prevVisit) : ago(app.prevVisit)}</span>}</div>
      {!items.length ? <Empty title="Nothing new from the other teams this week." /> : <>
        <ol class="feed">
          {shown.map((i) => <li key={i.k} class={cls(i)}><Avatar name={i.who} via={i.by && i.by.via} size={24} /><p><b>{i.who}</b> {i.text}</p><time dateTime={i.at}>{ago(i.at)}</time></li>)}
        </ol>
        {items.length > FEED_FIRST && <p class="feed-more"><button type="button" class="btn text sm" aria-expanded={all} onClick={more}>{all ? 'Show fewer' : `Show ${plural(Math.min(items.length, 40) - FEED_FIRST, 'more change')}`}</button></p>}
      </>}
    </section>
  );
}

// ---------- The page, in order of use: the two everyday actions, what's waiting on you, what changed,
// then the teams. Wide screens put what changed, the milestones, and the sun in a side column;
// narrower, everything stacks in that order and the sun comes last.
export function Home() {
  const app = useApp(), { ix, project } = app;
  const wide = useMedia('(min-width: 1181px)');
  const feedMode = useRef(null);
  const [writing, setWriting] = useState(false), [asking, setAsking] = useState(false);
  const first = ((app.me && app.me.name) || app.myName || '').split(' ')[0];
  const teams = (
    <section class="block teams" aria-labelledby="teams-h">
      <h2 id="teams-h">Teams</h2>
      <Panel />
    </section>
  );
  return (
    <main class="page home" id="main" tabindex="-1">
      <header class="home-head">
        <div class="home-title">
          <h1>{first ? `Hi, ${first}` : project.name}</h1>
          <p class="summary"><InlineEdit value={ix.meta.summary} live="summary" label="One line on what the project is building" placeholder="Add one line on what the project is building."
            onSave={(v) => app.api.op({ op: 'meta', summary: v })} show={(v) => v} /></p>
          <div class="home-actions">
            <button type="button" class="btn primary" onClick={() => setWriting(true)}>{ICON.notes}Write a progress note</button>
            <button type="button" class="btn text" onClick={() => setAsking(true)}>{ICON.request}Ask a team</button>
            <a class="quiet-link home-gh" href={`https://github.com/${project.repo}`} target="_blank" rel="noopener noreferrer">{ICON.github}Code on GitHub</a>
            <PageHere />
          </div>
        </div>
      </header>
      {wide ? (
        <div class="home-grid">
          <div class="home-main"><Waiting />{teams}</div>
          <div class="home-side"><Feed mode={feedMode} /><Milestones /><Sky /></div>
        </div>
      ) : <>
        <Waiting />
        <Feed mode={feedMode} />
        {teams}
        <Milestones />
        <Sky />
      </>}
      <NewDocDialog open={writing} onClose={() => setWriting(false)} kind="progress" />
      <NewRequestDialog open={asking} onClose={() => setAsking(false)} />
    </main>
  );
}
