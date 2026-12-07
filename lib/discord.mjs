// Posts a short line to a project's Discord channel through a webhook (projects.mjs discordEnv).
// Fire and forget: a Discord outage or a missing webhook never blocks a portal change. Mentions are
// turned off on every post (allowed_mentions), so a post can never ping @everyone or a role.
const queue = [];
let sending = false;

export function enabled(p) { return !!(p && p.discordEnv && process.env[p.discordEnv]); }

export function post(p, content) {
  const url = p && p.discordEnv && process.env[p.discordEnv];
  if (!url) return false;
  // Members' text can hold masked links ([text](url)); show the real address instead, so a post can
  // never dress up one link as another.
  const text = String(content).replace(/\[([^\]]*)\]\(\s*<?(https?:\/\/[^)\s>]+)>?\s*\)/g, '$1 (<$2>)').slice(0, 1900);
  queue.push({ url, body: { content: text, allowed_mentions: { parse: [] }, username: p.name } });
  if (queue.length > 50) queue.shift();     // a burst never piles up without bound
  drain();
  return true;
}

async function drain() {
  if (sending) return;
  sending = true;
  while (queue.length) {
    const m = queue.shift();
    try {
      const r = await fetch(m.url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(m.body) });
      if (r.status === 429) {                 // rate limited: wait as told, then retry this one
        const wait = Math.min(10000, 1000 * Number(r.headers.get('retry-after') || 1));
        queue.unshift(m); await new Promise((ok) => setTimeout(ok, wait)); continue;
      }
      if (!r.ok) console.error('discord post', r.status, (await r.text()).slice(0, 200));
    } catch (e) { console.error('discord post', e.message); }
  }
  sending = false;
}

// For tests: wait until everything queued has been sent.
export async function flush() { while (sending || queue.length) await new Promise((ok) => setTimeout(ok, 20)); }
