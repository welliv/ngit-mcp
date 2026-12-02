// Tool-level invariants through a real MCP client (in-memory transport) with fakes.
import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import { nip19 } from 'nostr-tools';
import { connect, FakeNet, fakeRunner, testConfig, REPO, OWNER_SK, SIGNER_SK, OWNER } from './fakes.js';
import { READ_COMMANDS } from '../src/reads.js';
import { containsSecret } from '../src/safety.js';

const RUNS = Number(process.env.PROP_RUNS ?? 300);
const READ_TOOLS: Array<[string, string?]> = [['ngit_repo'], ['ngit_list', 'pr'], ['ngit_list', 'issue'], ['ngit_get', 'pr'], ['ngit_get', 'issue'], ['ngit_pr_diff'], ['ngit_activity']];
const SIGN_TOOLS = ['ngit_plan', 'ngit_commit'];
const ID = 'a'.repeat(64);

function fenced(text: string, marker: string): boolean {
  // every marker occurrence must sit between an <untrusted ...> and its </untrusted>
  const s = JSON.parse(text);
  const bad: string[] = [];
  const walk = (v: unknown, path: string) => {
    if (typeof v === 'string') { if (v.includes(marker) && !/^<untrusted author="(npub1[0-9a-z]+|unknown)" role="(maintainer|trusted|other)">[\s\S]*<\/untrusted>$/.test(v)) bad.push(path); }
    else if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${path}[${i}]`));
    else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) walk(x, `${path}.${k}`);
  };
  walk(s, '$');
  if (bad.length) throw new Error(`unfenced attacker text at ${bad.join(', ')}`);
  return true;
}

describe('I1: read-only mode (the default) can never sign', () => {
  it('no signing tool is registered, and random read calls only spawn allow-listed read commands in the keyless env', async () => {
    const net = new FakeNet(); net.seedRepo();
    const pr = net.sign(SIGNER_SK, 1618, [['a', `30617:${OWNER}:demo`], ['subject', 's'], ['c', 'b'.repeat(40)], ['clone', 'https://git.example/demo.git']]);
    const cfg = testConfig(); // NOTE: no --allow-signing
    const fr = fakeRunner(net, { outcomes: [] });
    const s = await connect(cfg, fr.runner, net);
    const names = (await s.client.listTools()).tools.map((t) => t.name);
    for (const t of SIGN_TOOLS) expect(names).not.toContain(t); // gated until a pairing in this session
    expect(names).toContain('ngit_connect');
    for (const t of SIGN_TOOLS) expect(JSON.stringify(await s.client.callTool({ name: t, arguments: { token: 'x' } }).catch((e) => String(e)))).toMatch(/disabled|not found/i);
    await fc.assert(fc.asyncProperty(fc.constantFrom(...READ_TOOLS), fc.record({ id: fc.constantFrom(pr.id, ID, '--exec=x', 'nevent1zz'), status: fc.subarray(['open', 'draft', 'closed', 'applied']), label: fc.constantFrom('bug', '-rf', 'a b'), fresh: fc.boolean(), since: fc.nat() }), async ([tool, type], a) => {
      await s.call(tool, { repo: REPO, ...a, ...(type ? { type } : {}) });
    }), { numRuns: RUNS });
    expect(fr.log.length).toBeGreaterThan(0);
    for (const l of fr.log) {
      expect(l.env.HOME).toBe(`${cfg.stateDir}/read-home`);
      if (l.bin === 'git') { expect(['fetch', 'cat-file', 'merge-base', 'diff']).toContain(l.args[0]); continue; }
      const a = l.args[0] === '--repo' ? l.args.slice(2) : l.args;
      const cmd = READ_COMMANDS.find((c) => a.join(' ').startsWith(c));
      expect(cmd, `unexpected ngit argv ${l.args.join(' ')}`).toBeDefined();
      expect(a.some((x) => x === 'account' || x === 'send' || x === 'comment' || x === 'create')).toBe(false);
    }
    await s.close();
  });
});

describe('I6: attacker text is always fenced, including fields ngit may add later', () => {
  it('any string field of any PR/issue/comment JSON, at any depth, is wrapped', async () => {
    const strField = fc.string({ maxLength: 12 }).map((s) => `PWN${s}`);
    const extraKey = fc.stringMatching(/^[a-z_]{2,12}$/).filter((k) => !['id', 'author', 'status', 'command_status'].includes(k));
    const item = fc.record({ subject: strField, description: strField, branch: strField, labels: fc.array(strField, { maxLength: 3 }),
      extra: fc.dictionary(extraKey, fc.oneof(strField, fc.array(strField, { maxLength: 2 }), fc.dictionary(extraKey, strField, { maxKeys: 2 })), { maxKeys: 3 }),
      comments: fc.array(fc.record({ content: strField, extra: fc.dictionary(extraKey, strField, { maxKeys: 2 }) }), { maxLength: 3 }) });
    await fc.assert(fc.asyncProperty(item, async (it) => {
      const npub = nip19.npubEncode(OWNER);
      const view = { id: nip19.neventEncode({ id: ID }), author: npub, status: 'open', subject: it.subject, description: it.description, branch: it.branch, labels: it.labels, ...it.extra,
        comments: it.comments.map((c) => ({ id: nip19.neventEncode({ id: ID }), author: npub, content: c.content, ...c.extra })) };
      const net = new FakeNet(); net.seedRepo();
      const fr = fakeRunner(net, { outcomes: [], reads: (sub) => sub === 'pr view' ? { stdout: JSON.stringify(view) } : sub === 'pr list' ? { stdout: JSON.stringify([view]) } : undefined });
      const s = await connect(testConfig(), fr.runner, net);
      for (const tool of ['ngit_get', 'ngit_list']) { const r = await s.call(tool, { repo: REPO, type: 'pr', id: ID }); expect(r.isError).toBe(false); fenced(r.raw, 'PWN'); }
      await s.close();
    }), { numRuns: 150 });
  });
});

describe('I7: no secret ever reaches tool output (success or error paths)', () => {
  it('secrets injected into ngit stdout/stderr/errors never appear', async () => {
    // Placeholder bech32 (all 'q') for redaction tests — not a real key.
    const secret = fc.constantFrom('nsec1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqhb5a9w', 'nbunksec1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq', 'bunker://' + 'c'.repeat(64) + '?relay=wss://x&secret=hunter2', 'nostrconnect://' + 'd'.repeat(64) + '?secret=zz');
    await fc.assert(fc.asyncProperty(secret, fc.constantFrom('ok', 'err', 'list'), async (sec, mode) => {
      const net = new FakeNet(); net.seedRepo();
      const fr = fakeRunner(net, { outcomes: [], reads: (sub) => sub === 'repo' ? undefined
        : mode === 'ok' ? { stdout: JSON.stringify({ id: 'x', author: nip19.npubEncode(OWNER), note: `token ${sec}` }) }
        : mode === 'list' ? { stdout: JSON.stringify([{ id: 'x', author: nip19.npubEncode(OWNER), subject: sec }]) }
        : { stdout: JSON.stringify({ command_status: 'error', error: `login failed for ${sec}` }), stderr: sec, code: 1 } });
      const s = await connect(testConfig(), fr.runner, net);
      for (const [tool, type] of [['ngit_get', 'pr'], ['ngit_list', 'issue'], ['ngit_repo', undefined]] as const) {
        const r = await s.call(tool, { repo: REPO, id: ID, ...(type ? { type } : {}) });
        expect(containsSecret(r.raw), `${tool} leaked`).toBe(false);
      }
      await s.close();
    }), { numRuns: 60 });
  });
});

describe('I14 / regression: concurrent pr_diff never runs two git fetches in one repo (git: "could not lock config file")', () => {
  it('any number of concurrent diffs of different PRs', async () => {
    const { Reader } = await import('../src/reads.js');
    await fc.assert(fc.asyncProperty(fc.integer({ min: 2, max: 8 }), async (n) => {
      const net = new FakeNet(); net.seedRepo();
      const prs = Array.from({ length: n }, (_, i) => net.sign(SIGNER_SK, 1618, [['a', `30617:${OWNER}:demo`], ['subject', `p${i}`], ['c', i.toString(16).padStart(40, '0')], ['clone', 'https://git.example/demo.git']]));
      const active = new Map<string, number>(); let overlap = 0;
      const runner = async (bin: string, args: readonly string[], o: { cwd: string }) => {
        const res = (stdout = '', code = 0) => ({ code, stdout, stderr: '', timedOut: false, ms: 0 });
        if (bin !== 'git') return fakeRunner(net, { outcomes: [] }).runner(bin, args, o as never);
        if (args[0] === 'cat-file') return res('', 1);
        if (args[0] === 'fetch') {
          const k = active.get(o.cwd) ?? 0; if (k) overlap++;
          active.set(o.cwd, k + 1); await new Promise((r) => setTimeout(r, 2)); active.set(o.cwd, (active.get(o.cwd) ?? 1) - 1);
          return res();
        }
        return res(args[0] === 'merge-base' ? 'e'.repeat(40) : 'diff');
      };
      const reader = new Reader(testConfig(), runner as never, net);
      const ref = await reader.ref(REPO);
      await Promise.all(prs.map((p) => reader.prDiff(ref, p.id)));
      expect(overlap).toBe(0);
      reader.close();
    }), { numRuns: 30 });
  });
});
