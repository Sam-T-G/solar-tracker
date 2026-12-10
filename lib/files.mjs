// Photos and files attached to portal docs (PORTAL.md "Attachments"). The bytes live outside the
// rooms: Firestore keeps each room under 1 MB, and a phone photo alone can be bigger than that.
//   gcs     Cloud Run: a private Cloud Storage bucket (PORTAL_FILES_BUCKET), read and written with the
//           service account's token; nothing in the bucket is public, every read goes through the relay
//   file    local runs: STORE_DIR/files
//   memory  tests
// The backend follows REVIEW_STORE (firestore -> gcs), so a local relay never touches the bucket.
import { mkdirSync, readFileSync, writeFileSync, existsSync, rmSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { Readable } from 'node:stream';
import { kind as storeKind, accessToken } from './store.mjs';

const KIND = storeKind === 'firestore' ? 'gcs' : storeKind;
const BUCKET = process.env.PORTAL_FILES_BUCKET || 'rcc-deck-relay-portal-files';
const DIR = join(process.env.STORE_DIR || '/tmp/deck-relay-store', 'files');
const mem = new Map();
const safePath = (path) => { if (!/^[a-z0-9-]+\/[0-9a-f]{12}\/[0-9a-f]{16}$/.test(path)) throw new Error('bad file path'); return path; };
const objUrl = (path) => `https://storage.googleapis.com/storage/v1/b/${BUCKET}/o/${encodeURIComponent(path)}`;

export const MAX_BYTES = 20 * 1024 * 1024;

// What may be attached, by extension, with the type it is served as. Images, PDFs, office files,
// data, code, and CAD files the four teams use. Nothing a browser would run as a page (no html, svg).
export const TYPES = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', heic: 'image/heic', heif: 'image/heif',
  pdf: 'application/pdf',
  txt: 'text/plain', md: 'text/plain', csv: 'text/csv', tsv: 'text/plain', json: 'application/json', log: 'text/plain',
  ino: 'text/plain', c: 'text/plain', h: 'text/plain', cpp: 'text/plain', hpp: 'text/plain', py: 'text/plain',
  doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  zip: 'application/zip', stl: 'model/stl', '3mf': 'model/3mf', step: 'application/step', stp: 'application/step', f3d: 'application/octet-stream',
  kicad_sch: 'text/plain', kicad_pcb: 'text/plain', fzz: 'application/octet-stream',
};
export function typeOf(name) { const m = /\.([a-z0-9_]+)$/i.exec(name || ''); return m ? TYPES[m[1].toLowerCase()] || null : null; }

// An image must really be one: a file named .png that isn't gets refused instead of served as an image.
const MAGIC = { 'image/jpeg': [[0xff, 0xd8, 0xff]], 'image/png': [[0x89, 0x50, 0x4e, 0x47]], 'image/gif': [[0x47, 0x49, 0x46, 0x38]], 'image/webp': [[0x52, 0x49, 0x46, 0x46]], 'application/pdf': [[0x25, 0x50, 0x44, 0x46]] };
export function looksLike(type, buf) {
  if (type === 'image/heic' || type === 'image/heif') return buf.length > 12 && buf.toString('latin1', 4, 8) === 'ftyp';
  const sigs = MAGIC[type]; if (!sigs) return true;
  return sigs.some((s) => s.every((b, i) => buf[i] === b));
}

// put takes the bytes as an async iterable of chunks, so an upload streams from the browser through
// the relay to the bucket without the relay ever holding the whole file (the relay has 256 MB).
const collect = async (chunks) => { const out = []; for await (const c of chunks) out.push(c); return Buffer.concat(out); };
export async function put(path, chunks, type) {
  safePath(path);
  if (KIND === 'memory') { mem.set(path, { buf: await collect(chunks), type }); return; }
  if (KIND === 'file') { const f = join(DIR, path); mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, await collect(chunks)); writeFileSync(f + '.type', type); return; }
  const t = await accessToken();
  const r = await fetch(`https://storage.googleapis.com/upload/storage/v1/b/${BUCKET}/o?uploadType=media&name=${encodeURIComponent(path)}`, { method: 'POST', headers: { Authorization: 'Bearer ' + t, 'Content-Type': type }, body: chunks, duplex: 'half' });
  if (!r.ok) throw new Error(`storage put ${path}: ${r.status} ${(await r.text()).slice(0, 200)}`);
}

// open gives {stream, type, size}: a download streams from the bucket to the browser the same way.
export async function open(path) {
  safePath(path);
  if (KIND === 'memory') { const v = mem.get(path); return v ? { stream: Readable.from([v.buf]), type: v.type, size: v.buf.length } : null; }
  if (KIND === 'file') { const f = join(DIR, path); if (!existsSync(f)) return null; const buf = readFileSync(f); return { stream: Readable.from([buf]), type: readFileSync(f + '.type', 'utf8'), size: buf.length }; }
  const t = await accessToken();
  const r = await fetch(objUrl(path) + '?alt=media', { headers: { Authorization: 'Bearer ' + t } });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`storage get ${path}: ${r.status}`);
  return { stream: Readable.fromWeb(r.body), type: r.headers.get('content-type') || 'application/octet-stream', size: Number(r.headers.get('content-length')) || null };
}

export async function del(path) {
  safePath(path);
  if (KIND === 'memory') { mem.delete(path); return; }
  if (KIND === 'file') { const f = join(DIR, path); rmSync(f, { force: true }); rmSync(f + '.type', { force: true }); return; }
  const t = await accessToken();
  const r = await fetch(objUrl(path), { method: 'DELETE', headers: { Authorization: 'Bearer ' + t } });
  if (!r.ok && r.status !== 404) throw new Error(`storage delete ${path}: ${r.status}`);
}
export const kind = KIND;

// ---------- Metrics event logs (lib/metrics.mjs): NDJSON text objects under metrics/<club>/<yyyy-mm-dd>/,
// in the same private bucket (or folder, or memory) as attachments. Their own path check, so neither
// kind of path can be used to reach the other.
const safeLog = (path) => { if (!/^metrics\/[a-z0-9-]+\/\d{4}-\d{2}-\d{2}\/[0-9A-Za-z:.-]+\.ndjson$/.test(path)) throw new Error('bad log path'); return path; };
const safePrefix = (prefix) => { if (!/^metrics\/[a-z0-9-]+\/(\d{4}-\d{2}-\d{2}\/)?$/.test(prefix)) throw new Error('bad log prefix'); return prefix; };
export async function putLog(path, text) {
  safeLog(path);
  if (KIND === 'memory') { mem.set(path, { buf: Buffer.from(text), type: 'application/x-ndjson' }); return; }
  if (KIND === 'file') { const f = join(DIR, path); mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, text); return; }
  const t = await accessToken();
  const r = await fetch(`https://storage.googleapis.com/upload/storage/v1/b/${BUCKET}/o?uploadType=media&name=${encodeURIComponent(path)}`, { method: 'POST', headers: { Authorization: 'Bearer ' + t, 'Content-Type': 'application/x-ndjson' }, body: text });
  if (!r.ok) throw new Error(`storage put ${path}: ${r.status} ${(await r.text()).slice(0, 200)}`);
}
export async function readLog(path) {
  safeLog(path);
  if (KIND === 'memory') { const v = mem.get(path); return v ? v.buf.toString('utf8') : null; }
  if (KIND === 'file') { const f = join(DIR, path); return existsSync(f) ? readFileSync(f, 'utf8') : null; }
  const t = await accessToken();
  const r = await fetch(objUrl(path) + '?alt=media', { headers: { Authorization: 'Bearer ' + t } });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`storage get ${path}: ${r.status}`);
  return r.text();
}
// Every log object name under a prefix (metrics/<club>/ or metrics/<club>/<day>/), sorted.
export async function listLogs(prefix) {
  safePrefix(prefix);
  if (KIND === 'memory') return [...mem.keys()].filter((k) => k.startsWith(prefix)).sort();
  if (KIND === 'file') {
    const root = join(DIR, prefix); if (!existsSync(root)) return [];
    const out = [], walk = (d, rel) => { for (const e of readdirSync(d, { withFileTypes: true })) { if (e.isDirectory()) walk(join(d, e.name), rel + e.name + '/'); else if (e.name.endsWith('.ndjson')) out.push(prefix + rel + e.name); } };
    walk(root, ''); return out.sort();
  }
  const t = await accessToken(), out = [];
  let page = '';
  do {
    const r = await fetch(`https://storage.googleapis.com/storage/v1/b/${BUCKET}/o?prefix=${encodeURIComponent(prefix)}&fields=items(name),nextPageToken${page ? '&pageToken=' + encodeURIComponent(page) : ''}`, { headers: { Authorization: 'Bearer ' + t } });
    if (!r.ok) throw new Error(`storage list ${prefix}: ${r.status}`);
    const j = await r.json(); for (const it of j.items || []) out.push(it.name); page = j.nextPageToken || '';
  } while (page);
  return out.sort();
}
export async function delLog(path) {
  safeLog(path);
  if (KIND === 'memory') { mem.delete(path); return; }
  if (KIND === 'file') { rmSync(join(DIR, path), { force: true }); return; }
  const t = await accessToken();
  const r = await fetch(objUrl(path), { method: 'DELETE', headers: { Authorization: 'Bearer ' + t } });
  if (!r.ok && r.status !== 404) throw new Error(`storage delete ${path}: ${r.status}`);
}
