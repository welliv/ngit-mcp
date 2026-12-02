// Read path: ngit --json (authoritative semantics) behind a SWR memory cache, kept
// fresh by a native live subscription; native index for activity and PR tips.
import { mkdirSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { nip19 } from 'nostr-tools';
import { run as realRun, readEnv, classify, type RunResult, type RunOpts, type Outcome } from './run.js';
import { SWRCache } from './cache.js';
import { parseRepo, RepoIndex, makePool, type Pool, type RepoRef } from './nostr.js';
import { assertEventId, assertLabel, hexId, untrusted, redact, type Trust, NPUB_RE } from './safety.js';
import type { Config } from './config.js';

export type Runner = (bin: string, args: readonly string[], o: RunOpts) => Promise<RunResult>;
export class ToolError extends Error { constructor(public code: string, message: string, public retryable = false) { super(message); } }

/** The ONLY ngit subcommands the read path may run. Anything else is refused. */
export const READ_COMMANDS = ['repo', 'pr list', 'pr view', 'issue list', 'issue view', 'ci status'] as const;
export type ReadCommand = typeof READ_COMMANDS[number];
const STATUSES = ['open', 'draft', 'closed', 'applied'] as const;
export type Status = typeof STATUSES[number];

export class Reader {
  readonly cache: SWRCache<Outcome>;
  private indexes = new Map<string, Promise<RepoIndex>>();
  private pool: Pool | undefined;
  readonly calls: string[][] = []; // audit of every argv the read path spawned
  constructor(readonly cfg: Config, private runner: Runner = realRun, pool?: Pool) {
    this.cache = new SWRCache<Outcome>(cfg.maxAgeMs);
    this.pool = pool;
  }

  ref(repo: string): RepoRef {
    const r = parseRepo(repo);
    if (this.cfg.repoAllowlist && !this.cfg.repoAllowlist.some((a) => { try { return parseRepo(a).key === r.key; } catch { return false; } }))
      throw new ToolError('repo_not_allowed', 'repository is not in --repo-allowlist');
    return r;
  }

  /** One empty git repo per repository: ngit refuses to run outside a git dir. */
  scratch(r: RepoRef): string {
    const dir = join(this.cfg.stateDir, 'scratch', createHash('sha256').update(r.key).digest('hex').slice(0, 16));
    if (!existsSync(join(dir, '.git', 'HEAD'))) {
      mkdirSync(join(dir, '.git', 'objects'), { recursive: true });
      mkdirSync(join(dir, '.git', 'refs'), { recursive: true });
      // Minimal hand-written repo: avoids spawning `git init` (≈5 ms) on the hot path.
      writeFileSync(join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
      writeFileSync(join(dir, '.git', 'config'), '[core]\n\trepositoryformatversion = 0\n\tbare = false\n');
    }
    return dir;
  }

  private async ngitRaw(r: RepoRef, cmd: ReadCommand, args: string[], offline: boolean): Promise<Outcome> {
    if (!READ_COMMANDS.includes(cmd)) throw new ToolError('forbidden', `read path refuses '${cmd}'`);
    const argv = ['--repo', r.url, ...cmd.split(' '), ...args, '--json', '--quiet', ...(offline ? ['--offline'] : [])];
    this.calls.push(argv);
    const res = await this.runner(this.cfg.ngitBin, argv, { cwd: this.scratch(r), env: readEnv(this.cfg.stateDir), timeoutMs: this.cfg.readTimeoutMs });
    return classify(res);
  }

  /** Cached ngit read. First call goes to the network; later calls are memory hits
   * refreshed in the background (or forced with fresh=true). */
  async ngit(r: RepoRef, cmd: ReadCommand, args: string[], fresh = false): Promise<{ out: Outcome; meta: Record<string, unknown> }> {
    const t0 = performance.now();
    this.warm(r);
    const key = `${r.key}|${cmd}|${args.join('\u0001')}`;
    const hit = await this.cache.get(key, async () => {
      const o = await this.ngitRaw(r, cmd, args, false);
      if (!o.ok && o.error?.code === 'not_a_git_repo') throw new ToolError('not_a_git_repo', o.error.message);
      return o;
    }, fresh);
    return { out: hit.value, meta: { cache: hit.source, age_ms: Math.round(hit.ageMs), ms: +(performance.now() - t0).toFixed(2), ...(hit.refreshError ? { refresh_error: hit.refreshError } : {}) } };
  }

  /** Native index for a repo, created once, kept live. */
  index(r: RepoRef): Promise<RepoIndex> {
    let p = this.indexes.get(r.key);
    if (!p) {
      this.pool ??= makePool();
      const idx = new RepoIndex(r, this.pool, () => this.cache.invalidate(`${r.key}|`));
      p = idx.sync().then(() => { if (this.cfg.live) idx.watch(); return idx; });
      p.catch(() => this.indexes.delete(r.key));
      this.indexes.set(r.key, p);
    }
    return p;
  }
  warm(r: RepoRef): void { if (this.cfg.live) this.index(r).catch(() => {}); }

  async trust(r: RepoRef): Promise<Trust> {
    const { out } = await this.ngit(r, 'repo', []);
    const d = (out.data ?? {}) as { confirmed_maintainers?: string[]; confirmed_moderators?: string[] };
    const maintainers = new Set<string>([...(d.confirmed_maintainers ?? []), ...(d.confirmed_moderators ?? [])]);
    if (!maintainers.size) maintainers.add(nip19.npubEncode(r.pubkey));
    return { maintainers, trusted: new Set(this.cfg.allowNpubs), lockdown: this.cfg.lockdown };
  }

  /** PR diff: fetch tip (+ merge base) from the PR's git servers into the scratch repo. */
  async prDiff(r: RepoRef, id: string, maxBytes = 60_000): Promise<{ tip: string; merge_base: string; stat: string; patch: string; truncated: boolean; server: string; author: string }> {
    const hex = hexId(assertEventId(id));
    const idx = await this.index(r);
    let tip = idx.prTip(hex);
    if (!tip) { await idx.sync(); tip = idx.prTip(hex); }
    if (!tip) throw new ToolError('not_found', 'PR (kind 1618) not found on repository relays, or it is a legacy patch');
    const cwd = this.scratch(r), env = readEnv(this.cfg.stateDir);
    const git = (args: string[], t = this.cfg.readTimeoutMs) => this.runner(this.cfg.gitBin, args, { cwd, env, timeoutMs: t });
    const servers = [...new Set([...tip.clone, ...idx.cloneUrls()])].filter((u) => /^https:\/\//.test(u));
    const base = tip.mergeBase ?? idx.defaultBranchTip()?.tip;
    const errors: string[] = [];
    for (const url of servers) {
      const have = await git(['cat-file', '-e', `${tip.tip}^{commit}`]);
      const f = have.code === 0 && (!base || (await git(['cat-file', '-e', `${base}^{commit}`])).code === 0) ? have
        : await git(['fetch', '--quiet', '--no-tags', '--filter=blob:none', url, tip.tip, ...(base ? [base] : [])]);
      if (f.code !== 0) { errors.push(`${url}: ${f.stderr.trim().slice(0, 200)}`); continue; }
      const mb = base ? (await git(['merge-base', base, tip.tip])).stdout.trim() || base : `${tip.tip}~1`;
      const stat = await git(['diff', '--stat', mb, tip.tip]);
      const patch = await git(['diff', mb, tip.tip]);
      if (patch.code !== 0) { errors.push(`${url}: ${patch.stderr.trim().slice(0, 200)}`); continue; }
      return { tip: tip.tip, merge_base: mb, stat: stat.stdout.trim(), patch: patch.stdout.slice(0, maxBytes), truncated: patch.stdout.length > maxBytes, server: url, author: tip.author };
    }
    throw new ToolError('git_server_unreachable', `could not fetch PR commits from any server: ${errors.join(' | ') || 'no https clone urls'}`, true);
  }

  close(): void { for (const p of this.indexes.values()) p.then((i) => i.close(), () => {}); this.pool?.close(); }
}


// ---------- result shaping ----------
type Item = { author?: string; subject?: string; description?: string; labels?: string[]; branch?: string; comments?: Array<{ author?: string; content?: string; [k: string]: unknown }>; [k: string]: unknown };

/** Wrap every attacker-writable string in an item. */
export function shapeItem(it: Item, t: Trust): Item {
  const a = it.author ?? '';
  const out: Item = { ...it };
  if (typeof it.subject === 'string') out.subject = untrusted(it.subject, a, t)!;
  if (typeof it.description === 'string') out.description = untrusted(it.description, a, t)!;
  if (typeof it.branch === 'string') out.branch = untrusted(it.branch, a, t)!;
  if (Array.isArray(it.labels)) out.labels = it.labels.map((l) => untrusted(String(l), a, t)!);
  if (Array.isArray(it.comments)) out.comments = it.comments.map((c) => {
    const ca = String(c.author ?? '');
    const cc: Record<string, unknown> = { ...c };
    for (const k of ['content', 'body', 'description', 'text']) if (typeof c[k] === 'string') cc[k] = untrusted(c[k] as string, ca, t);
    return cc as never;
  });
  return out;
}

export function listArgs(status?: Status[], label?: string): string[] {
  const a: string[] = [];
  if (status?.length) a.push(`--status=${[...new Set(status)].filter((s) => (STATUSES as readonly string[]).includes(s)).join(',')}`);
  if (label) a.push(`--label=${assertLabel(label)}`);
  return a;
}
export { assertEventId, hexId, redact, NPUB_RE, STATUSES };
