// Small shared helpers: time, names, colors, markdown.
import { marked } from 'marked';
import DOMPurify from 'dompurify';

marked.setOptions({ gfm: true, breaks: true });
DOMPurify.addHook('afterSanitizeAttributes', (node) => {
  if (node.tagName === 'A' && node.getAttribute('href')) { node.setAttribute('target', '_blank'); node.setAttribute('rel', 'noopener noreferrer'); }
  // Every input comes out disabled. The doc page turns task-list checkboxes (and only those,
  // input[type=checkbox]) back on after each render so they can be ticked; other inputs stay off.
  if (node.tagName === 'INPUT') node.setAttribute('disabled', '');
  // ![caption](attachment:<id>) is a photo attached to the doc (files.jsx fillImages gives it its picture).
  if (node.tagName === 'IMG' && /^attachment:[0-9a-f]{16}$/.test(node.getAttribute('src') || '')) { node.setAttribute('data-file', node.getAttribute('src').slice(11)); node.removeAttribute('src'); }
  else if (node.tagName === 'IMG' && !/^https:\/\//i.test(node.getAttribute('src') || '')) node.removeAttribute('src');
});
// No class or style attributes: members' text can't borrow the app's own look (a fake sign-in box).
const PURIFY = { ALLOWED_TAGS: ['p', 'br', 'strong', 'em', 'del', 'code', 'pre', 'a', 'ul', 'ol', 'li', 'blockquote', 'h1', 'h2', 'h3', 'h4', 'hr', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'input', 'span', 'img'], ALLOWED_ATTR: ['href', 'type', 'checked', 'disabled', 'src', 'alt', 'title', 'align'], RETURN_DOM_FRAGMENT: true,
  // DOMPurify's usual link schemes, plus attachment: for photos attached to the doc (turned into data-file above).
  ALLOWED_URI_REGEXP: /^(?:(?:(?:f|ht)tps?|mailto|tel|attachment):|[^a-z]|[a-z+.\-]+(?:[^a-z+.\-:]|$))/i };

// Markdown -> sanitized DOM -> @mentions wrapped in spans by walking text nodes (never by editing the
// HTML string, which could reopen a tag hidden in an attribute) -> HTML for the page.
function render(html, mentionables, meName) {
  const frag = DOMPurify.sanitize(html, PURIFY);
  if (mentionables.length) {
    const names = [...new Set(mentionables)].sort((a, b) => b.length - a.length).map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    const re = new RegExp(`(^|[\\s(])@(${names.join('|')})(?![\\p{L}\\p{N}_])`, 'giu');
    const walker = document.createTreeWalker(frag, NodeFilter.SHOW_TEXT), nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    for (const node of nodes) {
      if (node.parentElement && node.parentElement.closest('code, pre, a')) continue;
      const text = node.nodeValue, parts = [];
      let m, last = 0; re.lastIndex = 0;
      while ((m = re.exec(text))) {
        const start = m.index + m[1].length, span = document.createElement('span');
        span.className = 'mention' + (meName && m[2].toLowerCase() === meName.toLowerCase() ? ' is-me' : '');
        span.textContent = '@' + m[2];
        parts.push(text.slice(last, start), span); last = start + 1 + m[2].length;
      }
      if (parts.length) node.replaceWith(...parts, text.slice(last));
    }
  }
  const box = document.createElement('div'); box.appendChild(frag);
  return box.innerHTML;
}
export function mdBlock(src, mentionables = [], meName = '') { return render(marked.parse(String(src || '')), mentionables, meName); }
export function mdInline(src, mentionables = [], meName = '') { return render(marked.parseInline(String(src || '')), mentionables, meName); }

// The month ("202612") and date ("2026-12-04") in the project's time zone, from this browser's clock.
const part = (tz, d, o) => new Intl.DateTimeFormat('en-CA', { timeZone: tz, ...o }).formatToParts(d);
export function monthIn(tz, d = new Date()) { const p = part(tz, d, { year: 'numeric', month: '2-digit' }); return p.find((x) => x.type === 'year').value + p.find((x) => x.type === 'month').value; }
export function todayIn(tz, d = new Date()) { return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d); }

export function ago(iso) {
  const t = Date.parse(iso); if (!t) return '';
  const s = (Date.now() - t) / 1000;
  if (s < 45) return 'just now';
  if (s < 3600) return Math.round(s / 60) + ' min ago';
  if (s < 86400) return Math.round(s / 3600) + ' h ago';
  if (s < 86400 * 6) return Math.round(s / 86400) + ' d ago';
  return new Date(t).toLocaleDateString([], { month: 'short', day: 'numeric' });
}
export const clock = (iso) => new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
export function dayLabel(iso) {
  const d = new Date(iso), today = new Date(), y = new Date(); y.setDate(today.getDate() - 1);
  if (d.toDateString() === today.toDateString()) return 'Today';
  if (d.toDateString() === y.toDateString()) return 'Yesterday';
  return d.toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric' });
}
export function dateLabel(ymd) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(ymd || '')) return '';
  const [y, m, d] = ymd.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString([], { month: 'short', day: 'numeric', year: y === new Date().getFullYear() ? undefined : 'numeric' });
}
export function daysUntil(ymd) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(ymd || '')) return null;
  const [y, m, d] = ymd.split('-').map(Number), t = new Date(); t.setHours(0, 0, 0, 0);
  return Math.round((new Date(y, m - 1, d) - t) / 86400000);
}
export const initial = (name) => (String(name || '?').trim()[0] || '?').toUpperCase();
export const plural = (n, one, many) => `${n} ${n === 1 ? one : many || one + 's'}`;
export function debounce(fn, ms) { let t = 0; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; }

// Light, dark, or whatever the system uses. The page's own script sets it before the bundle loads, so
// there is no flash; this keeps it in step when the system setting changes.
const THEME_KEY = 'portal-theme';
export function themeChoice() { try { return localStorage.getItem(THEME_KEY) || 'system'; } catch { return 'system'; } }
export function applyTheme(choice = themeChoice()) {
  try { if (choice === 'system') localStorage.removeItem(THEME_KEY); else localStorage.setItem(THEME_KEY, choice); } catch { /* private window */ }
  const dark = choice === 'dark' || (choice === 'system' && matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  if (choice !== 'system') delete document.documentElement.dataset.sky;
}

// Motion. calm is the person's reduced-motion setting; read calm.matches when about to move something,
// so a change mid-session applies. ms('--sp-3') reads a duration token from base.css, so the CSS tokens
// stay the one source for the numbers JS motion uses (WAAPI, timers that wait out a CSS exit).
export const calm = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : { matches: true };
export function ms(token, fallback = 0) {
  const v = getComputedStyle(document.documentElement).getPropertyValue(token).trim();
  const n = parseFloat(v);
  return Number.isFinite(n) ? (/ms$/.test(v) ? n : /s$/.test(v) ? n * 1000 : n) : fallback;
}
// Profile's Light or dark: one cross-fade of the whole page where the browser has View Transitions.
// Otherwise (or with reduced motion) the colors swap in one frame: theme-swap turns off the few
// per-element color transitions for that frame, so the page doesn't fade in patches.
export function switchTheme(choice) {
  const html = document.documentElement;
  html.classList.add('theme-swap');
  const done = () => requestAnimationFrame(() => requestAnimationFrame(() => html.classList.remove('theme-swap')));
  if (!document.startViewTransition || calm.matches) { applyTheme(choice); done(); return; }
  document.startViewTransition(() => applyTheme(choice)).finished.then(done, done);
}
