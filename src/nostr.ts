// Native NIP-34 read path: one persistent relay pool, verified events, live invalidation.
import { SimplePool, nip19 } from 'nostr-tools';
import { useWebSocketImplementation } from 'nostr-tools/pool';
import WebSocket from 'ws';
import { EventStore, type NEvent } from './cache.js';
import { InputError, NPUB_RE, NADDR_RE } from './safety.js';

useWebSocketImplementation(WebSocket);

export interface RepoRef { url: string; pubkey: string; identifier: string; relays: string[]; key: string; }
export const DEFAULT_RELAYS = ['wss://relay.ngit.dev', 'wss://nos.lol', 'wss://relay.damus.io'];
export const KIND = { PATCH: 1617, PR: 1618, PR_UPDATE: 1619, ISSUE: 1621, OPEN: 1630, APPLIED: 1631, CLOSED: 1632, DRAFT: 1633, COMMENT: 1111, REPO: 30617, STATE: 30618 } as const;
const ROOT_KINDS = [KIND.PATCH, KIND.PR, KIND.ISSUE];

export function normRelay(r: string): string {
  const s = decodeURIComponent(r).trim();
  const u = /^wss?:\/\//i.test(s) ? s : `wss://${s}`;
  return u.replace(/\/+$/, '');
}

const NIP05_RE = /^nostr:\/\/([a-z0-9._-]{1,64})@((?:[a-z0-9-]{1,63}\.)+[a-z]{2,63})\//i;
/** NIP-05 owner names (nostr://alice@example.com/<relay>/<id>) → the npub form. https only,
 * 5 s timeout, 64 KB cap, results cached for an hour. */
export class Nip05 {
  private cache = new Map<string, { hex: string; at: number }>();
  constructor(private fetchFn: typeof fetch = fetch) {}
  async resolve(url: string): Promise<string> {
    const m = NIP05_RE.exec(url.trim());
    if (!m) return url;
    const [, name, domain] = m as unknown as [string, string, string];
    const key = `${name}@${domain}`.toLowerCase(), hit = this.cache.get(key);
    let hex = hit && Date.now() - hit.at < 3_600_000 ? hit.hex : undefined;
    if (!hex) {
      let body: { names?: Record<string, unknown> };
      try {
        const res = await this.fetchFn(`https://${domain}/.well-known/nostr.json?name=${encodeURIComponent(name)}`, { redirect: 'error', signal: AbortSignal.timeout(5000) });
        const text = await res.text();
        if (!res.ok || text.length > 65_536) throw new Error(`HTTP ${res.status}`);
        body = JSON.parse(text);
      } catch (e) { throw new InputError(`could not resolve ${key} (NIP-05): ${(e as Error).message}`); }
      const v = body?.names?.[name] ?? body?.names?.[name.toLowerCase()];
      if (typeof v !== 'string' || !/^[0-9a-f]{64}$/.test(v)) throw new InputError(`${key} is not a valid NIP-05 name`);
      hex = v; this.cache.set(key, { hex, at: Date.now() });
    }
    return url.trim().replace(NIP05_RE, `nostr://${nip19.npubEncode(hex)}/`);
  }
}

/** Parse nostr://<npub>/<relay>/<id>, nostr://<npub>/<id> or naddr1... */
export function parseRepo(input: string): RepoRef {
  const s = input.trim();
  if (NADDR_RE.test(s)) {
    const d = nip19.decode(s);
    if (d.type !== 'naddr' || d.data.kind !== KIND.REPO) throw new InputError('naddr is not a kind 30617 repository');
    const relays = (d.data.relays ?? []).map(normRelay);
    return { url: `nostr://${nip19.npubEncode(d.data.pubkey)}/${relays[0] ? encodeURIComponent(relays[0].replace(/^wss:\/\//, '')) + '/' : ''}${encodeURIComponent(d.data.identifier)}`, pubkey: d.data.pubkey, identifier: d.data.identifier, relays, key: `${d.data.pubkey}:${d.data.identifier}` };
  }
  const m = /^nostr:\/\/([^/\s]+)\/(?:([^/\s]+)\/)?([^/\s]+)\/?$/.exec(s);
  if (!m) throw new InputError('repo must be nostr://<npub>/<relay>/<identifier>, nostr://<npub>/<identifier> or naddr1...');
  const [, who, relay, id] = m as unknown as [string, string, string | undefined, string];
  if (!NPUB_RE.test(who)) throw new InputError('repo owner must be an npub or a NIP-05 name@domain');
  const pubkey = nip19.decode(who).data as string;
  const identifier = decodeURIComponent(id);
  if (!identifier || /[\0\s]/.test(identifier)) throw new InputError('invalid repository identifier');
  return { url: s, pubkey, identifier, relays: relay ? [normRelay(relay)] : [], key: `${pubkey}:${identifier}` };
}

export interface Pool {
  query(relays: string[], filter: Record<string, unknown>, maxWaitMs: number): Promise<NEvent[]>;
  subscribe(relays: string[], filters: Record<string, unknown>[], onevent: (e: NEvent) => void): { close(): void };
  close(): void;
}

export function makePool(): Pool {
  const pool = new SimplePool({ enablePing: true, enableReconnect: true });
  return {
    query: (relays, filter, maxWait) => pool.querySync(relays, filter as never, { maxWait }) as Promise<NEvent[]>,
    subscribe: (relays, filters, onevent) => pool.subscribeMany(relays, filters as never, { onevent: (e) => onevent(e as NEvent) }),
    close: () => pool.destroy(),
  };
}

export const tag = (e: NEvent, name: string) => e.tags.find((t) => t[0] === name)?.[1];
export const rootOf = (e: NEvent) => e.tags.find((t) => (t[0] === 'E') || (t[0] === 'e' && (t[3] === 'root' || t.length < 4)))?.[1];

/** Per-repo live index: everything tagged to the repo, plus replies to its roots. */
export class RepoIndex {
  readonly store = new EventStore();
  private subs: Array<{ close(): void }> = [];
  private watchedRoots = new Set<string>();
  relays: string[];
  lastSync = 0;
  constructor(readonly ref: RepoRef, private pool: Pool, private onChange: (e: NEvent) => void, private maxWaitMs = 4000) {
    this.relays = ref.relays.length ? [...ref.relays] : [...DEFAULT_RELAYS];
  }
  get addr() { return `${KIND.REPO}:${this.ref.pubkey}:${this.ref.identifier}`; }
  roots(): NEvent[] { return this.store.all().filter((e) => ROOT_KINDS.includes(e.kind as never)); }

  /** Initial or incremental sync. Safe to call repeatedly. */
  async sync(): Promise<number> {
    const since = this.lastSync ? this.lastSync - 120 : undefined;
    const started = Math.floor(Date.now() / 1000);
    if (!this.lastSync) {
      const anns = await this.pool.query(this.relays, { kinds: [KIND.REPO, KIND.STATE], '#d': [this.ref.identifier] }, this.maxWaitMs);
      anns.forEach((e) => this.store.add(e));
      const own = anns.find((e) => e.kind === KIND.REPO && e.pubkey === this.ref.pubkey);
      for (const t of own?.tags ?? []) if (t[0] === 'relays') for (const r of t.slice(1)) if (r) this.relays.push(normRelay(r));
      this.relays = [...new Set(this.relays)].slice(0, 8);
    }
    const s = since ? { since } : {};
    // Probe: the repo announcement must come back, or we cannot trust an empty answer.
    const [probe, tagged] = await Promise.all([
      this.pool.query(this.relays, { kinds: [KIND.REPO], authors: [this.ref.pubkey], '#d': [this.ref.identifier], limit: 1 }, this.maxWaitMs),
      this.pool.query(this.relays, { '#a': [this.addr], ...s }, this.maxWaitMs),
    ]);
    if (!probe.length) throw new Error(`no relay answered for ${this.addr} (tried ${this.relays.join(', ')})`);
    probe.forEach((e) => this.store.add(e));
    let n = 0;
    for (const e of tagged) if (this.store.add(e)) n++;
    const ids = this.roots().map((e) => e.id);
    if (ids.length) {
      const [lower, upper] = await Promise.all([
        this.pool.query(this.relays, { '#e': ids, ...s }, this.maxWaitMs),
        this.pool.query(this.relays, { '#E': ids, ...s }, this.maxWaitMs),
      ]);
      for (const e of [...lower, ...upper]) if (this.store.add(e)) n++;
    }
    this.lastSync = started;
    return n;
  }

  /** Keep a live subscription so any new PR, issue, comment or status invalidates caches. */
  watch(): void {
    const since = Math.floor(Date.now() / 1000);
    const handle = (e: NEvent) => { if (this.store.add(e)) { this.onChange(e); if (ROOT_KINDS.includes(e.kind as never)) this.watchRoots(); } };
    if (!this.subs.length) this.subs.push(this.pool.subscribe(this.relays, [{ '#a': [this.addr], since }, { kinds: [KIND.STATE], authors: [this.ref.pubkey], '#d': [this.ref.identifier], since }], handle));
    this.watchRoots(handle);
  }
  private watchRoots(handle?: (e: NEvent) => void): void {
    const fresh = this.roots().map((e) => e.id).filter((id) => !this.watchedRoots.has(id));
    if (!fresh.length) return;
    fresh.forEach((id) => this.watchedRoots.add(id));
    const since = Math.floor(Date.now() / 1000);
    const h = handle ?? ((e: NEvent) => { if (this.store.add(e)) this.onChange(e); });
    this.subs.push(this.pool.subscribe(this.relays, [{ '#e': fresh, since }, { '#E': fresh, since }], h));
  }
  close(): void { this.subs.forEach((s) => s.close()); this.subs = []; }

  /** Activity since a unix time: new roots, comments, status changes, PR updates. */
  activity(since: number, rootFilter?: string): Array<{ kind: string; id: string; author: string; created_at: number; target?: string; content: string; subject?: string }> {
    const name: Record<number, string> = { 1617: 'patch', 1618: 'pr', 1619: 'pr_update', 1621: 'issue', 1630: 'status_open', 1631: 'status_applied', 1632: 'status_closed', 1633: 'status_draft', 1111: 'comment', 1: 'reply' };
    return this.store.all()
      .filter((e) => e.created_at >= since && name[e.kind] && (!rootFilter || e.id === rootFilter || rootOf(e) === rootFilter))
      .sort((a, b) => a.created_at - b.created_at || (a.id < b.id ? -1 : 1))
      .map((e) => ({ kind: name[e.kind]!, id: nip19.neventEncode({ id: e.id, author: e.pubkey }), author: nip19.npubEncode(e.pubkey), created_at: e.created_at,
        ...(rootOf(e) && !ROOT_KINDS.includes(e.kind as never) ? { target: nip19.neventEncode({ id: rootOf(e)! }) } : {}),
        ...(tag(e, 'subject') ? { subject: tag(e, 'subject')! } : {}), content: e.content.slice(0, 2000) }));
  }

  /** Current tip of a PR: newest of the root PR and PR updates signed by its author. */
  prTip(rootHex: string): { tip: string; mergeBase?: string; clone: string[]; author: string } | undefined {
    const root = this.store.byId.get(rootHex);
    if (!root || root.kind !== KIND.PR) return undefined;
    const ups = this.store.all().filter((e) => e.kind === KIND.PR_UPDATE && e.pubkey === root.pubkey && rootOf(e) === rootHex);
    const newest = [root, ...ups].sort((a, b) => b.created_at - a.created_at || (a.id < b.id ? -1 : 1))[0]!;
    const tip = tag(newest, 'c');
    if (!tip) return undefined;
    const clone = (newest.tags.find((t) => t[0] === 'clone') ?? root.tags.find((t) => t[0] === 'clone') ?? []).slice(1);
    const mb = tag(newest, 'merge-base') ?? tag(root, 'merge-base');
    return { tip, ...(mb ? { mergeBase: mb } : {}), clone, author: root.pubkey };
  }
  defaultBranchTip(): { ref: string; tip?: string } | undefined {
    const st = this.store.byAddr.get(`${KIND.STATE}:${this.ref.pubkey}:${this.ref.identifier}`);
    if (!st) return undefined;
    const head = tag(st, 'HEAD')?.replace(/^ref:\s*/, '') ?? 'refs/heads/main';
    return { ref: head, tip: tag(st, head) };
  }
  cloneUrls(): string[] {
    const own = this.store.byAddr.get(`${KIND.REPO}:${this.ref.pubkey}:${this.ref.identifier}`);
    return (own?.tags.find((t) => t[0] === 'clone') ?? []).slice(1);
  }
}
