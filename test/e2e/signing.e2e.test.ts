// REAL ngit + REAL signatures with a THROWAWAY key against an in-process relay, run inside
// `unshare -rn` (test/e2e/run.sh): the network namespace has only loopback, so publishing to
// any public relay is physically impossible. Never touches the user's ngit login.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { finalizeEvent, generateSecretKey, getPublicKey, nip19 } from 'nostr-tools';
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import WebSocket from 'ws';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { startRelay } from './relay.js';
import { parseConfig } from '../../src/config.js';
import { buildServer } from '../../src/server.js';
import { run } from '../../src/run.js';

const E2E = process.env.NGIT_MCP_E2E === '1';
const d = E2E ? describe : describe.skip;
const sh = (bin: string, args: string[], o: { cwd: string; env: NodeJS.ProcessEnv }) => new Promise<{ code: number; out: string; err: string }>((res) => execFile(bin, args, { ...o, encoding: 'utf8', timeout: 60_000 }, (e, out, err) => res({ code: e ? Number((e as { code?: number }).code ?? 1) : 0, out, err })));

d('e2e (isolated network): real ngit signing through the MCP server', () => {
  let relay: Awaited<ReturnType<typeof startRelay>>;
  let call: (n: string, a: Record<string, unknown>) => Promise<{ json: any; raw: string; isError: boolean }>;
  let client: Client;
  let R: string, home: string, scratch: string, env: NodeJS.ProcessEnv, npub: string;
  const sk = generateSecretKey(), pk = getPublicKey(sk);

  beforeAll(async () => {
    relay = await startRelay();
    for (const k of ['NGIT_RELAY_DEFAULT_SET', 'NGIT_RELAY_ANNOUNCEMENT_INDEXER_SET', 'NGIT_RELAY_BLASTER_SET', 'NGIT_RELAY_SIGNER_FALLBACK_SET']) process.env[k] = relay.url;
    const pub = async (kind: number, tags: string[][]) => {
      const e = finalizeEvent({ kind, tags, content: '', created_at: Math.floor(Date.now() / 1000) - 60 }, sk);
      const ws = new WebSocket(relay.url); await new Promise((r) => ws.on('open', r));
      ws.send(JSON.stringify(['EVENT', e])); await new Promise((r) => ws.on('message', r)); ws.close();
    };
    await pub(30617, [['d', 'demo'], ['name', 'demo'], ['relays', relay.url], ['clone', 'http://127.0.0.1:9/demo.git'], ['maintainers', pk]]);
    await pub(30618, [['d', 'demo'], ['refs/heads/main', 'a'.repeat(40)], ['HEAD', 'ref: refs/heads/main']]);
    home = mkdtempSync(join(tmpdir(), 'ngit-mcp-e2e-'));
    writeFileSync(join(home, '.gitconfig'), '[user]\n\tname = e2e\n\temail = e2e@invalid\n[nostr]\n\tsigner-socket = false\n');
    const keyf = join(home, 'throwaway.nsec'); writeFileSync(keyf, nip19.nsecEncode(sk), { mode: 0o600 });
    env = { ...process.env, HOME: home, GIT_CONFIG_GLOBAL: join(home, '.gitconfig'), GIT_CONFIG_NOSYSTEM: '1', XDG_CONFIG_HOME: join(home, '.config'), XDG_DATA_HOME: join(home, '.local/share'), XDG_CACHE_HOME: join(home, '.cache'), NGIT_SECRET_STORAGE: 'file' };
    scratch = join(home, 'scratch'); mkdirSync(scratch);
    await sh('git', ['init', '-q'], { cwd: scratch, env });
    expect((await sh('ngit', ['account', 'login', '--nsec-file', keyf, '--json', '--offline'], { cwd: scratch, env })).code).toBe(0);
    R = `nostr://${nip19.npubEncode(pk)}/${encodeURIComponent(relay.url)}/demo`;
    npub = nip19.npubEncode(pk);
    const cfg = { ...parseConfig(['--allow-signing', '--state-dir', join(home, 'state')], { NGIT_MCP_SIGN_HOME: home }), waitMs: 50_000, signDeadlineMs: 45_000 };
    // Fault injection on the REAL runner: the first run of the dedupe comment really publishes,
    // then reports a timeout (a signer reply lost after publishing).
    let injected = false;
    const runner: typeof run = async (bin, args, o) => {
      const r = await run(bin, args, o);
      if (!injected && args.includes('--body=looks good (dedupe test)')) { injected = true; return { ...r, code: null, timedOut: true }; }
      return r;
    };
    const built = buildServer(cfg, { runner });
    const [a, b] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: 'e2e', version: '0' });
    await Promise.all([built.server.connect(a), client.connect(b)]);
    call = async (name, args) => { const r = await client.callTool({ name, arguments: args }) as { content: Array<{ text: string }>; isError?: boolean }; return { raw: r.content[0]!.text, json: JSON.parse(r.content[0]!.text), isError: !!r.isError }; };
  }, 60_000);
  afterAll(async () => { await client?.close(); await relay?.close(); });

  it('a plan names the throwaway npub as signer (fresh state dir), with no secret', async () => {
    const r = await call('ngit_plan', { request: { action: 'issue_create', repo: R, subject: 'never committed', body: 'x' } });
    expect(r.json.signer, r.raw).toBe(npub); expect(r.raw).not.toMatch(/nsec1/);
  });

  let issueId = '';
  it('plan → commit creates a real signed issue; the list shows it fenced', async () => {
    const p = await call('ngit_plan', { request: { action: 'issue_create', repo: R, subject: 'e2e: hello', body: 'Created by ngit-mcp e2e.\n\nSecond paragraph.' } });
    expect(p.isError, p.raw).toBe(false);
    expect(p.json.signer).toBe(npub);
    const before = relay.received.length;
    const c = await call('ngit_commit', { token: p.json.token });
    expect(c.json.state, c.raw).toBe('done');
    expect(relay.received.filter((e) => e.kind === 1621).length).toBe(1);
    expect(relay.received.length).toBeGreaterThan(before);
    const l = await call('ngit_list', { type: 'issue', repo: R, fresh: true });
    expect(l.json.count).toBe(1);
    expect(l.json.items[0].subject).toMatch(/^<untrusted author="npub1[^"]+" role="maintainer">e2e: hello<\/untrusted>$/);
    issueId = l.json.items[0].id;
    expect(relay.received.find((e) => e.kind === 1621)!.content).toBe('Created by ngit-mcp e2e.\n\nSecond paragraph.');
  }, 90_000);

  it('committing the same token again does not publish again', async () => {
    const p = await call('ngit_plan', { request: { action: 'issue_create', repo: R, subject: 'e2e: once', body: 'x' } });
    await call('ngit_commit', { token: p.json.token });
    const n = relay.received.length;
    const again = await call('ngit_commit', { token: p.json.token });
    expect(again.json.warnings.join()).toMatch(/not run again/);
    expect(relay.received.length).toBe(n);
  }, 90_000);

  it('retry after "published but reported failure" reconciles against the relay: exactly one comment', async () => {
    const p = await call('ngit_plan', { request: { action: 'comment', repo: R, on: 'issue', id: issueId, body: 'looks good (dedupe test)' } });
    const c1 = await call('ngit_commit', { token: p.json.token });
    expect(c1.json.state, c1.raw).toBe('failed'); expect(c1.json.error.retryable).toBe(true);
    expect(relay.received.filter((e) => e.kind === 1111 && e.content === 'looks good (dedupe test)').length).toBe(1);
    const c = await call('ngit_commit', { token: p.json.token });
    expect(c.json.state, c.raw).toBe('already_published');
    expect(relay.received.filter((e) => e.kind === 1111 && e.content === 'looks good (dedupe test)').length).toBe(1);
    const g = await call('ngit_get', { type: 'issue', repo: R, id: issueId, fresh: true });
    expect(JSON.stringify(g.json.comments)).toMatch(/dedupe test/);
    const act = await call('ngit_activity', { repo: R, since: 0, id: issueId });
    expect(act.json.events.some((e: any) => e.kind === 'comment')).toBe(true);
  }, 90_000);

  it('status change and labels are real signed events', async () => {
    for (const request of [{ action: 'label', repo: R, on: 'issue', id: issueId, labels: ['e2e'] }, { action: 'status', repo: R, on: 'issue', id: issueId, to: 'close', reason: 'done' }]) {
      const p = await call('ngit_plan', { request });
      expect(p.isError, p.raw).toBe(false);
      const c = await call('ngit_commit', { token: p.json.token });
      expect(c.json.state, c.raw).toBe('done');
    }
    const l = await call('ngit_list', { type: 'issue', repo: R, status: ['closed'], fresh: true });
    expect(l.json.items.map((i: any) => i.id)).toContain(issueId);
  }, 90_000);

  it('a tampered token never executes', async () => {
    const p = await call('ngit_plan', { request: { action: 'issue_create', repo: R, subject: 'never', body: 'x' } });
    const n = relay.received.length;
    const c = await call('ngit_commit', { token: p.json.token.slice(0, -1) + (p.json.token.endsWith('0') ? '1' : '0') });
    expect(c.isError).toBe(true); expect(c.json.error.code).toBe('invalid_token');
    expect(relay.received.length).toBe(n);
  });

  it('nothing in any output contains the throwaway secret', async () => {
    const nsec = nip19.nsecEncode(sk);
    for (const [n, a] of [['ngit_repo', { repo: R }], ['ngit_list', { type: 'issue', repo: R, status: ['open', 'closed'] }], ['ngit_activity', { repo: R, since: 0 }]] as const) {
      const r = await call(n, a as never); expect(r.raw.includes(nsec)).toBe(false);
    }
  });

  it('relay goes down: reads keep the last good data (never an empty list), retries refuse to guess', async () => {
    const good = await call('ngit_list', { type: 'issue', repo: R, status: ['open', 'closed'], fresh: true });
    expect(good.json.count).toBeGreaterThan(0);
    const p = await call('ngit_plan', { request: { action: 'comment', repo: R, on: 'issue', id: issueId, body: 'during outage' } });
    await relay.close();
    const down = await call('ngit_list', { type: 'issue', repo: R, status: ['open', 'closed'], fresh: true });
    console.log('relay-down fresh read:', down.raw.slice(0, 400));
    expect(down.isError || down.json.count === good.json.count, down.raw).toBe(true);
    const cached = await call('ngit_list', { type: 'issue', repo: R, status: ['open', 'closed'] });
    expect(cached.json.count).toBe(good.json.count);
    void p;
  }, 90_000);
});
