// Photos and files on a doc (PORTAL.md "Attachments"). Members add them with the button, by dropping
// them on the doc page, or by pasting a picture into the editor. The bytes go to the relay, which keeps
// them in a private bucket and hands them only to signed-in members, so every picture here is fetched
// with the session and shown from a blob URL (an <img src> can't carry the session).
//
// Photos are re-encoded in the browser before upload: big phone photos shrink to 2560 px on the long
// side, and re-encoding drops the camera's metadata, including the GPS spot where it was taken.
import { useEffect, useRef, useState } from 'preact/hooks';
import { useApp, useArrived } from './state.jsx';
import { Dialog, IconBtn, useAct, ActNote, ICON } from './ui.jsx';
import { ago, plural } from './util.js';

export const ACCEPT = '.jpg,.jpeg,.png,.gif,.webp,.heic,.heif,.pdf,.txt,.md,.csv,.tsv,.json,.log,.ino,.c,.h,.cpp,.hpp,.py,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.zip,.stl,.3mf,.step,.stp,.f3d,.kicad_sch,.kicad_pcb,.fzz';
const MAX = 20 * 1024 * 1024, LONG = 2560;
export const isImage = (t) => /^image\/(jpeg|png|gif|webp)$/.test(t);
export const size = (n) => (n < 1024 ? n + ' B' : n < 1048576 ? Math.round(n / 1024) + ' KB' : (n / 1048576).toFixed(n < 10485760 ? 1 : 0) + ' MB');
const extOf = (name) => (/\.([a-z0-9_]+)$/i.exec(name) || [, ''])[1].toLowerCase();

// ---------- Fetching: one blob URL per photo, kept while the page is open and dropped at sign-out.
const blobs = new Map();
// Blob URLs already shown once: a photo fades in the first time it lands, and never again when the
// same picture is drawn again (the doc text re-rendering, a return visit to the doc).
const shown = new Set();
export function clearFiles() { for (const p of blobs.values()) p.then((u) => URL.revokeObjectURL(u), () => {}); blobs.clear(); shown.clear(); }
// Fade a picture in when it finishes loading, unless this URL was on screen before.
const landed = (img, url) => { if (!shown.has(url)) { shown.add(url); img.classList.add('pic-in'); } };
const get = (app, docId, fileId) => fetch(`${app.relay}/api/p/${app.project.id}/file/${docId}/${fileId}`, { headers: { Authorization: 'Bearer ' + app.api.token } })
  .then((r) => { if (!r.ok) throw new Error(r.status === 404 ? 'This file was removed.' : `The relay answered ${r.status}.`); return r.blob(); });
export function fileUrl(app, docId, fileId) {
  const k = docId + '/' + fileId;
  if (!blobs.has(k)) {
    const p = get(app, docId, fileId).then((b) => URL.createObjectURL(b));
    p.catch(() => blobs.delete(k));     // a failed load can be tried again
    blobs.set(k, p);
  }
  return blobs.get(k);
}
function useFileUrl(app, docId, fileId) {
  const [s, set] = useState({ url: null, error: null });
  useEffect(() => { let live = true; fileUrl(app, docId, fileId).then((url) => live && set({ url, error: null }), (e) => live && set({ url: null, error: e.message })); return () => { live = false; }; }, [docId, fileId]);
  return s;
}
// Photos come from the cache; other files are fetched for the download and let go right after.
export async function download(app, docId, f) {
  const cached = isImage(f.type), url = cached ? await fileUrl(app, docId, f.id) : URL.createObjectURL(await get(app, docId, f.id));
  const a = document.createElement('a');
  a.href = url; a.download = f.name; document.body.appendChild(a); a.click(); a.remove();
  if (!cached) setTimeout(() => URL.revokeObjectURL(url), 30000);
}

// Pictures written into the doc as ![caption](attachment:<id>) come out of the sanitizer as
// <img data-file="<id>"> (util.js); this gives each one its picture.
export function fillImages(el, app, docId) {
  if (!el) return;
  el.querySelectorAll('img[data-file]').forEach((img) => {
    const id = img.getAttribute('data-file');
    if (img.dataset.filled === id) return;
    img.dataset.filled = id;
    fileUrl(app, docId, id).then((u) => {
      if (!shown.has(u)) img.addEventListener('load', () => landed(img, u), { once: true });
      img.src = u;
    }, () => { img.alt = (img.alt ? img.alt + ': ' : '') + 'this picture was removed from the doc'; img.classList.add('gone'); });
  });
}

// ---------- Preparing a photo: shrink, strip metadata, keep the orientation the camera meant.
async function prepare(file) {
  const type = file.type || '', ext = extOf(file.name);
  const decodable = /^image\/(jpeg|png|webp|heic|heif)$/.test(type) || ['jpg', 'jpeg', 'png', 'webp', 'heic', 'heif'].includes(ext);
  if (!decodable) return { blob: file, name: file.name };
  // A photo this browser can't redraw would go up with its location data, so it doesn't go up.
  const cant = new Error(`This browser can't open ${file.name}, so it can't take the location data out of it. Save it as a JPEG first (on an iPhone, Share, then Save as JPEG), then add it.`);
  if (typeof createImageBitmap !== 'function') throw cant;
  let bmp;
  try { bmp = await createImageBitmap(file, { imageOrientation: 'from-image' }); } catch { throw cant; }
  const k = Math.min(1, LONG / Math.max(bmp.width, bmp.height)), w = Math.round(bmp.width * k), h = Math.round(bmp.height * k);
  const keepPng = (type === 'image/png' || ext === 'png') && file.size < 1.5 * 1048576 && k === 1;   // screenshots stay sharp
  if (keepPng) { bmp.close(); return { blob: file, name: file.name, w, h }; }
  const c = document.createElement('canvas'); c.width = w; c.height = h;
  const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, w, h); g.drawImage(bmp, 0, 0, w, h); bmp.close();
  const blob = await new Promise((ok) => c.toBlob(ok, 'image/jpeg', 0.86));
  if (!blob) throw cant;
  return { blob, name: file.name.replace(/\.[^.]+$/, '') + '.jpg', w, h };
}

function send(app, docId, prep, onProgress) {
  return new Promise((ok, no) => {
    const q = new URLSearchParams({ doc: docId, name: prep.name }); if (prep.w) { q.set('w', prep.w); q.set('h', prep.h); }
    const x = new XMLHttpRequest();
    x.open('POST', `${app.relay}/api/p/${app.project.id}/file?${q}`);
    x.setRequestHeader('Authorization', 'Bearer ' + app.api.token);
    x.setRequestHeader('Content-Type', 'application/octet-stream');
    x.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(e.loaded / e.total); };
    x.onload = () => { let j = {}; try { j = JSON.parse(x.responseText); } catch { /* not JSON */ } if (x.status === 200) ok(j.result); else no(new Error(j.error || `The relay answered ${x.status}.`)); };
    x.onerror = () => no(new Error("The upload didn't reach the relay. Check the connection and try again."));
    x.send(prep.blob);
  });
}

// The upload queue for the doc page: the button, drops, and pastes all add to it. Each item remembers
// its doc, so an upload still running when the page moves to another doc lands where it started and its
// row stays with that doc. Two go up at a time.
let seq = 0;
const AT_ONCE = 2;
export function useUploads(docId) {
  const app = useApp();
  const [list, setList] = useState([]);
  const waiting = useRef([]), running = useRef(0);
  const patch = (k, v) => setList((l) => l.map((u) => (u.k === k ? { ...u, ...v } : u)));
  const pump = () => {
    while (running.current < AT_ONCE && waiting.current.length) {
      const job = waiting.current.shift(); running.current++;
      prepare(job.file).then((prep) => {
        if (prep.blob.size > MAX) throw new Error(`${prep.name} is ${size(prep.blob.size)}. Files can be up to 20 MB.`);
        return send(app, job.doc, prep, (p) => patch(job.k, { p }));
      })
        .then((f) => { setList((l) => l.filter((u) => u.k !== job.k)); if (job.onDone) job.onDone(f, job.doc); })
        .catch((e) => patch(job.k, { error: e.message }))
        .finally(() => { running.current--; pump(); });
    }
  };
  const add = (files, onDone, doc = docId) => {
    for (const file of files) {
      const k = ++seq, photo = /^image\//.test(file.type) || /\.(jpe?g|png|webp|heic|heif)$/i.test(file.name);
      if (!photo && file.size > MAX) { setList((l) => [...l, { k, doc, name: file.name, error: `${file.name} is ${size(file.size)}. Files can be up to 20 MB.` }]); continue; }
      setList((l) => [...l, { k, doc, name: file.name, p: 0, file }]);
      waiting.current.push({ k, doc, file, onDone }); pump();
    }
  };
  const retry = (u) => { setList((l) => l.filter((x) => x.k !== u.k)); if (u.file) add([u.file], undefined, u.doc); };
  const dismiss = (u) => setList((l) => l.filter((x) => x.k !== u.k));
  return { list: list.filter((u) => u.doc === docId), add, retry, dismiss };
}

const may = (app, d, f) => f.by.key === app.me.key || d.author.key === app.me.key || app.me.admin;
const FILE_IC = { pdf: 'PDF', csv: 'CSV', tsv: 'TSV', xls: 'XLS', xlsx: 'XLS', doc: 'DOC', docx: 'DOC', ppt: 'PPT', pptx: 'PPT', zip: 'ZIP', stl: 'STL', '3mf': '3MF', step: 'STEP', stp: 'STEP', ino: 'INO', json: 'JSON' };

function Thumb({ d, f, onOpen, cls = '' }) {
  const app = useApp(), { url, error } = useFileUrl(app, d.id, f.id);
  const ratio = f.w && f.h ? `${f.w} / ${f.h}` : '4 / 3';
  return (
    <li class={'shot' + cls}>
      <button type="button" class="shot-btn" onClick={onOpen} aria-label={`Open ${f.caption || f.name}`}>
        <span class="shot-frame" style={{ aspectRatio: ratio }}>{url ? <img src={url} alt="" loading="lazy" onLoad={(e) => landed(e.currentTarget, url)} /> : error ? <span class="shot-err">{error}</span> : <span class="skel shot-skel" />}</span>
      </button>
      <p class="shot-cap">{f.caption || <span class="quiet">{f.by.name}, {ago(f.at)}</span>}</p>
    </li>
  );
}

function FileRow({ d, f, cls = '' }) {
  const app = useApp(), [run, st] = useAct();
  const ext = extOf(f.name);
  return (
    <li class={'file-row' + cls}>
      <span class="file-ic" aria-hidden="true">{FILE_IC[ext] || ext.toUpperCase().slice(0, 4) || 'FILE'}</span>
      <span class="file-main"><b>{f.name}</b><small>{size(f.size)}, added by {f.by.name} {ago(f.at)}</small></span>
      <span class="file-acts">
        <button type="button" class="btn text sm" onClick={() => run(() => download(app, d.id, f))}>Download</button>
        {may(app, d, f) && <IconBtn label={`Remove ${f.name}`} onClick={() => run(() => app.api.op({ op: 'file_remove', id: d.id, file: f.id }), 'Removed')}>{ICON.trash}</IconBtn>}
      </span>
      <ActNote st={st} />
    </li>
  );
}

function Viewer({ d, photos, at, dir, onClose, onMove, onInsert }) {
  const app = useApp(), f = photos[at];
  const { url, error } = useFileUrl(app, d.id, f ? f.id : '');
  const [cap, setCap] = useState(f ? f.caption : '');
  const [run, st] = useAct(), [runRm, stRm] = useAct();
  useEffect(() => { setCap(f ? f.caption || '' : ''); }, [f && f.id]);
  useEffect(() => {
    const k = (e) => { if (e.target.tagName === 'INPUT') return; if (e.key === 'ArrowRight') onMove(1); if (e.key === 'ArrowLeft') onMove(-1); };
    window.addEventListener('keydown', k); return () => window.removeEventListener('keydown', k);
  }, [at, photos.length]);
  if (!f) return null;
  const saveCap = (e) => { e.preventDefault(); if (cap.trim() === (f.caption || '')) return; run(() => app.api.op({ op: 'file_caption', id: d.id, file: f.id, caption: cap }), 'Saved'); };
  return (
    <Dialog open onClose={onClose} title={photos.length > 1 ? `Photo ${at + 1} of ${photos.length}` : 'Photo'} wide>
      <div class="viewer">
        <div class="viewer-stage">
          {url ? <img key={url} src={url} alt={f.caption || f.name} data-dir={dir || undefined} /> : error ? <p class="act-error">{error}</p> : <span class="skel viewer-skel" />}
          {photos.length > 1 && <>
            <IconBtn cls="viewer-prev" label="Previous photo" onClick={() => onMove(-1)}><svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" aria-hidden="true"><path d="M12.5 4.5L7 10l5.5 5.5" /></svg></IconBtn>
            <IconBtn cls="viewer-next" label="Next photo" onClick={() => onMove(1)}><svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" aria-hidden="true"><path d="M7.5 4.5L13 10l-5.5 5.5" /></svg></IconBtn>
          </>}
        </div>
        <form class="viewer-cap" onSubmit={saveCap}>
          <label class="field"><span>Caption</span><input value={cap} maxLength={280} onInput={(e) => setCap(e.currentTarget.value)} onBlur={saveCap} placeholder="What the photo shows, like the A0 reading under the lamp" /></label>
          <ActNote st={st} />
        </form>
        <p class="viewer-meta">{f.name}, {size(f.size)}{f.w ? `, ${f.w} by ${f.h}` : ''}. Added by {f.by.name} {ago(f.at)}.</p>
        <div class="form-actions viewer-acts">
          {may(app, d, f) && <button type="button" class="btn text rm" onClick={() => runRm(async () => { await app.api.op({ op: 'file_remove', id: d.id, file: f.id }); onClose(); })}>{ICON.trash}Remove</button>}
          <span class="spacer" />
          {onInsert && <button type="button" class="btn" onClick={() => { onInsert(f); onClose(); }}>Put it in the note</button>}
          <button type="button" class="btn primary" onClick={() => download(app, d.id, f)}>Download</button>
        </div>
        <ActNote st={stRm} />
      </div>
    </Dialog>
  );
}

// The "Photos and files" section of a doc. `up` is the page's upload queue (useUploads), so drops on
// the page and pastes in the editor show their progress here too.
// ready: the doc's file list has synced, so files that show up after it (an upload finishing, someone
// else adding one) rise in and the ones already there don't.
export function Attachments({ d, files: all, up, onInsert, ready = true }) {
  const pick = useRef(null);
  const [open, setOpen] = useState(-1);
  const [dir, setDir] = useState(0);     // which way the viewer last moved, so the next photo slides in from that side
  const photos = all.filter((f) => isImage(f.type)), others = all.filter((f) => !isImage(f.type));
  const arrived = useArrived(all.map((f) => f.id), ready);
  const cls = (f) => (arrived.has(f.id) ? ' entered' : '');
  const move = (n) => { setDir(n); setOpen((i) => (i + n + photos.length) % photos.length); };
  return (
    <section class="attachments" aria-labelledby="att-h">
      <div class="att-head">
        <h2 id="att-h">Photos and files{all.length > 0 && <span class="quiet"> {all.length}</span>}</h2>
        <button type="button" class="btn sm" onClick={() => pick.current.click()}>{ICON.plus}Add</button>
        <input ref={pick} type="file" multiple accept={ACCEPT} hidden onChange={(e) => { up.add([...e.currentTarget.files]); e.currentTarget.value = ''; }} />
      </div>
      {up.list.length > 0 && <ul class="uploads" aria-live="polite">{up.list.map((u) => (
        <li key={u.k} class={'upload' + (u.error ? ' failed' : '')}>
          <span class="upload-name">{u.name}</span>
          {u.error ? <><span class="act-error" role="alert">{u.error}</span><span class="upload-acts">{u.file && <button type="button" class="btn sm" onClick={() => up.retry(u)}>Try again</button>}<button type="button" class="btn sm text" onClick={() => up.dismiss(u)}>Dismiss</button></span></>
            : <><span class="upload-bar" role="progressbar" aria-label={`Uploading ${u.name}`} aria-valuemin="0" aria-valuemax="100" aria-valuenow={Math.round(u.p * 100)}><span style={{ transform: `scaleX(${Math.max(0.04, u.p)})` }} /></span><span class="quiet upload-pct">{u.p >= 1 ? 'Saving' : Math.round(u.p * 100) + '%'}</span></>}
        </li>))}</ul>}
      {all.length === 0 && up.list.length === 0 ? (
        <p class="att-hint">Drop photos or files on this page{onInsert ? ', or paste a photo into the text' : ''}. Up to 20 MB each, and only project members can open them.</p>
      ) : <>
        {photos.length > 0 && <ul class="shots" aria-label={plural(photos.length, 'photo')}>{photos.map((f, i) => <Thumb key={f.id} d={d} f={f} cls={cls(f)} onOpen={() => { setDir(0); setOpen(i); }} />)}</ul>}
        {others.length > 0 && <ul class="files" aria-label={plural(others.length, 'file')}>{others.map((f) => <FileRow key={f.id} d={d} f={f} cls={cls(f)} />)}</ul>}
      </>}
      {open >= 0 && photos[open] && <Viewer d={d} photos={photos} at={open} dir={dir} onClose={() => setOpen(-1)} onMove={move} onInsert={onInsert} />}
    </section>
  );
}

// Drop files anywhere on the page: a full-page target shows while something is dragged over it.
export function useDrop(onFiles) {
  const [over, setOver] = useState(false);
  const latest = useRef(onFiles); latest.current = onFiles;
  useEffect(() => {
    let depth = 0;
    const has = (e) => e.dataTransfer && [...e.dataTransfer.types].includes('Files');
    const enter = (e) => { if (!has(e)) return; e.preventDefault(); depth++; setOver(true); };
    const leave = (e) => { if (!has(e)) return; depth = Math.max(0, depth - 1); if (!depth) setOver(false); };
    const overF = (e) => { if (has(e)) e.preventDefault(); };
    const drop = (e) => { if (!has(e)) return; e.preventDefault(); depth = 0; setOver(false); if (e.dataTransfer.files.length) latest.current([...e.dataTransfer.files]); };
    window.addEventListener('dragenter', enter); window.addEventListener('dragleave', leave); window.addEventListener('dragover', overF); window.addEventListener('drop', drop);
    return () => { window.removeEventListener('dragenter', enter); window.removeEventListener('dragleave', leave); window.removeEventListener('dragover', overF); window.removeEventListener('drop', drop); };
  }, []);
  return over;
}
