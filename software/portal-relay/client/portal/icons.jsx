// Optically balanced 24x24 UI icons from lucide (tree-shaken named IconNode imports),
// rendered cleanly in Preact without framework peer-dependency friction.
// Bespoke Solar Tracker marks (Mark, TeamGlyph, Lockup, SkyCard) stay custom SVGs in ui.jsx / sun.jsx.
import { h } from 'preact';
import {
  ArrowDown, ArrowLeftRight, ArrowUp, Bold, Calendar, Camera, ChartColumn, Check,
  ChevronDown, ChevronLeft, ChevronRight, Code, Copy, Ellipsis, ExternalLink,
  FileText, FlaskConical, GitFork, Heading, House, Inbox, Italic, Link2, List,
  ListTodo, Menu, MessageSquare, Moon, Pencil, Plus, Reply, Search, Smile,
  Sparkles, Sun, Trash2, TrendingUp, Undo2, Users, X,
} from 'lucide';

export function Lucide({ icon, size = 20, strokeWidth = 1.85, cls = '' }) {
  const nodes = Array.isArray(icon)
    ? (icon[0] === 'svg' && Array.isArray(icon[2]) ? icon[2] : icon)
    : (icon && icon.node) || [];
  return (
    <svg class={cls ? 'ic ' + cls : 'ic'} width={size} height={size} viewBox="0 0 24 24"
      fill="none" stroke="currentColor" stroke-width={strokeWidth}
      stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      {nodes.map(([tag, attrs], i) => h(tag, { key: i, ...attrs }))}
    </svg>
  );
}

const ic = (icon, size = 20, cls = '') => <Lucide icon={icon} size={size} cls={cls} />;

export const ICON = {
  x: ic(X),
  home: ic(House),
  inbox: ic(Inbox),
  chat: ic(MessageSquare),
  request: ic(ArrowLeftRight),
  decision: ic(GitFork),
  notes: ic(FileText),
  search: ic(Search),
  menu: ic(Menu),
  plus: ic(Plus),
  reply: ic(Reply),
  edit: ic(Pencil),
  trash: ic(Trash2),
  smile: ic(Smile),
  check: ic(Check),
  external: ic(ExternalLink),
  people: ic(Users),
  bold: ic(Bold),
  italic: ic(Italic),
  heading: ic(Heading),
  list: ic(List),
  checklist: ic(ListTodo),
  link: ic(Link2),
  code: ic(Code),
  activity: ic(ChartColumn),
  photo: ic(Camera, 18),
  tidy: ic(Sparkles, 18),
  more: ic(Ellipsis, 18),
  down: ic(ChevronDown, 16),
  left: ic(ChevronLeft, 20),
  right: ic(ChevronRight, 20),
  up: ic(ArrowUp, 16),
  arrowDown: ic(ArrowDown, 18),
  progress: ic(TrendingUp, 18),
  test: ic(FlaskConical, 18),
  sun: ic(Sun, 18),
  moon: ic(Moon, 18),
  calendar: ic(Calendar, 15),
  copy: ic(Copy, 16),
  undo: ic(Undo2, 15),
  github: (
    <svg class="ic" width="18" height="18" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
      <path d="M8 .2a8 8 0 0 0-2.5 15.6c.4 0 .5-.2.5-.4v-1.4c-2.2.5-2.7-1-2.7-1-.4-.9-.9-1.2-.9-1.2-.7-.5.1-.5.1-.5.8.1 1.2.8 1.2.8.7 1.3 1.9.9 2.3.7.1-.5.3-.9.5-1.1-1.8-.2-3.6-.9-3.6-4 0-.9.3-1.6.8-2.1-.1-.2-.4-1 .1-2.1 0 0 .7-.2 2.2.8a7.6 7.6 0 0 1 4 0c1.5-1 2.2-.8 2.2-.8.4 1.1.2 1.9.1 2.1.5.6.8 1.3.8 2.1 0 3.1-1.9 3.8-3.6 4 .3.3.6.8.6 1.5v2.2c0 .2.1.5.6.4A8 8 0 0 0 8 .2z" />
    </svg>
  ),
};
