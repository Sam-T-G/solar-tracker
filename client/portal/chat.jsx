// Channels: Everyone, and one per team. A channel keeps one live room per month; earlier months load
// when asked. Sending, editing, reacting, and deleting go through the relay's API, so every message
// carries who really wrote it.
import { Fragment } from 'preact';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { useApp, useRoom, useYVersion, usePresence, useArrived, useLate, settled, setAware, href } from './state.jsx';
import { Avatar, Who, TeamGlyph, Composer, SkelRows, IconBtn, PageHere, Faces, ICON, team, saying, arrivedClass } from './ui.jsx';
import { clock, dayLabel, mdInline, debounce, plural, calm } from './util.js';
import { fileUrl } from './files.jsx';

const prevMonth = (m) => { const y = +m.slice(0, 4), mo = +m.slice(4); return mo === 1 ? `${y - 1}12` : `${y}${String(mo - 1).padStart(2, '0')}`; };
const monthName = (m) => new Date(+m.slice(0, 4), +m.slice(4) - 1, 1).toLocaleDateString([], { month: 'long', year: 'numeric' });
const GROUP_MS = 5 * 60000;
// Message text without markdown marks, for the one-line preview over the box.
const plainText = (t) => String(t || '').replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[*_`~#>]+/g, '').replace(/\s+/g, ' ').trim();

export function mentionables(app) {
  return [...Object.values(app.ix.people).map((p) => p.name), ...app.project.teams.map((t) => t.name), ...app.project.teams.map((t) => t.id), 'everyone'];
}

const reactedBy = (app, keys) => keys.map((k) => (k === app.me.key ? 'You' : (app.ix.people[k] || {}).name || 'Someone')).join(', ');

// rx: the reactions as shown (with this person's tap applied before the relay confirms it).
// A pill that shows up after the page settled pops in. When someone else's reaction changes a count,
// the number fades in; this person's own tap bumps the emoji instead (react() in Message does that).
function Reactions({ app, rx, react }) {
  const list = Object.entries(rx).filter(([, keys]) => keys.length);
  const late = useRef(null), prev = useRef(null), fades = useRef({});
  if (!late.current) late.current = new Map(list.map(([e]) => [e, false]));
  const was = prev.current || {};
  prev.current = {};
  for (const [e, keys] of list) {
    if (!late.current.has(e)) late.current.set(e, settled());
    const on = keys.includes(app.me.key), p = was[e];
    // Only this person can add or take back their own reaction, so a count that moved while their own
    // stayed put was someone else.
    if (p && p.n !== keys.length && p.on === on) fades.current[e] = (fades.current[e] || 0) + 1;
    prev.current[e] = { n: keys.length, on };
  }
  // An emoji that went to zero is forgotten, so if it comes back later it pops in like any new pill.
  for (const e of [...late.current.keys()]) if (!(rx[e] || []).length) late.current.delete(e);
  if (!list.length) return null;
  return (
    <div class="reactions">
      {list.map(([emoji, keys]) => {
        const who = reactedBy(app, keys), on = keys.includes(app.me.key), f = fades.current[emoji] || 0;
        return (
          <button key={emoji} type="button" data-e={emoji} class={'reaction' + (on ? ' on' : '') + (late.current.get(emoji) ? ' pop-in' : '')} aria-pressed={on}
            onClick={() => react(emoji)} title={who} aria-label={`${emoji} ${keys.length}: ${who}`}>
            <span class="rx-e">{emoji}</span><span key={f} class={f ? 'fade-in' : undefined}>{keys.length}</span>
          </button>
        );
      })}
    </div>
  );
}

// The reactions with an optimistic tap applied: opt is { emoji, on } for this person's key.
function applyTap(rx, opt, me) {
  if (!opt) return rx;
  const keys = (rx[opt.emoji] || []).filter((k) => k !== me);
  return { ...rx, [opt.emoji]: opt.on ? [...keys, me] : keys };
}

// A photo the chat bridge copied from Discord. It comes through the same members-only file route as a
// doc's photos, so it is fetched with the session and shown from a blob URL.
function ChatPhoto({ app, f }) {
  const [url, setUrl] = useState(null), [err, setErr] = useState(null);
  useEffect(() => { let live = true; fileUrl(app, f.holder, f.id).then((u) => live && setUrl(u), (e) => live && setErr(e.message)); return () => { live = false; }; }, [f.holder, f.id]);
  if (err) return <p class="quiet">{f.name}: {err}</p>;
  return <span class="msg-photo" style={f.w && f.h ? { aspectRatio: `${f.w} / ${f.h}` } : undefined}>{url && <img src={url} alt={f.name} loading="lazy" />}</span>;
}

function Message({ m, month, channel, grouped, focus, onReply, arrived }) {
  const app = useApp();
  const [editing, setEditing] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  // A message from Discord (the chat bridge) is changed in Discord, even when it's yours.
  const mine = m.author.key === app.me.key && m.author.via === 'person' && !(m.discord && m.discord.in);
  const html = useMemo(() => (m.deleted ? '' : mdInline(m.text, mentionables(app), app.myName)), [m.text, m.deleted, app.myName]);
  const ref = { channel, month, id: m.id };
  const act = (body) => app.api.op({ ...body, ...ref }).catch((e) => app.toast(`That didn't go through: ${e.message}`));
  const keep = useRef(null), self = useRef(null);
  // Phones have no hover: a tap on the message shows its actions, and a tap anywhere else hides them.
  const [tapped, setTapped] = useState(false);
  useEffect(() => { if (confirmDelete && keep.current) keep.current.focus(); }, [confirmDelete]);
  useEffect(() => {
    if (!tapped) return undefined;
    const off = (e) => { if (self.current && !self.current.contains(e.target)) setTapped(false); };
    document.addEventListener('pointerdown', off);
    return () => document.removeEventListener('pointerdown', off);
  }, [tapped]);
  // One tab stop per toolbar: Tab lands on the first button, and the arrow keys, Home, and End move
  // between the rest.
  const roving = (el) => { if (el) el.querySelectorAll('button').forEach((b, i) => { b.tabIndex = i ? -1 : 0; }); };
  const toolKeys = (e) => {
    const list = [...e.currentTarget.querySelectorAll('button')], at = list.indexOf(document.activeElement);
    if (at < 0) return;
    const next = e.key === 'ArrowRight' ? (at + 1) % list.length : e.key === 'ArrowLeft' ? (at - 1 + list.length) % list.length : e.key === 'Home' ? 0 : e.key === 'End' ? list.length - 1 : -1;
    if (next < 0) return;
    e.preventDefault(); list.forEach((b, i) => { b.tabIndex = i === next ? 0 : -1; }); list[next].focus();
  };
  const onTap = (e) => { if (matchMedia('(hover: none)').matches && !e.target.closest('a, button, textarea, input')) setTapped((t) => !t); };
  // A reaction shows as soon as it's tapped. Taps wait while one is still going to the relay, and a
  // failed one goes back the way it was (the snackbar says why).
  const [opt, setOpt] = useState(null);
  const inflight = useRef(false), tapN = useRef(0), optT = useRef(0);
  useEffect(() => () => clearTimeout(optT.current), []);
  const real = m.reactions || {};
  const rx = applyTap(real, opt, app.me.key);
  useEffect(() => { if (opt && (real[opt.emoji] || []).includes(app.me.key) === opt.on) setOpt(null); }, [real, opt]);
  const react = (emoji) => {
    if (inflight.current) return;
    const keys = rx[emoji] || [], on = keys.includes(app.me.key), n = ++tapN.current;
    // The pill that changed bumps once. A new pill pops in on its own, and a pill that goes away just goes.
    const pill = self.current && [...self.current.querySelectorAll('.reaction')].find((b) => b.dataset.e === emoji);
    const bump = pill && pill.querySelector('.rx-e');
    if (bump && !(on && keys.length === 1)) { bump.classList.remove('popped'); void bump.offsetWidth; bump.classList.add('popped'); }
    inflight.current = true;
    setOpt({ emoji, on: !on });
    app.api.op({ op: 'react', emoji, ...ref })
      // If the room never shows the change (someone took it back from another tab), stop showing ours.
      .then(() => { clearTimeout(optT.current); optT.current = setTimeout(() => { if (tapN.current === n) setOpt(null); }, 5000); })
      .catch((e) => { if (tapN.current === n) setOpt(null); app.toast(`That didn't go through: ${e.message}`); })
      .finally(() => { inflight.current = false; });
  };
  const cls = 'msg' + (grouped ? ' grouped' : '') + ((m.mentions || []).includes(app.me.key) ? ' mentions-me' : '') + (focus === m.id ? ' focus' : '')
    + (tapped ? ' tapped' : '') + (arrived ? ' entered' + (!mine && m.author.key !== app.me.key ? arrivedClass(m.author) : '') : '');
  return (
    <article ref={self} id={'m-' + m.id} class={cls} aria-label={`${m.author.name}, ${clock(m.at)}`} onClick={onTap}>
      <div class="msg-gutter">{grouped ? <time class="msg-time-hover" dateTime={m.at} title={new Date(m.at).toLocaleString()}>{clock(m.at)}</time> : <Avatar name={m.author.name} via={m.author.via} size={36} />}</div>
      <div class="msg-main">
        {!grouped && <p class="msg-head"><Who a={m.author} short /><time dateTime={m.at} title={new Date(m.at).toLocaleString()}>{clock(m.at)}</time></p>}
        {m.replyTo && <a class="quote" href={'#m-' + m.replyTo.id} onClick={(e) => { const t = document.getElementById('m-' + m.replyTo.id); if (t) { e.preventDefault(); t.scrollIntoView({ block: 'center', behavior: calm.matches ? 'auto' : 'smooth' }); t.classList.remove('flash'); void t.offsetWidth; t.classList.add('flash'); } }}>
          {ICON.reply}<b>{m.replyTo.name}</b><span>{m.replyTo.excerpt}</span></a>}
        {m.deleted ? <p class="deleted">Message deleted.</p>
          : editing ? <Composer initial={m.text} submitLabel="Save" autoFocus compact label="Edit your message" onCancel={() => setEditing(false)} onSend={async (text) => { await app.api.op({ op: 'message_edit', ...ref, text }); setEditing(false); }} />
            : <div class="msg-text"><span dangerouslySetInnerHTML={{ __html: html }} />{m.edited && <span class="edited" title={`Edited ${new Date(m.edited).toLocaleString()}`}>(edited)</span>}</div>}
        {!m.deleted && !editing && m.files && m.files.length > 0 && <div class="msg-photos">{m.files.map((f) => <ChatPhoto key={f.id} app={app} f={f} />)}</div>}
        <Reactions app={app} rx={rx} react={react} />
        {confirmDelete && <p class="confirm" role="alert">Delete this message for everyone? You can't undo this. <button type="button" class="btn danger sm" onClick={() => { act({ op: 'message_delete' }); setConfirmDelete(false); }}>Delete</button><button ref={keep} type="button" class="btn text sm" onClick={() => setConfirmDelete(false)}>Keep it</button></p>}
      </div>
      {!m.deleted && !editing && (
        <div class="msg-tools" role="toolbar" aria-label={`Actions for ${m.author.name}'s message`} ref={roving} onKeyDown={toolKeys}>
          {app.project.reactions.map((e) => {
            const on = (rx[e] || []).includes(app.me.key);
            return <button key={e} type="button" class="icon-btn react-quick" aria-pressed={on} aria-label={on ? `Take back ${e}` : `React ${e}`} title={on ? `Take back ${e}` : `React ${e}`} onClick={() => { react(e); setTapped(false); }}>{e}</button>;
          })}
          <span class="tools-gap" aria-hidden="true" />
          <IconBtn label="Reply" onClick={() => { onReply({ id: m.id, month, name: m.author.name, text: m.text }); setTapped(false); }}>{ICON.reply}</IconBtn>
          {mine && <IconBtn label="Edit" onClick={() => { setEditing(true); setTapped(false); }}>{ICON.edit}</IconBtn>}
          {mine && <IconBtn label="Delete" onClick={() => { setConfirmDelete(true); setTapped(false); }}>{ICON.trash}</IconBtn>}
        </div>
      )}
    </article>
  );
}

// One month of one channel. Day breaks stick to the top while their day scrolls past.
function MonthBlock({ channel, month, focus, lastRead, onReply, onCount, current }) {
  const app = useApp();
  const { room, synced } = useRoom(`p-chan-${channel}-${month}`);
  const msgs = room ? room.doc.getMap('messages') : null;
  const v = useYVersion(msgs);
  const list = useMemo(() => (msgs ? Object.values(msgs.toJSON()).sort((a, b) => a.at.localeCompare(b.at)) : []), [msgs, v]);
  useEffect(() => { onCount(month, list.length, synced, list.length ? list[list.length - 1] : null); }, [list.length, synced]);
  // A message someone else just sent gets a moment of their person color.
  const arrived = useArrived(list.map((m) => m.id), synced);
  // Messages that replace the loading rows fade in; a month that was already here shows at once.
  const skel = useRef(false);
  if (!synced && !list.length) { skel.current = true; return <SkelRows n={3} label={`Loading ${current ? 'messages' : monthName(month)}`} />; }
  let lastDay = '', lastAuthor = '', lastAt = 0, marked = false;
  return (
    <div class={'month' + (skel.current ? ' fade-in' : '')}>
      {!current && <p class="month-label">{monthName(month)}</p>}
      {list.map((m) => {
        const day = new Date(m.at).toDateString(), t = Date.parse(m.at);
        const newDay = day !== lastDay;
        const unreadMark = !marked && lastRead && m.at > lastRead && m.author.key !== app.me.key;
        if (unreadMark) marked = true;
        const grouped = !newDay && !unreadMark && lastAuthor === m.author.key + m.author.via && t - lastAt < GROUP_MS && !m.replyTo;
        lastDay = day; lastAuthor = m.author.key + m.author.via; lastAt = t;
        return (
          <Fragment key={m.id}>
            {newDay && <div class="day" role="separator" aria-label={dayLabel(m.at)}><span>{dayLabel(m.at)}</span></div>}
            {unreadMark && <div class="new-mark" role="separator" aria-label="New messages"><span>New</span></div>}
            <Message m={m} month={month} channel={channel} grouped={grouped} focus={focus} onReply={onReply} arrived={arrived.has(m.id)} />
          </Fragment>
        );
      })}
    </div>
  );
}

// The way back down. It rises in when it shows up after the page has settled (not when a linked
// message opens the channel scrolled up), and turns amber when new messages come in below.
function Jump({ missed, onClick }) {
  const late = useLate();
  return <button type="button" class={'jump' + (missed ? ' has-new' : '') + (late ? ' entered' : '')} onClick={onClick}>{ICON.arrowDown}{missed ? plural(missed, 'new message') : 'Jump to newest'}</button>;
}

// "Kai is typing…" fades in when someone starts. Who it names can change without another fade, and it
// goes away at once.
function Typers({ list }) {
  const late = useLate();
  return <span class={'typers' + (late ? ' fade-in' : '')}><Faces list={list} size={20} max={3} /><span>{saying(list, 'typing')}…</span></span>;
}

function ChanDot() {
  const late = useLate();
  return <span class={'chan-dot' + (late ? ' pop-in' : '')} aria-hidden="true" />;
}

export function Channel({ channel, focus }) {
  const app = useApp();
  const current = app.project.month;
  const known = ((app.ix.channels[channel] || {}).months || []).filter((m) => m < current);
  const [older, setOlder] = useState([]);           // earlier months the person asked to see, oldest first
  const [counts, setCounts] = useState({});
  const [reply, setReply] = useState(null);
  const [away, setAway] = useState(false);          // scrolled up far enough to need a way back down
  const [missed, setMissed] = useState(0);          // messages that came in while scrolled up
  const lastRead = useRef(((app.ix.seen[app.me.key] || {}).ch || {})[channel] || null).current;
  const scroller = useRef(null), inner = useRef(null), foot = useRef(null), atBottom = useRef(true), first = useRef(true), seenTotal = useRef(0);
  const { room } = useRoom(`p-chan-${channel}-${current}`);
  const others = usePresence(room).filter((p) => p.typing);
  const total = Object.values(counts).reduce((s, c) => s + c, 0);
  const toBottom = () => { const el = scroller.current; if (el) el.scrollTop = el.scrollHeight; atBottom.current = true; setAway(false); setMissed(0); };

  // Stay pinned to the newest message unless the person scrolled up to read.
  useEffect(() => {
    const el = scroller.current, box = inner.current; if (!el || !box) return undefined;
    const onScroll = () => {
      const gap = el.scrollHeight - el.scrollTop - el.clientHeight;
      atBottom.current = gap < 80;
      setAway(gap > 240);
      if (atBottom.current) setMissed(0);
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    const ro = new ResizeObserver(() => {
      if (first.current && total) {
        first.current = false;
        const target = focus && document.getElementById('m-' + focus);
        if (target) { target.scrollIntoView({ block: 'center' }); return; }
        el.scrollTop = el.scrollHeight; return;
      }
      if (atBottom.current) el.scrollTop = el.scrollHeight;
    });
    ro.observe(box); ro.observe(el);
    return () => { el.removeEventListener('scroll', onScroll); ro.disconnect(); };
  }, [total > 0]);

  // Count what arrives while the person is reading further up, for the "2 new messages" button.
  useEffect(() => {
    if (total > seenTotal.current && seenTotal.current && !atBottom.current) setMissed((n) => n + total - seenTotal.current);
    seenTotal.current = total;
  }, [total]);

  // Reading the channel marks it read (a moment after new messages arrive while it is open).
  const markRead = useMemo(() => debounce(() => { if (document.visibilityState === 'visible' && scroller.current && scroller.current.offsetParent) app.api.op({ op: 'seen', channel }).catch(() => {}); }, 1500), [channel]);
  useEffect(() => { markRead(); }, [total]);

  const setTyping = useMemo(() => {
    let t = 0;
    return (on) => { if (!room) return; const aw = room.provider.awareness; clearTimeout(t); setAware(aw, { typing: !!on }); if (on) t = setTimeout(() => setAware(aw, { typing: false }), 4000); };
  }, [room]);
  useEffect(() => { if (room) setAware(room.provider.awareness, { typing: false }); }, [room]);

  // Picking Reply puts the cursor in the message box, keeping anything already typed there.
  const startReply = (r) => { setReply(r); requestAnimationFrame(() => { const ta = foot.current && foot.current.querySelector('textarea'); if (ta) ta.focus(); }); };
  const onCount = (month, n) => setCounts((c) => (c[month] === n ? c : { ...c, [month]: n }));
  const nextOlder = (older.length ? prevMonth(older[0]) : prevMonth(current));
  const canLoadOlder = known.some((m) => m <= nextOlder);
  const where = channel === 'all' ? 'Everyone' : team(app, channel).name;
  const typers = [...new Map(others.map((o) => [o.name + o.via, o])).values()];
  const empty = total === 0 && counts[current] === 0 && !canLoadOlder;
  const hint = channel === 'all' ? 'Message everyone' : `Message ${where}`;
  return (
    <div class="channel">
      <div class="channel-scroll" ref={scroller} tabindex="0" aria-label={`Messages in ${where}`}>
        <div class="channel-inner" ref={inner}>
          {canLoadOlder && <button type="button" class="btn sm load-older" onClick={() => { const m = [...known].reverse().find((x) => x <= nextOlder); if (m) setOlder([m, ...older]); }}>Show {monthName([...known].reverse().find((x) => x <= nextOlder) || nextOlder)}</button>}
          {older.map((m) => <MonthBlock key={m} channel={channel} month={m} focus={focus} lastRead={lastRead} onReply={startReply} onCount={onCount} />)}
          <MonthBlock channel={channel} month={current} current focus={focus} lastRead={lastRead} onReply={startReply} onCount={onCount} />
          {empty && <p class="channel-empty">No messages yet.</p>}
        </div>
      </div>
      <div class="channel-foot" ref={foot}>
        {(away || missed > 0) && <Jump missed={missed} onClick={toBottom} />}
        <p class="typing" aria-live="polite">{typers.length ? <Typers list={typers} /> : ''}</p>
        {reply && <div class="replying entered">{ICON.reply}<span>Replying to <b>{reply.name}</b>: {plainText(reply.text).slice(0, 90)}</span><IconBtn label="Cancel the reply" onClick={() => setReply(null)}>{ICON.x}</IconBtn></div>}
        <Composer placeholder={reply ? `Reply to ${reply.name}` : hint} onTyping={setTyping}
          onSend={async (text) => { await app.api.op({ op: 'message', channel, text, replyTo: reply ? { id: reply.id, month: reply.month } : null }); setReply(null); toBottom(); }}
          onCancel={reply ? () => setReply(null) : undefined} />
      </div>
    </div>
  );
}

// The Everyone channel, with every channel one tap away in a row of tabs (on a phone this is the only
// way to the team channels without opening the menu). A channel with something new shows a dot.
export function ChatPage({ focus }) {
  const app = useApp();
  const seen = (app.ix.seen[app.me.key] || {}).ch || {};
  const myName = (app.ix.people[app.me.key] || {}).name || app.me.name;
  const unread = (ch) => { const c = app.ix.channels[ch]; return !!(c && c.last && c.lastBy !== myName && (!seen[ch] || c.last > seen[ch])); };
  const mine = app.myTeams || [];
  const teams = [...app.project.teams].sort((a, b) => (mine.includes(b.id) ? 1 : 0) - (mine.includes(a.id) ? 1 : 0));
  return (
    <main class="page chat-page" id="main" tabindex="-1">
      <header class="chat-head stage-1">
        <h1>Chat</h1>
        <PageHere />
      </header>
      <nav class="tabs chan-tabs stage-1" aria-label="Channels">
        <a href={href('chat/all')} class="on" aria-current="page">Everyone</a>
        {teams.map((t) => { const n = unread(t.id); return <a key={t.id} href={href('team/' + t.id)}><TeamGlyph id={t.id} size={16} />{t.name}{n && <><ChanDot /><span class="sr-only">, new messages</span></>}</a>; })}
      </nav>
      <Channel channel="all" focus={focus} />
    </main>
  );
}
