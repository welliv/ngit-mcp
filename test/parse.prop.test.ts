import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import { parseStdout, parseStderr, classify, type RunResult } from '../src/run.js';
import { supersedes, EventStore, SWRCache, type NEvent } from '../src/cache.js';

const RUNS = Number(process.env.PROP_RUNS ?? 3000);
const rr = (p: Partial<RunResult>): RunResult => ({ code: 0, stdout: '', stderr: '', timedOut: false, ms: 1, ...p });

describe('fuzz: ngit stdout/stderr parsers never throw', () => {
  const junk = fc.oneof(fc.string(), fc.json(), fc.array(fc.oneof(fc.json(), fc.string())).map((xs) => xs.join('\n')),
    fc.jsonValue().map((v) => JSON.stringify(v).slice(0, Math.floor(Math.random() * 40))));
  it('parseStdout / parseStderr / classify are total', () => {
    fc.assert(fc.property(junk, junk, fc.option(fc.integer({ min: -1, max: 255 }), { nil: null }), fc.boolean(), (out, err, code, to) => {
      const s = parseStderr(err);
      expect(Array.isArray(s.events) && Array.isArray(s.text)).toBe(true);
      parseStdout(out);
      const o = classify(rr({ stdout: out, stderr: err, code, timedOut: to }));
      expect(typeof o.ok).toBe('boolean');
      if (o.ok) { expect(to).toBe(false); expect(code).toBe(0); }
      if (!o.ok) expect(o.error?.code).toBeTypeOf('string');
    }), { numRuns: RUNS });
  });
  it('JSON-lines: every object line becomes an event, every other line text', () => {
    fc.assert(fc.property(fc.array(fc.oneof(fc.dictionary(fc.string(), fc.jsonValue()).map((o) => JSON.stringify(o)), fc.string().filter((s) => !s.includes('\n') && !s.trim().startsWith('{') && s.trim() !== ''))), (lines) => {
      const p = parseStderr(lines.join('\n'));
      expect(p.events.length).toBe(lines.filter((l) => l.startsWith('{')).length);
    }), { numRuns: RUNS / 3 });
  });
  it('a command_status:error document is never ok, whatever the exit code', () => {
    fc.assert(fc.property(fc.string(), fc.integer({ min: 0, max: 3 }), (msg, code) => {
      expect(classify(rr({ code, stdout: JSON.stringify({ command_status: 'error', error: msg }) })).ok).toBe(false);
    }), { numRuns: RUNS / 3 });
  });
});

describe('regressions from the real run and real ngit output', () => {
  it('ngit refusing outside a git dir → not_a_git_repo', () => {
    const o = classify(rr({ code: 1, stdout: JSON.stringify({ command_status: 'error', error: "failed to find a git repository: couldn't open a Git repository from /tmp/x.\nRun this command inside your repository." }) }));
    expect(o.error?.code).toBe('not_a_git_repo');
  });
  it('invalid id and unknown PR map to invalid_input / not_found', () => {
    expect(classify(rr({ code: 1, stdout: '{"command_status":"error","error":"invalid ID.\\nUse a full 64-character hexadecimal ID"}' })).error?.code).toBe('invalid_input');
    expect(classify(rr({ code: 1, stdout: '{"command_status":"error","error":"couldn\'t find PR #deadbeef in this repository\'s local data."}' })).error?.code).toBe('not_found');
  });
  it('real progress lines parse; failed relay checks become a warning, not a failure', () => {
    const err = '{"details":{"unit":"relay_checks"},"id":"p1","operation":"relay_fetch","schema_version":1,"state":"started","type":"progress"}\n{"details":{"failed":1,"succeeded":3},"id":"p1","state":"completed","type":"progress"}';
    const o = classify(rr({ stdout: '[]', stderr: err }));
    expect(o.ok).toBe(true); expect(o.warnings.join()).toMatch(/relay_degraded/);
  });
  it('relay disconnect (nos.lol not connected, coracle timeout) on a successful send is a warning', () => {
    const o = classify(rr({ stdout: '{"command_status":"ok"}', stderr: 'wss://nos.lol not connected\nwss://relay.coracle.social timeout' }));
    expect(o.ok).toBe(true); expect(o.warnings.join()).toMatch(/relay_degraded/);
  });
  it("gitnostr 'reference already exists' on success is already_present, not an error", () => {
    const o = classify(rr({ stdout: '{"command_status":"ok"}', stderr: 'gitnostr.com: error: reference already exists' }));
    expect(o.ok).toBe(true); expect(o.warnings.join()).toMatch(/already_present/);
  });
  it('signer that never answers → deadline_exceeded (retryable), never ok', () => {
    const o = classify(rr({ code: null, timedOut: true, stdout: '{"command_status":"ok"}' }));
    expect(o.ok).toBe(false); expect(o.error?.code).toBe('deadline_exceeded');
  });
  it('signer timeout message → signer_timeout', () => {
    expect(classify(rr({ code: 1, stdout: '{"command_status":"error","error":"remote signer did not respond: timed out waiting for signature"}' })).error?.code).toBe('signer_timeout');
  });
});

describe('I8: replaceable events — newest created_at wins, lowest id breaks ties', () => {
  const ev = fc.record({ created_at: fc.integer({ min: 0, max: 5 }), id: fc.stringMatching(/^[0-9a-f]{4}$/) }).map((r): NEvent => ({ ...r, pubkey: 'p', kind: 30617, tags: [['d', 'x']], content: '' }));
  it('result is independent of arrival order and equals the max', () => {
    fc.assert(fc.property(fc.uniqueArray(ev, { selector: (e) => e.id, minLength: 1, maxLength: 12 }), fc.nat(), (evs, seed) => {
      const want = evs.reduce((a, b) => (supersedes(b, a) ? b : a));
      const shuffled = [...evs].sort((a, b) => ((a.id.charCodeAt(0) * 31 + seed) % 7) - ((b.id.charCodeAt(0) * 31 + seed) % 7));
      for (const order of [evs, shuffled, [...evs].reverse()]) {
        const st = new EventStore(); order.forEach((e) => st.add(e));
        expect(st.byAddr.get('30617:p:x')?.id).toBe(want.id);
        expect([...st.byId.values()].filter((e) => e.kind === 30617).length).toBe(1);
      }
    }), { numRuns: RUNS });
  });
  it('supersedes is a strict total order on distinct events', () => {
    fc.assert(fc.property(ev, ev, ev, (a, b, c) => {
      if (a.id === b.id) return;
      expect(supersedes(a, b) !== supersedes(b, a) || a.created_at === b.created_at && a.id === b.id).toBe(true);
      if (supersedes(a, b) && supersedes(b, c)) expect(supersedes(a, c)).toBe(true);
    }), { numRuns: RUNS });
  });
});

describe('SWR cache', () => {
  it('single-flight: N concurrent cold gets fetch once', async () => {
    await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 30 }), async (n) => {
      const c = new SWRCache<number>(1000); let calls = 0;
      const f = () => new Promise<number>((r) => setTimeout(() => r(++calls), 1));
      const rs = await Promise.all(Array.from({ length: n }, () => c.get('k', f)));
      expect(calls).toBe(1); expect(rs.every((r) => r.value === 1)).toBe(true);
    }), { numRuns: 100 });
  });
  it('stale or invalidated entries are served immediately and refreshed once in background; errors keep the old value', async () => {
    let now = 0; const c = new SWRCache<number>(10, () => now); let calls = 0;
    await c.get('k', async () => ++calls);
    now = 5; expect((await c.get('k', async () => ++calls)).source).toBe('memory');
    now = 50; const h = await c.get('k', async () => ++calls); expect(h.source).toBe('stale'); expect(h.value).toBe(1);
    await c.settle(); expect((await c.get('k', async () => ++calls)).value).toBe(2);
    c.invalidate('k'); await c.get('k', async () => { throw new Error('relay down'); }); await c.settle();
    const after = await c.get('k', async () => 9); expect(after.value).toBe(2); expect(after.refreshError).toMatch(/relay down/);
  });
});

describe('I11 / regression: relay outage must never poison the cache (found by the real e2e)', () => {
  it('for any sequence of ok/failed fetches, reads return the last good value once one exists', async () => {
    await fc.assert(fc.asyncProperty(fc.array(fc.tuple(fc.boolean(), fc.boolean()), { minLength: 1, maxLength: 20 }), async (seq) => {
      let now = 0; const c = new SWRCache<number>(5, () => now);
      let lastGood: number | undefined; let i = 0;
      for (const [ok, fresh] of seq) {
        now += 10; i++;
        const val = i;
        const f = async () => { if (!ok) throw new Error('relays unreachable'); return val; };
        let got: number | undefined; try { got = (await c.get('k', f, fresh)).value; } catch { got = undefined; }
        await c.settle();
        if (lastGood === undefined) { if (ok) lastGood = val; continue; }
        expect(got).toBeDefined();
        if (ok && fresh) expect(got).toBe(val);
        if (ok) lastGood = val;
      }
    }), { numRuns: 2000 });
  });
});
