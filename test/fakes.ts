// Test doubles: an in-memory relay network and a scripted ngit/git emulator.
import { matchFilter } from 'nostr-tools/filter';
import { finalizeEvent, generateSecretKey, getPublicKey, nip19 } from 'nostr-tools';
import { mkdtempSync, writeFileSync, chmodSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { NEvent } from '../src/cache.js';
import type { Pool } from '../src/nostr.js';
import type { RunOpts, RunResult } from '../src/run.js';
import { parseConfig, type Config } from '../src/config.js';
import { buildServer } from '../src/server.js';
import { hexId } from '../src/safety.js';

export const OWNER_SK = generateSecretKey();
export const OWNER = getPublicKey(OWNER_SK);
export const SIGNER_SK = generateSecretKey();
export const SIGNER = getPublicKey(SIGNER_SK);
export const SIGNER_NPUB = nip19.npubEncode(SIGNER);
export const REPO_ID = 'demo';
export const REPO = `nostr://${nip19.npubEncode(OWNER)}/relay.example/${REPO_ID}`;
export const ADDR = `30617:${OWNER}:${REPO_ID}`;

export class FakeNet implements Pool {
  events: NEvent[] = [];
  down = false;
  queries = 0;
  private subs: Array<{ filters: Record<string, unknown>[]; onevent: (e: NEvent) => void; open: boolean }> = [];
  async query(_r: string[], f: Record<string, unknown>): Promise<NEvent[]> {
    this.queries++;
    if (this.down) return [];
    return this.events.filter((e) => matchFilter(f as never, e as never));
  }
  subscribe(_r: string[], filters: Record<string, unknown>[], onevent: (e: NEvent) => void) {
    const s = { filters, onevent, open: true }; this.subs.push(s);
    return { close: () => { s.open = false; } };
  }
  close() { this.subs = []; }
  publish(e: NEvent) {
    this.events.push(e);
    if (!this.down) for (const s of this.subs) if (s.open && s.filters.some((f) => matchFilter(f as never, e as never))) s.onevent(e);
  }
  sign(sk: Uint8Array, kind: number, tags: string[][], content = '', created_at = Math.floor(Date.now() / 1000)): NEvent {
    const e = finalizeEvent({ kind, tags, content, created_at }, sk) as NEvent;
    this.publish(e); return e;
  }
  seedRepo() {
    this.sign(OWNER_SK, 30617, [['d', REPO_ID], ['name', 'demo'], ['clone', 'https://git.example/demo.git']]);
    this.sign(OWNER_SK, 30618, [['d', REPO_ID], ['refs/heads/main', 'a'.repeat(40)], ['HEAD', 'ref: refs/heads/main']]);
  }
}

export type SignOutcome = 'ok' | 'timeout' | 'pub_timeout' | 'signer_msg' | 'reject' | 'mirror_exists' | 'relay_down' | 'exit_after_publish';
export interface Script {
  reads?: (sub: string, args: readonly string[]) => { stdout: string; stderr?: string; code?: number } | undefined;
  outcomes: SignOutcome[];        // consumed by each signing spawn
  head?: string;
  whoami?: unknown;
  delayMs?: number;
  remotes?: string;               // `git remote -v` output
}
const opt = (args: readonly string[], name: string) => args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const done = (stdout: string, stderr = '', code = 0, timedOut = false): RunResult => ({ code, stdout, stderr, timedOut, ms: 1 });

/** Emulates ngit + git well enough for the connector: reads are scripted; signing
 * commands publish the event real ngit would publish, then behave per outcome. */
export function fakeRunner(net: FakeNet, s: Script) {
  const log: Array<{ bin: string; args: string[]; env: NodeJS.ProcessEnv; cwd: string }> = [];
  let lastMerge = 'f'.repeat(64);
  const runner = async (bin: string, args: readonly string[], o: RunOpts): Promise<RunResult> => {
    log.push({ bin, args: [...args], env: o.env, cwd: o.cwd });
    if (s.delayMs) await new Promise((r) => setTimeout(r, s.delayMs));
    if (bin === 'git' || bin.endsWith('/git')) {
      if (args[0] === 'rev-parse') return done(`${s.head ?? 'b'.repeat(40)}\n`);
      if (args[0] === 'log') return done(`${'b'.repeat(40)} feat: thing\n`);
      if (args[0] === 'diff') return done(' 1 file changed, 2 insertions(+)\n');
      if (args[0] === 'push') return outcome(args, true);
      if (args[0] === 'remote') return done(s.remotes ?? `origin\t${REPO} (fetch)\norigin\t${REPO} (push)\n`);
      return done('');
    }
    const a = [...args];
    if (a[0] === '--repo') a.splice(0, 2);
    const sub = `${a[0]} ${a[1] ?? ''}`.trim();
    if (sub === 'account whoami') return done(JSON.stringify(s.whoami ?? { accounts: [{ npub: SIGNER_NPUB, active: true }] }));
    const r = s.reads?.(sub, a) ?? s.reads?.(String(a[0]), a);
    if (r) return done(r.stdout, r.stderr ?? '', r.code ?? 0);
    if (['repo'].includes(String(a[0])) || /^(pr|issue) (list|view)$/.test(sub))
      return done(a[0] === 'repo' ? JSON.stringify({ confirmed_maintainers: [nip19.npubEncode(OWNER)], name: 'demo', description: 'd' }) : sub.endsWith('list') ? '[]' : JSON.stringify({ command_status: 'ok' }));
    if (a[0] === 'pr' && a[1] === 'merge') { lastMerge = hexId(a[2]!); return done(JSON.stringify({ command_status: 'ok', action: 'merged' })); }
    return outcome(a, false);
  };
  async function outcome(a: string[], isGit: boolean): Promise<RunResult> {
    const oc = s.outcomes.shift() ?? 'ok';
    const publish = () => { if (!isGit) publishFor(net, a); else net.sign(SIGNER_SK, 1631, [['e', lastMerge, '', 'root']]); };
    switch (oc) {
      case 'ok': publish(); return done(isGit ? '' : JSON.stringify({ command_status: 'ok', id: 'nevent1fake' }));
      case 'mirror_exists': publish(); return done(isGit ? '' : '{"command_status":"ok"}', 'gitnostr.com: error: reference already exists\n', 0);
      case 'relay_down': publish(); return done('{"command_status":"ok"}', '{"type":"progress","id":"p1","state":"completed","details":{"failed":2,"succeeded":1}}\nwss://nos.lol not connected\nwss://relay.coracle.social timeout\n');
      case 'exit_after_publish': publish(); return done('', 'error: failed to push to some refs\n', 1);
      case 'timeout': return done('', '{"type":"progress","state":"started","operation":"sign"}\n', null as never, true);
      case 'pub_timeout': publish(); return done('', 'waiting for remote signer...\n', null as never, true);
      case 'signer_msg': return done(JSON.stringify({ command_status: 'error', error: 'remote signer did not respond: timed out waiting for signature' }), '', 1);
      case 'reject': return done(JSON.stringify({ command_status: 'error', error: 'signer rejected the request' }), '', 1);
    }
  }
  return { runner, log };
}

/** Publish what real ngit would for a signing argv (minus global --repo). */
export function publishFor(net: FakeNet, a: string[]): NEvent | undefined {
  const at = ['a', ADDR];
  if (a[0] === 'send') {
    const reply = opt(a, 'in-reply-to');
    if (reply) return net.sign(SIGNER_SK, 1619, [at, ['E', hexId(reply)], ['c', 'b'.repeat(40)]]);
    return net.sign(SIGNER_SK, 1618, [at, ['subject', opt(a, 'subject') ?? ''], ['c', 'b'.repeat(40)]], opt(a, 'description') ?? '');
  }
  if (a[0] === 'issue' && a[1] === 'create') return net.sign(SIGNER_SK, 1621, [at, ['subject', opt(a, 'subject') ?? '']], opt(a, 'body') ?? '');
  if (a[1] === 'comment') return net.sign(SIGNER_SK, 1111, [['E', hexId(a[2]!)], ['K', a[0] === 'pr' ? '1618' : '1621']], opt(a, 'body') ?? '');
  if (a[1] === 'label') return net.sign(SIGNER_SK, 1985, [['e', hexId(a[2]!)], ...a.filter((x) => x.startsWith('--label=')).map((x) => ['l', x.slice(8)])]);
  const st: Record<string, number> = { close: 1632, reopen: 1630, ready: 1630, draft: 1633, resolved: 1631, applied: 1631 };
  if (st[a[1]!]) return net.sign(SIGNER_SK, st[a[1]!]!, [['e', hexId(a[2]!), '', 'root'], at]);
  if (a[1] === 'merge') return undefined; // local only
  return undefined;
}

export function testConfig(extra: string[] = [], env: Record<string, string> = {}): Config {
  const dir = mkdtempSync(join(tmpdir(), 'ngit-mcp-test-'));
  return { ...parseConfig(['--state-dir', dir, '--no-live', ...extra], { ...env }), signDeadlineMs: 50, waitMs: 2000 };
}

export async function connect(cfg: Config, runner: ReturnType<typeof fakeRunner>['runner'], net: FakeNet, open?: (url: string) => Promise<boolean>) {
  const built = buildServer(cfg, { runner, pool: net, ...(open ? { open } : {}) });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 't', version: '0' });
  await Promise.all([built.server.connect(a), client.connect(b)]);
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = await client.callTool({ name, arguments: args }) as { content: Array<{ text: string }>; isError?: boolean };
    return { raw: r.content[0]!.text, json: JSON.parse(r.content[0]!.text) as Record<string, any>, isError: !!r.isError };
  };
  return { ...built, client, call, close: () => { built.connector?.close(); return client.close(); } };
}

/** A fake `ngit` binary for onboarding tests (offline, temp dir). It keeps one account in a file:
 * `account create` makes it (a local key), `login --bunker-url` makes it (a remote signer),
 * `export-keys --secret` prints its nsec like the real one. `login --nostrconnect` prints a
 * pairing code, then hangs (`hang`) or expires after 150 ms (`expire`). With `leak`, every
 * error and every create prints the key and other secrets, and create, bunker logins and some
 * pairings fail with those secrets in the error message. */
export function fakeNgit(o: { pairing?: 'hang' | 'expire'; leak?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'fake-ngit-'));
  const bin = join(dir, 'ngit'), made = join(dir, 'made');
  const sk = generateSecretKey(), nsec = nip19.nsecEncode(sk), hex = Buffer.from(sk).toString('hex'), npub = nip19.npubEncode(getPublicKey(sk));
  const bunkerSecret = 'b0' + Buffer.from(generateSecretKey()).toString('hex').slice(0, 30);
  const leak = o.leak ? `error: key ${nsec} secret=${hex} bunker://${'2'.repeat(64)}?relay=wss://r.example&secret=${bunkerSecret}` : '';
  writeFileSync(bin, `#!/usr/bin/env node
const fs = require('fs'), f = ${JSON.stringify(made)}, a = process.argv.slice(2).join(' '), leak = ${JSON.stringify(leak)};
const acc = () => fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : undefined;
if (a.startsWith('account whoami')) { const x = acc(); console.log(JSON.stringify({ accounts: x ? [{ active: true, npub: ${JSON.stringify(npub)}, name: x.name, signers: [{ active: true, type: x.type }] }] : [] })); process.exit(0); }
if (a.startsWith('account create')) {
  if (leak && Math.random() < 0.5) { console.error(leak); console.log(JSON.stringify({ command_status: 'error', error: 'boom ' + leak })); process.exit(1); }
  fs.writeFileSync(f, JSON.stringify({ name: process.argv[process.argv.indexOf('--name') + 1], type: 'local-key' }));
  console.log(JSON.stringify({ command_status: 'ok', npub: ${JSON.stringify(npub)}, debug: leak })); process.exit(0);
}
if (a.includes('export-keys')) { console.log(${JSON.stringify(nsec)}); process.exit(0); }
if (a.includes('--bunker-url')) { if (leak && Math.random() < 0.5) { console.log(JSON.stringify({ command_status: 'error', error: 'bunker refused: ' + leak })); process.exit(1); } fs.writeFileSync(f, JSON.stringify({ name: 'Signer user', type: 'remote-signer' })); console.log('{"command_status":"ok"}'); process.exit(0); }
if (a.includes('--nostrconnect')) {
  console.error(JSON.stringify({ type: 'action_required', action: 'signer_pairing', details: { uri: 'nostrconnect://' + require('crypto').randomBytes(32).toString('hex') + '?relay=ws%3A%2F%2F127.0.0.1%3A9&secret=' + require('crypto').randomBytes(8).toString('hex') } }));
  if (leak && Math.random() < 0.3) setTimeout(() => { console.log(JSON.stringify({ command_status: 'error', error: 'relay said: ' + leak })); process.exit(1); }, 100);
  else if (${JSON.stringify(o.pairing ?? 'hang')} === 'expire') setTimeout(() => { if (leak) console.error(leak); console.log(JSON.stringify({ command_status: 'error', error: 'remote signer did not respond in time: deadline has elapsed' })); process.exit(1); }, 150);
  else setTimeout(() => process.exit(1), 30000);
  return;
}
if (leak) console.error(leak);
process.exit(1);
`);
  chmodSync(bin, 0o755);
  return { bin, dir, made, sk, nsec, hex, npub, bunkerSecret, reset: () => rmSync(made, { force: true }) };
}
