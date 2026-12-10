// Find: jump to any team, doc, request, or page by typing part of its name. Opens with "/" or Cmd/Ctrl+K.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { useApp, go } from './state.jsx';
import { TeamGlyph, ICON, IconBtn, team, useLeaving } from './ui.jsx';
import { ago } from './util.js';

const STATUS = { open: 'Open', claimed: 'In progress', resolved: 'Resolved' };

function entries(app) {
  const out = [
    { group: 'Pages', title: 'Home', route: '', icon: ICON.home },
    { group: 'Pages', title: 'Inbox', route: 'inbox', icon: ICON.inbox },
    { group: 'Pages', title: 'Chat', hint: 'Everyone on the project', route: 'chat/all', icon: ICON.chat },
    { group: 'Pages', title: 'Requests', route: 'requests', icon: ICON.request },
    { group: 'Pages', title: 'Notes', route: 'notes', icon: ICON.notes },
    { group: 'Pages', title: 'Decisions', hint: 'Decision notes, open ones first', route: 'decisions', icon: ICON.decision },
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
  const ref = useRef(null), input = useRef(null), list = useRef(null), down = useRef(false);
  useLayoutEffect(() => {
    const d = ref.current; if (!d) return;
    if (open && !d.open) { setQ(''); setAt(0); d.showModal(); if (input.current) input.current.focus(); }
    if (!open && d.open) d.close();
  }, [open]);
  // While it fades out after closing, it keeps showing what it showed.
  const leaving = useLeaving(open, ref), showing = open || leaving;
  const all = useMemo(() => (showing ? entries(app) : []), [showing, app.ix]);
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  // With nothing typed: open requests for your teams first (the thing most often waiting), then the
  // five notes edited last, then pages and teams.
  const waiting = (e) => e.group === 'Requests' && e.forMe;
  const hits = !words.length ? all.filter(waiting).slice(0, 3).map((e) => ({ ...e, group: 'Waiting on your teams' }))
    .concat(all.filter((e) => e.group === 'Notes').slice(0, 5).map((e) => ({ ...e, group: 'Edited lately' })), all.filter((e) => e.group !== 'Requests' && e.group !== 'Notes'))
    : all.map((e) => {
      const hay = (e.title + ' ' + (e.hint || '')).toLowerCase(), body = (e.text || '').toLowerCase();
      if (!words.every((w) => hay.includes(w) || body.includes(w))) return null;
      const score = (e.title.toLowerCase().startsWith(words[0]) ? 0 : 1) + (words.every((w) => hay.includes(w)) ? 0 : 2);
      return { ...e, score };
    }).filter(Boolean).sort((a, b) => a.score - b.score).slice(0, 30);
  useEffect(() => { setAt(0); }, [q]);
  useEffect(() => { const el = list.current && list.current.querySelector('[aria-selected="true"]'); if (el) el.scrollIntoView({ block: 'nearest' }); }, [at]);
  const choose = (e) => { onClose(); go(e.route); };
  const onKey = (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); setAt((a) => Math.min(hits.length - 1, a + 1)); }
    if (e.key === 'ArrowUp') { e.preventDefault(); setAt((a) => Math.max(0, a - 1)); }
    if (e.key === 'Enter' && hits[at]) { e.preventDefault(); choose(hits[at]); }
  };
  let last = '';
  return (
    <dialog ref={ref} class="dialog find" onClose={onClose} onCancel={(e) => { e.preventDefault(); onClose(); }} onPointerDown={(e) => { down.current = e.target === ref.current; }} onClick={(e) => { if (e.target === ref.current && down.current) onClose(); }} aria-label="Find">
      {showing && <>
        <div class="find-box">{ICON.search}<input ref={input} value={q} onInput={(e) => setQ(e.currentTarget.value)} onKeyDown={onKey} placeholder="Find a team, note, or request"
          role="combobox" aria-expanded="true" aria-controls="find-list" aria-activedescendant={hits[at] ? 'find-' + at : undefined} aria-label="Find" /><IconBtn label="Close" onClick={onClose} cls="find-close">{ICON.x}</IconBtn></div>
        <ul class="find-list" id="find-list" role="listbox" ref={list}>
          {hits.map((e, i) => {
            const head = e.group !== last ? e.group : null; last = e.group;
            return [
              head && <li key={'h' + head} class="find-group" role="presentation">{head}</li>,
              <li key={e.group + e.route} id={'find-' + i} role="option" aria-selected={i === at} class={i === at ? 'on' : ''} onMouseMove={() => setAt(i)} onClick={() => choose(e)}>
                {e.icon}<span><b>{e.title}</b>{e.hint && <small>{e.hint}</small>}</span>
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
