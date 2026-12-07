// node test-client.mjs <deck-repo> <deck.html> [shots-dir]: the browser client end to end, with real
// input, two people each in their own Chrome, against a local relay. The deck page is served with its
// review.js swapped for the v2 client. Each click lands on an element checked to be topmost there.
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { readFileSync, existsSync, statSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join, extname } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';

const [REPO, DECK, SHOTS] = process.argv.slice(2);
const SECRET = 'client-test-' + Math.random().toString(36).slice(2);
process.env.SESSION_SECRET = SECRET; process.env.REVIEW_STORE = 'memory';
const auth = await import('./lib/auth.mjs');
const fails = [];
const check = (ok, m) => { console.log((ok ? '  ok   ' : '  FAIL ') + m); if (!ok) fails.push(m); };

// ---------- Relay.
const rport = 21000 + Math.floor(Math.random() * 9000);
const relay = spawn(process.execPath, [new URL('./server.mjs', import.meta.url).pathname], { env: { ...process.env, PORT: String(rport), REVIEW_STORE: 'memory', SESSION_SECRET: SECRET, ADMINS: 'sam@example.test' }, stdio: ['ignore', 'ignore', 'inherit'] });
const RELAY = `http://127.0.0.1:${rport}`;
for (let i = 0; i < 60; i++) { try { if ((await fetch(RELAY + '/health')).ok) break; } catch { await sleep(100); } }
await fetch(RELAY + '/api/members/gdg', { method: 'POST', headers: { Authorization: 'Bearer ' + auth.mintSession('sam@example.test', 'Sam'), 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'kai@example.test', name: 'Kai' }) });

// ---------- The deck, with the v2 client in place of review.js. `edit` lets a test change the deck.
let edit = (h) => h;
const T = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml', '.jpg': 'image/jpeg', '.png': 'image/png', '.mp4': 'video/mp4' };
const site = createServer((q, s) => {
  const p = join(REPO, decodeURIComponent(q.url.split(/[?#]/)[0]));
  if (!existsSync(p) || statSync(p).isDirectory()) { s.writeHead(404); return s.end(); }
  let body = readFileSync(p);
  if (p.endsWith('.html')) body = edit(body.toString('utf8').replace(/<script src="[^"]*review\.js" defer><\/script>/, `<script src="${RELAY}/client/v1/annotate.js" defer></script>`));
  s.writeHead(200, { 'content-type': T[extname(p)] || 'application/octet-stream' }); s.end(body);
});
await new Promise((r) => site.listen(0, '127.0.0.1', r));
const URL0 = `http://127.0.0.1:${site.address().port}/${DECK}`;

// ---------- One Chrome per person, driven over CDP.
const chromes = [];
async function browser(name, email) {
  const port = 9400 + Math.floor(Math.random() * 500);
  const ch = spawn('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', ['--headless=new', '--use-mock-keychain', '--password-store=basic', '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows', `--remote-debugging-port=${port}`, `--user-data-dir=${mkdtempSync(join(tmpdir(), 'tc-'))}`, '--no-first-run', '--hide-scrollbars', '--force-color-profile=srgb', 'about:blank'], { stdio: 'ignore' });
  chromes.push(ch);
  let t; for (let i = 0; i < 60 && !t; i++) { try { t = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find((x) => x.type === 'page'); } catch { await sleep(200); } }
  const ws = new WebSocket(t.webSocketDebuggerUrl); await new Promise((r) => ws.addEventListener('open', r));
  let n = 0; const pend = new Map(), errs = [];
  ws.addEventListener('message', (m) => {
    const d = JSON.parse(m.data);
    if (d.id && pend.has(d.id)) { pend.get(d.id)(d); pend.delete(d.id); }
    else if (d.method === 'Runtime.exceptionThrown') errs.push(d.params.exceptionDetails.exception?.description || d.params.exceptionDetails.text);
    else if (d.method === 'Runtime.consoleAPICalled' && d.params.type === 'error') errs.push(d.params.args.map((a) => a.value || a.description).join(' '));
  });
  // A command that never answers fails after 20 s, naming itself, instead of hanging the run.
  const send = (method, params = {}) => new Promise((ok, no) => {
    const i = ++n, timer = setTimeout(() => { pend.delete(i); no(new Error(`${name}: ${method} did not answer in 20 s`)); }, 20000);
    pend.set(i, (d) => { clearTimeout(timer); d.error ? no(new Error(method + ': ' + d.error.message)) : ok(d.result); });
    ws.send(JSON.stringify({ id: i, method, params }));
  });
  const ev = async (x) => { const r = await send('Runtime.evaluate', { expression: x, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error(name + ': ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text)); return r.result.value; };
  await send('Page.enable'); await send('Runtime.enable'); await send('Page.bringToFront'); await send('Emulation.setFocusEmulationEnabled', { enabled: true });
  await send('Emulation.setDeviceMetricsOverride', { width: 1600, height: 900, deviceScaleFactor: 1, mobile: false });
  const sess = { token: auth.mintSession(email, name), name, email, clubs: ['gdg'], exp: Date.now() + 86400000 };
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `try{localStorage.setItem('rcc-review-v2-session', ${JSON.stringify(JSON.stringify(sess))})}catch(e){}` });
  const mouse = (type, x, y, extra = {}) => send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1, ...extra });
  const B = {
    name, errs, ev, send,
    async go(url) { await send('Page.navigate', { url }); for (let i = 0; i < 80; i++) { await sleep(100); try { if (await ev('document.readyState') === 'complete') break; } catch { /* navigating */ } } await send('Page.bringToFront'); await sleep(2600); },
    // A typed key is one keyDown carrying its text, then keyUp. Never set nativeVirtualKeyCode: those
    // are platform codes (macOS Space is 49, not 32), and a wrong one makes Chrome press one native key
    // and release another, so the first stays down and repeats as "Unidentified" thousands of times a second.
    async key(key, code, vk, mods = 0, text) {
      const b = { key, code, windowsVirtualKeyCode: vk, modifiers: mods };
      await send('Input.dispatchKeyEvent', { type: text && !mods ? 'keyDown' : 'rawKeyDown', ...b, ...(text && !mods ? { text, unmodifiedText: text } : {}), ...(mods === 4 && key === 'a' ? { commands: ['selectAll'] } : {}) });
      await send('Input.dispatchKeyEvent', { type: 'keyUp', ...b }); await sleep(120);
    },
    type: (text) => send('Input.insertText', { text }),
    async move(x, y) { await mouse('mouseMoved', x, y, { button: 'none' }); await sleep(60); },
    async click(x, y, mods = 0) { await mouse('mouseMoved', x, y, { button: 'none' }); await mouse('mousePressed', x, y, { modifiers: mods }); await mouse('mouseReleased', x, y, { modifiers: mods }); await sleep(250); },
    async drag(x0, y0, x1, y1, mods = 0) { await mouse('mouseMoved', x0, y0, { button: 'none' }); await mouse('mousePressed', x0, y0, { modifiers: mods }); for (let k = 1; k <= 8; k++) await mouse('mouseMoved', x0 + (x1 - x0) * k / 8, y0 + (y1 - y0) * k / 8, { modifiers: mods, buttons: 1 }); await mouse('mouseReleased', x1, y1, { modifiers: mods }); await sleep(300); },
    // A control inside the client's shadow root: its center, after checking it is what the pointer hits.
    async ui(sel) {
      const p = await ev(`(() => { const s = document.querySelector('.rvw2-host').shadowRoot, el = s.querySelector(${JSON.stringify(sel)}); if (!el) return null; const r = el.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2; const hit = s.elementFromPoint(x, y); return { x, y, top: !!hit && (hit === el || el.contains(hit)) }; })()`);
      if (!p) throw new Error(`${name}: nothing matches ${sel}`); if (!p.top) throw new Error(`${name}: ${sel} is covered`);
      return p;
    },
    async press(sel) { const p = await B.ui(sel); await B.click(p.x, p.y); },
    sh: (x) => ev(`(() => { const s = document.querySelector('.rvw2-host').shadowRoot; return (${x}); })()`),
    // Changes cross between two browsers through the relay; allow for a slow moment, not a lost update.
    async until(x, ms = 12000) { const t0 = Date.now(); while (Date.now() - t0 < ms) { try { const v = await ev(x); if (v) return v; } catch { /* not yet */ } await sleep(80); } return null; },
    shot: async (f) => { if (!SHOTS) return; const r = await send('Page.captureScreenshot', { format: 'png' }); writeFileSync(join(SHOTS, f), Buffer.from(r.data, 'base64')); },
    close: () => { try { ws.close(); } catch { /* closed */ } },
  };
  return B;
}
const SH = `document.querySelector('.rvw2-host').shadowRoot`;

const A = await browser('Sam', 'sam@example.test'), Bc = await browser('Kai', 'kai@example.test');
try {
  // ---------- Loading, and staying out of the way.
  await A.go(URL0 + '#12'); await Bc.go(URL0 + '#12');
  check(await A.until(`window.__review && window.__review.v === 2 && window.__review.app.provider.status === 'off'`), 'the client loads and stays offline until review is used (no idle connection)');
  check(await A.sh(`s.querySelector('.bar').hidden`) && (await A.ev(`${SH}.querySelectorAll('.mark,.pin').length`)) === 0, 'nothing shows on the slide until annotate mode (presenting stays clean)');
  // ---------- Sam: annotate mode, hover, click an element, write, post.
  await A.key('a', 'KeyA', 65, 0, 'a');
  check(await A.sh(`!s.querySelector('.bar').hidden && !s.querySelector('.capture').hidden`), 'A turns annotate mode on: toolbar and capture layer');
  check(await A.until(`window.__review.live()`), 'and connects, with the saved session');
  const h2 = await A.ev(`(() => { const s = document.querySelectorAll('.deck > .slide')[11]; const r = s.querySelector('h2').getBoundingClientRect(); return { left: r.left, top: r.top, width: r.width, height: r.height }; })()`);
  await A.move(h2.left + 20, h2.top + h2.height / 2);
  const hov = await A.until(`(() => { const m = ${SH}.querySelector('.mark.hover'); if (!m) return null; const r = m.getBoundingClientRect(); return { left: r.left, width: r.width }; })()`);
  check(hov && Math.abs(hov.left - h2.left) < 3 && Math.abs(hov.width - h2.width) < 3, `hovering the headline outlines the whole headline, not one word (${hov && Math.round(hov.width)} vs ${Math.round(h2.width)} px)`);
  const before = await A.ev('__deck.state().i');
  await A.click(h2.left + 20, h2.top + h2.height / 2);
  check(await A.until(`!${SH}.querySelector('.pop').hidden && !!${SH}.querySelector('.pop textarea.note')`), 'clicking it opens the composer next to it');
  check((await A.ev('__deck.state().i')) === before, 'the click did not move the deck');
  await A.type('Make this headline bigger');
  await A.key(' ', 'Space', 32, 0, ' ');
  check((await A.ev('__deck.state().i')) === before && (await A.sh(`s.querySelector('textarea.note').value`)) === 'Make this headline bigger ', 'Space typed in the note stays in the note');
  await A.key('Enter', 'Enter', 13, 4);
  const pinA = await A.until(`(() => { const p = ${SH}.querySelector('.pin'); return p && { x: p.getBoundingClientRect().left + 13, y: p.getBoundingClientRect().top + 13 }; })()`);
  check(pinA && Math.abs(pinA.x - (h2.left + h2.width)) < 30 && Math.abs(pinA.y - h2.top) < 30, `⌘Enter posts it: a pin at the headline's corner (${pinA && Math.round(pinA.x)},${pinA && Math.round(pinA.y)})`);
  // ---------- Kai sees it live, at the same element.
  await Bc.key('a', 'KeyA', 65, 0, 'a');
  const t0 = Date.now();
  check(await Bc.until(`(() => { const p = ${SH}.querySelector('.pin'); return p && p.textContent.startsWith('S'); })()`), `Kai sees Sam's pin (${Date.now() - t0} ms)`);
  // ---------- Presence: Sam's cursor shows on Kai's screen, named by the relay.
  await A.move(800, 450); await A.move(820, 460);
  check(await Bc.until(`(() => { const c = ${SH}.querySelector('.cursor span'); return c && c.textContent === 'Sam'; })()`), 'Kai sees Sam\'s cursor, labeled Sam');
  check(await Bc.until(`(() => { const f = [...${SH}.querySelectorAll('.face')]; return f.some((x) => /^S/.test(x.textContent) && x.title.startsWith('Sam')); })()`), 'Kai\'s toolbar shows Sam present, with their slide');
  // ---------- Text: Sam drags across words and suggests an edit.
  const li = await A.ev(`(() => { const s = document.querySelectorAll('.deck > .slide')[11]; const b = [...s.querySelectorAll('.beats .body')].find((x) => /new hire took orders/.test(x.textContent));
    const word = (w) => { const t = document.createTreeWalker(b, NodeFilter.SHOW_TEXT); let n; while ((n = t.nextNode())) { const k = n.nodeValue.indexOf(w); if (k >= 0) { const r = document.createRange(); r.setStart(n, k); r.setEnd(n, k + w.length); return r.getClientRects()[0]; } } };
    const a = word('every'), z = word('drink'); return { x0: a.left + 2, y: a.top + a.height / 2, x1: z.right - 2 }; })()`);
  await A.drag(li.x0, li.y, li.x1, li.y);
  const quote = await A.until(`${SH}.querySelector('.pop .quote') && ${SH}.querySelector('.pop .quote').textContent`);
  check(quote === 'every drink', `dragging across words selects exactly them ("${quote}")`);
  await A.press('[data-k="suggestion"]');
  check((await A.sh(`s.querySelector('.rep').value`)) === 'every drink', 'Suggest edit fills in the selected words to rewrite');
  await A.key('a', 'KeyA', 65, 4); await A.type('all the drinks');
  await A.press('[data-post]');
  check(await A.until(`(() => { const a = window.__review.app.model.all().find((x) => x.get('kind') === 'suggestion'); return a && a.get('suggestion').toString() === 'all the drinks' && a.get('target').type === 'text'; })()`), 'the suggestion is saved with its text-quote target');
  check(await A.until(`${SH}.querySelectorAll('.mark.tx').length >= 1`), 'the suggested words are highlighted');
  // ---------- Box: Shift-drag over the photo.
  const ph = await A.ev(`(() => { const r = document.querySelectorAll('.deck > .slide')[11].querySelector('figure img').getBoundingClientRect(); return { l: r.left, t: r.top, w: r.width, h: r.height }; })()`);
  await A.drag(ph.l + ph.w * 0.3, ph.t + ph.h * 0.3, ph.l + ph.w * 0.6, ph.t + ph.h * 0.55, 8);
  check(await A.until(`!${SH}.querySelector('.pop').hidden && !!${SH}.querySelector('.pop textarea.note')`), 'Shift-drag over the photo opens the composer for that region');
  await A.type('Crop tighter on the machine'); await A.key('Enter', 'Enter', 13, 4);
  check(await A.until(`window.__review.app.model.all().some((a) => a.get('target') && a.get('target').type === 'box' && a.get('target').selectors.some((s) => s.type === 'Within'))`), 'the region is saved relative to the photo');
  await A.shot('client-a-annotations.png');
  // ---------- Kai opens Sam's headline note; both type in it at once.
  const id = await A.ev(`window.__review.app.model.all().find((a) => a.get('body').toString().startsWith('Make this headline'))?.get('id')`);
  await Bc.until(`${SH}.querySelectorAll('.pin').length >= 3`);
  await Bc.ev(`window.__review.app.openThread(${JSON.stringify(id)})`);
  await Bc.until(`!${SH}.querySelector('.pop').hidden && !!${SH}.querySelector('.body-y')`);
  await A.ev(`window.__review.app.openThread(${JSON.stringify(id)})`);
  await A.until(`!!${SH}.querySelector('.body-y')`);
  // Real clicks put the caret at the end (Sam) and the start (Kai) of the note.
  const box = (P) => P.ev(`(() => { const r = ${SH}.querySelector('.body-y').getBoundingClientRect(); return { l: r.left, r: r.right, y: r.top + r.height / 2 }; })()`);
  const ba = await box(A), bb = await box(Bc);
  await A.click(ba.r - 3, ba.y); await Bc.click(bb.l + 2, bb.y);
  await A.type(' and bolder'); await Bc.type('Please: ');
  const want = 'Please: Make this headline bigger and bolder';
  const got = [await A.until(`${SH}.querySelector('.body-y').value === ${JSON.stringify(want)}`), await Bc.until(`${SH}.querySelector('.body-y').value === ${JSON.stringify(want)}`)];
  check(got[0] && got[1], `Sam and Kai type in the same note at once: both see both edits (Sam sees "${await A.sh(`s.querySelector('.body-y').value`)}", Kai sees "${await Bc.sh(`s.querySelector('.body-y').value`)}")`);
  check(await A.until(`${SH}.querySelector('.typing') && /Kai is typing/.test(${SH}.querySelector('.typing').textContent)`), 'Sam sees "Kai is typing…"');
  // ---------- Reply, then resolve.
  const rb = await Bc.ui('.replybox'); await Bc.click(rb.x, rb.y); await Bc.type('On it'); await Bc.key('Enter', 'Enter', 13);
  check(await A.until(`[...${SH}.querySelectorAll('.reply textarea')].some((t) => t.value === 'On it')`), 'Kai\'s reply shows in Sam\'s open thread');
  await Bc.press('[data-resolve]');
  check(await A.until(`${SH}.querySelector('.status.ok') && /Resolved by Kai/.test(${SH}.querySelector('.status.ok').textContent)`), 'Kai resolves it; Sam\'s thread says so');
  // ---------- An agent, over the API.
  const tok = await (await fetch(RELAY + '/auth/agent-token', { method: 'POST', headers: { Authorization: 'Bearer ' + auth.mintSession('kai@example.test', 'Kai'), 'Content-Type': 'application/json' }, body: JSON.stringify({ label: 'test' }) })).json();
  const deckId = await A.ev(`document.querySelector('.deck').getAttribute('data-deck')`);
  const r = await (await fetch(`${RELAY}/api/d/gdg/${deckId}`, { method: 'POST', headers: { Authorization: 'Bearer ' + tok.token, 'Content-Type': 'application/json' }, body: JSON.stringify({ op: 'annotate', slide: 'spot-the-letters', n: 12, kind: 'task', text: 'Check the credit line spacing', target: { type: 'text', selectors: [{ type: 'TextQuote', exact: 'Waits stayed under 10 minutes all day.' }] } }) })).json();
  check(await A.until(`!!${SH}.querySelector('.pin.agent')`), 'an agent\'s task appears on the slide with the agent mark');
  await A.ev(`window.__review.app.closePop()`);
  check(await A.until(`[...${SH}.querySelectorAll('.mark.tx')].length >= 2`), 'the agent\'s text-quote target is found and highlighted');
  // ---------- Inbox.
  await A.key('i', 'KeyI', 73, 0, 'i');
  const items = await A.until(`${SH}.querySelectorAll('.drawer .item').length`);
  check(items === 3, `I opens the notes inbox: 3 open (${items})`);
  await A.press(`.drawer .item[data-id="${r.id}"]`);
  check(await A.until(`!${SH}.querySelector('.pop').hidden && /credit line/.test(${SH}.querySelector('.body-y').value)`), 'clicking a note in the inbox opens its thread');
  await A.key('Escape', 'Escape', 27); await A.key('Escape', 'Escape', 27);
  // ---------- Re-anchoring after the deck changes: a new line above the quoted one.
  edit = (h) => h.replace('<li><span class="body">Waits stayed', '<li><span class="body">A brand new line goes here first.<span class="detail" data-beat>X</span></span></li>\n      <li><span class="body">Waits stayed');
  await A.go(URL0 + '#12'); await A.key('a', 'KeyA', 65, 0, 'a');
  const st = await A.until(`(() => { const app = window.__review.app; const a = app.model.get(${JSON.stringify(r.id)}); if (!a) return null; const res = app.resolveAnn(a); const rr = res.rects()[0]; const txt = document.elementsFromPoint(rr.left + 4, rr.top + rr.height / 2).map((e) => e.textContent).find((t) => /Waits stayed/.test(t || '')); return res.status + (txt ? ' on the quoted line' : ' elsewhere'); })()`);
  check(st === 'moved on the quoted line' || st === 'anchored on the quoted line', `after a line is added above it, the agent's note still finds its words (${st})`);
  edit = (h) => h;
  // ---------- Leaving annotate mode, and the idle disconnect.
  await A.key('Escape', 'Escape', 27);
  check(await A.until(`${SH}.querySelectorAll('.mark,.pin').length === 0 && ${SH}.querySelector('.bar').hidden`), 'Esc leaves annotate mode and the slide is clean again');
  await A.ev(`(() => { const app = window.__review.app; app.lastActive = Date.now() - 601000; app.idleCheck(); })()`);
  check(await A.until(`window.__review.app.provider.status === 'off'`), 'ten idle minutes later it disconnects, so the relay can sleep');
  await A.key('a', 'KeyA', 65, 0, 'a');
  check(await A.until(`window.__review.live()`), 'pressing A again reconnects');
  await A.key('Escape', 'Escape', 27);
  // ---------- Speakers on the board, by selecting slides and clicking a person.
  await Bc.go(URL0.replace(/#.*$/, '') + '?view=review');
  check(await Bc.until(`${SH}.querySelectorAll('.card').length === 33`), 'the board shows all 33 slides');
  await Bc.press('[data-check="2"]'); const p5 = await Bc.ui('[data-check="5"]'); await Bc.click(p5.x, p5.y, 8);
  check((await Bc.sh(`s.querySelectorAll('.card.sel').length`)) === 4, 'click then Shift-click selects slides 3 to 6');
  await Bc.press('.person[data-name="Kai"]');
  check(await A.until(`window.__review.ownerOf(2) === 'Kai' && window.__review.ownerOf(5) === 'Kai' && !window.__review.ownerOf(6)`), 'clicking a person gives them those slides, live on Sam\'s deck too');
  check(await Bc.until(`${SH}.querySelectorAll('.card .hand').length >= 1`), 'the board marks where Kai takes over');
  check(await Bc.until(`${SH}.querySelectorAll('.thumb iframe').length >= 4`), 'slide thumbnails load as they come into view');
  await Bc.shot('client-board.png');
  check(!A.errs.length && !Bc.errs.length, 'no console errors' + (A.errs[0] || Bc.errs[0] ? ': ' + (A.errs[0] || Bc.errs[0]) : ''));
} catch (e) { check(false, 'crashed: ' + e.message); }
A.close(); Bc.close(); await sleep(200); for (const c of chromes) c.kill(); relay.kill(); site.close();
console.log(`\n${fails.length ? fails.length + ' failed' : 'all passed'}`);
process.exit(fails.length ? 1 : 0);
