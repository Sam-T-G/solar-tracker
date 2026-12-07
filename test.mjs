// node test.mjs [base-url]: checks a relay end to end. With no URL it starts
// server.mjs on a free local port; with one it checks a deployed relay.
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';

let base = process.argv[2], child = null;
if (!base) {
  const port = 20000 + Math.floor(Math.random() * 20000);
  const env = { ...process.env, PORT: String(port), REVIEW_STORE: 'memory' };
  child = spawn(process.execPath, [new URL('./server.mjs', import.meta.url).pathname], { env, stdio: 'ignore' });
  base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 50; i++) { try { if ((await fetch(base + '/health')).ok) break; } catch { await sleep(100); } }
}
base = base.replace(/\/$/, '');
const fails = [];
const check = (ok, m) => { console.log((ok ? '  ok   ' : '  FAIL ') + m); if (!ok) fails.push(m); };
const ORIGIN = 'https://sam-t-g.github.io';
const topic = 'gdgdeck-' + Math.random().toString(36).slice(2).padEnd(12, 'x') + Math.random().toString(36).slice(2, 10);

// Listen the way a browser's EventSource does, and collect messages.
function listen(t, origin = ORIGIN) {
  const got = [], ctl = new AbortController();
  const ready = fetch(`${base}/${t}/sse`, { headers: { Origin: origin, Accept: 'text/event-stream' }, signal: ctl.signal }).then(async (r) => {
    got.status = r.status; got.acao = r.headers.get('access-control-allow-origin');
    if (!r.ok) return;
    const dec = new TextDecoder(); let buf = '';
    for await (const chunk of r.body) {
      buf += dec.decode(chunk, { stream: true });
      let k; while ((k = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, k); buf = buf.slice(k + 2);
        const data = block.split('\n').find((l) => l.startsWith('data: '));
        if (data) got.push(JSON.parse(data.slice(6)));
      }
    }
  }).catch(() => {});
  return { got, stop: () => ctl.abort(), ready };
}
const post = (t, body, origin = ORIGIN) => fetch(`${base}/${t}`, { method: 'POST', body, headers: { Origin: origin } });

check((await (await fetch(base + '/health')).text()) === 'ok', 'health check answers');
const a = listen(topic), b = listen(topic);
await sleep(800);
check(a.got[0] && a.got[0].event === 'open' && a.got.acao === ORIGIN, `a listener opens with CORS for the deck site (${a.got.status}, ${a.got.acao})`);
const t0 = Date.now();
const r = await post(topic, JSON.stringify({ t: 'key', k: 'ArrowRight' }));
check(r.ok && r.headers.get('access-control-allow-origin') === ORIGIN, `a publish is accepted (${r.status})`);
for (let i = 0; i < 40 && b.got.length < 2; i++) await sleep(50);
const m = b.got.find((x) => x.event === 'message');
check(m && JSON.parse(m.message).k === 'ArrowRight', `every listener gets it, in ntfy's shape (${Date.now() - t0} ms)`);
const fileDeck = listen(topic, 'null'); await sleep(500);
check(fileDeck.got.acao === 'null', 'a deck opened as a local file (origin null) may listen');
check((await post('notadeck', '{}')).status === 404, 'a topic that is not a deck name is refused');
check((await post('gdgdeck-short', '{}')).status === 404, 'a short, guessable topic is refused');
check((await post(topic, 'x'.repeat(5000))).status === 413, 'a large message is refused');
const explorai = await post(topic, '{"x":1}', 'https://pcolee.github.io');
check(explorai.ok && explorai.headers.get('access-control-allow-origin') === 'https://pcolee.github.io', `the ExplorAI decks may publish (${explorai.status})`);
const evil = await post(topic, '{}', 'https://example.com');
check(evil.status === 403, `another site may not publish (${evil.status})`);
// A flood from one address meets the limit; a presenter's pace never does.
const flood = await Promise.all(Array.from({ length: 300 }, () => post(topic, '{}').then((x) => x.status, () => 0)));
const limited = flood.includes(429);
check(limited, 'a flood from one address is slowed (429)');
a.stop(); b.stop(); fileDeck.stop();

if (child) child.kill();
console.log(`\n${fails.length ? fails.length + ' failed' : 'all passed'}`);
process.exit(fails.length ? 1 : 0);
