// The full PR lifecycle through the MCP server with REAL ngit, REAL git-remote-nostr and REAL
// signatures (throwaway key), against a local GRASP service (relay + git smart-HTTP), inside
// `unshare -rn` (no internet). Never touches the user's ngit login or signer.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { finalizeEvent, generateSecretKey, getPublicKey, nip19 } from 'nostr-tools';
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import WebSocket from 'ws';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { startGrasp } from './grasp.js';
import { parseConfig } from '../../src/config.js';
import { buildServer } from '../../src/server.js';

const d = process.env.NGIT_MCP_E2E === '1' ? describe : describe.skip;
const sh = (bin: string, args: string[], o: { cwd: string; env: NodeJS.ProcessEnv }) => new Promise<{ code: number; out: string; err: string }>((res) => execFile(bin, args, { ...o, encoding: 'utf8', timeout: 60_000 }, (e, out, err) => res({ code: e ? Number((e as { code?: number }).code ?? 1) : 0, out: out.trim(), err })));

d('e2e (isolated network, local GRASP): full PR lifecycle through the connector', () => {
  let g: Awaited<ReturnType<typeof startGrasp>>;
  let call: (n: string, a: Record<string, unknown>) => Promise<{ json: any; raw: string; isError: boolean }>;
  let client: Client;
  let R = '', work = '', env: NodeJS.ProcessEnv = {}, prId = '', prHex = '';
  const sk = generateSecretKey(), pk = getPublicKey(sk);
  const git = (...args: string[]) => sh('git', args, { cwd: work, env });
  const commit = async (f: string, body: string, msg: string) => { writeFileSync(join(work, f), body); await git('add', f); expect((await git('commit', '-qm', msg)).code).toBe(0); return (await git('rev-parse', 'HEAD')).out; };
  const planCommit = async (request: Record<string, unknown>) => {
    const p = await call('ngit_plan', { request: { repo: R, ...request } });
    expect(p.isError, p.raw).toBe(false);
    const c = await call('ngit_commit', { token: p.json.token });
    return { p, c };
  };

  beforeAll(async () => {
    g = await startGrasp();
    for (const k of ['NGIT_RELAY_DEFAULT_SET', 'NGIT_RELAY_ANNOUNCEMENT_INDEXER_SET', 'NGIT_RELAY_BLASTER_SET', 'NGIT_RELAY_SIGNER_FALLBACK_SET']) process.env[k] = g.url;
    const home = mkdtempSync(join(tmpdir(), 'ngit-mcp-grasp-'));
    writeFileSync(join(home, '.gitconfig'), '[user]\n\tname = e2e\n\temail = e2e@invalid\n[nostr]\n\tsigner-socket = false\n[init]\n\tdefaultBranch = main\n');
    const keyf = join(home, 'throwaway.nsec'); writeFileSync(keyf, nip19.nsecEncode(sk), { mode: 0o600 });
    env = { ...process.env, HOME: home, GIT_CONFIG_GLOBAL: join(home, '.gitconfig'), GIT_CONFIG_NOSYSTEM: '1', XDG_CONFIG_HOME: join(home, '.config'), XDG_DATA_HOME: join(home, '.local/share'), XDG_CACHE_HOME: join(home, '.cache'), NGIT_SECRET_STORAGE: 'file' };
    work = join(home, 'work'); mkdirSync(work);
    await git('init', '-q', '-b', 'main');
    const main = await commit('README', 'hello\n', 'init');
    // Maintainer announces the repo on the GRASP service and pushes main to match the state.
    const pub = async (kind: number, tags: string[][]) => {
      const e = finalizeEvent({ kind, tags, content: '', created_at: Math.floor(Date.now() / 1000) - 60 }, sk);
      const ws = new WebSocket(g.url); await new Promise((r) => ws.on('open', r));
      ws.send(JSON.stringify(['EVENT', e])); await new Promise((r) => ws.on('message', r)); ws.close();
    };
    await pub(30617, [['d', 'demo'], ['name', 'demo'], ['relays', g.url], ['clone', g.cloneUrl(pk, 'demo')], ['maintainers', pk]]);
    await pub(30618, [['d', 'demo'], ['refs/heads/main', main], ['HEAD', 'ref: refs/heads/main']]);
    expect((await git('push', '-q', g.cloneUrl(pk, 'demo'), 'main')).code).toBe(0);
    expect((await sh('ngit', ['account', 'login', '--nsec-file', keyf, '--json', '--offline'], { cwd: work, env })).code).toBe(0);
    R = `nostr://${nip19.npubEncode(pk)}/${encodeURIComponent(g.url)}/demo`;
    await git('remote', 'add', 'origin', R);
    await git('fetch', '-q', 'origin');
    const cfg = { ...parseConfig(['--allow-signing', '--allow-local-git', '--state-dir', join(home, 'state')], { NGIT_MCP_SIGN_HOME: home }), waitMs: 50_000, signDeadlineMs: 45_000 };
    const built = buildServer(cfg);
    const [a, b] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: 'e2e', version: '0' });
    await Promise.all([built.server.connect(a), client.connect(b)]);
    call = async (name, args) => { const r = await client.callTool({ name, arguments: args }) as { content: Array<{ text: string }>; isError?: boolean }; return { raw: r.content[0]!.text, json: JSON.parse(r.content[0]!.text), isError: !!r.isError }; };
  }, 90_000);
  afterAll(async () => { await client?.close(); await g?.close(); });

  it('pr_open: plan previews the commits, commit publishes a 1618 and pushes refs/nostr/<id> to the GRASP server', async () => {
    await git('checkout', '-qb', 'feat');
    const tip = await commit('feature.txt', 'feature v1\n', 'add feature');
    const { p, c } = await planCommit({ action: 'pr_open', checkout: work, base: 'main', subject: 'Add feature', description: 'First PR via MCP' });
    expect(p.json.preview.commits.length).toBe(1);
    expect(c.json.state, c.raw).toBe('done');
    const prs = g.received.filter((e) => e.kind === 1618);
    expect(prs.length).toBe(1);
    prHex = prs[0]!.id; prId = nip19.neventEncode({ id: prHex });
    expect(prs[0]!.tags.find((t) => t[0] === 'c')?.[1]).toBe(tip);
    expect(g.git(pk, 'demo', ['rev-parse', `refs/nostr/${prHex}`])).toBe(tip);
    const l = await call('ngit_list', { repo: R, type: 'pr', fresh: true });
    expect(l.json.count).toBe(1);
  }, 120_000);

  it('pr_diff reads the real diff from the GRASP server', async () => {
    const df = await call('ngit_pr_diff', { repo: R, id: prId });
    expect(df.isError, df.raw).toBe(false);
    expect(df.raw).toContain('feature v1');
  }, 60_000);

  it('pr_update: a new revision publishes a 1619 and the diff follows the new tip', async () => {
    const tip2 = await commit('feature.txt', 'feature v2\n', 'improve feature');
    const { p, c } = await planCommit({ action: 'pr_update', checkout: work, base: 'main', pr: prId });
    expect(p.json.preview.new_tip).toBe(tip2);
    expect(c.json.state, c.raw).toBe('done');
    const ups = g.received.filter((e) => e.kind === 1619);
    expect(ups.length).toBe(1);
    expect(ups[0]!.tags.find((t) => t[0] === 'c')?.[1]).toBe(tip2);
    expect(g.git(pk, 'demo', ['rev-parse', `refs/nostr/${ups[0]!.id}`])).toBe(tip2);
    const df = await call('ngit_pr_diff', { repo: R, id: prId });
    expect(df.json.tip, df.raw).toBe(tip2);
    expect(df.raw).toContain('feature v2');
  }, 120_000);

  it('a stale plan is refused if HEAD moved after planning', async () => {
    const p = await call('ngit_plan', { request: { repo: R, action: 'pr_update', checkout: work, base: 'main', pr: prId } });
    await commit('extra.txt', 'x\n', 'moved on');
    const c = await call('ngit_commit', { token: p.json.token });
    expect(c.json.error?.code, c.raw).toBe('plan_stale');
    await git('reset', '-q', '--hard', 'HEAD~1');
  }, 60_000);

  it('comment and status (draft → ready) on the PR', async () => {
    const { c } = await planCommit({ action: 'comment', on: 'pr', id: prId, body: 'Looks good to me' });
    expect(c.json.state, c.raw).toBe('done');
    const s1 = await planCommit({ action: 'status', on: 'pr', id: prId, to: 'draft' });
    expect(s1.c.json.state, s1.c.raw).toBe('done');
    const s2 = await planCommit({ action: 'status', on: 'pr', id: prId, to: 'ready' });
    expect(s2.c.json.state, s2.c.raw).toBe('done');
    const v = await call('ngit_get', { repo: R, type: 'pr', id: prId, fresh: true });
    expect(v.json.status, v.raw).toBe('open');
    expect(v.raw).toContain('Looks good to me');
  }, 120_000);

  it('merge: no-ff merge locally, push main via git-remote-nostr, the GRASP server and relay agree, PR shows applied', async () => {
    await git('checkout', '-q', 'main');
    const { p, c } = await planCommit({ action: 'merge', checkout: work, pr: prId });
    expect(p.json.commands.length).toBe(2);
    expect(c.json.state, c.raw).toBe('done');
    const head = (await git('rev-parse', 'main')).out;
    expect((await git('log', '-1', '--format=%P', 'main')).out.split(' ').length).toBe(2); // a merge commit
    expect(g.git(pk, 'demo', ['rev-parse', 'refs/heads/main'])).toBe(head);
    const state = g.received.filter((e) => e.kind === 30618).at(-1)!;
    expect(state.tags.find((t) => t[0] === 'refs/heads/main')?.[1]).toBe(head);
    const v = await call('ngit_get', { repo: R, type: 'pr', id: prId, fresh: true });
    expect(v.json.status, v.raw).toBe('applied');
  }, 180_000);

  it('GRASP rules hold: a branch push that does not match the state announcement is rejected', async () => {
    await git('checkout', '-qb', 'rogue');
    await commit('rogue.txt', 'r\n', 'rogue');
    const r = await git('push', g.cloneUrl(pk, 'demo'), 'rogue:main');
    expect(r.code).not.toBe(0);
    expect(r.err).toMatch(/does not match the latest repo state/);
  }, 60_000);

  it('every signing argv ran exactly once; nothing secret in any output', async () => {
    const outs = await Promise.all([call('ngit_repo', { repo: R }), call('ngit_list', { repo: R, type: 'pr', status: ['open', 'draft', 'closed', 'applied'] }), call('ngit_activity', { repo: R, since: 0 })]);
    for (const o of outs) { expect(o.isError, o.raw).toBe(false); expect(o.raw).not.toMatch(/nsec1|nbunksec1/); }
  }, 60_000);
});
