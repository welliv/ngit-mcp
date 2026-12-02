// A tiny NIP-01 relay for tests (in-process, 127.0.0.1 only). Verifies signatures,
// applies replaceable-event semantics, serves NIP-11.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { WebSocketServer, type WebSocket } from 'ws';
import { verifyEvent } from 'nostr-tools';
import { matchFilter } from 'nostr-tools/filter';
import { EventStore, type NEvent } from '../../src/cache.js';

export interface RelayHooks { onEvent?: (e: NEvent) => void; http?: (req: IncomingMessage, res: ServerResponse) => boolean; }
export async function startRelay(port = 0, hooks: RelayHooks = {}) {
  const store = new EventStore();
  const received: NEvent[] = [];
  const subs = new Map<WebSocket, Map<string, Record<string, unknown>[]>>();
  const http = createServer((req, res) => {
    if (hooks.http?.(req, res)) return;
    res.writeHead(200, { 'content-type': 'application/nostr+json', 'access-control-allow-origin': '*' });
    res.end(JSON.stringify({ name: 'test-relay', supported_nips: [1, 11], software: 'ngit-mcp-test' }));
  });
  const wss = new WebSocketServer({ server: http });
  wss.on('connection', (ws) => {
    subs.set(ws, new Map());
    if (process.env.RELAY_DEBUG) console.error('[relay] connection');
    ws.on('message', (raw) => {
      if (process.env.RELAY_DEBUG) console.error('[relay] <', String(raw).slice(0, 300));
      let m: unknown[]; try { m = JSON.parse(String(raw)); } catch { return; }
      if (m[0] === 'EVENT') {
        const e = m[1] as NEvent;
        if (!verifyEvent(e as never)) { ws.send(JSON.stringify(['OK', e?.id, false, 'invalid: bad signature'])); return; }
        received.push(e);
        const changed = store.add(e);
        if (changed) hooks.onEvent?.(e);
        ws.send(JSON.stringify(['OK', e.id, true, changed ? '' : 'duplicate:']));
        if (changed) for (const [c, m2] of subs) for (const [sid, fs] of m2) if (fs.some((f) => matchFilter(f as never, e as never))) c.send(JSON.stringify(['EVENT', sid, e]));
      } else if (m[0] === 'REQ') {
        const [, sid, ...fs] = m as [string, string, ...Record<string, unknown>[]];
        subs.get(ws)!.set(sid, fs);
        const out = new Map<string, NEvent>();
        for (const f of fs) {
          let hits = store.all().filter((e) => matchFilter(f as never, e as never)).sort((a, b) => b.created_at - a.created_at);
          if (typeof f.limit === 'number') hits = hits.slice(0, f.limit);
          hits.forEach((e) => out.set(e.id, e));
        }
        for (const e of out.values()) ws.send(JSON.stringify(['EVENT', sid, e]));
        ws.send(JSON.stringify(['EOSE', sid]));
      } else if (m[0] === 'CLOSE') subs.get(ws)!.delete(String(m[1]));
    });
    ws.on('close', () => subs.delete(ws));
  });
  await new Promise<void>((r) => http.listen(port, '127.0.0.1', () => r()));
  const addr = http.address() as { port: number };
  return { url: `ws://127.0.0.1:${addr.port}`, port: addr.port, store, received, close: () => new Promise<void>((r) => { wss.clients.forEach((c) => c.terminate()); wss.close(); http.close(() => r()); }) };
}
