// Find: jump to any team, doc, request, page, or quick new-note action by typing part of its name.
// Opens with "/" or Cmd/Ctrl+K. Active row highlight glides with real spring physics via `motion`.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { useApp, go } from './state.jsx';
import { TeamGlyph, ICON, IconBtn, team, useLeaving } from './ui.jsx';
import { ago } from './util.js';
import { readRecent, pushRecent, springGlide } from './motion.js';

const STATUS = { open: 'Open', claimed: 'In progress', resolved: 'Resolved' };

function highlight(text, words) {
  if (!words.length) return text;
  const esc = words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  const re = new RegExp(`(${esc})`, 'gi');
  return String(text).split(re).map((part, i) => (i % 2 ? <mark key={i} class="find-match">{part}</mark> : part));
}

function entries(app) {
  const out = [
    { group: 'Actions', title: 'Write a progress note', hint: 'Open a blank progress note right away', route: 'new/progress', icon: ICON.plus, action: true },
    { group: 'Actions', title: 'Write meeting notes', hint: 'Team updates, blockers, decisions, and action items', route: 'new/meeting', icon: ICON.plus, action: true },
    { group: 'Actions', title: 'Start a decision', hint: 'Options and what the club picked', route: 'new/decision', icon: ICON.plus, action: true },
    { group: 'Actions', title: 'Start a test record', hint: 'Setup, steps, pass check, and result', route: 'new/test', icon: ICON.plus, action: true },
    { group: 'Pages', title: 'Home', route: '', icon: ICON.home },
    { group: 'Pages', title: 'Inbox', route: 'inbox', icon: ICON.inbox },
    { group: 'Pages', title: 'Chat', hint: 'Everyone on the project', route: 'chat/all', icon: ICON.chat },
    { group: 'Pages', title: 'Requests', route: 'requests', icon: ICON.request },
    { group: 'Pages', title: 'Notes', route: 'notes', icon: ICON.notes },
    { group: 'Pages', title: 'Decisions', hint: 'Decision notes, open ones first', route: 'decisions', icon: ICON.decision },
    { group: 'Pages', title: 'Activity', hint: 'Counts for each team and person', route: 'activity', icon: ICON.activity },
    { group: 'Pages', title: 'Your profile', hint: 'Name, teams, light or dark, Connect Claude', route: 'me', icon: ICON.people },
  ];
  for (const t of app.project.teams) out.push({ group: 'Teams', title: t.name, hint: t.owns, route: 'team/' + t.id, icon: <TeamGlyph id={t.id} size={20} /> });
  for (const d of Object.values(app.ix.docs).filter((x) => !x.archived).sort((a, b) => b.updated.localeCompare(a.updated))) {
    out.push({ group: 'Notes', title: d.title, hint: `${app.project.kinds[d.kind]}, ${d.teams.map((x) => team(app, x).name).join(' and ') || 'all teams'}, edited ${ago(d.updated)}`, route: 'doc/' + d.id, icon: ICON.notes, text: d.excerpt || '' });
  }
  for (const q of Object.values(app.ix.requests).sort((a, b) => b.updated.localeCompare(a.updated))) {
    out.push({ group: 'Requests', title: q.title, hint: `${q.from ? team(app, q.from).name : 'Anyone'} asked ${q.to ? team(app, q.to).name : 'anyone'}. ${STATUS[q.status]}`, route: 'request/' + q.id, icon: ICON.request, text: q.text || '', forMe: q.status !== 'resolved' && app.myTeams.includes(q.to) });
  }
  return out;
}

export function Find({ open, onClose }) {
  const app = useApp();
  const [q, setQ] = useState('');
  const [at, setAt] = useState(0);
  const ref = useRef(null), input = useRef(null), list = useRef(null), hiRef = useRef(null), down = useRef(false);
  const hiReady = useRef(false);

  useLayoutEffect(() => {
    const d = ref.current; if (!d) return;
    if (open && !d.open) { setQ(''); setAt(0); hiReady.current = false; d.showModal(); if (input.current) input.current.focus(); }
    if (!open && d.open) d.close();
  }, [open]);

  const leaving = useLeaving(open, ref), showing = open || leaving;
  const all = useMemo(() => (showing ? entries(app) : []), [showing, app.ix]);
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const waiting = (e) => e.group === 'Requests' && e.forMe;
  const hits = useMemo(() => {
    if (!words.length) {
      const recentRoutes = readRecent();
      const byRoute = new Map(all.map((e) => [e.route, e]));
      const recent = recentRoutes.map((r) => byRoute.get(r)).filter(Boolean).slice(0, 3).map((e) => ({ ...e, group: 'Recent' }));
      const used = new Set(recent.map((e) => e.route));
      const waitList = all.filter((e) => waiting(e) && !used.has(e.route)).slice(0, 3).map((e) => ({ ...e, group: 'Waiting on your teams' }));
      waitList.forEach((e) => used.add(e.route));
      const noteList = all.filter((e) => e.group === 'Notes' && !used.has(e.route)).slice(0, 3).map((e) => ({ ...e, group: 'Edited lately' }));
      return [...recent, ...waitList, ...noteList, ...all.filter((e) => e.group === 'Teams')];
    }
    return all.map((e) => {
      const hay = (e.title + ' ' + (e.hint || '')).toLowerCase(), body = (e.text || '').toLowerCase();
      if (!words.every((w) => hay.includes(w) || body.includes(w))) return null;
      const score = (e.title.toLowerCase().startsWith(words[0]) ? 0 : 1) + (words.every((w) => hay.includes(w)) ? 0 : 2);
      return { ...e, score };
    }).filter(Boolean).sort((a, b) => a.score - b.score).slice(0, 30);
  }, [all, q]);
  useEffect(() => { setAt(0); }, [q]);

  // Gliding spring highlight follows active option on arrow keys and pointer hover.
  useLayoutEffect(() => {
    const hi = hiRef.current;
    const el = list.current && list.current.querySelector('[aria-selected="true"]');
    if (!hi) return;
    if (!el || !el.offsetHeight) { hi.style.opacity = '0'; hiReady.current = false; return; }
    el.scrollIntoView({ block: 'nearest' });
    springGlide(hi, el.offsetTop, el.offsetHeight, !hiReady.current);
    hiReady.current = true;
  }, [at, hits.length, showing, q]);

  const choose = (e) => { if (!e.action) pushRecent(e.route); onClose(); go(e.route); };
  const onKey = (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); setAt((a) => Math.min(hits.length - 1, a + 1)); }
    if (e.key === 'ArrowUp') { e.preventDefault(); setAt((a) => Math.max(0, a - 1)); }
    if (e.key === 'Enter' && hits[at]) { e.preventDefault(); choose(hits[at]); }
  };
  let last = '';
  return (
    <dialog ref={ref} class="dialog find" onClose={onClose} onCancel={(e) => { e.preventDefault(); onClose(); }} onPointerDown={(e) => { down.current = e.target === ref.current; }} onClick={(e) => { if (e.target === ref.current && down.current) onClose(); }} aria-label="Find">
      {showing && <>
        <div class="find-box">{ICON.search}<input ref={input} value={q} onInput={(e) => setQ(e.currentTarget.value)} onKeyDown={onKey} placeholder="Jump to a note, team, or request…"
          role="combobox" aria-expanded="true" aria-controls="find-list" aria-activedescendant={hits[at] ? 'find-' + at : undefined} aria-label="Find" /><IconBtn label="Close" onClick={onClose} cls="find-close">{ICON.x}</IconBtn></div>
        <ul class="find-list" id="find-list" role="listbox" ref={list}>
          <li ref={hiRef} class="find-hi" role="presentation" aria-hidden="true" />
          {hits.map((e, i) => {
            const head = e.group !== last ? e.group : null; last = e.group;
            return [
              head && <li key={'h' + head} class="find-group" role="presentation">{head}</li>,
              <li key={e.group + e.route} id={'find-' + i} role="option" aria-selected={i === at} class={i === at ? 'on' : ''} onMouseMove={() => setAt(i)} onClick={() => choose(e)}>
                {e.icon}<span><b>{highlight(e.title, words)}</b>{e.hint && <small>{e.hint}</small>}</span>
              </li>,
            ];
          })}
          {!hits.length && <li class="find-none" role="presentation">Nothing matches "{q}". Try a team name or a word from a note or request.</li>}
        </ul>
        <p class="find-foot" aria-hidden="true"><span><kbd>↑</kbd><kbd>↓</kbd> to move</span><span><kbd>Enter</kbd> to open</span><span><kbd>Esc</kbd> to close</span></p>
      </>}
    </dialog>
  );
}
