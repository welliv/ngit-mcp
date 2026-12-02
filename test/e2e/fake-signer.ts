// A scripted NIP-46 remote signer for tests (throwaway keys, local relay only). It can
// pair from a nostrconnect:// URI (client-initiated) or serve as a bunker:// endpoint, and
// can be told to behave like real-world signers do: asleep, wrong account, promenade-style
// (bunker key != user key, no encrypt/decrypt methods), or rejecting.
import WebSocket from 'ws';
import { finalizeEvent, generateSecretKey, getPublicKey, verifyEvent } from 'nostr-tools';
import * as nip44 from 'nostr-tools/nip44';
import * as nip04 from 'nostr-tools/nip04';
const bytesToHex = (b: Uint8Array) => Buffer.from(b).toString('hex');

export type SignerMode = 'ok' | 'asleep' | 'never' | 'reject' | 'promenade';
export interface FakeSignerOpts { userSk?: Uint8Array; mode?: SignerMode; asleepMs?: number; }

export function fakeSigner(o: FakeSignerOpts = {}) {
  const userSk = o.userSk ?? generateSecretKey();
  const mode = o.mode ?? 'ok';
  // promenade: the bunker's transport key is NOT the user's key
  const signerSk = mode === 'promenade' ? generateSecretKey() : userSk;
  const signerPk = getPublicKey(signerSk);
  const log: string[] = [];
  const sockets: WebSocket[] = [];
  const known = new Set<string>();
  let wakeAt = Date.now() + (o.asleepMs ?? 0);

  async function attach(relay: string, onRequest?: (client: string, msg: any) => unknown, expectSecret?: string) {
    const ws = new WebSocket(relay); sockets.push(ws);
    await new Promise((r, j) => { ws.on('open', r); ws.on('error', j); });
    ws.send(JSON.stringify(['REQ', 's', { kinds: [24133], '#p': [signerPk], since: Math.floor(Date.now() / 1000) - 5 }]));
    const send = (client: string, payload: object, useNip04: boolean) => {
      const plain = JSON.stringify(payload);
      const content = useNip04 ? nip04.encrypt(bytesToHex(signerSk), client, plain) : nip44.encrypt(plain, nip44.getConversationKey(signerSk, client));
      ws.send(JSON.stringify(['EVENT', finalizeEvent({ kind: 24133, created_at: Math.floor(Date.now() / 1000), tags: [['p', client]], content }, signerSk)]));
    };
    ws.on('message', async (raw) => {
      const m = JSON.parse(String(raw));
      if (m[0] !== 'EVENT') return;
      const e = m[2]; if (!verifyEvent(e)) return;
      let msg: any, legacy = false;
      try { msg = JSON.parse(nip44.decrypt(e.content, nip44.getConversationKey(signerSk, e.pubkey))); }
      catch { msg = JSON.parse(nip04.decrypt(bytesToHex(signerSk), e.pubkey, e.content)); legacy = true; }
      log.push(msg.method);
      if (mode === 'never') return;
      if (mode === 'asleep' && Date.now() < wakeAt) return; // requests sent while asleep are lost (ephemeral)
      const reply = (result: unknown, error?: string) => send(e.pubkey, { id: msg.id, result: typeof result === 'string' ? result : JSON.stringify(result), ...(error ? { error } : {}) }, legacy);
      if (mode === 'reject') return reply('', 'user rejected');
      const custom = onRequest?.(e.pubkey, msg);
      if (custom !== undefined) return reply(custom);
      switch (msg.method) {
        case 'connect': // like real bunkers: the secret authorizes a client once; known clients reconnect freely
          if (expectSecret && msg.params?.[1] !== expectSecret && !known.has(e.pubkey)) return reply('', 'invalid secret');
          known.add(e.pubkey); return reply('ack');
        case 'get_public_key': return reply(getPublicKey(userSk));
        case 'ping': return reply('pong');
        case 'sign_event': { const t = JSON.parse(msg.params[0]); return reply(finalizeEvent({ kind: t.kind, tags: t.tags ?? [], content: t.content ?? '', created_at: t.created_at ?? Math.floor(Date.now() / 1000) }, userSk)); }
        case 'nip44_encrypt': case 'nip04_encrypt': case 'nip44_decrypt': case 'nip04_decrypt':
          if (mode === 'promenade') return reply('', 'encryption not supported');
          return reply(msg.method.endsWith('encrypt') ? nip44.encrypt(msg.params[1], nip44.getConversationKey(userSk, msg.params[0])) : nip44.decrypt(msg.params[1], nip44.getConversationKey(userSk, msg.params[0])));
        default: return reply('', `unsupported method ${msg.method}`);
      }
    });
    return send;
  }

  return {
    userPk: getPublicKey(userSk), signerPk, log,
    wake() { wakeAt = 0; },
    /** What a signer app does when the user scans a nostrconnect:// QR. */
    async scan(uri: string) {
      const [head, query = ''] = uri.replace(/^nostrconnect:\/\//, '').split('?');
      const q = new URLSearchParams(query);
      const client = head!, relay = q.get('relay')!, secret = q.get('secret')!;
      const send = await attach(relay);
      if (mode === 'never' || mode === 'reject' || (mode === 'asleep' && Date.now() < wakeAt)) return;
      send(client, { id: Math.random().toString(36).slice(2), result: secret }, false);
    },
    /** A bunker:// URL this signer serves (what nstart hands back via promenade). */
    async bunker(relay: string) {
      const secret = bytesToHex(generateSecretKey()).slice(0, 16);
      await attach(relay, undefined, secret);
      return `bunker://${signerPk}?relay=${encodeURIComponent(relay)}&secret=${secret}`;
    },
    close() { sockets.forEach((s) => s.close()); },
  };
}
