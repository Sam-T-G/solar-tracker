#!/usr/bin/env node
// Publishes the portal's queue to this repo: decided decisions go to docs/decisions/NNNN-<name>.md and
// finished test records to docs/testing/T-NNN-<name>.md. Anything with a member's name in it is
// skipped (the repo is public), and the script says which lines to fix in the portal.
//
//   node scripts/publish.mjs            write, commit, push, then mark each doc published in the portal
//   node scripts/publish.mjs --dry-run  show what would be written, change nothing
//
// Needs an agent token: in the portal, open Your profile > Connect Claude, create a token, and save it
// in ~/.config/rcc-review/agent-token (or set PORTAL_TOKEN). Run it from anywhere inside the repo.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const RELAY = (process.env.PORTAL_RELAY || 'https://deck-relay-954308885597.us-west1.run.app').replace(/\/$/, '');
const PROJECT = 'solar';
const dry = process.argv.includes('--dry-run');
const git = (...a) => execFileSync('git', a, { encoding: 'utf8' }).trim();
const die = (m) => { console.error(m); process.exit(1); };

const tokenFile = join(homedir(), '.config', 'rcc-review', 'agent-token');
const token = (process.env.PORTAL_TOKEN || (existsSync(tokenFile) ? readFileSync(tokenFile, 'utf8') : '')).trim();
if (!token) die(`No agent token. In the portal, open Your profile > Connect Claude, create a token, and save it in ${tokenFile}.`);

const root = git('rev-parse', '--show-toplevel');
process.chdir(root);
if (git('branch', '--show-current') !== 'main') die('Switch to main first: published docs go straight to main.');
if (git('status', '--porcelain', 'docs/')) die('docs/ has uncommitted changes. Commit or stash them first, so this commit holds only the published docs.');

async function api(path, body) {
  const r = await fetch(`${RELAY}/api/p/${PROJECT}${path}`, body ? { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : { headers: { Authorization: 'Bearer ' + token } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) die(`The portal answered ${r.status}: ${j.error || 'no details'}`);
  return j;
}

// A doc published before keeps its file; a new one always takes the next free number, even if an
// earlier record has the same title (two runs of the same test are two records).
const SAFE = /^docs\/(decisions\/\d{4}|testing\/T-\d{3})-[a-z0-9-]+\.md$/;
function pathFor(item) {
  if (item.path) { if (!SAFE.test(item.path)) die(`The portal gave "${item.path}" as the file for "${item.title}", which is outside docs/decisions and docs/testing. Nothing was written.`); return item.path; }
  if (!/^[a-z0-9-]+$/.test(item.slug) || !['docs/decisions', 'docs/testing'].includes(item.dir)) die(`Unexpected file name for "${item.title}". Nothing was written.`);
  const dir = item.dir, files = existsSync(dir) ? readdirSync(dir) : [];
  if (item.kind === 'decision') {
    const n = Math.max(0, ...files.map((f) => (/^(\d{4})-/.exec(f) || [])[1]).filter(Boolean).map(Number)) + 1;
    return `${dir}/${String(n).padStart(4, '0')}-${item.slug}.md`;
  }
  const n = Math.max(0, ...files.map((f) => (/^T-(\d{3})-/.exec(f) || [])[1]).filter(Boolean).map(Number)) + 1;
  return `${dir}/T-${String(n).padStart(3, '0')}-${item.slug}.md`;
}

const queue = await api('/publish');
if (!queue.length) { console.log('Nothing is waiting to be published.'); process.exit(0); }
const written = [];
for (const item of queue) {
  if (item.names_found.length) {
    console.log(`Skipped "${item.title}": it has member names. Take them out in the portal, then run this again:`);
    for (const n of item.names_found) console.log(`  line ${n.line}: ${n.name} in "${n.text}"`);
    continue;
  }
  const path = pathFor(item);
  if (dry) { console.log(`Would write ${path}:\n${item.markdown.split('\n').slice(0, 8).map((l) => '  ' + l).join('\n')}\n  ...`); continue; }
  mkdirSync(item.dir, { recursive: true });
  writeFileSync(path, item.markdown);
  written.push({ ...item, path });
  console.log(`Wrote ${path}`);
}
if (dry || !written.length) process.exit(0);

git('add', ...written.map((w) => w.path));
if (!git('diff', '--cached', '--name-only')) { console.log('The files already match the repo. Marking them published.'); }
else {
  git('commit', '-m', `docs: publish from the portal: ${written.map((w) => w.title).join('; ')}`.slice(0, 200));
  try { git('push'); } catch {
    // Undo this script's own commit and files, so running it again does not number the same docs twice.
    git('reset', '-q', '--soft', 'HEAD~1');
    git('restore', '--staged', ...written.map((w) => w.path));
    for (const w of written) if (existsSync(w.path)) rmSync(w.path);
    die('The push failed (someone else probably pushed first), so nothing was published and the files were taken back out. Run git pull, then run this script again.');
  }
}
const commit = git('rev-parse', 'HEAD');
for (const w of written) await api('', { op: 'published', id: w.id, path: w.path, commit });
console.log(`Published ${written.length} doc${written.length === 1 ? '' : 's'} at ${commit.slice(0, 7)}.`);
