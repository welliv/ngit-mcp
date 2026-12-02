// Signing: plan -> token -> commit. A plan is pure data; its token is the SHA-256 of
// its canonical JSON, so the token commits to the exact argv bytes that will run.
import { createHash, randomUUID } from 'node:crypto';
import { nip19 } from 'nostr-tools';
import { classify, signEnv, RETRYABLE, type Outcome } from './run.js';
import { ToolError, type Reader, type Runner } from './reads.js';
import { assertEventId, assertLabel, assertRev, assertText, hexId, npubOf } from './safety.js';
import { KIND } from './nostr.js';
import type { RepoRef } from './nostr.js';
import type { NEvent } from './cache.js';

export type On = 'pr' | 'issue';
export type ActionInput =
  | { action: 'pr_open'; repo: string; checkout: string; base: string; subject: string; description: string; target_branch?: string }
  | { action: 'pr_update'; repo: string; checkout: string; base: string; pr: string }
  | { action: 'comment'; repo: string; on: On; id: string; body: string; reply_to?: string }
  | { action: 'issue_create'; repo: string; subject: string; body: string; labels?: string[] }
  | { action: 'status'; repo: string; on: On; id: string; to: 'close' | 'reopen' | 'draft' | 'ready' | 'resolved' | 'applied'; reason?: string }
  | { action: 'label'; repo: string; on: On; id: string; labels: string[] }
  | { action: 'merge'; repo: string; checkout: string; pr: string };

export interface Step { bin: 'ngit' | 'git'; args: string[]; cwd: string; }
/** What reconcile looks for on relays to decide "this was already published". */
export interface Idem { kinds: number[]; author: string; root?: string; subject?: string; content?: string; tip?: string; }
export interface Plan {
  v: 1; action: ActionInput['action']; repo: string; repo_key: string; signer: string;
  steps: Step[]; expect_head?: string; checkout?: string; idem: Idem; created_at: number; preview: Record<string, unknown>;
}

export function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().filter((k) => (v as Record<string, unknown>)[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(',')}}`;
  return JSON.stringify(v);
}
export const tokenOf = (p: Plan) => `ngp_${createHash('sha256').update(canonical(p)).digest('hex')}`;

const STATUS_KIND: Record<string, number> = { close: KIND.CLOSED, reopen: KIND.OPEN, ready: KIND.OPEN, draft: KIND.DRAFT, resolved: KIND.APPLIED, applied: KIND.APPLIED };
const ALLOWED_TO: Record<On, string[]> = { pr: ['close', 'reopen', 'draft', 'ready', 'applied'], issue: ['close', 'reopen', 'resolved'] };

export interface Job { id: string; token: string; state: 'running' | 'done' | 'failed' | 'already_published'; attempt: number; started: number; finished?: number; outcomes: Outcome[]; error?: { code: string; message: string; retryable: boolean }; warnings: string[]; done: Promise<void>; }

export class Signer {
  readonly plans = new Map<string, Plan>();
  readonly jobs = new Map<string, Job>();
  private byToken = new Map<string, Job>();
  private stepDone = new Map<string, number>(); // token -> steps completed (resumable, never repeated)
  readonly executions: Array<{ token: string; argv: string[] }> = []; // audit: every signing argv spawned
  constructor(private reader: Reader, private runner: Runner, private now: () => number = Date.now) {}

  private env() { return signEnv(process.env, this.reader.cfg.signHome); }

  /** Who will sign: the active ngit account in the user's environment (never a secret). */
  async whoami(cwd: string): Promise<{ npub: string; raw: unknown }> {
    const res = await this.runner(this.reader.cfg.ngitBin, ['account', 'whoami', '--json', '--offline'], { cwd, env: this.env(), timeoutMs: 10_000 });
    const o = classify(res);
    if (!o.ok) throw new ToolError(o.error!.code, o.error!.message);
    const npub = findActiveNpub(o.data);
    if (!npub) throw new ToolError('signer_unavailable', 'no active ngit account; run `ngit account login` (remote signer) yourself first');
    return { npub, raw: o.data };
  }

  private async git(cwd: string, args: string[]): Promise<string> {
    const r = await this.runner(this.reader.cfg.gitBin, args, { cwd, env: this.env(), timeoutMs: 15_000 });
    if (r.code !== 0) throw new ToolError('git_error', `git ${args[0]} failed: ${r.stderr.trim().slice(0, 400)}`);
    return r.stdout.trim();
  }

  async plan(a: ActionInput): Promise<{ token: string; plan: Plan }> {
    const ref = this.reader.ref(a.repo);
    const scratch = this.reader.scratch(ref);
    const cwd = 'checkout' in a ? a.checkout : scratch;
    if (!cwd.startsWith('/')) throw new ToolError('invalid_input', 'checkout must be an absolute path');
    const who = await this.whoami(cwd);
    const signerHex = nip19.decode(who.npub).data as string;
    const g = ['--repo', ref.url];
    const base = { v: 1 as const, action: a.action, repo: ref.url, repo_key: ref.key, signer: who.npub, created_at: Math.floor(this.now() / 1000) };
    let steps: Step[], idem: Idem, preview: Record<string, unknown>, expect_head: string | undefined;
    switch (a.action) {
      case 'pr_open': case 'pr_update': {
        assertRev(a.base);
        expect_head = await this.git(cwd, ['rev-parse', 'HEAD']);
        const commits = (await this.git(cwd, ['log', '--format=%H %s', `${a.base}..HEAD`])).split('\n').filter(Boolean);
        if (!commits.length) throw new ToolError('invalid_input', `no commits in ${a.base}..HEAD`);
        const stat = await this.git(cwd, ['diff', '--shortstat', `${a.base}...HEAD`]);
        if (a.action === 'pr_open') {
          steps = [{ bin: 'ngit', cwd, args: [...g, 'send', a.base, `--subject=${assertText(a.subject, 300)}`, `--description=${assertText(a.description)}`, ...(a.target_branch ? [`--target-branch=${assertRev(a.target_branch)}`] : []), '--defaults', '--json'] }];
          idem = { kinds: [KIND.PR, KIND.PATCH], author: signerHex, subject: a.subject };
          preview = { what: 'Open a pull request', title: a.subject, description: a.description, target_branch: a.target_branch ?? '(repository default)', commits, diffstat: stat };
        } else {
          const pr = assertEventId(a.pr);
          steps = [{ bin: 'ngit', cwd, args: [...g, 'send', a.base, `--in-reply-to=${pr}`, '--defaults', '--json'] }];
          idem = { kinds: [KIND.PR_UPDATE, KIND.PR], author: signerHex, root: hexId(pr), tip: expect_head };
          preview = { what: 'Update an existing pull request to a new tip', pr, new_tip: expect_head, commits, diffstat: stat };
        }
        break;
      }
      case 'comment': {
        const id = assertEventId(a.id);
        steps = [{ bin: 'ngit', cwd, args: [...g, a.on, 'comment', id, `--body=${assertText(a.body)}`, ...(a.reply_to ? [`--reply-to=${assertEventId(a.reply_to)}`] : []), '--json'] }];
        idem = { kinds: [KIND.COMMENT, 1], author: signerHex, root: hexId(id), content: a.body };
        preview = { what: `Comment on ${a.on}`, on: id, body: a.body, ...(a.reply_to ? { reply_to: a.reply_to } : {}) };
        break;
      }
      case 'issue_create': {
        const labels = (a.labels ?? []).map(assertLabel);
        steps = [{ bin: 'ngit', cwd, args: [...g, 'issue', 'create', `--subject=${assertText(a.subject, 300)}`, `--body=${assertText(a.body)}`, ...labels.map((l) => `--label=${l}`), '--json'] }];
        idem = { kinds: [KIND.ISSUE], author: signerHex, subject: a.subject };
        preview = { what: 'Create an issue', title: a.subject, body: a.body, labels };
        break;
      }
      case 'status': {
        const id = assertEventId(a.id);
        if (!ALLOWED_TO[a.on].includes(a.to)) throw new ToolError('invalid_input', `${a.on} cannot be set to '${a.to}' (allowed: ${ALLOWED_TO[a.on].join(', ')})`);
        steps = [{ bin: 'ngit', cwd, args: [...g, a.on, a.to, id, ...(a.reason ? [`--reason=${assertText(a.reason, 2000)}`] : []), '--json'] }];
        idem = { kinds: [STATUS_KIND[a.to]!], author: signerHex, root: hexId(id) };
        preview = { what: `Set ${a.on} status: ${a.to}`, on: id, ...(a.reason ? { reason: a.reason } : {}) };
        break;
      }
      case 'label': {
        const id = assertEventId(a.id);
        const labels = a.labels.map(assertLabel);
        if (!labels.length) throw new ToolError('invalid_input', 'no labels given');
        steps = [{ bin: 'ngit', cwd, args: [...g, a.on, 'label', id, ...labels.map((l) => `--label=${l}`), '--json'] }];
        idem = { kinds: [1985], author: signerHex, root: hexId(id) };
        preview = { what: `Label ${a.on}`, on: id, labels };
        break;
      }
      case 'merge': {
        const pr = assertEventId(a.pr);
        const trust = await this.reader.trust(ref);
        if (!trust.maintainers.has(who.npub)) throw new ToolError('not_maintainer', `${who.npub} is not a confirmed maintainer of this repository`);
        const view = await this.reader.ngit(ref, 'pr view', [pr], true);
        const target = String((view.out.data as { target_branch?: string } | undefined)?.target_branch ?? (await this.reader.index(ref)).defaultBranchTip()?.ref.replace(/^refs\/heads\//, '') ?? 'main');
        assertRev(target);
        expect_head = await this.git(cwd, ['rev-parse', 'HEAD']);
        steps = [
          { bin: 'ngit', cwd, args: [...g, 'pr', 'merge', pr, '--json'] },
          { bin: 'git', cwd, args: ['push', 'origin', target] },
        ];
        idem = { kinds: [KIND.APPLIED], author: signerHex, root: hexId(pr) };
        preview = { what: 'Merge a PR (local no-ff merge commit), then publish the target branch and the applied status', pr, target_branch: target };
        break;
      }
    }
    const plan: Plan = { ...base, steps, idem, preview, ...(expect_head ? { expect_head, checkout: cwd } : {}) };
    const token = tokenOf(plan);
    this.plans.set(token, plan);
    if (this.plans.size > 200) this.plans.delete(this.plans.keys().next().value!);
    return { token, plan };
  }

  /** Has an event matching the plan already reached the repo's relays (since planning)? */
  async reconcile(p: Plan): Promise<NEvent | undefined> {
    const idx = await this.reader.index(this.reader.ref(p.repo));
    await idx.sync();
    const t0 = p.created_at - 5;
    const rootOf = (e: NEvent) => e.tags.find((t) => (t[0] === 'E' || t[0] === 'e') && (t[3] === 'root' || t[0] === 'E' || t.length < 4))?.[1];
    const subj = (e: NEvent) => e.tags.find((t) => t[0] === 'subject')?.[1];
    return idx.store.all().find((e) => e.pubkey === p.idem.author && e.created_at >= t0 && p.idem.kinds.includes(e.kind)
      && (p.idem.root === undefined || rootOf(e) === p.idem.root || e.tags.some((t) => t[1] === p.idem.root))
      && (p.idem.subject === undefined || subj(e) === p.idem.subject)
      && (p.idem.content === undefined || e.content === p.idem.content)
      && (p.idem.tip === undefined || e.tags.some((t) => t[0] === 'c' && t[1] === p.idem.tip)));
  }

  /** Execute a plan. Never retries by itself; a retry is another explicit commit call.
   * Concurrent calls for one token share a single execution (per-token lock, taken
   * synchronously before any await — model checking found the race without it). */
  commit(token: string, waitMs = this.reader.cfg.waitMs): Promise<Record<string, unknown>> {
    const running = this.entering.get(token);
    if (running) return running.then(() => this.commit(token, waitMs));
    const p = this.plans.get(token);
    if (!p || tokenOf(p) !== token) return Promise.reject(new ToolError('invalid_token', 'unknown or tampered plan token; call ngit_plan again'));
    const prev = this.byToken.get(token);
    if (prev?.state === 'running') return this.report(prev, waitMs);
    const gate = this.start(token, p, prev);
    this.entering.set(token, gate.then(() => undefined, () => undefined));
    return gate.then((job) => this.report(job, waitMs), (e) => { throw e; }).finally(() => this.entering.delete(token));
  }
  private entering = new Map<string, Promise<void>>();

  private async start(token: string, p: Plan, prev: Job | undefined): Promise<Job> {
    if (this.now() - p.created_at * 1000 > this.reader.cfg.planTtlMs) throw new ToolError('plan_expired', 'plan expired; call ngit_plan again');
    if (prev && (prev.state === 'done' || prev.state === 'already_published')) { prev.warnings.push('already executed; not run again'); return prev; }
    if (prev?.state === 'failed' && !prev.error?.retryable) throw new ToolError('not_retryable', `previous attempt failed with ${prev.error?.code}; make a new plan`);
    if (p.expect_head && p.checkout && (this.stepDone.get(token) ?? 0) === 0) {
      const head = await this.git(p.checkout, ['rev-parse', 'HEAD']);
      if (head !== p.expect_head) throw new ToolError('plan_stale', `checkout HEAD moved (${head.slice(0, 12)} != planned ${p.expect_head.slice(0, 12)}); make a new plan`);
    }
    // Before ANY retry the relays must conclusively say "not published". If they cannot
    // be reached we refuse: absence of evidence is not evidence of absence.
    let found: NEvent | undefined;
    try { found = await this.reconcile(p); } catch (e) {
      if (prev) throw new ToolError('reconcile_inconclusive', `cannot confirm on relays whether the previous attempt was published (${(e as Error).message}); try again when relays are reachable`, true);
    }
    const job: Job = { id: randomUUID(), token, state: 'running', attempt: (prev?.attempt ?? 0) + 1, started: this.now(), outcomes: [], warnings: [], done: Promise.resolve() };
    this.jobs.set(job.id, job); this.byToken.set(token, job);
    if (found) { job.state = 'already_published'; job.finished = this.now(); job.warnings.push(`found matching event ${nip19.neventEncode({ id: found.id })} on relays; not publishing again`); return job; }
    job.done = (async () => {
      try {
        for (let i = this.stepDone.get(token) ?? 0; i < p.steps.length; i++) {
          const s = p.steps[i]!;
          this.executions.push({ token, argv: [s.bin, ...s.args] });
          const r = await this.runner(s.bin === 'ngit' ? this.reader.cfg.ngitBin : this.reader.cfg.gitBin, s.args, { cwd: s.cwd, env: this.env(), timeoutMs: this.reader.cfg.signDeadlineMs });
          const o = s.bin === 'git' ? gitOutcome(r) : classify(r);
          job.outcomes.push(o); job.warnings.push(...o.warnings);
          if (!o.ok) { job.state = 'failed'; job.error = { code: o.error!.code, message: o.error!.message, retryable: RETRYABLE.has(o.error!.code) }; return; }
          this.stepDone.set(token, i + 1);
        }
        job.state = 'done';
      } catch (e) {
        job.state = 'failed'; job.error = { code: 'internal', message: String((e as Error).message ?? e), retryable: false };
      } finally {
        job.finished = this.now();
        this.reader.cache.invalidate(`${p.repo_key}|`);
      }
    })();
    return job;
  }

  private async report(job: Job, waitMs: number) {
    await Promise.race([job.done, new Promise((r) => setTimeout(r, waitMs).unref())]);
    return this.view(job);
  }
  view(job: Job): Record<string, unknown> {
    const hint = job.state === 'running' ? 'Waiting for your signer app: open it and approve the request(s). Poll ngit_job with this job_id.'
      : job.error?.code === 'signer_timeout' || job.error?.code === 'deadline_exceeded' ? 'Your signer did not answer in time. Open the signer app, check the ngit connection, then call ngit_commit again with the same token (it checks relays first, so it cannot publish twice).'
      : undefined;
    const last = job.outcomes.at(-1);
    return { job_id: job.id, state: job.state, attempt: job.attempt, ...(job.error ? { error: job.error } : {}), warnings: [...new Set(job.warnings)], ...(last?.data !== undefined ? { result: last.data } : {}), ...(hint ? { hint } : {}) };
  }
  job(id: string) { const j = this.jobs.get(id); if (!j) throw new ToolError('not_found', 'unknown job_id'); return this.view(j); }
}

function gitOutcome(r: { code: number | null; stderr: string; timedOut: boolean }): Outcome {
  const o = classify({ ...r, stdout: '', ms: 0 } as never);
  if (r.code === 0 && !r.timedOut) return { ok: true, data: null, warnings: o.warnings };
  return o.ok ? { ok: false, error: { code: 'git_server_rejected', message: r.stderr.slice(-1500) }, warnings: o.warnings } : o;
}

/** Tolerant search for the active account's npub in `ngit account whoami --json`. */
export function findActiveNpub(d: unknown): string | undefined {
  const NP = /^npub1[02-9ac-hj-np-z]{58}$/;
  const accs = (d as { accounts?: unknown[] } | null)?.accounts;
  if (Array.isArray(accs)) {
    const act = accs.find((a) => a && typeof a === 'object' && Object.entries(a).some(([k, v]) => /active|selected|current|default|wins/i.test(k) && v === true));
    for (const a of act ? [act] : accs.length === 1 ? accs : []) {
      for (const v of Object.values(a as object)) if (typeof v === 'string' && NP.test(v)) return v;
    }
  }
  const s = (d as { socket?: { npub?: unknown; account?: unknown } } | null)?.socket;
  for (const v of [s?.npub, s?.account]) if (typeof v === 'string' && NP.test(v)) return v;
  return undefined;
}
export { npubOf };
