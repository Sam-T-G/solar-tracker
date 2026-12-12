// Live rooms: one Yjs document per deck, shared over WebSocket with the standard Yjs sync and
// awareness protocols (the same wire format as y-websocket), so browsers use y-protocols as is.
//
// A room loads from the store on first use (ydocs/<club>--<deck>), saves a moment after each change,
// keeps an hourly snapshot ring (snapshots/<room>--<0..47>, two days) so anything deleted can be
// recovered, and leaves memory ten minutes after its last connection closes. The relay runs as one
// instance, so a room's memory copy is the truth while it is loaded.
//
// Awareness (presence: which slide, live selection, cursor, typing) is relayed and never stored.
// Identity is not taken from awareness: after every presence change the relay sends message type 10,
// a JSON map of awareness client id -> the signed-in { name, via } of the connection that owns it,
// so a browser labels people only from what the relay verified.
import * as Y from 'yjs';
import * as syncProtocol from 'y-protocols/sync';
import * as awarenessProtocol from 'y-protocols/awareness';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import * as store from './store.mjs';
import { sweepActivity } from './deckdoc.mjs';
import { isPortalRoom, byClub } from './projects.mjs';

const MSG_SYNC = 0, MSG_AWARENESS = 1, MSG_WHO = 10, MSG_REFUSED = 11;
const SAVE_AFTER_MS = 1000, IDLE_UNLOAD_MS = 600000, SNAPSHOT_EVERY_MS = 3600000, PING_MS = 30000;
const MAX_CONNS_PER_ROOM = 40;
const rooms = new Map();     // "club/deck" -> Room
const loading = new Map();

const roomId = (club, deck) => club + '--' + deck;

class Room {
  constructor(club, deck) {
    this.club = club; this.deck = deck; this.key = club + '/' + deck;
    this.doc = new Y.Doc({ gc: true });
    this.awareness = new awarenessProtocol.Awareness(this.doc);
    this.awareness.setLocalState(null);          // the relay itself is not a participant
    this.conns = new Map();                      // ws -> { ids: Set<clientID>, who }
    this.saveT = null; this.idleT = null; this.dirty = false; this.lastSnap = 0;
    this.doc.on('update', (update, origin) => {
      const e = encoding.createEncoder();
      encoding.writeVarUint(e, MSG_SYNC); syncProtocol.writeUpdate(e, update);
      const msg = encoding.toUint8Array(e);
      for (const ws of this.conns.keys()) send(ws, msg);
      this.dirty = true; this.scheduleSave();
      for (const fn of this.listeners) { try { fn(origin); } catch { /* a watcher */ } }
    });
    this.listeners = new Set();
    this.awareness.on('update', ({ added, updated, removed }, origin) => {
      const changed = added.concat(updated, removed);
      const c = this.conns.get(origin);
      if (c) {
        added.forEach((id) => c.ids.add(id));
        // A presence that was cleared and then set again with the same client id (a page back from the
        // back-forward cache, or a reconnect) arrives as an update, not an add, since the awareness
        // still remembers its clock. Count it as this connection's again, unless another connection
        // has that id.
        updated.forEach((id) => { if (!c.ids.has(id) && ![...this.conns.values()].some((o) => o !== c && o.ids.has(id))) c.ids.add(id); });
        removed.forEach((id) => c.ids.delete(id));
      }
      const e = encoding.createEncoder();
      encoding.writeVarUint(e, MSG_AWARENESS);
      encoding.writeVarUint8Array(e, awarenessProtocol.encodeAwarenessUpdate(this.awareness, changed));
      const msg = encoding.toUint8Array(e);
      for (const ws of this.conns.keys()) send(ws, msg);
    });
    this.sweep = setInterval(() => sweepActivity(this.doc), 60000);
    this.sweep.unref();
  }
  scheduleSave() {
    clearTimeout(this.saveT);
    // A failed save marks the room unsaved again, so the retry really writes it, and waits longer after
    // each failure (up to a minute) so a stuck save does not run every second.
    this.saveT = setTimeout(() => this.save().then(() => { this.retryMs = 0; }).catch((e) => {
      this.dirty = true; this.retryMs = Math.min(60000, (this.retryMs || SAVE_AFTER_MS) * 2);
      console.error(`room save failed, retrying in ${this.retryMs / 1000} s`, this.key, e.message);
      clearTimeout(this.saveT); this.saveT = setTimeout(() => this.scheduleSave(), this.retryMs);
    }), SAVE_AFTER_MS);
  }
  async save() {
    if (!this.dirty) return;
    this.dirty = false;
    const raw = Y.encodeStateAsUpdate(this.doc);
    this.size = raw.length;
    if (raw.length > 650000) console.error(`ROOM NEARLY FULL: ${this.key} is ${raw.length} bytes (Firestore's limit is about 740,000)`);
    const state = Buffer.from(raw).toString('base64');
    const at = new Date().toISOString();
    await store.put('ydocs', roomId(this.club, this.deck), { club: this.club, deck: this.deck, state, at });
    if (Date.now() - this.lastSnap > SNAPSHOT_EVERY_MS) {
      this.lastSnap = Date.now();
      const slot = Math.floor(Date.now() / SNAPSHOT_EVERY_MS) % 48;
      await store.put('snapshots', roomId(this.club, this.deck) + '--' + slot, { club: this.club, deck: this.deck, state, at });
    }
    // Rooms in a project club (portal rooms, and the relay-only p-dlog, p-dbridge, and p-dtwin rooms) are not decks.
    if (!isPortalRoom(this.club, this.deck) && !byClub(this.club)) await indexDeck(this);
  }
  touch() {
    clearTimeout(this.idleT);
    if (!this.conns.size) this.idleT = setTimeout(() => this.unload(), IDLE_UNLOAD_MS);
  }
  async unload() {
    if (this.conns.size) return;
    clearTimeout(this.saveT); await this.save().catch(() => { this.dirty = true; });
    // Someone joined, or a change came through the API, while it was saving: keep the room.
    if (this.conns.size || this.dirty) { this.touch(); if (this.dirty) this.scheduleSave(); return; }
    clearInterval(this.sweep); rooms.delete(this.key); this.doc.destroy();
  }
  // A change to the document, from the relay (agents) or a browser. fn(origin) is called after each.
  watch(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
}

// The deck index: what agents see in list_decks. Built from what clients publish in meta.
async function indexDeck(room) {
  const meta = room.doc.getMap('meta').toJSON();
  const anns = room.doc.getMap('annotations');
  let open = 0; anns.forEach((a) => { if (a.get('status') !== 'resolved') open++; });
  const idx = (await store.get('index', 'decks')) || { decks: {} };
  idx.decks[room.key] = { club: room.club, deck: room.deck, title: meta.title || room.deck, liveUrl: meta.liveUrl || null, slides: Array.isArray(meta.slides) ? meta.slides.length : null, open, at: new Date().toISOString() };
  await store.put('index', 'decks', idx);
}
// Called with each room right after it loads (the portal watches its doc rooms this way).
const loadHooks = [];
export function onRoomLoad(fn) { loadHooks.push(fn); }
// The signed-in identity behind a change: a browser's change has its WebSocket as the origin.
export function whoOf(r, origin) { const c = r.conns.get(origin); return c ? c.who : null; }

export async function deckIndex() { return ((await store.get('index', 'decks')) || { decks: {} }).decks; }

export async function room(club, deck) {
  const k = club + '/' + deck;
  if (rooms.has(k)) { const r = rooms.get(k); r.touch(); return r; }   // API use keeps a room loaded too
  if (!loading.has(k)) {
    loading.set(k, (async () => {
      const r = new Room(club, deck);
      const saved = await store.get('ydocs', roomId(club, deck));
      if (saved && saved.state) { const buf = Buffer.from(saved.state, 'base64'); Y.applyUpdate(r.doc, buf, 'load'); r.size = buf.length; }
      r.dirty = false;
      rooms.set(k, r); loading.delete(k); r.touch();
      for (const fn of loadHooks) { try { fn(r); } catch (e) { console.error('room load hook', k, e.message); } }
      return r;
    })().catch((e) => { loading.delete(k); throw e; }));
  }
  return loading.get(k);
}

function send(ws, msg) {
  if (process.env.ROOM_TRACE && ws._who) console.error(`trace ${Date.now()} out ${ws._who} ${msg.length}b type ${msg[0]} state ${ws.readyState} buffered ${ws.bufferedAmount}`);
  if (ws.readyState !== 1) return;
  try { ws.send(msg); } catch { try { ws.close(); } catch { /* gone */ } }
}

// A browser joins a room. `who` is the signed-in identity (auth.identify).
export async function join(ws, club, deck, who) {
  // The browser starts talking the moment the socket opens, which can be before the room has loaded
  // from storage: hold those messages and replay them once it has, or the first sync step is lost.
  const early = [];
  const hold = (data) => early.push(data);
  ws.on('message', hold);
  const r = await room(club, deck);
  ws.off('message', hold);
  if (r.conns.size >= MAX_CONNS_PER_ROOM) { ws.close(1013, 'room full'); return; }
  const c = { ids: new Set(), who }; ws._who = who.name;
  if (process.env.ROOM_TRACE) console.error(`trace ${Date.now()} join ${who.name} conns ${r.conns.size + 1}`);
  r.conns.set(ws, c); r.touch();
  ws.binaryType = 'arraybuffer';
  let alive = true;
  ws.on('pong', () => { alive = true; });
  const ping = setInterval(() => { if (!alive) { ws.terminate(); return; } alive = false; try { ws.ping(); } catch { /* closing */ } }, PING_MS);
  const onMessage = (data) => {
    if (process.env.ROOM_TRACE) console.error(`trace ${Date.now()} in  ${who.name} ${data.byteLength || data.length}b type ${new Uint8Array(data)[0]}`);
    try {
      const dec = decoding.createDecoder(new Uint8Array(data));
      const type = decoding.readVarUint(dec);
      if (type === MSG_SYNC) {
        // A read-only room (the portal's index and chat) takes only "what do you have?" from browsers;
        // its changes come through the relay's API, which knows who is writing.
        const sub = decoding.peekVarUint(dec);
        if (r.readOnly && sub !== syncProtocol.messageYjsSyncStep1) return;
        // A room with a size cap (portal doc bodies) refuses a change that would take it past the cap,
        // before applying it, and tells that browser why (message type 11). size is exact at each save
        // and grows by each accepted update in between, so it never undercounts.
        if (r.maxBytes && sub !== syncProtocol.messageYjsSyncStep1) {
          const n = data.byteLength || data.length;
          if ((r.size || 0) + n > r.maxBytes) {
            const e = encoding.createEncoder(); encoding.writeVarUint(e, MSG_REFUSED);
            encoding.writeVarString(e, 'This doc is at its size limit, so that change was not saved. Split it into a second doc, or link large data files instead of pasting them.');
            send(ws, encoding.toUint8Array(e)); return;
          }
          r.size = (r.size || 0) + n;
        }
        const e = encoding.createEncoder(); encoding.writeVarUint(e, MSG_SYNC);
        syncProtocol.readSyncMessage(dec, e, r.doc, ws);
        if (encoding.length(e) > 1) send(ws, encoding.toUint8Array(e));
      } else if (type === MSG_AWARENESS) {
        const update = decoding.readVarUint8Array(dec);
        const before = c.ids.size;
        awarenessProtocol.applyAwarenessUpdate(r.awareness, update, ws);
        if (c.ids.size !== before) sendWho(r);
      }
    } catch (e) { console.error('room message', r.key, e.message); }
  };
  ws.on('message', onMessage);
  ws.on('close', () => {
    clearInterval(ping);
    awarenessProtocol.removeAwarenessStates(r.awareness, Array.from(c.ids), null);
    r.conns.delete(ws); r.touch(); sendWho(r);
  });
  // Start the sync: our state vector, then everyone's presence.
  const e = encoding.createEncoder(); encoding.writeVarUint(e, MSG_SYNC); syncProtocol.writeSyncStep1(e, r.doc); send(ws, encoding.toUint8Array(e));
  const states = r.awareness.getStates();
  if (states.size) {
    const a = encoding.createEncoder(); encoding.writeVarUint(a, MSG_AWARENESS);
    encoding.writeVarUint8Array(a, awarenessProtocol.encodeAwarenessUpdate(r.awareness, Array.from(states.keys())));
    send(ws, encoding.toUint8Array(a));
  }
  sendWho(r, ws);
  for (const data of early) onMessage(data);
}

// Tell everyone (or one new connection) who owns each presence: awareness client id -> identity.
function sendWho(r, only) {
  const map = {};
  for (const c of r.conns.values()) for (const id of c.ids) map[id] = { name: c.who.name, via: c.who.via, label: c.who.label || '' };
  const e = encoding.createEncoder(); encoding.writeVarUint(e, MSG_WHO); encoding.writeVarString(e, JSON.stringify(map));
  const msg = encoding.toUint8Array(e);
  if (only) send(only, msg); else for (const ws of r.conns.keys()) send(ws, msg);
}

export async function flushAll() { await Promise.all([...rooms.values()].map((r) => r.save().catch(() => {}))); }
// Who is in a deck right now, as the relay verified them (for agents: list_presence).
export function presence(r) {
  const out = [];
  for (const c of r.conns.values()) {
    const s = [...c.ids].map((id) => r.awareness.getStates().get(id)).find(Boolean) || {};
    out.push({ name: c.who.name, via: c.who.via, slide: s.slide ?? null, typing: !!s.typing });
  }
  return out;
}
