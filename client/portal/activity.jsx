// Activity (#/activity, #/activity/<person key>): what each person and team did, from the relay's
// contribution metrics (GET /api/p/<project>/metrics, lib/metrics.mjs, PORTAL.md "Metrics").
// Everyone on the project sees everyone's counts. No score and no ranks: counts and times, sortable.
import { useEffect, useMemo, useState } from 'preact/hooks';
import { useApp, href } from './state.jsx';
import { Avatar, TeamGlyph, Empty, SkelRows, useAct, ActNote, Options, ICON, team } from './ui.jsx';
import { ago, dateLabel, plural } from './util.js';

const DAY = 86400000;
export const addDays = (ymd, n) => new Date(Date.parse(ymd + 'T12:00:00Z') + n * DAY).toISOString().slice(0, 10);
export function fmtDur(ms) {
  if (ms == null) return 'None';
  const m = Math.round(ms / 60000);
  if (m < 60) return `${Math.max(1, m)} min`;
  const h = Math.round(ms / 3600000);
  if (h < 48) return `${h} h`;
  return `${Math.round(ms / DAY)} days`;
}
const n0 = (n) => Number(n || 0).toLocaleString();

const RANGES = [['7', 'Last 7 days'], ['30', 'Last 30 days'], ['term', 'This term'], ['custom', 'Custom']];
// The person table's columns. dur: shown as a time.
export const COLS = [
  { k: 'active_days', label: 'Active days' },
  { k: 'notes', label: 'Notes' },
  { k: 'words', label: 'Words' },
  { k: 'comments', label: 'Comments' },
  { k: 'chat', label: 'Chat messages' },
  { k: 'discord_updates', label: 'Discord updates' },
  { k: 'requests_resolved', label: 'Requests resolved' },
  { k: 'resolve_median_ms', label: 'Median time to resolve', dur: true },
  { k: 'drafts_checked', label: 'Drafts checked' },
  { k: 'questions_answered', label: 'Questions answered' },
];
const WIDE_COLS = ['active_days', 'notes', 'words', 'chat', 'requests_resolved', 'discord_updates'];
const PHONE_COLS = ['active_days', 'notes', 'chat'];

// The range as query params, from the picker's state.
function rangeParams(r, today) {
  if (r.r === '7') return `from=${addDays(today, -6)}&to=${today}`;
  if (r.r === 'term') return `from=first&to=${today}`;
  if (r.r === 'custom' && r.from && r.to) return `from=${r.from}&to=${r.to}`;
  return `from=${addDays(today, -29)}&to=${today}`;
}
const RKEY = 'activity-range';
function useRange() {
  const [r, setR] = useState(() => { try { return JSON.parse(sessionStorage.getItem(RKEY)) || { r: '30' }; } catch { return { r: '30' }; } });
  const set = (next) => { setR(next); try { sessionStorage.setItem(RKEY, JSON.stringify(next)); } catch { /* private mode */ } };
  return [r, set];
}
function useMetrics(app, query) {
  const [st, setSt] = useState({ data: null, error: '' });
  useEffect(() => {
    let stop = false;
    setSt((s) => ({ data: s.data, error: '' }));
    app.api.get('/metrics?' + query).then((data) => !stop && setSt({ data, error: '' })).catch((e) => !stop && setSt((s) => ({ data: s.data, error: e.message })));
    return () => { stop = true; };
  }, [query]);
  return st;
}
function useNarrow(q = '(max-width: 1100px)') {
  const [on, setOn] = useState(() => matchMedia(q).matches);
  useEffect(() => { const m = matchMedia(q), f = () => setOn(m.matches); m.addEventListener('change', f); return () => m.removeEventListener('change', f); }, [q]);
  return on;
}

function RangePicker({ r, setR, today }) {
  return (
    <div class="act-range">
      <Options value={r.r} onChange={(k) => setR(k === 'custom' ? { r: k, from: r.from || addDays(today, -29), to: r.to || today } : { r: k })} options={RANGES} label="Dates" name="act-range" />
      {r.r === 'custom' && (
        <div class="act-dates">
          <label class="field"><span>From</span><input type="date" value={r.from} max={r.to || today} onChange={(e) => e.currentTarget.value && setR({ ...r, from: e.currentTarget.value })} /></label>
          <label class="field"><span>To</span><input type="date" value={r.to} min={r.from} max={today} onChange={(e) => e.currentTarget.value && setR({ ...r, to: e.currentTarget.value })} /></label>
        </div>
      )}
    </div>
  );
}

// A small line of actions per day with a baseline and soft area fill. Draws in once on load.
export function Spark({ series, label }) {
  const w = 128, h = 32, base = h - 3, max = Math.max(1, ...series), step = series.length > 1 ? w / (series.length - 1) : 0;
  const pts = series.map((v, i) => `${(i * step).toFixed(1)},${(base - (v / max) * (base - 4)).toFixed(1)}`).join(' ');
  const line = series.length > 1 ? pts : `0,${base} ${w},${base}`;
  const area = series.length > 1 ? `0,${base} ${pts} ${w},${base}` : '';
  return (
    <svg class="spark" viewBox={`0 0 ${w} ${h}`} width={w} height={h} role="img" aria-label={label}>
      <line x1="0" x2={w} y1={base} y2={base} class="spark-base" />
      {area && <polygon points={area} class="spark-area" />}
      <polyline points={line} pathLength="1" class="spark-draw" />
    </svg>
  );
}

function TeamRows({ app, data }) {
  return (
    <section class="act-sec" aria-labelledby="act-teams-h">
      <h2 id="act-teams-h">Teams</h2>
      <ul class="act-teams">
        {data.rows.map((t) => (
          <li key={t.team} class="act-team">
            <a class="act-team-name" href={href('team/' + t.team)}><TeamGlyph id={t.team} size={20} /><b>{team(app, t.team).name}</b></a>
            <dl class="act-team-facts">
              <div><dt>Notes</dt><dd>{n0(t.notes)}</dd></div>
              <div><dt>Discord updates</dt><dd>{n0(t.discord_updates)}</dd></div>
              <div><dt>Requests resolved</dt><dd>{n0(t.requests_resolved)}</dd></div>
              <div><dt>Active people</dt><dd>{n0(t.active_people)}</dd></div>
            </dl>
            <Spark series={t.series} label={`${team(app, t.team).name}: ${plural(t.events, 'action')} from ${dateLabel(data.from)} to ${dateLabel(data.to)}`} />
          </li>
        ))}
      </ul>
    </section>
  );
}

const nameOf = (r) => r.name || 'Left the project';
const cell = (c, r) => (c.dur ? fmtDur(r[c.k]) : n0(r[c.k]));
// The table as CSV, every column, in the order shown.
export function toCsv(app, rows) {
  const q = (s) => (/[",\n]/.test(String(s)) ? `"${String(s).replace(/"/g, '""')}"` : String(s));
  const head = ['Name', 'Teams', ...COLS.map((c) => (c.dur ? c.label + ' (hours)' : c.label))];
  const body = rows.map((r) => [nameOf(r), (r.teams || []).map((t) => team(app, t).name).join('; '), ...COLS.map((c) => (c.dur ? (r[c.k] == null ? '' : (r[c.k] / 3600000).toFixed(1)) : r[c.k] || 0))]);
  return [head, ...body].map((l) => l.map(q).join(',')).join('\n') + '\n';
}

function PeopleTable({ app, data }) {
  const narrow = useNarrow();
  const [sort, setSort] = useState({ k: 'active_days', dir: -1 });
  const [picked, setPicked] = useState(() => (narrow ? PHONE_COLS : WIDE_COLS));
  const [userPicked, setUserPicked] = useState(false);
  const [copy, copySt] = useAct();
  useEffect(() => { if (!userPicked) setPicked(narrow ? PHONE_COLS : WIDE_COLS); }, [narrow, userPicked]);
  const cols = COLS.filter((c) => picked.includes(c.k));
  const toggleCol = (k) => {
    setUserPicked(true);
    setPicked((p) => (p.includes(k) ? p.filter((x) => x !== k) : COLS.map((x) => x.k).filter((x) => x === k || p.includes(x))));
  };
  const rows = useMemo(() => {
    const val = (r) => (sort.k === 'name' ? nameOf(r).toLowerCase() : r[sort.k] == null ? -1 : r[sort.k]);
    return [...data.rows].sort((a, b) => { const x = val(a), y = val(b), c = x < y ? -1 : x > y ? 1 : 0; return c ? c * sort.dir : nameOf(a).localeCompare(nameOf(b)); });
  }, [data, sort]);
  const by = (k) => setSort((s) => (s.k === k ? { k, dir: -s.dir } : { k, dir: k === 'name' ? 1 : -1 }));
  const th = (k, label) => (
    <th key={k} scope="col" aria-sort={sort.k === k ? (sort.dir > 0 ? 'ascending' : 'descending') : undefined}>
      <button type="button" class="act-sort" onClick={() => by(k)}>{label}{sort.k === k && <span aria-hidden="true">{sort.dir > 0 ? ' ↑' : ' ↓'}</span>}</button>
    </th>
  );
  return (
    <section class="act-sec" aria-labelledby="act-people-h">
      <div class="act-sec-head">
        <h2 id="act-people-h">People</h2>
        <span class="act-copy"><button type="button" class="btn sm" onClick={() => copy(() => navigator.clipboard.writeText(toCsv(app, rows)), 'Copied')}>Copy as CSV</button><ActNote st={copySt} /></span>
      </div>
      <details class="fold act-cols">
        <summary>Columns ({cols.length} of {COLS.length})</summary>
        <div class="act-col-list">
          {COLS.map((c) => (
            <label key={c.k} class="check"><input type="checkbox" checked={picked.includes(c.k)} onChange={() => toggleCol(c.k)} />{c.label}</label>
          ))}
        </div>
      </details>
      <div class="act-table-wrap">
        <table class="act-table">
          <thead><tr>{th('name', 'Name')}{cols.map((c) => th(c.k, c.label))}</tr></thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.key}>
                <th scope="row"><a class="act-who" href={href('activity/' + r.key)}><Avatar name={nameOf(r)} size={24} /><span><b>{nameOf(r)}</b>{r.teams && r.teams.length > 0 && <span class="act-who-teams">{r.teams.map((t) => <span key={t} class="act-who-team" title={team(app, t).name}><TeamGlyph id={t} size={13} /><span>{team(app, t).name}</span></span>)}</span>}</span></a></th>
                {cols.map((c) => <td key={c.k}>{cell(c, r)}</td>)}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

const anything = (d) => d && (d.totals.events > 0 || d.totals.active_people > 0 || d.rows.some((r) => r.events > 0 || r.active_days > 0));

export function ActivityPage({ person }) {
  const app = useApp(), today = app.project.today;
  const [r, setR] = useRange();
  const q = rangeParams(r, today);
  const teams = useMetrics(app, q + '&by=team'), people = useMetrics(app, q + '&by=person');
  if (person) return <PersonPage app={app} k={person} r={r} setR={setR} q={q} people={people} />;
  const error = teams.error || people.error;
  const ready = teams.data && people.data;
  const back = ready && people.data.backfilled.length ? people.data.backfilled[people.data.backfilled.length - 1] : null;
  return (
    <main class="page act-page" id="main" tabindex="-1">
      <header class="page-head stage-1"><div><h1>Activity</h1>
        <p class="lede">Counts of what each person and team did here and in #updates. Only counts and times are recorded, never what anyone wrote.</p></div></header>
      <div class="stage-1"><RangePicker r={r} setR={setR} today={today} /></div>
      {error && <p class="act-error" role="alert">{error}</p>}
      <div class="stage-2">
        {!ready ? <SkelRows n={4} label="Loading activity…" />
          : !anything(people.data) ? <Empty title="Nothing recorded in these dates yet." />
          : <>
            <TeamRows app={app} data={teams.data} />
            <PeopleTable app={app} data={people.data} />
            {back && <p class="hint">Counts up to {dateLabel(back)} were rebuilt from older posts, so word counts for those days are approximate.</p>}
          </>}
      </div>
    </main>
  );
}

// One person: a 12-week strip of the days they were active, and their counts grouped into four cards.
const FACT_GROUPS = [
  ['Writing', [
    ['active_days', 'Active days'], ['notes', 'Notes'], ['words', 'Words written'], ['words_removed', 'Words removed'],
    ['docs_touched', 'Docs worked on'], ['comments', 'Comments'], ['photos', 'Photos added'], ['files', 'Files added'],
  ]],
  ['Chat and mentions', [
    ['chat', 'Chat messages'], ['replies', 'Replies in chat'], ['reactions_given', 'Reactions given'], ['reactions_received', 'Reactions received'],
    ['mentions_given', 'Mentions of others'], ['mentions_received', 'Times mentioned'],
  ]],
  ['Requests and decisions', [
    ['requests_created', 'Requests asked'], ['requests_claimed', 'Requests taken'], ['requests_resolved', 'Requests resolved'], ['resolve_median_ms', 'Median time to resolve', true],
    ['requests_reopened', 'Requests reopened'], ['requests_replied', 'Request replies'],
    ['decided', 'Decisions decided'], ['tests_passed', 'Tests passed'], ['tests_failed', 'Tests failed'], ['published', 'Published to the repo'],
  ]],
  ['Discord and agents', [
    ['status_updates', 'Team status updates'], ['blocked_cleared', 'Blocks cleared'],
    ['discord_updates', 'Discord updates'], ['questions_asked', 'Questions asked'], ['questions_answered', 'Questions answered'],
    ['drafts_checked', 'Drafts checked'], ['agent_actions', 'Changes made by their agents'],
  ]],
];
const DAY_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
function PersonPage({ app, k, r, setR, q, people }) {
  const today = app.project.today, from12 = addDays(today, -83);
  const cal = useMetrics(app, `from=${from12}&to=${today}&by=day&person=${k}`);
  const [showZero, setShowZero] = useState(false);
  const row = people.data && people.data.rows.find((x) => x.key === k);
  const profile = app.ix.people[k];
  const name = (profile && profile.name) || (row && row.name) || 'Left the project';
  const days = cal.data ? cal.data.rows : [];
  const activeN = days.filter((d) => d.active_people > 0).length;
  const range = RANGES.find(([x]) => x === r.r)[1];
  const firstDow = days.length ? new Date(days[0].day + 'T12:00:00Z').getUTCDay() : 0;
  const rowLabels = Array.from({ length: 7 }, (_, i) => (i % 2 === 1 ? DAY_SHORT[(firstDow + i) % 7].slice(0, 1) : ''));
  const hasVal = (f, dur) => (row ? (dur ? row[f] != null : Number(row[f] || 0) > 0) : false);
  const groups = row ? FACT_GROUPS.map(([title, list]) => [title, showZero ? list : list.filter(([f, , dur]) => hasVal(f, dur))]).filter(([, list]) => list.length > 0) : [];
  const hiddenZero = row ? FACT_GROUPS.flatMap(([, list]) => list).some(([f, , dur]) => !hasVal(f, dur)) : false;
  return (
    <main class="page narrow act-page" id="main" tabindex="-1">
      <p class="crumbs stage-1"><a href={href('activity')}>Activity</a></p>
      <header class="me-head act-person-head stage-1">
        <Avatar name={name} size={48} />
        <div><h1>{name}</h1>
          <p class="quiet">{row && row.last_active ? <>Last active <time dateTime={row.last_active} title={new Date(row.last_active.length > 10 ? row.last_active : row.last_active + 'T12:00:00').toLocaleString()}>{row.last_active.length > 10 ? ago(row.last_active) : dateLabel(row.last_active)}</time></> : 'No activity recorded yet'}</p></div>
      </header>
      {(people.error || cal.error) && <p class="act-error" role="alert">{people.error || cal.error}</p>}
      <section class="act-sec stage-2" aria-labelledby="act-cal-h">
        <div class="act-sec-head">
          <h2 id="act-cal-h">Active days, last 12 weeks</h2>
          {cal.data && <span class="quiet num">Active on {activeN} of the last {days.length} days</span>}
        </div>
        {!cal.data ? <SkelRows n={1} label="Loading active days…" /> : (
          <div class="act-cal-wrap">
            <span class="act-cal-days" aria-hidden="true">{rowLabels.map((l, i) => <span key={i}>{l}</span>)}</span>
            <div class="act-cal" role="img" aria-label={`Active on ${activeN} of the last ${days.length} days`}>
              {days.map((d, idx) => <span key={d.day} class={'act-day' + (d.active_people > 0 ? ' on cal-anim' : '')} style={d.active_people > 0 ? { '--cal-d': `${Math.min(11, Math.floor(idx / 7)) * 22}ms` } : undefined} title={`${dateLabel(d.day)}: ${d.active_people > 0 ? 'active' : 'not active'}`} />)}
            </div>
          </div>
        )}
      </section>
      <section class="act-sec stage-3" aria-labelledby="act-counts-h">
        <div class="act-sec-head">
          <h2 id="act-counts-h">{people.data ? `${dateLabel(people.data.from)} to ${dateLabel(people.data.to)}` : range}</h2>
          {hiddenZero && (
            <button type="button" class="btn text sm quiet-link" onClick={() => setShowZero(!showZero)}>
              {showZero ? 'Hide zero counts' : 'Show all counts'}
            </button>
          )}
        </div>
        <RangePicker r={r} setR={setR} today={today} />
        {!people.data ? <SkelRows n={3} label="Loading counts…" />
          : !row || !(row.events > 0 || row.active_days > 0) ? <Empty title="Nothing recorded in these dates yet." />
          : <div class="act-groups">
            {groups.map(([title, list]) => (
              <div key={title} class="act-group-card">
                <h3>{title}</h3>
                <dl class="facts act-facts">
                  {list.map(([f, l, dur]) => <div key={f}><dt>{l}</dt><dd class={hasVal(f, dur) ? undefined : 'is-zero'}>{dur ? fmtDur(row[f]) : n0(row[f])}</dd></div>)}
                </dl>
              </div>
            ))}
          </div>}
      </section>
    </main>
  );
}

// Profile: one line about your own week, linking to your Activity page.
export function WeekLine() {
  const app = useApp(), today = app.project.today;
  const { data } = useMetrics(app, `from=${addDays(today, -6)}&to=${today}&by=person&person=${app.me.key}`);
  const row = data && data.rows.find((x) => x.key === app.me.key);
  const parts = row ? [row.notes && plural(row.notes, 'note'), row.words && plural(row.words, 'word'), row.chat && plural(row.chat, 'chat message'), row.comments && plural(row.comments, 'comment'), row.requests_resolved && plural(row.requests_resolved, 'request resolved', 'requests resolved')].filter(Boolean) : [];
  return <p class="hint act-week"><a href={href('activity/' + app.me.key)}>Your activity this week</a>: {!data ? '…' : parts.length ? parts.join(', ') + '.' : 'nothing yet.'}</p>;
}
