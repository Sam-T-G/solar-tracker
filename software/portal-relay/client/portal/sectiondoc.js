// The section editor's view of a note's markdown body, and the edits it makes to it.
//
// parse() reads the body into parts in document order: template sections (each a list of one-line
// items), anything else kept as written (raw blocks: paragraphs, tables, code, nested lists, extra
// headings), and the From Discord footer. Every part keeps its exact character range, so an edit
// changes only the characters it means to: ops are [{at, del, ins}], applied in order, and each one
// becomes ytext.delete(at, del) + ytext.insert(at, ins) in one transaction. Nothing is ever
// re-serialized, so text the editor doesn't understand is never touched.
//
// From the design pass (scratchpad editor/sectiondoc.mjs, DESIGN.md), unchanged apart from the helpers
// at the end; test-editor.mjs runs its tests and its Yjs race tests against the intake's rules.
//
// Adding an item goes on a new line just above the section's empty "- " (or "- [ ] "), never into it:
// the Discord intake fills that empty item in place, and two inserts at one index glue into one line.
// With no empty item it goes after the section's last line, and a section that isn't there is added
// at the end, before the From Discord footer, where the intake adds a missing heading.

export const TEMPLATES = {
  progress: [
    { key: 'did', name: 'What we did' },
    { key: 'results', name: 'Results' },
    { key: 'problems', name: 'Problems and blockers' },
    { key: 'next', name: 'Next', check: true },
  ],
  meeting: [
    { key: 'updates', name: 'Team updates' },
    { key: 'blocked', name: 'Blocked' },
    { key: 'decisions', name: 'Decisions' },
    { key: 'actions', name: 'Action items', check: true },
  ],
  test: [
    { key: 'setup', name: 'Setup' },
    { key: 'steps', name: 'Steps', numbered: true },
    { key: 'passes', name: 'Passes if' },
    { key: 'result', name: 'Result' },
    { key: 'change', name: 'What to change' },
  ],
  decision: [
    { key: 'question', name: 'What we have to decide' },
    { key: 'options', name: 'Options' },
    { key: 'picked', name: 'What we picked and why' },
    { key: 'change', name: 'What has to change' },
  ],
};
const FOOTER = 'From Discord';

const HEADING = /^(#{1,6})[ \t]+(.*?)[ \t#]*$/;
const ITEM = /^([-*+]|(\d+)[.)])(?:[ \t]+|$)(?:\[([ xX])\](?:[ \t]+|$))?/;
const EMPTY_ITEM = /^[-*+]\s*(\[[ xX]?\])?\s*$/;     // the intake's emptyItem, without leading space
const LABEL = /^(\*\*[^*\n]+:\*\*)[ \t]*/;
const TAIL = /(?:\s*\(\[[^\]\n]*\]\([^)\s]+\)\))+\s*$/;     // "([2:13 PM](https://discord.com/...))", "([asked Mechanical](#/request/r1))"
const norm = (h) => h.trim().replace(/:$/, '').toLowerCase();

export function parse(text, kind = 'progress') {
  const tpl = TEMPLATES[kind] || [];
  const lines = []; let at = 0;
  for (const l of text.split('\n')) { lines.push({ start: at, end: at + l.length, s: l }); at += l.length + 1; }
  // The footer is the last "## From Discord" heading (intake.mjs splitFooter).
  let footerAt = -1;
  lines.forEach((l, i) => { const h = HEADING.exec(l.s); if (h && h[1].length === 2 && h[2] === FOOTER) footerAt = i; });

  const parts = [], seen = new Set();
  let cur = { type: 'top', blocks: [] }; parts.push(cur);
  let fence = null, raw = null;
  const endRaw = () => { raw = null; };
  const pushRaw = (l) => {
    if (raw) { raw.end = l.end; raw.text = text.slice(raw.start, raw.end); return; }
    raw = { type: 'raw', start: l.start, end: l.end, text: l.s }; cur.blocks.push(raw);
  };
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (i === footerAt) { endRaw(); parts.push({ type: 'footer', start: l.start, end: text.length, text: text.slice(l.start) }); break; }
    const f = /^[ \t]*(`{3,}|~{3,})/.exec(l.s);
    if (fence) { pushRaw(l); if (f && f[1][0] === fence[0] && f[1].length >= fence.length) fence = null; continue; }
    if (f) { fence = f[1]; pushRaw(l); continue; }
    const h = HEADING.exec(l.s);
    if (h) {
      endRaw();
      const t = tpl.find((s) => norm(s.name) === norm(h[2]));
      if (t && !seen.has(t.key)) { seen.add(t.key); cur = { type: 'section', ...t, heading: { start: l.start, end: l.end }, blocks: [] }; parts.push(cur); }
      else { cur = { type: 'other', title: h[2], heading: { start: l.start, end: l.end }, blocks: [] }; parts.push(cur); pushRaw(l); }
      continue;
    }
    if (!l.s.trim()) { if (cur.type !== 'other') endRaw(); continue; }     // an extra section stays one block
    const m = cur.type !== 'other' && ITEM.exec(l.s);
    if (m) {
      endRaw();
      const item = { type: 'item', lineStart: l.start, lineEnd: l.end, num: m[2] ? Number(m[2]) : null, check: m[3] === undefined ? null : m[3].toLowerCase(), checkAt: m[3] === undefined ? -1 : l.start + l.s.indexOf('[', m[1].length) + 1 };
      let ts = l.start + m[0].length;
      item.needsSpace = !/[ \t]$/.test(m[0]);      // "-" or "- [ ]" with nothing after it
      const lab = LABEL.exec(text.slice(ts, l.end));
      if (lab) { item.label = lab[1].slice(2, -3); ts += lab[0].length; item.needsSpace = item.needsSpace || !/[ \t]$/.test(lab[0]); }
      const body = text.slice(ts, l.end), tail = TAIL.exec(body);
      item.textStart = ts; item.textEnd = tail ? ts + tail.index : l.end;
      item.text = text.slice(item.textStart, item.textEnd);
      item.tail = tail ? tail[0].trim() : '';
      item.empty = EMPTY_ITEM.test(l.s) || (!!item.label && !item.text.trim());
      item.placeholder = EMPTY_ITEM.test(l.s);
      cur.blocks.push(item);
      continue;
    }
    // An indented line right under an item, a paragraph, a table: kept as written.
    pushRaw(l);
  }
  const missing = tpl.filter((s) => !seen.has(s.key)).map((s) => ({ type: 'section', ...s, heading: null, blocks: [] }));
  return { parts, missing, sections: [...parts.filter((p) => p.type === 'section'), ...missing] };
}

export const sectionOf = (doc, key) => doc.sections.find((s) => s.key === key);
export const itemsOf = (sec) => sec.blocks.filter((b) => b.type === 'item');
const markerFor = (sec, after) => (sec.numbered ? `${after && after.num ? after.num + 1 : 1}. ` : sec.check ? '- [ ] ' : '- ');

// Smallest change from old to next inside [start, end).
function diff(start, old, next) {
  let a = 0; while (a < old.length && a < next.length && old[a] === next[a]) a++;
  let b = 0; while (b < old.length - a && b < next.length - a && old[old.length - 1 - b] === next[next.length - 1 - b]) b++;
  if (old.length - a - b === 0 && next.length - a - b === 0) return [];
  return [{ at: start + a, del: old.length - a - b, ins: next.slice(a, next.length - b) }];
}
export function apply(text, ops) { for (const o of ops) text = text.slice(0, o.at) + o.ins + text.slice(o.at + o.del); return text; }

// Typing in an item: only its own text changes; the marker, checkbox, label, and source links stay.
export function editItem(item, next) {
  next = next.replace(/\n/g, ' ');
  if (item.needsSpace && next) return [{ at: item.textStart, del: item.text.length, ins: ' ' + next }];
  return diff(item.textStart, item.text, next);
}
export const editRaw = (block, next) => diff(block.start, block.text, next);

// Ticking a box: one character, like the reading view's taskSpots tick.
export const toggle = (item) => (item.checkAt < 0 ? [] : [{ at: item.checkAt, del: 1, ins: item.check === 'x' ? ' ' : 'x' }]);

// Filing a new item under a section. Returns ops and where the new item's text starts.
export function addItem(text, doc, key, value, { done = false } = {}) {
  const sec = sectionOf(doc, key);
  const items = itemsOf(sec);
  let mark = markerFor(sec, items[items.length - 1]);
  if (done && sec.check) mark = '- [x] ';
  const ph = items.find((i) => i.placeholder);
  if (ph) {
    // A new line just above the empty "- ", which stays where it is. The intake fills that "- " in
    // place, so if both happen at once they land on separate lines (merge-test.mjs); typing into the
    // "- " would put both inserts at one index and Yjs would glue them into one line.
    const real = items.filter((i) => !i.placeholder);
    mark = done && sec.check ? '- [x] ' : markerFor(sec, real[real.length - 1]);
    return { ops: [{ at: ph.lineStart, del: 0, ins: mark + value + '\n' }], textAt: ph.lineStart + mark.length };
  }
  if (sec.heading) {
    const last = sec.blocks[sec.blocks.length - 1];
    if (last) {
      const end = last.type === 'item' ? last.lineEnd : last.end;
      return { ops: [{ at: end, del: 0, ins: '\n' + mark + value }], textAt: end + 1 + mark.length };
    }
    // A heading with nothing under it: a blank line, then the item (the blank line that was under the
    // heading now sits under the item, as the intake leaves it).
    const end = sec.heading.end;
    return { ops: [{ at: end, del: 0, ins: '\n\n' + mark + value }], textAt: end + 2 + mark.length };
  }
  // No such heading: add it at the end of the body, before the footer.
  const footer = doc.parts.find((p) => p.type === 'footer');
  if (footer) {
    const ins = `## ${sec.name}\n\n${mark}${value}\n\n`;
    return { ops: [{ at: footer.start, del: 0, ins }], textAt: footer.start + ins.indexOf(mark) + mark.length };
  }
  const body = text.replace(/\s+$/, ''), cut = body.length;
  const ins = `${body ? '\n\n' : ''}## ${sec.name}\n\n${mark}${value}\n`;
  return { ops: [{ at: cut, del: text.length - cut, ins }], textAt: cut + ins.indexOf(mark + value) + mark.length };
}

// A new line right under an item, written with its first characters in one insert. Enter at the end
// of a line opens a row on screen only; this runs when the first character is typed, so the section
// editor never writes an empty "- " (which would look like the template's empty item, the one the
// intake fills). It goes after the whole line, so source links stay with the line they came from.
export function insertAfter(sec, item, value) {
  const mark = markerFor(sec, item);
  return { ops: [{ at: item.lineEnd, del: 0, ins: '\n' + mark + value }], textAt: item.lineEnd + 1 + mark.length };
}

// Enter in the middle of an item at `offset`: the rest of the text (and any links) moves down to a
// new item. At the end, use insertAfter instead.
export function splitItem(sec, item, offset) {
  const mark = markerFor(sec, item);
  if (offset >= item.text.length) return insertAfter(sec, item, '');
  // Spaces on either side of the split go, so neither line ends or starts with one.
  let back = 0; while (offset - back > 0 && item.text[offset - back - 1] === ' ') back++;
  let lead = 0; while (item.text[offset + lead] === ' ') lead++;
  const at = item.textStart + offset - back;
  return { ops: [{ at, del: back + lead, ins: '\n' + mark }], textAt: at + 1 + mark.length };
}

// Deleting an item. The last item in a section turns back into the empty "- " so the section keeps
// its place for the next update (and for the intake).
export function removeItem(text, sec, item) {
  const items = itemsOf(sec);
  if (items.length === 1) {
    const mark = sec.check ? '- [ ] ' : sec.numbered ? '1. ' : '- ';
    return [{ at: item.lineStart, del: item.lineEnd - item.lineStart, ins: mark }];
  }
  if (item.lineStart > 0) return [{ at: item.lineStart - 1, del: item.lineEnd - item.lineStart + 1, ins: '' }];
  return [{ at: 0, del: Math.min(text.length, item.lineEnd + 1), ins: '' }];
}

// Backspace at the start of an item: an empty one goes away; text joins the end of the item above
// (before that item's source links, so the links stay at the line's end).
export function joinUp(text, sec, item, prev) {
  if (!prev) return null;
  if (!item.text) return { ops: [{ at: prev.lineEnd, del: item.lineEnd - prev.lineEnd, ins: '' }], caret: prev.textEnd - prev.textStart, target: prev };
  const glue = prev.text && !/\s$/.test(prev.text) ? ' ' : '';
  const moved = item.text + (item.tail ? ' ' + item.tail : '');
  if (!prev.tail) return { ops: [{ at: prev.lineEnd, del: item.textStart - prev.lineEnd, ins: glue }], caret: prev.text.length + glue.length, target: prev };
  // The item above has links at its end: delete this line, then put its words before those links.
  return { ops: [{ at: prev.lineEnd, del: item.lineEnd - prev.lineEnd, ins: '' }, { at: prev.textEnd, del: 0, ins: glue + moved.trimEnd() }], caret: prev.text.length + glue.length, target: prev };
}

// Moving an item to another section: delete it, then file it there, in one transaction.
export function moveItem(text, kind, item, fromKey, toKey) {
  const doc = parse(text, kind), from = sectionOf(doc, fromKey);
  const it = itemsOf(from).find((i) => i.lineStart === item.lineStart);
  if (!it) return null;
  const del = removeItem(text, from, it), mid = apply(text, del);
  const value = it.text + (it.tail ? ' ' + it.tail : '');
  const add = addItem(mid, parse(mid, kind), toKey, value, { done: it.check === 'x' });
  return { ops: [...del, ...add.ops], text: apply(mid, add.ops) };
}


// ---------- Helpers for the section editor.
// The smallest change from one string to another.
export function change(a, b) {
  let s = 0; while (s < a.length && s < b.length && a[s] === b[s]) s++;
  let e = 0; while (e < a.length - s && e < b.length - s && a[a.length - 1 - e] === b[b.length - 1 - e]) e++;
  return { at: s, del: a.length - s - e, ins: b.slice(s, b.length - e) };
}
export const PHOTO = /^!\[([^\]\n]*)\]\(attachment:([0-9a-f]+)\)$/;
export const LINK = /\bhttps?:\/\/[^\s<>()]*[^\s<>().,;:!?'"]/g;
export const linksIn = (s) => String(s).match(LINK) || [];
export const hasNumber = (s) => /\d/.test(s);
