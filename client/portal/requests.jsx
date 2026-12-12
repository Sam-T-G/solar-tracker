// Requests: one team asks another for something (a measurement, a part, a review). Whoever takes it
// claims it so others see it is covered, then resolves it with a note and a link to the commit or issue.
// Every list and page answers the same three things first: who asked whom, who has it, and by when.
import { useEffect, useRef, useState } from 'preact/hooks';
import { useApp, useTyping, useArrived, liveWith, href, go } from './state.jsx';
import { Avatar, Who, TeamGlyph, TeamPicker, Dialog, Empty, Composer, Lockup, Options, PageHere, TypingLine, useAct, ActNote, BusyLabel, ICON, team, arrivedClass } from './ui.jsx';
import { mentionables } from './chat.jsx';
import { requestLine } from './discord.js';
import { ago, dateLabel, daysUntil, mdBlock, plural } from './util.js';

const STATUS = { open: ['open', 'Open'], claimed: ['claimed', 'In progress'], resolved: ['done', 'Resolved'] };

// A date this many days from today, as YYYY-MM-DD in this browser's calendar.
const inDays = (n) => { const d = new Date(); d.setDate(d.getDate() + n); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const weekday = (ymd) => { const [y, m, d] = ymd.split('-').map(Number); return new Date(y, m - 1, d).toLocaleDateString([], { weekday: 'long' }); };

// title and text start the form filled in, and onSent(request) replaces opening the new request (the
// section editor's Ask a team on a problem line, which stays on the note).
export function NewRequestDialog({ open, onClose, to: to0, title: title0 = '', text: text0 = '', onSent }) {
  const app = useApp();
  // A team never asks itself: From starts on one of this person's other teams, and picking the From
  // team as To moves From to another of their teams (or to no team).
  const firstFrom = (to) => app.myTeams.find((t) => t !== to) || '';
  const [from, setFromRaw] = useState(() => firstFrom(to0));
  const [to, setToRaw] = useState(to0 || '');
  const setFrom = (v) => { setFromRaw(v); if (v && v === to) setToRaw(''); };
  const setTo = (v) => { setToRaw(v); if (v && v === from) setFromRaw(firstFrom(v)); };
  useEffect(() => { if (open) { setFromRaw(firstFrom(to0)); setToRaw(to0 || ''); if (title0) { setTitle(title0); setText(text0); } } }, [open]);
  const [title, setTitle] = useState('');
  const [text, setText] = useState('');
  const [due, setDue] = useState('');
  const [run, st] = useAct();
  const send = (e) => {
    e.preventDefault();
    run(async () => { const q = await app.api.op({ op: 'request_create', from, to, title, text, due }); onClose(); setTitle(''); setText(''); setDue(''); if (onSent) onSent(q); else go('request/' + q.id); });
  };
  const quick = [[1, 'Tomorrow'], [3, weekday(inDays(3))], [7, 'In a week']];
  return (
    <Dialog open={open} onClose={onClose} title="Ask a team for something">
      <form class="form req-form" onSubmit={send}>
        <fieldset class="field">
          <legend>Which team are you asking?</legend>
          <TeamPicker value={to ? [to] : []} onChange={(v) => setTo(v[0] || '')} multiple={false} name="req-to" />
        </fieldset>
        <label class="field"><span>What do you need?</span><input value={title} onInput={(e) => setTitle(e.currentTarget.value)} maxLength={140} required placeholder="Motor shaft diameter for the M-002 coupler" /></label>
        <label class="field"><span>Details</span><textarea rows={3} value={text} onInput={(e) => setText(e.currentTarget.value)} maxLength={4000} placeholder="Why you need it and what you'll do with it. Type @ and a name to ask one person." /></label>
        <div class="field-row">
          <div class="field">
            <label for="req-due" class="field-label">Needed by</label>
            <input id="req-due" type="date" value={due} min={inDays(0)} onInput={(e) => setDue(e.currentTarget.value)} />
            <div class="due-quick" role="group" aria-label="Pick a date">
              {quick.map(([n, l]) => <button key={n} type="button" class={'due-chip' + (due === inDays(n) ? ' on' : '')} aria-pressed={due === inDays(n)} onClick={() => setDue(due === inDays(n) ? '' : inDays(n))}>{l}</button>)}
            </div>
          </div>
          <label class="field"><span>Asking for</span><select value={from} onChange={(e) => setFrom(e.currentTarget.value)}><option value="">No team, just me</option>{app.project.teams.filter((t) => t.id !== to).map((t) => <option key={t.id} value={t.id}>{t.name}{app.myTeams.includes(t.id) ? ' (yours)' : ''}</option>)}</select></label>
        </div>
        <p class="hint">{to ? `Everyone on ${team(app, to).name}` : 'Everyone on the team you pick'} gets it in their inbox{requestLine(app.project, to)}.</p>
        <div class="form-actions"><button type="button" class="btn text" onClick={onClose}>Cancel</button><button type="submit" class="btn primary" disabled={st.s === 'busy' || !to || to === from || !title.trim()}><BusyLabel busy={st.s === 'busy'} idle="Send the request" doing="Sending…" /></button></div>
        <ActNote st={st} />
      </form>
    </Dialog>
  );
}

function Route({ q, big }) {
  const app = useApp();
  const size = big ? 24 : 16;
  return (
    <span class={'route' + (big ? ' big' : '')}>
      {q.from ? <span class="tag"><TeamGlyph id={q.from} size={size} /><span>{team(app, q.from).name}</span></span> : <span class="tag none">{q.author.name}</span>}
      <span class="route-verb">asks</span>
      {/* A request whose team was dropped (PORTAL.md "Teams") has no To team: it is for anyone. */}
      {q.to ? <span class="tag"><TeamGlyph id={q.to} size={size} /><span>{team(app, q.to).name}</span></span> : <span class="tag none">anyone</span>}
    </span>
  );
}

// "Needed by Dec 9", with how far off it is: "in 4 days", "tomorrow", "today", "3 days late".
function due(q) {
  if (!q.due) return null;
  const ymd = String(q.due).slice(0, 10);
  const d = daysUntil(ymd);
  if (d === null) return null;
  const when = d < -1 ? `${-d} days late` : d === -1 ? '1 day late' : d === 0 ? 'today' : d === 1 ? 'tomorrow' : `in ${d} days`;
  return { date: dateLabel(ymd), when, late: d < 0 && q.status !== 'resolved', soon: d >= 0 && d <= 2 && q.status !== 'resolved', d };
}

// Request lifecycle stepper: Asked -> Taken -> Resolved.
const STEP_IDX = { open: 0, claimed: 1, resolved: 2 };
const STEPS = ['Asked', 'Taken', 'Resolved'];

function RequestStepper({ status, moved }) {
  const step = STEP_IDX[status] ?? 0;
  const scale = step === 0 ? 0 : step === 1 ? 0.5 : 1;
  return (
    <ol class={'req-stepper st-' + status} aria-label={`Request progress: ${STEPS[step]}`}>
      <span class="req-step-track" aria-hidden="true">
        <span class="req-step-fill" style={{ transform: `scaleX(${scale})` }} />
      </span>
      {STEPS.map((label, i) => {
        const done = i < step || (i === 2 && step === 2);
        const cur = i === step && step < 2;
        return (
          <li key={label} class={'req-step' + (done ? ' done' : cur ? ' now' : '') + (moved && i === step ? ' popped' : '')} aria-current={i === step ? 'step' : undefined}>
            <span class="req-step-dot" aria-hidden="true">{done ? ICON.check : null}</span>
            <span class="req-step-lbl">{label}</span>
          </li>
        );
      })}
    </ol>
  );
}

// Most urgent first: late, then the nearest date, then the rest by latest change.
export function byUrgency(a, b) {
  const da = a.due ? daysUntil(a.due) : null, db = b.due ? daysUntil(b.due) : null;
  if (da !== null && db !== null && da !== db) return da - db;
  if (da !== null && db === null) return -1;
  if (db !== null && da === null) return 1;
  return b.updated.localeCompare(a.updated);
}

// True once value has changed since the component mounted (and from then on). Key the element on the
// value and give it a class when this is true, so its animation plays once per real change and never
// on the first render.
function useMoved(value) {
  const r = useRef({ value, moved: false });
  if (r.current.value !== value) r.current = { value, moved: true };
  return r.current.moved;
}

function Holder({ q }) {
  const app = useApp();
  if (q.status === 'resolved' && q.resolved) return <span class="holder"><Avatar name={q.resolved.name} via={q.resolved.via} size={18} />Resolved by {q.resolved.key === app.me.key ? 'you' : q.resolved.name}</span>;
  if (q.status === 'claimed' && q.claim) return <span class="holder"><Avatar name={q.claim.name} via={q.claim.via} size={18} />{q.claim.key === app.me.key ? "You're on it" : `${q.claim.name} is on it`}</span>;
  return <span class="holder none">Nobody has taken it</span>;
}

// One request in a list: what's asked, who asked whom, who has it, and by when. The one thing to do
// next is right on the row: take it if it's for your team and nobody has it, resolve it if you have it.
// Who asked and when, and the reply count, are read out but not shown; the request page has them.
// unclaimedGroup: the row is under "Nobody has taken these", which already says who has it.
function RequestRow({ q, arrived, mine, onResolve, unclaimedGroup }) {
  const app = useApp();
  const [run, st] = useAct();
  const [glyph, word] = STATUS[q.status], dd = due(q);
  const mineClaim = q.status === 'claimed' && q.claim && q.claim.key === app.me.key;
  const canTake = q.status === 'open' && (!q.to || app.myTeams.includes(q.to));
  const replies = (q.replies || []).length;
  return (
    <li class={'req-item st-' + q.status + (arrived ? ' entered' + (mine ? '' : arrivedClass(q.author)) : '')}>
      <a class="row req-row" href={href('request/' + q.id)}>
        <Lockup state={glyph}><span class="sr-only">{word}</span></Lockup>
        <span class="row-main">
          <b>{q.title}</b>
          <small class="req-line">
            <Route q={q} />
            {!(unclaimedGroup && q.status === 'open') && <Holder q={q} />}
            <span class="req-meta-dim">{q.author.name}, {ago(q.created)}</span>
            {replies > 0 && <span class="req-meta-dim">{plural(replies, 'reply', 'replies')}</span>}
          </small>
        </span>
        {dd ? (
          <span class="row-side">
            <small class={'due' + (dd.late ? ' late' : dd.soon ? ' soon' : '')} title={`Needed by ${dd.date}`}>
              {dd.late ? <Lockup state="blocked">{dd.date}, {dd.when}</Lockup>
                : q.status === 'resolved' ? `Needed ${dd.date}`
                : <>By {dd.date}{dd.soon ? `, ${dd.when}` : ''}</>}
            </small>
          </span>
        ) : null}
      </a>
      {(canTake || mineClaim || st.s !== 'idle') && (
        <div class="req-act">
          {canTake && <button type="button" class="btn sm" disabled={st.s === 'busy'} onClick={() => run(() => app.api.op({ op: 'request_claim', id: q.id }), 'You took it')}>I'll take it</button>}
          {mineClaim && <button type="button" class="btn sm" onClick={() => onResolve(q)}>Resolve</button>}
          <ActNote st={st} />
        </div>
      )}
    </li>
  );
}

export function RequestList({ list, unclaimedGroup }) {
  const app = useApp();
  // The resolve dialog stays mounted once used, so closing it hands focus back to the row's button.
  const [resolving, setResolving] = useState(null), [open, setOpen] = useState(false);
  // A request someone else just sent gets a moment of their person color. Every request counts, not
  // just this list, so switching a filter doesn't light up rows that were there all along.
  const arrived = useArrived(Object.keys(app.ix.requests));
  return (
    <>
      <ul class="rows req-rows">
        {list.map((q) => <RequestRow key={q.id} q={q} unclaimedGroup={unclaimedGroup} arrived={arrived.has(q.id)} mine={q.author.key === app.me.key} onResolve={(q) => { setResolving(q); setOpen(true); }} />)}
      </ul>
      {resolving && <ResolveDialog q={app.ix.requests[resolving.id] || resolving} open={open} onClose={() => setOpen(false)} />}
    </>
  );
}

// A heading and its list, skipped when the list is empty.
export function RequestGroup({ title, list, id, unclaimed }) {
  if (!list.length) return null;
  return (
    <section class="req-group" aria-labelledby={id}>
      <h2 id={id}>{title} <span class="count">{list.length}</span></h2>
      <RequestList list={list} unclaimedGroup={unclaimed} />
    </section>
  );
}

export function RequestsPage() {
  const app = useApp();
  const mine = app.myTeams;
  const [view, setView] = useState(mine.length ? 'for' : 'all');
  const [asking, setAsking] = useState(false);
  const all = Object.values(app.ix.requests);
  const inView = (q, v) => (v === 'for' ? mine.includes(q.to) : v === 'from' ? mine.includes(q.from) || q.author.key === app.me.key : true);
  const pick = all.filter((q) => (view === 'resolved' ? q.status === 'resolved' : q.status !== 'resolved') && inView(q, view));
  const n = (v) => all.filter((q) => q.status !== 'resolved' && inView(q, v)).length;
  const open = pick.filter((q) => q.status === 'open').sort(byUrgency), going = pick.filter((q) => q.status === 'claimed').sort(byUrgency);
  return (
    <main class="page req-list-page" id="main" tabindex="-1">
      <header class="page-head req-list-head stage-1"><h1>Requests</h1>
        <div class="head-side"><PageHere /><button type="button" class="btn primary" onClick={() => setAsking(true)}>Ask a team</button></div></header>
      <div class="filters req-filters stage-1">
        <Options name="rv" label="Which requests" value={view} onChange={setView} options={[['for', 'For your teams', 'For us', n('for') || null], ['from', 'From your teams', 'From us', n('from') || null], ['all', 'All open', 'All', n('all') || null], ['resolved', 'Resolved', 'Resolved', null]]
          .map(([k, long, short, c]) => [k, <><span class="tab-long">{long}</span><span class="tab-short" aria-hidden="true">{short}</span>{c !== null && <span class="opt-n">{c}</span>}</>])} />
      </div>
      <div class="stage-2">
        {!pick.length ? (
          <Empty title={view === 'resolved' ? 'Nothing is resolved yet.' : view === 'for' ? 'Nothing open for your teams.' : view === 'from' ? 'Your teams have no open requests.' : 'No open requests.'}>
            {!mine.length && (view === 'for' || view === 'from') ? <>Pick your teams on <a href={href('me')}>your profile</a> to see their requests.</> : null}</Empty>
        ) : view === 'resolved' ? <RequestList list={pick.sort((a, b) => b.updated.localeCompare(a.updated))} />
          : <>
            <RequestGroup id="rq-open" title="Nobody has taken these" list={open} unclaimed />
            <RequestGroup id="rq-going" title="In progress" list={going} />
          </>}
      </div>
      <NewRequestDialog open={asking} onClose={() => setAsking(false)} />
    </main>
  );
}

function ResolveDialog({ q, open, onClose }) {
  const app = useApp();
  const [note, setNote] = useState(''), [link, setLink] = useState('');
  const [run, st] = useAct();
  useEffect(() => { if (open) { setNote(''); setLink(''); } }, [open, q.id]);
  const save = (e) => { e.preventDefault(); run(async () => { await app.api.op({ op: 'request_resolve', id: q.id, note, link }); onClose(); }); };
  return (
    <Dialog open={open} onClose={onClose} title="Resolve the request">
      <form class="form" onSubmit={save}>
        <p class="resolve-what"><b>{q.title}</b><br /><Route q={q} /></p>
        <label class="field"><span>What did you do?</span><textarea rows={3} value={note} onInput={(e) => setNote(e.currentTarget.value)} required maxLength={4000} placeholder="The shaft is 5 mm with a D cut, from the motor datasheet." /></label>
        <label class="field"><span>Link (optional)</span><input type="url" value={link} onInput={(e) => setLink(e.currentTarget.value)} placeholder="https://github.com/... (commit, issue, or doc)" /></label>
        <p class="hint">{q.author.key === app.me.key ? 'It moves to Resolved for everyone.' : `${q.author.name} gets your answer in their inbox.`}</p>
        <div class="form-actions"><button type="button" class="btn text" onClick={onClose}>Cancel</button><button type="submit" class="btn primary" disabled={st.s === 'busy' || !note.trim()}>Resolve</button></div>
        <ActNote st={st} />
      </form>
    </Dialog>
  );
}

export function RequestPage({ id }) {
  const app = useApp();
  const q = app.ix.requests[id];
  const [resolving, setResolving] = useState(false);
  const [run, st] = useAct();
  const typing = useTyping('req:' + id), replying = liveWith(app, 'typing', 'req:' + id);
  const arrived = useArrived(((q && q.replies) || []).map((r) => r.id));
  // Who has it, and the answer, fade in when they change on this page (someone takes it or resolves it).
  const statusMoved = useMoved(q ? q.status : '');
  const holderKey = q && q.status === 'claimed' && q.claim ? q.claim.key + q.claim.at : '';
  const holderMoved = useMoved(holderKey);
  const answerKey = q && q.status === 'resolved' && q.resolved ? q.resolved.at : '';
  const answerMoved = useMoved(answerKey);
  if (!q) return <main class="page" id="main" tabindex="-1"><Empty title="This request doesn't exist.">The link may point at a request in another project. <a href={href('requests')}>See all requests</a></Empty></main>;
  const act = (body, done) => run(() => app.api.op({ id, ...body }), done);
  const mineClaim = q.claim && q.claim.key === app.me.key;
  const [glyph] = STATUS[q.status], dd = due(q);
  const replies = q.replies || [];
  return (
    <main class="page narrow req-page" id="main" tabindex="-1">
      <div class="crumbs-row stage-1"><nav class="crumbs" aria-label="Breadcrumb"><a href={href('requests')}>Requests</a></nav><PageHere /></div>
      <article class="req-card stage-2">
        <header class="req-head">
          <Route q={q} big />
          <h1>{q.title}</h1>
        </header>
        <RequestStepper status={q.status} moved={statusMoved} />
        {q.text && <div class="prose req-text" dangerouslySetInnerHTML={{ __html: mdBlock(q.text, mentionables(app), app.myName) }} />}
        <dl class={'req-facts st-' + q.status} aria-label="Who has it and when it's needed">
          {q.status === 'resolved' && q.resolved && (
            <div><dt class="sr-only">Status</dt><dd><span class="holder"><Lockup state={glyph}>Resolved by {q.resolved.key === app.me.key ? 'you' : q.resolved.name}{q.resolved.via === 'agent' ? "'s agent" : ''}, {ago(q.resolved.at)}</Lockup></span></dd></div>
          )}
          {q.status === 'claimed' && q.claim && <div key={holderKey} class={holderMoved ? 'fade-in' : undefined}><dt class="sr-only">Who has it</dt><dd><span class="holder"><Avatar name={q.claim.name} via={q.claim.via} size={20} />{mineClaim ? "You're on it" : `${q.claim.name} is on it`}</span></dd></div>}
          {dd && <div><dt class="sr-only">Needed by</dt><dd><span class={dd.late ? 'late' : ''}>{dd.late ? <Lockup state="blocked">Needed {dd.date}, {dd.when}</Lockup> : `Needed by ${dd.date}, ${dd.when}`}</span></dd></div>}
          <div><dt class="sr-only">Asked by</dt><dd class="asked">Asked by <Who a={q.author} short />, {ago(q.created)}</dd></div>
        </dl>
        {q.status === 'resolved' && q.resolved && (q.resolved.note || q.resolved.link) && (
          <div key={answerKey} class={'req-answer' + (answerMoved ? ' entered' : '')}>
            <p class="req-answer-label"><Lockup state="done">Resolved answer</Lockup></p>
            {q.resolved.note && <div class="msg-text" dangerouslySetInnerHTML={{ __html: mdBlock(q.resolved.note, mentionables(app), app.myName) }} />}
            {q.resolved.link && <p class="req-answer-link"><a href={q.resolved.link} target="_blank" rel="noopener noreferrer">{q.resolved.link}</a></p>}
          </div>
        )}
        {/* One main button for where the request is: take an open one, resolve one you have. */}
        <div class="req-actions">
          {q.status === 'open' && <><button type="button" class="btn primary" disabled={st.s === 'busy'} onClick={() => act({ op: 'request_claim' }, 'You took it')}>I'll take it</button><button type="button" class="btn" onClick={() => setResolving(true)}>Resolve</button></>}
          {q.status === 'claimed' && <>
            <button type="button" class={'btn' + (mineClaim ? ' primary' : '')} onClick={() => setResolving(true)}>Resolve</button>
            {mineClaim ? <button type="button" class="btn text" disabled={st.s === 'busy'} onClick={() => act({ op: 'request_claim', release: true }, 'Released')}>Let someone else take it</button>
              : <button type="button" class="btn text" disabled={st.s === 'busy'} onClick={() => act({ op: 'request_claim' }, 'You took it')}>Take it over</button>}
          </>}
          {q.status === 'resolved' && <button type="button" class="btn text sm" disabled={st.s === 'busy'} onClick={() => act({ op: 'request_reopen' }, 'Reopened')}>Reopen it</button>}
          <ActNote st={st} />
        </div>
      </article>
      <section class="req-replies stage-3" aria-labelledby="rep-h">
        <h2 id="rep-h" class={replies.length ? '' : 'sr-only'}>{replies.length ? plural(replies.length, 'reply', 'replies') : 'Replies'}</h2>
        {replies.length ? <ol class="req-thread">{replies.map((r) => (
          <li key={r.id} class={'reply' + (arrived.has(r.id) ? ' entered' + (r.author.key !== app.me.key ? arrivedClass(r.author) : '') : '')}><Avatar name={r.author.name} via={r.author.via} size={32} /><div><p class="reply-head"><Who a={r.author} short /><time dateTime={r.at} title={new Date(r.at).toLocaleString()}>{ago(r.at)}</time></p>
            <div class="msg-text" dangerouslySetInnerHTML={{ __html: mdBlock(r.text, mentionables(app), app.myName) }} /></div></li>
        ))}</ol> : null}
        <TypingLine list={replying} />
        <Composer placeholder="Write a reply" label="Reply" submitLabel="Reply" onTyping={typing} onSend={(text) => app.api.op({ op: 'request_reply', id, text })} />
      </section>
      <ResolveDialog q={q} open={resolving} onClose={() => setResolving(false)} />
    </main>
  );
}
