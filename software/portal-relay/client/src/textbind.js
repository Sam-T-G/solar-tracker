// Bind a <textarea> to a shared Y.Text: typing here becomes the smallest edit to the shared text, and
// someone else's edit updates the box while keeping this person's cursor and selection in place.
export function bindText(ta, ytext, opts = {}) {
  const ORIGIN = {};
  ta.value = ytext.toString();
  grow(ta);
  const onInput = () => {
    const prev = ytext.toString(), next = ta.value;
    if (prev === next) return;
    let a = 0; while (a < prev.length && a < next.length && prev[a] === next[a]) a++;
    let b = 0; while (b < prev.length - a && b < next.length - a && prev[prev.length - 1 - b] === next[next.length - 1 - b]) b++;
    ytext.doc.transact(() => {
      if (prev.length - a - b) ytext.delete(a, prev.length - a - b);
      if (next.length - a - b) ytext.insert(a, next.slice(a, next.length - b));
      if (opts.onEdit) opts.onEdit();
    }, ORIGIN);
    grow(ta);
  };
  const observer = (event, tr) => {
    if (tr.origin === ORIGIN) return;
    let s = ta.selectionStart, e = ta.selectionEnd, old = 0;
    for (const op of event.delta) {
      if (op.retain) old += op.retain;
      else if (op.insert) { const n = typeof op.insert === 'string' ? op.insert.length : 1; if (old < s) s += n; if (old < e) e += n; }
      else if (op.delete) { const d = op.delete; if (old < s) s -= Math.min(d, s - old); if (old < e) e -= Math.min(d, e - old); old += d; }
    }
    const focused = ta.getRootNode().activeElement === ta;
    ta.value = ytext.toString(); grow(ta);
    if (focused) ta.setSelectionRange(s, e);
  };
  ta.addEventListener('input', onInput);
  ytext.observe(observer);
  return () => { ta.removeEventListener('input', onInput); ytext.unobserve(observer); };
}
export function grow(ta) { ta.style.height = 'auto'; ta.style.height = Math.min(ta.scrollHeight + 2, 320) + 'px'; }
