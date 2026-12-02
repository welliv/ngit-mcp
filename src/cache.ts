// Stale-while-revalidate memory cache with single-flight fetches, plus NIP-01
// replaceable-event selection.

export interface Hit<V> { value: V; ageMs: number; source: 'memory' | 'fetched' | 'stale'; refreshError?: string; }
interface Entry<V> { value: V; at: number; dirty: boolean; refreshError?: string; }

export class SWRCache<V> {
  private entries = new Map<string, Entry<V>>();
  private inflight = new Map<string, Promise<V>>();
  constructor(private maxAgeMs: number, private now: () => number = Date.now) {}

  private fetch(key: string, fetcher: () => Promise<V>): Promise<V> {
    let p = this.inflight.get(key);
    if (!p) {
      p = fetcher().then(
        (v) => { this.entries.set(key, { value: v, at: this.now(), dirty: false }); return v; },
        (e) => { const en = this.entries.get(key); if (en) en.refreshError = String(e?.message ?? e); throw e; },
      ).finally(() => this.inflight.delete(key));
      this.inflight.set(key, p);
    }
    return p;
  }

  /** fresh=true: always await a new fetch. Otherwise serve memory; if stale/dirty,
   * serve it anyway and refresh in the background. */
  async get(key: string, fetcher: () => Promise<V>, fresh = false): Promise<Hit<V>> {
    const e = this.entries.get(key);
    if (!e) return { value: await this.fetch(key, fetcher), ageMs: 0, source: 'fetched' };
    if (fresh) {
      // A failed refresh never replaces good data: serve the last good value, flagged.
      try { return { value: await this.fetch(key, fetcher), ageMs: 0, source: 'fetched' }; }
      catch (err) { return { value: e.value, ageMs: this.now() - e.at, source: 'stale', refreshError: String((err as Error)?.message ?? err) }; }
    }
    const ageMs = this.now() - e.at;
    if (e.dirty || ageMs > this.maxAgeMs) {
      this.fetch(key, fetcher).catch(() => { /* recorded on entry */ });
      return { value: e.value, ageMs, source: 'stale', ...(e.refreshError ? { refreshError: e.refreshError } : {}) };
    }
    return { value: e.value, ageMs, source: 'memory' };
  }

  /** Mark entries whose key starts with prefix as dirty (next read refreshes). */
  invalidate(prefix: string): number {
    let n = 0;
    for (const [k, e] of this.entries) if (k.startsWith(prefix)) { e.dirty = true; n++; }
    return n;
  }
  settle(): Promise<unknown> { return Promise.allSettled([...this.inflight.values()]); }
}

export interface NEvent { id: string; pubkey: string; created_at: number; kind: number; tags: string[][]; content: string; sig?: string; }

/** NIP-01: newer created_at wins; on a tie the LOWEST id wins. True if a should replace b. */
export function supersedes(a: NEvent, b: NEvent): boolean {
  return a.created_at > b.created_at || (a.created_at === b.created_at && a.id < b.id);
}
export function isReplaceable(kind: number): boolean {
  return kind === 0 || kind === 3 || (kind >= 10000 && kind < 20000) || (kind >= 30000 && kind < 40000);
}
export function addressOf(e: NEvent): string {
  const d = e.kind >= 30000 && e.kind < 40000 ? (e.tags.find((t) => t[0] === 'd')?.[1] ?? '') : '';
  return `${e.kind}:${e.pubkey}:${d}`;
}

/** Event store keyed by id, with replaceable/addressable events collapsed to newest. */
export class EventStore {
  readonly byId = new Map<string, NEvent>();
  readonly byAddr = new Map<string, NEvent>();
  /** Returns true if the store changed. */
  add(e: NEvent): boolean {
    if (isReplaceable(e.kind)) {
      const a = addressOf(e), cur = this.byAddr.get(a);
      if (cur && !supersedes(e, cur)) return false;
      if (cur) this.byId.delete(cur.id);
      this.byAddr.set(a, e); this.byId.set(e.id, e); return true;
    }
    if (this.byId.has(e.id)) return false;
    this.byId.set(e.id, e); return true;
  }
  all(): NEvent[] { return [...this.byId.values()]; }
}
