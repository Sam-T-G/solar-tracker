// Anchoring: describe what someone selected on a slide so it can be found again after the deck
// changes, and find it again. A target holds several selectors (W3C Web Annotation style), tried in
// order; the result says whether it is still where it was (anchored), was found by its words or
// elsewhere (moved), or only its old position is left (orphaned).
//
//   { type: 'element' | 'text' | 'box', selectors: [...], snippet, text, beat }
//   ElementId {id} · Path {path: ['h2:1', 'span:3']} · TextQuote {exact, prefix, suffix}
//   TextPosition {start, end} · Box {x, y, w, h} (slide coordinates) · Within {path, rx, ry, rw, rh}

const SKIP = '.notes, script, style, noscript, template, [data-review-skip], .rvw2-host';
const CONTEXT = 32;
const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();

// ---------- The slide's visible text, whitespace collapsed, with a way back to DOM positions.
export function textMap(root) {
  const pos = []; let text = ''; let space = true;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(n) { const p = n.parentElement; return !p || p.closest(SKIP) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT; },
  });
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const v = n.nodeValue;
    for (let k = 0; k < v.length; k++) {
      const ws = /\s/.test(v[k]);
      if (ws) { if (space) continue; text += ' '; pos.push([n, k]); space = true; }
      else { text += v[k]; pos.push([n, k]); space = false; }
    }
  }
  return { text, pos };
}
// The index in the map of the first character at or after a DOM boundary (node, offset).
const FOLLOWS = (a, b) => !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) && !a.contains(b);
function firstAtOrAfter(map, el) { for (let i = 0; i < map.pos.length; i++) { const n = map.pos[i][0]; if (el.contains(n) || FOLLOWS(el, n)) return i; } return map.pos.length; }
function firstAfter(map, node) { for (let i = 0; i < map.pos.length; i++) if (FOLLOWS(node, map.pos[i][0])) return i; return map.pos.length; }
function indexOfNode(map, node, offset) {
  if (node.nodeType === 1) { const child = node.childNodes[offset]; return child ? firstAtOrAfter(map, child) : firstAfter(map, node); }
  for (let i = 0; i < map.pos.length; i++) { const [n, k] = map.pos[i]; if (n === node && k >= offset) return i; }
  return firstAfter(map, node);
}
function rangeAt(map, start, end) {
  if (start >= end || end > map.pos.length) return null;
  const r = document.createRange();
  const [sn, so] = map.pos[start], [en, eo] = map.pos[end - 1];
  r.setStart(sn, so); r.setEnd(en, eo + 1);
  return r;
}
function commonSuffix(a, b) { let n = 0; while (n < a.length && n < b.length && a[a.length - 1 - n] === b[b.length - 1 - n]) n++; return n; }
function commonPrefix(a, b) { let n = 0; while (n < a.length && n < b.length && a[n] === b[n]) n++; return n; }
// Best place for a quote in the slide text: its context agrees most, nearest the old position.
function findQuote(map, q, hint) {
  const exact = norm(q.exact); if (!exact) return null;
  let best = null, i = map.text.indexOf(exact);
  while (i >= 0) {
    const score = commonSuffix(map.text.slice(Math.max(0, i - CONTEXT), i), norm(q.prefix || '')) +
      commonPrefix(map.text.slice(i + exact.length, i + exact.length + CONTEXT), norm(q.suffix || '')) - (hint == null ? 0 : Math.abs(i - hint) / 1000);
    if (!best || score > best.score) best = { start: i, end: i + exact.length, score };
    i = map.text.indexOf(exact, i + 1);
  }
  return best;
}

// ---------- Paths: tag and position among same-tag siblings, from the slide down.
function pathOf(el, root) {
  const steps = [];
  for (let n = el; n && n !== root; n = n.parentElement) {
    const tag = n.tagName.toLowerCase(); let k = 1;
    for (let s = n.previousElementSibling; s; s = s.previousElementSibling) if (s.tagName === n.tagName) k++;
    steps.unshift(tag + ':' + k);
  }
  return steps;
}
function byPath(path, root) {
  let n = root;
  for (const step of path || []) {
    const [tag, k] = step.split(':'); let c = 0, next = null;
    for (const ch of n.children) if (ch.tagName.toLowerCase() === tag && ++c === +k) { next = ch; break; }
    if (!next) return null; n = next;
  }
  return n === root ? null : n;
}

// ---------- What counts as "the thing" under the pointer. The kits wrap each word of a heading in
// its own span for animation, so a click on a word means its line or block, unless Alt is held.
const STOP = /^(A|MARK|CODE|KBD|IMG|SVG|VIDEO|CANVAS|BUTTON|INPUT|TEXTAREA|SELECT|FIGURE|IFRAME|LI|P|H[1-6]|TD|TH|BLOCKQUOTE|PRE|TABLE|UL|OL|FIGCAPTION)$/;
export function pick(hit, slide, exact = false) {
  if (!hit || !slide.contains(hit) || hit === slide) return null;
  let el = hit.closest('svg') && slide.contains(hit.closest('svg')) ? hit.closest('svg') : hit;
  if (exact) return el;
  while (el.parentElement && el.parentElement !== slide && !STOP.test(el.tagName.toUpperCase())) {
    const d = getComputedStyle(el).display;
    if (d !== 'inline' && d !== 'inline-block' && d !== 'contents') break;
    el = el.parentElement;
  }
  return el;
}

function snippet(el) {
  const tag = el.tagName.toLowerCase(), cls = (el.getAttribute('class') || '').trim(), id = el.id;
  const txt = norm(el.textContent).slice(0, 300);
  const alt = el.getAttribute('alt') || el.getAttribute('aria-label');
  return `<${tag}${id ? ` id="${id}"` : ''}${cls ? ` class="${cls}"` : ''}${alt ? ` aria-label="${alt.slice(0, 120)}"` : ''}>${txt}</${tag}>`;
}
const boxOf = (f, r) => ({ x: Math.round((r.left - f.left) / f.k), y: Math.round((r.top - f.top) / f.k), w: Math.round(r.width / f.k), h: Math.round(r.height / f.k) });
function quoteAround(map, start, end) {
  return { type: 'TextQuote', exact: map.text.slice(start, end).slice(0, 600), prefix: map.text.slice(Math.max(0, start - CONTEXT), start), suffix: map.text.slice(end, end + CONTEXT) };
}

// ---------- Describing a selection.
export function describeElement(el, slide, f, beat) {
  const sel = [];
  const eid = el.getAttribute('data-id') || el.id;
  if (eid) sel.push({ type: 'ElementId', id: eid });
  sel.push({ type: 'Path', path: pathOf(el, slide) });
  const map = textMap(slide), start = firstAtOrAfter(map, el);
  const txt = norm(el.textContent);
  if (txt && start < map.text.length && map.text.slice(start, start + txt.length) === txt) sel.push(quoteAround(map, start, start + txt.length), { type: 'TextPosition', start, end: start + txt.length });
  sel.push({ type: 'Box', ...boxOf(f, el.getBoundingClientRect()) });
  return { type: 'element', selectors: sel, snippet: snippet(el), text: txt.slice(0, 300), beat };
}

export function describeRange(range, slide, f, beat) {
  const map = textMap(slide);
  const start = indexOfNode(map, range.startContainer, range.startOffset);
  let end = indexOfNode(map, range.endContainer, range.endOffset);
  if (end <= start) end = Math.min(map.text.length, start + norm(range.toString()).length);
  const host = range.commonAncestorContainer.nodeType === 1 ? range.commonAncestorContainer : range.commonAncestorContainer.parentElement;
  const el = pick(host, slide) || host;
  const rects = [...range.getClientRects()];
  const u = rects.reduce((a, r) => ({ l: Math.min(a.l, r.left), t: Math.min(a.t, r.top), r: Math.max(a.r, r.right), b: Math.max(a.b, r.bottom) }), { l: 1e9, t: 1e9, r: -1e9, b: -1e9 });
  return {
    type: 'text', beat, snippet: snippet(el), text: map.text.slice(start, end).slice(0, 300),
    selectors: [quoteAround(map, start, end), { type: 'TextPosition', start, end }, { type: 'Path', path: pathOf(el, slide) },
      { type: 'Box', ...boxOf(f, { left: u.l, top: u.t, width: u.r - u.l, height: u.b - u.t }) }],
  };
}

export function describeBox(box, slide, f, beat, under) {
  const sel = [{ type: 'Box', ...box }];
  let el = under && slide.contains(under) && under !== slide ? under : null;
  if (el) {
    const r = el.getBoundingClientRect(), b = boxOf(f, r);
    if (b.w > 0 && b.h > 0) sel.push({ type: 'Within', path: pathOf(el, slide), rx: (box.x - b.x) / b.w, ry: (box.y - b.y) / b.h, rw: box.w / b.w, rh: box.h / b.h });
  }
  return { type: 'box', selectors: sel, snippet: el ? snippet(el) : '', text: el ? norm(el.getAttribute('alt') || el.textContent).slice(0, 300) : '', beat };
}

// ---------- Finding it again. Returns { status, rects() -> screen rects, el, hidden }.
const get = (t, type) => (t && t.selectors || []).find((s) => s.type === type);
function hiddenEl(el) {
  for (let n = el; n && n.nodeType === 1; n = n.parentElement) {
    if (n.classList.contains('is-pending') || n.hidden) return true;
    if (n.classList.contains('slide') || n.tagName === 'SECTION') break;
  }
  const cs = getComputedStyle(el); return cs.visibility === 'hidden' || cs.display === 'none' || +cs.opacity === 0;
}
export function resolve(target, slide, frameOf) {
  if (!target) return { status: 'slide', rects: () => [] };
  const quote = get(target, 'TextQuote'), tpos = get(target, 'TextPosition'), box = get(target, 'Box');
  const byBox = (status) => ({ status, rects: () => { const f = frameOf(); return box ? [{ left: f.left + box.x * f.k, top: f.top + box.y * f.k, width: box.w * f.k, height: box.h * f.k }] : []; } });
  const byEl = (el, status) => ({ status, el, hidden: hiddenEl(el), rects: () => [el.getBoundingClientRect()] });
  const byRange = (r, el, status) => ({ status, el, hidden: hiddenEl(el), rects: () => mergeLines([...r.getClientRects()]) });

  if (target.type === 'box') {
    const w = get(target, 'Within'), el = w && byPath(w.path, slide);
    if (el) return { status: 'anchored', el, hidden: hiddenEl(el), rects: () => { const r = el.getBoundingClientRect(); return [{ left: r.left + w.rx * r.width, top: r.top + w.ry * r.height, width: w.rw * r.width, height: w.rh * r.height }]; } };
    return byBox(w ? 'moved' : 'anchored');
  }
  if (target.type === 'element') {
    const id = get(target, 'ElementId');
    if (id) { const el = slide.querySelector(`#${CSS.escape(id.id)}, [data-id="${CSS.escape(id.id)}"]`); if (el) return byEl(el, 'anchored'); }
    const p = get(target, 'Path'), el = p && byPath(p.path, slide);
    const want = norm(target.text || (quote && quote.exact) || '');
    if (el && (!want || norm(el.textContent).slice(0, 24) === want.slice(0, 24))) return byEl(el, 'anchored');
    if (quote) {
      const map = textMap(slide), q = findQuote(map, quote, tpos && tpos.start);
      if (q) { const r = rangeAt(map, q.start, q.end); const host = r && (r.commonAncestorContainer.nodeType === 1 ? r.commonAncestorContainer : r.commonAncestorContainer.parentElement); const e2 = host && pick(host, slide); if (e2) return byEl(e2, 'moved'); }
    }
    if (el && !want) return byEl(el, 'anchored');
    return byBox('orphaned');
  }
  // text
  if (quote) {
    const map = textMap(slide), q = findQuote(map, quote, tpos && tpos.start);
    if (q) {
      const r = rangeAt(map, q.start, q.end);
      if (r) { const host = r.commonAncestorContainer.nodeType === 1 ? r.commonAncestorContainer : r.commonAncestorContainer.parentElement; return byRange(r, host, tpos && Math.abs(tpos.start - q.start) <= 2 ? 'anchored' : 'moved'); }
    }
  }
  return byBox('orphaned');
}
// One rect per line for a text range (getClientRects returns one per inline box).
function mergeLines(rs) {
  const lines = [];
  for (const r of rs) {
    if (!r.width || !r.height) continue;
    const l = lines.find((x) => Math.abs(x.top - r.top) < r.height * 0.5);
    if (l) { const right = Math.max(l.left + l.width, r.right); l.left = Math.min(l.left, r.left); l.width = right - l.left; l.height = Math.max(l.height, r.height); }
    else lines.push({ left: r.left, top: r.top, width: r.width, height: r.height });
  }
  return lines;
}

// A text range from two screen points (the caret under each), limited to the slide.
export function rangeFromPoints(slide, x0, y0, x1, y1) {
  const at = (x, y) => {
    if (document.caretPositionFromPoint) { const p = document.caretPositionFromPoint(x, y); return p && { node: p.offsetNode, offset: p.offset }; }
    const r = document.caretRangeFromPoint && document.caretRangeFromPoint(x, y); return r && { node: r.startContainer, offset: r.startOffset };
  };
  const a = at(x0, y0), b = at(x1, y1);
  if (!a || !b || !slide.contains(a.node) || !slide.contains(b.node)) return null;
  const r = document.createRange();
  const forward = a.node === b.node ? a.offset <= b.offset : !!(a.node.compareDocumentPosition(b.node) & Node.DOCUMENT_POSITION_FOLLOWING);
  const [s, e] = forward ? [a, b] : [b, a];
  try { r.setStart(s.node, s.offset); r.setEnd(e.node, e.offset); } catch { return null; }
  // Snap to whole words, the way a double-click-drag does.
  snapWords(r);
  return norm(r.toString()) ? r : null;
}
const WORD = /[\p{L}\p{N}'’-]/u;
function snapWords(r) {
  const sc = r.startContainer, ec = r.endContainer;
  if (sc.nodeType === 3) { let k = r.startOffset; while (k > 0 && WORD.test(sc.nodeValue[k - 1])) k--; r.setStart(sc, k); }
  if (ec.nodeType === 3) { let k = r.endOffset; while (k < ec.nodeValue.length && WORD.test(ec.nodeValue[k])) k++; r.setEnd(ec, k); }
}
