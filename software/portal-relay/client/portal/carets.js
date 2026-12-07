// Live carets in the doc editor: where each other person's cursor and selection is, drawn over the
// textarea in their person color with their name on a flag.
//
// Positions travel in the doc room's presence as Yjs relative positions ({anchor, head}, each
// Y.RelativePosition JSON), which point at characters rather than at counts, so a caret stays on the
// same word while others type above it. Names come only from provider.identity(), which the relay
// verified from the sign-in session; a name a browser puts in its own presence is never shown.
// Agents never get a caret.
//
// Drawing: a hidden mirror div with the textarea's font, padding, and width holds the same text with
// an empty marker span at every caret and selection end. The markers' boxes give caret positions, and
// a Range between two markers gives the selection's line boxes. It redraws on presence changes, edits
// from anyone, scroll, resize (which changes the wrap), and font loading.
import * as Y from 'yjs';
import { setAware } from './state.jsx';
import { personColor } from './ui.jsx';

const SEND_EVERY = 50;     // ms between caret updates while someone types or drags a selection

// Send this person's caret and selection while they edit.
export function shareCaret(ta, ytext, aw) {
  let t = 0, lastAt = 0, lastKey = '';
  const rel = (i) => Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(ytext, i));
  const send = () => {
    t = 0; lastAt = Date.now();
    if (!ytext.doc) return;
    const len = ytext.length, s = Math.min(ta.selectionStart, len), e = Math.min(ta.selectionEnd, len);
    const back = ta.selectionDirection === 'backward';
    const caret = { anchor: rel(back ? e : s), head: rel(back ? s : e) };
    const key = JSON.stringify(caret);
    if (key === lastKey && (aw.getLocalState() || {}).caret) return;
    lastKey = key;
    setAware(aw, { caret });
  };
  const soon = () => { if (!t) t = setTimeout(send, Math.max(0, SEND_EVERY - (Date.now() - lastAt))); };
  const onDocSel = () => { if (document.activeElement === ta) soon(); };
  const evs = ['input', 'select', 'keyup', 'pointerup', 'focus'];
  evs.forEach((e) => ta.addEventListener(e, soon));
  document.addEventListener('selectionchange', onDocSel);
  soon();
  return () => {
    clearTimeout(t);
    evs.forEach((e) => ta.removeEventListener(e, soon));
    document.removeEventListener('selectionchange', onDocSel);
    // Leaving the doc clears the whole presence elsewhere; don't bring it back just to clear the caret.
    if (aw.getLocalState()) setAware(aw, { caret: null });
  };
}

const COPY = ['boxSizing', 'fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'fontVariant', 'fontStretch', 'fontFeatureSettings', 'fontKerning', 'fontVariantLigatures',
  'lineHeight', 'letterSpacing', 'wordSpacing', 'textIndent', 'textTransform', 'tabSize', 'textAlign', 'direction', 'hyphens', 'whiteSpace', 'overflowWrap', 'wordBreak',
  'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft', 'borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth'];

// Draw everyone else's caret into layer (an element laid exactly over the textarea).
export function drawCarets(ta, layer, ytext, provider, myName) {
  const aw = provider.awareness, doc = ytext.doc;
  const mirror = document.createElement('div'); mirror.className = 'caret-mirror';
  const marks = document.createElement('div'); marks.className = 'caret-marks';
  layer.replaceChildren(mirror, marks);
  let raf = 0;
  const schedule = () => { if (!raf) raf = requestAnimationFrame(draw); };

  const abs = (json) => {
    try {
      const p = Y.createAbsolutePositionFromRelativePosition(Y.createRelativePositionFromJSON(json), doc);
      return p && p.type === ytext ? p.index : null;
    } catch { return null; }
  };
  const others = () => {
    const out = [];
    aw.getStates().forEach((s, id) => {
      if (id === doc.clientID || !s || !s.editing || !s.caret) return;
      const who = provider.identity(id);
      if (!who || who.via !== 'person' || who.name === myName) return;
      const a = abs(s.caret.anchor), h = abs(s.caret.head);
      if (a === null || h === null) return;
      out.push({ id, name: who.name, a, h });
    });
    return out.sort((x, y) => x.id - y.id);
  };

  function draw() {
    raf = 0;
    const list = others();
    if (!list.length || !ta.offsetParent) { marks.replaceChildren(); mirror.replaceChildren(); return; }
    const cs = getComputedStyle(ta);
    for (const k of COPY) mirror.style[k] = cs[k];
    mirror.style.width = ta.clientWidth + parseFloat(cs.borderLeftWidth) + parseFloat(cs.borderRightWidth) + 'px';
    const text = ta.value, len = text.length;
    for (const c of list) { c.a = Math.min(c.a, len); c.h = Math.min(c.h, len); }
    const points = new Set([Math.min(ta.selectionStart, len)]);
    list.forEach((c) => { points.add(c.a); points.add(c.h); });
    const at = new Map(), frag = document.createDocumentFragment();
    let prev = 0;
    for (const i of [...points].sort((x, y) => x - y)) {
      if (i > prev) frag.append(text.slice(prev, i));
      const m = document.createElement('span'); at.set(i, m); frag.append(m); prev = i;
    }
    // A zero-width space keeps a last empty line (text ending in a newline) in the mirror.
    frag.append(text.slice(prev) + '​');
    mirror.replaceChildren(frag);

    const box = mirror.getBoundingClientRect(), lh = parseFloat(cs.lineHeight) || 24;
    const dx = -box.left - ta.scrollLeft, dy = -box.top - ta.scrollTop;
    const lineTop = (r) => r.top + r.height / 2 - lh / 2 + dy;
    const pos = (i) => { const r = at.get(i).getBoundingClientRect(); return { x: r.left + dx, y: lineTop(r) }; };
    const mine = document.activeElement === ta ? pos(Math.min(ta.selectionStart, len)) : null;

    const out = [];
    for (const c of list) {
      const pc = 'pc' + personColor(c.name);
      if (c.a !== c.h) {
        const range = document.createRange();
        range.setStartAfter(at.get(Math.min(c.a, c.h))); range.setEndBefore(at.get(Math.max(c.a, c.h)));
        // One box per line: the line boxes of every text piece in the selection, joined.
        const lines = new Map();
        for (const r of range.getClientRects()) {
          if (r.width < 0.5) continue;
          const top = Math.round(lineTop(r)), l = lines.get(top);
          if (l) { l.x1 = Math.min(l.x1, r.left + dx); l.x2 = Math.max(l.x2, r.right + dx); } else lines.set(top, { x1: r.left + dx, x2: r.right + dx });
        }
        for (const [top, l] of lines) {
          const sel = document.createElement('i'); sel.className = 'rsel ' + pc;
          sel.style.cssText = `transform:translate(${l.x1}px,${top}px);width:${l.x2 - l.x1}px;height:${lh}px`;
          out.push(sel);
        }
      }
      const p = pos(c.h);
      // The flag sits above the caret, or below it on the first line and when it would cover the line
      // this person is typing on.
      const below = p.y < 18 || (mine && Math.abs(mine.y - (p.y - lh)) < 2);
      const caret = document.createElement('div');
      // Near the right edge the flag hangs to the left of the caret so it stays over the editor.
      const flip = p.x > box.width - 120;
      caret.className = 'rcaret ' + pc + (below ? ' below' : '') + (flip ? ' flip' : '');
      caret.style.cssText = `transform:translate(${p.x}px,${p.y}px);height:${lh}px`;
      const flag = document.createElement('span'); flag.className = 'rflag'; flag.textContent = c.name;
      caret.append(flag);
      out.push(caret);
    }
    marks.replaceChildren(...out);
  }

  const onText = () => schedule();
  const offWho = provider.on((w) => { if (w === 'who') schedule(); });
  aw.on('change', schedule);
  ytext.observe(onText);
  ta.addEventListener('scroll', schedule); ta.addEventListener('input', schedule);
  document.addEventListener('selectionchange', schedule);
  const ro = new ResizeObserver(schedule); ro.observe(ta);
  if (document.fonts) { document.fonts.ready.then(schedule); document.fonts.addEventListener('loadingdone', schedule); }
  schedule();
  return () => {
    cancelAnimationFrame(raf); raf = 0;
    offWho(); aw.off('change', schedule); ytext.unobserve(onText);
    ta.removeEventListener('scroll', schedule); ta.removeEventListener('input', schedule);
    document.removeEventListener('selectionchange', schedule);
    ro.disconnect();
    if (document.fonts) document.fonts.removeEventListener('loadingdone', schedule);
    layer.replaceChildren();
  };
}

// ---------- Markdown marks, shown softly. A layer under the editor draws the same text in the same
// place: headings and bold words in ink, plain text in the body color, and the marks people type (#,
// **, _, `, list numbers and dashes, [ ], > and table pipes) in muted gray. The textarea's own letters
// are transparent, so this layer is what people read, while the caret, the selection, and spellcheck
// still come from the textarea. Every character keeps its exact width (headings and bold get a thin
// outline instead of a bolder font), so the caret stays on its letter and the live carets stay right.
const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const mk = (s) => (s ? `<span class="mk">${esc(s)}</span>` : '');
function inline(s) {
  let out = '', i = 0;
  const re = /(\*\*|__)(?=\S)([\s\S]*?\S)\1|`([^`\n]+)`|(\*|_)(?=\S)([^*_\n]*?\S)\4|\[([^\]\n]*)\]\(([^)\n]*)\)/g;
  for (let m; (m = re.exec(s));) {
    out += esc(s.slice(i, m.index));
    if (m[1]) out += mk(m[1]) + `<span class="mb">${esc(m[2])}</span>` + mk(m[1]);
    else if (m[3] !== undefined) out += mk('`') + `<span class="mc">${esc(m[3])}</span>` + mk('`');
    else if (m[4]) out += mk(m[4]) + esc(m[5]) + mk(m[4]);
    else out += mk('[') + esc(m[6]) + mk('](' + m[7] + ')');
    i = m.index + m[0].length;
  }
  return out + esc(s.slice(i));
}
export function markdownMarks(text) {
  let fence = null;
  return text.split('\n').map((line) => {
    const f = /^[ \t]*(`{3,}|~{3,})/.exec(line);
    if (fence) { if (f && f[1][0] === fence[0] && f[1].length >= fence.length) fence = null; return f ? mk(line) : `<span class="mc">${esc(line)}</span>`; }
    if (f) { fence = f[1]; return mk(line); }
    let m = /^([ \t]*#{1,6}[ \t]+)(.*)$/.exec(line);
    if (m) return mk(m[1]) + `<span class="mh">${inline(m[2])}</span>`;
    m = /^([ \t]*(?:>[ \t]?)+)(.*)$/.exec(line);
    if (m) return mk(m[1]) + inline(m[2]);
    m = /^([ \t]*)((?:[-*+]|\d+[.)])[ \t]+)(\[[ xX]\][ \t]*)?(.*)$/.exec(line);
    if (m) return esc(m[1]) + mk(m[2]) + mk(m[3] || '') + inline(m[4]);
    if (/^[ \t]*\|/.test(line)) return line.split('|').map((c, i) => (i ? mk('|') : '') + inline(c)).join('');
    return inline(line);
  }).join('\n');
}
export function drawMarks(ta, under) {
  let raf = 0;
  const render = () => {
    cancelAnimationFrame(raf); raf = 0;
    if (!ta.offsetParent) return;
    const cs = getComputedStyle(ta);
    for (const k of COPY) under.style[k] = cs[k];
    under.style.width = ta.clientWidth + parseFloat(cs.borderLeftWidth) + parseFloat(cs.borderRightWidth) + 'px';
    under.style.transform = ta.scrollTop || ta.scrollLeft ? `translate(${-ta.scrollLeft}px,${-ta.scrollTop}px)` : '';
    under.innerHTML = markdownMarks(ta.value) + '​';
  };
  const soon = () => { if (!raf) raf = requestAnimationFrame(render); };
  ta.addEventListener('input', render); ta.addEventListener('scroll', soon);
  const ro = new ResizeObserver(soon); ro.observe(ta);
  if (document.fonts) { document.fonts.ready.then(soon); document.fonts.addEventListener('loadingdone', soon); }
  ta.classList.add('marked');
  render();
  return {
    // Someone else's edit: bindText has already put the new text in the box.
    redraw: render,
    stop: () => {
      cancelAnimationFrame(raf);
      ta.removeEventListener('input', render); ta.removeEventListener('scroll', soon);
      ro.disconnect();
      if (document.fonts) document.fonts.removeEventListener('loadingdone', soon);
      ta.classList.remove('marked'); under.replaceChildren();
    },
  };
}
