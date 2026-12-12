// A project's public GitHub state for the portal's overview: milestones, issues and pull requests,
// and recent commits. Unauthenticated GitHub allows 60 requests an hour per address, and every
// portal visitor shares the relay's address, so the relay asks at most once a minute per repo and
// sends the last ETag (a "not modified" answer does not count against that limit). Cloud Run shares its
// outbound address with other services, so the 60 can be used up by them; with GITHUB_TOKEN set (a
// read-only token, secret github-token) the limit is 5,000 an hour for the token instead.
const API = process.env.GITHUB_API || 'https://api.github.com';
const FRESH_MS = 60000;
const cache = new Map();   // repo -> { at, data, etags: {path: etag}, bodies: {path: json}, pending }

async function get(c, path) {
  const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'deck-relay-portal', 'X-GitHub-Api-Version': '2022-11-28' };
  if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN.trim()}`;
  if (c.etags[path]) headers['If-None-Match'] = c.etags[path];
  const r = await fetch(API + path, { headers });
  if (r.status === 304) return c.bodies[path];
  if (!r.ok) throw new Error(`github ${path}: ${r.status}`);
  const j = await r.json();
  c.etags[path] = r.headers.get('etag') || ''; c.bodies[path] = j;
  return j;
}

function shape(milestones, issues, commits) {
  return {
    milestones: milestones.map((m) => ({ number: m.number, title: m.title, description: m.description || '', open: m.open_issues, closed: m.closed_issues, state: m.state, due: m.due_on, url: m.html_url }))
      .sort((a, b) => a.title.localeCompare(b.title, 'en', { numeric: true })),
    issues: issues.map((i) => ({
      number: i.number, title: i.title, state: i.state, pr: !!i.pull_request, url: i.html_url,
      labels: (i.labels || []).map((l) => (typeof l === 'string' ? l : l.name)),
      milestone: i.milestone ? i.milestone.title : null, assignees: (i.assignees || []).map((a) => a.login),
      updated: i.updated_at, closed: i.closed_at,
    })),
    commits: commits.map((c) => ({ sha: c.sha, message: (c.commit.message || '').split('\n')[0].slice(0, 200), at: c.commit.author ? c.commit.author.date : null, author: c.author ? c.author.login : (c.commit.author ? c.commit.author.name : ''), url: c.html_url })),
  };
}

export async function summary(repo) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error('bad repo');
  const c = cache.get(repo) || { at: 0, data: null, etags: {}, bodies: {}, pending: null };
  cache.set(repo, c);
  if (c.data && Date.now() - c.at < FRESH_MS) return c.data;
  if (!c.pending) {
    c.pending = (async () => {
      try {
        const [m, i, k] = await Promise.all([
          get(c, `/repos/${repo}/milestones?state=all&per_page=100`),
          get(c, `/repos/${repo}/issues?state=all&per_page=100&sort=updated`),
          get(c, `/repos/${repo}/commits?per_page=15`),
        ]);
        c.data = { repo, fetched: new Date().toISOString(), ...shape(m, i, k) }; c.at = Date.now();
      } catch (e) {
        console.error('github summary', repo, e.message);
        if (!c.data) throw e;                       // first load failed: say so
        c.at = Date.now() - FRESH_MS + 15000;       // keep the last good copy, try again in 15 s
      } finally { c.pending = null; }
      return c.data;
    })();
  }
  return c.pending;
}
