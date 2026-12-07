// Durable storage for the relay: a tiny document store with three backends.
//   firestore  Cloud Run: Firestore over REST, with the service account's token from the metadata server
//   file       local restarts: one JSON file per document under STORE_DIR
//   memory     unit tests
// Documents are plain JSON objects; binary (a Yjs state) travels as base64 inside them.
// REVIEW_STORE picks the backend (default firestore). Collections in use: reviews (v1),
// ydocs (one Yjs document per deck), snapshots, members, agentTokens.
import { mkdirSync, readFileSync, writeFileSync, existsSync, renameSync } from 'node:fs';
import { join } from 'node:path';

const KIND = process.env.REVIEW_STORE || 'firestore';
const DIR = process.env.STORE_DIR || '/tmp/deck-relay-store';
const mem = new Map();
const key = (col, id) => col + '/' + id;
const safe = (id) => encodeURIComponent(id).replace(/%/g, '_');

// ---------- Firestore over REST (no client library: the relay has few dependencies on purpose).
let token = null, projectId = process.env.GOOGLE_CLOUD_PROJECT || null;
async function meta(path) {
  const r = await fetch('http://metadata.google.internal/computeMetadata/v1/' + path, { headers: { 'Metadata-Flavor': 'Google' } });
  if (!r.ok) throw new Error('metadata ' + r.status);
  return r;
}
async function auth() {
  // admin.mjs runs on a laptop: it passes the gcloud user's token instead of the metadata server's.
  if (process.env.STORE_ACCESS_TOKEN) { projectId = projectId || 'rcc-deck-relay'; return process.env.STORE_ACCESS_TOKEN; }
  if (!projectId) projectId = await (await meta('project/project-id')).text();
  if (!token || token.exp < Date.now() + 60000) {
    const t = await (await meta('instance/service-accounts/default/token')).json();
    token = { v: t.access_token, exp: Date.now() + t.expires_in * 1000 };
  }
  return token.v;
}
const url = (col, id) => `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents/${col}/${encodeURIComponent(id)}`;

export async function get(col, id) {
  if (KIND === 'memory') { const v = mem.get(key(col, id)); return v ? JSON.parse(v) : null; }
  if (KIND === 'file') { const f = join(DIR, col, safe(id) + '.json'); return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : null; }
  const t = await auth();
  const r = await fetch(url(col, id), { headers: { Authorization: 'Bearer ' + t } });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`firestore get ${col}/${id}: ${r.status}`);
  const j = await r.json();
  return JSON.parse(j.fields?.json?.stringValue || 'null');
}

export async function put(col, id, doc) {
  const text = JSON.stringify(doc);
  if (KIND === 'memory') { mem.set(key(col, id), text); return; }
  if (KIND === 'file') {
    const d = join(DIR, col); mkdirSync(d, { recursive: true });
    const f = join(d, safe(id) + '.json'); writeFileSync(f + '.tmp', text); renameSync(f + '.tmp', f); return;
  }
  if (text.length > 1000000) throw new Error(`document ${col}/${id} is over Firestore's 1 MB limit (${text.length} bytes)`);
  const t = await auth();
  const r = await fetch(url(col, id), {
    method: 'PATCH', headers: { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' },
    body: JSON.stringify({ fields: { json: { stringValue: text } } }),
  });
  if (!r.ok) throw new Error(`firestore put ${col}/${id}: ${r.status} ${(await r.text()).slice(0, 200)}`);
}

export async function del(col, id) {
  if (KIND === 'memory') { mem.delete(key(col, id)); return; }
  if (KIND === 'file') { const f = join(DIR, col, safe(id) + '.json'); if (existsSync(f)) writeFileSync(f, 'null'); return; }
  const t = await auth();
  const r = await fetch(url(col, id), { method: 'DELETE', headers: { Authorization: 'Bearer ' + t } });
  if (!r.ok && r.status !== 404) throw new Error(`firestore delete ${col}/${id}: ${r.status}`);
}

export const kind = KIND;
export { auth as accessToken };
