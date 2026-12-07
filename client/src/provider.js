// The live link to the deck's shared document: Yjs sync (type 0) and awareness (type 1) over one
// WebSocket, plus the relay's type 10, a map of awareness client id -> the signed-in identity behind
// it. Reconnects with backoff; before reconnecting it asks the relay who we are, so an expired session
// becomes "signed out" instead of an endless retry.
import * as Y from 'yjs';
import * as syncProtocol from 'y-protocols/sync';
import * as awarenessProtocol from 'y-protocols/awareness';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import { me } from './session.js';

export class Provider {
  constructor(relay, club, deck, doc) {
    this.relay = relay; this.club = club; this.deck = deck; this.doc = doc;
    this.awareness = new awarenessProtocol.Awareness(doc);
    this.who = {}; this.status = 'off'; this.synced = false; this.ws = null; this.token = null;
    this.fns = new Set(); this.retry = 0; this.timer = 0;
    doc.on('update', (u, origin) => { if (origin !== this) this.send(0, (e) => syncProtocol.writeUpdate(e, u)); });
    this.awareness.on('update', ({ added, updated, removed }, origin) => {
      if (origin === this) return;
      const ids = added.concat(updated, removed);
      this.send(1, (e) => encoding.writeVarUint8Array(e, awarenessProtocol.encodeAwarenessUpdate(this.awareness, ids)));
    });
    window.addEventListener('pagehide', () => awarenessProtocol.removeAwarenessStates(this.awareness, [doc.clientID], 'window unload'));
  }
  on(fn) { this.fns.add(fn); return () => this.fns.delete(fn); }
  emit(what) { for (const f of this.fns) { try { f(what); } catch (e) { console.error(e); } } }
  setStatus(s) { if (this.status !== s) { this.status = s; this.emit('status'); } }
  send(type, write) {
    if (!this.ws || this.ws.readyState !== 1) return;
    const e = encoding.createEncoder(); encoding.writeVarUint(e, type); write(e);
    this.ws.send(encoding.toUint8Array(e));
  }
  connect(token) {
    this.token = token; clearTimeout(this.timer);
    if (this.ws) { this.ws.onclose = null; this.ws.close(); this.ws = null; }
    this.setStatus('connecting');
    const url = `${this.relay.replace(/^http/, 'ws')}/yjs/${this.club}/${this.deck}?token=${encodeURIComponent(token)}`;
    const ws = new WebSocket(url); ws.binaryType = 'arraybuffer'; this.ws = ws;
    ws.onopen = () => {
      this.retry = 0; this.setStatus('live');
      // Self-healing: every 10 s, compare state with the relay; it answers with only what this copy lacks.
      clearInterval(this.resyncT); this.resyncT = setInterval(() => this.resync(true), 10000);
      this.send(0, (e) => syncProtocol.writeSyncStep1(e, this.doc));
      if (this.awareness.getLocalState()) this.send(1, (e) => encoding.writeVarUint8Array(e, awarenessProtocol.encodeAwarenessUpdate(this.awareness, [this.doc.clientID])));
    };
    ws.onmessage = (m) => {
      const d = decoding.createDecoder(new Uint8Array(m.data)), type = decoding.readVarUint(d);
      if (type === 0) {
        const e = encoding.createEncoder(); encoding.writeVarUint(e, 0);
        const kind = syncProtocol.readSyncMessage(d, e, this.doc, this);
        if (encoding.length(e) > 1) ws.send(encoding.toUint8Array(e));
        if (kind === syncProtocol.messageYjsSyncStep2 && !this.synced) { this.synced = true; this.emit('synced'); }
        // An update that depends on one we never got waits as "pending": ask the relay for what is missing.
        if (this.doc.store.pendingStructs || this.doc.store.pendingDs) this.resync();
      } else if (type === 1) awarenessProtocol.applyAwarenessUpdate(this.awareness, decoding.readVarUint8Array(d), this);
      else if (type === 10) { try { this.who = JSON.parse(decoding.readVarString(d)); } catch { this.who = {}; } this.emit('who'); }
      else if (type === 11) { this.refused = decoding.readVarString(d); this.emit('refused'); }   // a change the relay would not take, and why
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null; this.synced = false;
      // Peers we can no longer hear about drop out of presence.
      awarenessProtocol.removeAwarenessStates(this.awareness, [...this.awareness.getStates().keys()].filter((id) => id !== this.doc.clientID), this);
      this.setStatus('offline');
      const wait = Math.min(30000, 1000 * 2 ** this.retry++) + Math.random() * 500;
      this.timer = setTimeout(async () => {
        try { if (!(await me(this.relay, this.token))) { this.setStatus('signed-out'); this.emit('signed-out'); return; } } catch { /* relay unreachable: just retry */ }
        this.connect(this.token);
      }, wait);
    };
  }
  resync(periodic) {
    const now = Date.now();
    if (!periodic && now - (this.lastResync || 0) < 1000) return;
    this.lastResync = now;
    this.send(0, (e) => syncProtocol.writeSyncStep1(e, this.doc));
  }
  close() { clearTimeout(this.timer); clearInterval(this.resyncT); if (this.ws) { this.ws.onclose = null; this.ws.close(); this.ws = null; } this.setStatus('off'); }
  // Who is behind an awareness client id, as the relay verified it.
  identity(clientId) { return this.who[clientId] || null; }
}

export { Y };
