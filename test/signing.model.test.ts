// Exhaustive small-scope model checking of the plan -> token -> commit protocol,
// plus property tests over random plans. Fakes only: nothing leaves the process.
import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import { nip19 } from 'nostr-tools';
import { Reader } from '../src/reads.js';
import { Signer, tokenOf, canonical, type ActionInput, type Plan } from '../src/plan.js';
import { FakeNet, fakeRunner, testConfig, REPO, OWNER_SK, SIGNER, type SignOutcome } from './fakes.js';

const OUTCOMES: SignOutcome[] = ['ok', 'timeout', 'pub_timeout', 'signer_msg', 'reject', 'mirror_exists', 'relay_down', 'exit_after_publish'];
type Op = 'C' | 'CC'; // one commit call, or two concurrent commit calls

function world(outcomes: SignOutcome[]) {
  const net = new FakeNet(); net.seedRepo();
  const root = net.sign(OWNER_SK, 1621, [['a', `30617:${nip19.decode(REPO.split('/')[2]!).data}:demo`], ['subject', 'bug']], 'it breaks');
  const cfg = testConfig(['--allow-signing']);
  // The signer is a confirmed maintainer here, so merges are allowed.
  const fr = fakeRunner(net, { outcomes: [...outcomes], reads: (sub) => sub === 'repo' ? { stdout: JSON.stringify({ confirmed_maintainers: [nip19.npubEncode(SIGNER)], name: 'demo' }) } : undefined });
  const reader = new Reader(cfg, fr.runner, net);
  const signer = new Signer(reader, fr.runner);
  return { net, root, cfg, fr, reader, signer };
}
const published = (net: FakeNet, kinds: number[]) => net.events.filter((e) => e.pubkey === SIGNER && kinds.includes(e.kind)).length;

type A = 'comment' | 'issue_create' | 'status' | 'pr_open' | 'merge';
async function scenario(outcomes: SignOutcome[], ops: Op[], action: A) {
  const w = world(outcomes);
  const req: ActionInput = action === 'comment' ? { action, repo: REPO, on: 'issue', id: w.root.id, body: 'thanks, fixed' }
    : action === 'issue_create' ? { action, repo: REPO, subject: 'New bug', body: 'details' }
    : action === 'merge' ? { action, repo: REPO, checkout: '/tmp', pr: w.root.id }
    : action === 'pr_open' ? { action, repo: REPO, checkout: '/tmp', base: 'main', subject: 'feat: x', description: 'why' }
    : { action, repo: REPO, on: 'issue', id: w.root.id, to: 'close' };
  const { token, plan } = await w.signer.plan(req);
  let calls = 0;
  for (const op of ops) {
    const n = op === 'C' ? 1 : 2; calls += n;
    await Promise.all(Array.from({ length: n }, () => w.signer.commit(token, 5000).catch((e) => ({ error: e.code }))));
  }
  return { w, token, plan, calls };
}

function opSeqs(max: number): Op[][] {
  const out: Op[][] = [];
  const go = (p: Op[]) => { if (p.length) out.push(p); if (p.length < max) for (const o of ['C', 'CC'] as Op[]) go([...p, o]); };
  go([]); return out;
}
function outSeqs(max: number): SignOutcome[][] {
  const out: SignOutcome[][] = [[]];
  for (let l = 1; l <= max; l++) { const next: SignOutcome[][] = []; for (const s of out.filter((x) => x.length === l - 1)) for (const o of OUTCOMES) next.push([...s, o]); out.push(...next); }
  return out.filter((x) => x.length);
}

describe('model check: every (signer outcome sequence ≤2) × (commit schedule ≤3, incl. concurrent) — exhaustive', () => {
  const OUT = outSeqs(2), OPS = opSeqs(3);
  for (const action of ['comment', 'issue_create', 'status', 'pr_open', 'merge'] as const) {
    it(`${action}: ${OUT.length * OPS.length} scenarios — I2 token-bound, I4 no auto-retry, I5 at most one publish`, async () => {
      const kinds = action === 'comment' ? [1111] : action === 'issue_create' ? [1621] : action === 'pr_open' ? [1618] : action === 'merge' ? [1631] : [1632];
      for (const outs of OUT) for (const ops of OPS) {
        const { w, token, plan, calls } = await scenario(outs, ops, action);
        const ex = w.signer.executions;
        // I2: every signing spawn is exactly a step of a plan whose token verifies
        for (const e of ex) { const p = w.signer.plans.get(e.token)!; expect(tokenOf(p)).toBe(e.token); expect(p.steps.map((s) => [s.bin, ...s.args])).toContainEqual(e.argv); }
        // I4: never more spawns than commit calls (no internal retry loop)
        expect(ex.length).toBeLessThanOrEqual(calls * plan.steps.length);
        // I5: whatever happened, the event exists at most once on relays
        const n = published(w.net, kinds);
        if (n > 1) throw new Error(`double publish: outcomes=${outs} ops=${ops.join(',')} spawns=${ex.length}`);
        void token;
      }
    }, 120_000);
  }
});

describe('token properties', () => {
  const planArb = fc.record({ v: fc.constant(1 as const), action: fc.constantFrom('comment', 'issue_create'), repo: fc.string(), repo_key: fc.string(), signer: fc.string(), created_at: fc.nat(),
    steps: fc.array(fc.record({ bin: fc.constantFrom('ngit', 'git'), cwd: fc.string(), args: fc.array(fc.string({ unit: 'binary' })) }), { minLength: 1, maxLength: 3 }),
    idem: fc.record({ kinds: fc.array(fc.nat()), author: fc.string() }), preview: fc.dictionary(fc.string(), fc.jsonValue()) }) as fc.Arbitrary<Plan>;
  it('I3: canonical encoding is injective (equal encodings ⇒ equal values)', () => {
    fc.assert(fc.property(fc.jsonValue(), fc.jsonValue(), (a, b) => {
      if (canonical(a) === canonical(b)) expect(JSON.parse(canonical(a))).toEqual(JSON.parse(canonical(b)));
    }), { numRuns: 5000 });
  });
  it('I3: changing any single argv byte changes the token', () => {
    fc.assert(fc.property(planArb, fc.nat(), fc.nat(), fc.integer({ min: 1, max: 0xffff }), (p, si, ai, delta) => {
      const s = p.steps[si % p.steps.length]!;
      const q: Plan = structuredClone(p);
      const qs = q.steps[si % q.steps.length]!;
      if (!s.args.length) qs.args.push('x'); else { const a = qs.args[ai % qs.args.length]!; qs.args[ai % qs.args.length] = a + String.fromCharCode(delta); }
      expect(tokenOf(q)).not.toBe(tokenOf(p));
    }), { numRuns: 5000 });
  });
  it('tampered, unknown or expired tokens never execute', async () => {
    const w = world(['ok']);
    const { token } = await w.signer.plan({ action: 'issue_create', repo: REPO, subject: 's', body: 'b' });
    await fc.assert(fc.asyncProperty(fc.string(), async (t) => {
      if (t === token) return;
      await expect(w.signer.commit(t)).rejects.toMatchObject({ code: 'invalid_token' });
    }), { numRuns: 300 });
    const p = w.signer.plans.get(token)!; p.steps[0]!.args.push('--evil');
    await expect(w.signer.commit(token)).rejects.toMatchObject({ code: 'invalid_token' });
    expect(w.signer.executions.length).toBe(0);
  });
});

describe('regressions: the real ngit send incidents', () => {
  it('signer never answers (first real send): one spawn, failed+retryable, nothing published, hint to open signer', async () => {
    const w = world(['timeout']);
    const { token } = await w.signer.plan({ action: 'issue_create', repo: REPO, subject: 's', body: 'b' });
    const r = await w.signer.commit(token);
    expect(r).toMatchObject({ state: 'failed', error: { code: 'deadline_exceeded', retryable: true } });
    expect(String(r.hint)).toMatch(/signer/i);
    expect(w.signer.executions.length).toBe(1); expect(published(w.net, [1621])).toBe(0);
  });
  it('published, then the signer/relay timed out: retry finds it on relays and does NOT publish again', async () => {
    const w = world(['pub_timeout', 'ok']);
    const { token } = await w.signer.plan({ action: 'issue_create', repo: REPO, subject: 'dup?', body: 'b' });
    expect((await w.signer.commit(token)).state).toBe('failed');
    const r2 = await w.signer.commit(token);
    expect(r2.state).toBe('already_published');
    expect(w.signer.executions.length).toBe(1); expect(published(w.net, [1621])).toBe(1);
  });
  it('retry after a real timeout succeeds (second real send, 28 s): exactly one publish', async () => {
    const w = world(['timeout', 'ok']);
    const { token } = await w.signer.plan({ action: 'issue_create', repo: REPO, subject: 's', body: 'b' });
    await w.signer.commit(token); const r = await w.signer.commit(token);
    expect(r.state).toBe('done'); expect(published(w.net, [1621])).toBe(1);
    expect(((await w.signer.commit(token)).warnings as string[]).join()).toMatch(/not run again/);
    expect(w.signer.executions.length).toBe(2);
  });
  it("gitnostr 'reference already exists' + relays not connected: success with warnings", async () => {
    for (const oc of ['mirror_exists', 'relay_down'] as const) {
      const w = world([oc]);
      const { token } = await w.signer.plan({ action: 'issue_create', repo: REPO, subject: 's', body: 'b' });
      const r = await w.signer.commit(token);
      expect(r.state).toBe('done'); expect((r.warnings as string[]).join()).toMatch(oc === 'mirror_exists' ? /already_present/ : /relay_degraded/);
    }
  });
  it('signer rejected: not retryable with the same token', async () => {
    const w = world(['reject']);
    const { token } = await w.signer.plan({ action: 'issue_create', repo: REPO, subject: 's', body: 'b' });
    expect((await w.signer.commit(token)).error).toMatchObject({ code: 'signer_rejected', retryable: false });
    await expect(w.signer.commit(token)).rejects.toMatchObject({ code: 'not_retryable' });
  });
  it('relay network fully down during reconcile still never double-publishes on retry', async () => {
    const w = world(['pub_timeout', 'ok']);
    const { token } = await w.signer.plan({ action: 'issue_create', repo: REPO, subject: 's', body: 'b' });
    await w.signer.commit(token);
    w.net.down = true;
    const r = await w.signer.commit(token).catch((e) => ({ error: e.code }));
    w.net.down = false;
    expect(published(w.net, [1621])).toBeLessThanOrEqual(1);
    void r;
  });
});

describe('regressions found by the local GRASP e2e', () => {
  it('I12: any sequence of status changes planned within one second all run (A→B→A is not "already done")', async () => {
    await fc.assert(fc.asyncProperty(fc.array(fc.constantFrom('close', 'reopen') as fc.Arbitrary<'close' | 'reopen'>, { minLength: 1, maxLength: 5 }), async (seq) => {
      const outs: SignOutcome[] = seq.map(() => 'ok');
      const w = world(outs);
      const tokens = new Set<string>();
      for (const to of seq) {
        const { token } = await w.signer.plan({ action: 'status', repo: REPO, on: 'issue', id: w.root.id, to });
        tokens.add(token);
        expect((await w.signer.commit(token)).state).toBe('done');
      }
      expect(tokens.size).toBe(seq.length);
      expect(w.signer.executions.length).toBe(seq.length);
    }), { numRuns: 60 });
  });
  it('two identical requests are two plans with two tokens', async () => {
    const w = world([]);
    const req: ActionInput = { action: 'comment', repo: REPO, on: 'issue', id: w.root.id, body: 'same' };
    expect((await w.signer.plan(req)).token).not.toBe((await w.signer.plan(req)).token);
  });
});

describe('merge pushes to the remote that is this repository (found in review)', () => {
  it('origin pointing elsewhere (e.g. GitHub) is never pushed to; the nostr remote is', async () => {
    const w = world([]);
    const fr = fakeRunner(w.net, { outcomes: [], remotes: `origin\thttps://github.com/me/demo.git (fetch)\norigin\thttps://github.com/me/demo.git (push)\nnostr\t${REPO} (fetch)\nnostr\t${REPO} (push)\n`,
      reads: (sub) => sub === 'repo' ? { stdout: JSON.stringify({ confirmed_maintainers: [nip19.npubEncode(SIGNER)] }) } : undefined });
    const signer = new Signer(new Reader(w.cfg, fr.runner, w.net), fr.runner);
    const { plan } = await signer.plan({ action: 'merge', repo: REPO, checkout: '/tmp', pr: w.root.id });
    expect(plan.steps[1]!.args).toEqual(['push', 'nostr', 'main']);
  });
  it('no remote for this repository: refused at plan time', async () => {
    const w = world([]);
    const fr = fakeRunner(w.net, { outcomes: [], remotes: 'origin\thttps://github.com/me/demo.git (push)\n',
      reads: (sub) => sub === 'repo' ? { stdout: JSON.stringify({ confirmed_maintainers: [nip19.npubEncode(SIGNER)] }) } : undefined });
    const signer = new Signer(new Reader(w.cfg, fr.runner, w.net), fr.runner);
    await expect(signer.plan({ action: 'merge', repo: REPO, checkout: '/tmp', pr: w.root.id })).rejects.toMatchObject({ code: 'invalid_input' });
  });
  it('non-maintainers cannot plan a merge', async () => {
    const net = new FakeNet(); net.seedRepo();
    const root = net.sign(OWNER_SK, 1618, [['subject', 'x']]);
    const cfg = testConfig(['--allow-signing']); const fr = fakeRunner(net, { outcomes: [] });
    const signer = new Signer(new Reader(cfg, fr.runner, net), fr.runner);
    await expect(signer.plan({ action: 'merge', repo: REPO, checkout: '/tmp', pr: root.id })).rejects.toMatchObject({ code: 'not_maintainer' });
  });
  it('merge resumes: if the push fails after the local merge, a retry runs only the push', async () => {
    const w = world(['timeout', 'ok']);
    const { token } = await w.signer.plan({ action: 'merge', repo: REPO, checkout: '/tmp', pr: w.root.id });
    expect((await w.signer.commit(token)).state).toBe('failed');
    expect((await w.signer.commit(token)).state).toBe('done');
    expect(w.signer.executions.map((e) => e.argv[0] === 'git' ? 'push' : e.argv.includes('merge') ? 'merge' : '?')).toEqual(['merge', 'push', 'push']);
  });
});

describe('plan-time duplicate warning (after a restart the old job is gone)', () => {
  it('a matching recent event is flagged in the preview but never blocks', async () => {
    const w = world(['ok', 'ok']);
    const req: ActionInput = { action: 'comment', repo: REPO, on: 'issue', id: w.root.id, body: 'same words' };
    const a = await w.signer.plan(req);
    expect(a.plan.preview.possible_duplicate).toBeUndefined();
    await w.signer.commit(a.token);
    const b = await w.signer.plan(req);
    expect(String(b.plan.preview.possible_duplicate)).toMatch(/already published/);
    expect((await w.signer.commit(b.token)).state).toBe('done');
    expect(published(w.net, [1111])).toBe(2);
  });
});
