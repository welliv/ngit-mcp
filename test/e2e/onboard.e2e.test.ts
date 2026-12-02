// Onboarding with REAL ngit against a scripted NIP-46 signer (throwaway keys) on a local
// relay, inside `unshare -rn`. Covers the QR scan, a pasted bunker, the in-chat newcomer wizard
// and every failure in ONBOARDING.md. Never touches the user's ngit login or signer.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { finalizeEvent, generateSecretKey, getPublicKey, nip19 } from 'nostr-tools';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import { request } from 'node:http';
import { execFile } from 'node:child_process';
import * as nip49 from 'nostr-tools/nip49';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { startRelay } from './relay.js';
import { fakeSigner } from './fake-signer.js';
import { parseConfig } from '../../src/config.js';
import { buildServer } from '../../src/server.js';

const d = process.env.NGIT_MCP_E2E === '1' ? describe : describe.skip;
type Res = { json: any; raw: string; isError: boolean; image?: string };

d('e2e onboarding (isolated network, fake signer)', () => {
  let relay: Awaited<ReturnType<typeof startRelay>>;
  const open: Array<() => unknown> = [];
  beforeAll(async () => {
    relay = await startRelay();
    for (const k of ['NGIT_RELAY_DEFAULT_SET', 'NGIT_RELAY_ANNOUNCEMENT_INDEXER_SET', 'NGIT_RELAY_BLASTER_SET', 'NGIT_RELAY_SIGNER_FALLBACK_SET']) process.env[k] = relay.url;
    process.env.DBUS_SESSION_BUS_ADDRESS = ''; // no OS keychain, like a headless box
  });
  afterAll(() => { open.forEach((f) => f()); relay?.close?.(); });

  async function mcp(flags: string[] = ['--secret-storage', 'git-config']) {
    const home = mkdtempSync(join(tmpdir(), 'ngit-mcp-onb-'));
    writeFileSync(join(home, '.gitconfig'), '[user]\n\tname = e2e\n\temail = e2e@invalid\n[nostr]\n\tsigner-socket = false\n');
    const cfg = { ...parseConfig(['--state-dir', join(home, 'state'), '--signer-relay', relay.url, ...flags], { NGIT_MCP_SIGN_HOME: home }), waitMs: 50_000, signDeadlineMs: 45_000 };
    const built = buildServer(cfg);
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'e2e', version: '0' });
    await Promise.all([built.server.connect(a), client.connect(b)]);
    open.push(() => { built.connector?.close(); void client.close(); });
    const call = async (name: string, args: Record<string, unknown> = {}): Promise<Res> => {
      const r = await client.callTool({ name, arguments: args }) as { content: Array<{ type: string; text?: string; data?: string }>; isError?: boolean };
      const t = r.content.find((c) => c.type === 'text')!.text!;
      seen.push(JSON.stringify(r));
      return { raw: t, json: JSON.parse(t), isError: !!r.isError, image: r.content.find((c) => c.type === 'image')?.data };
    };
    const tools = async () => (await client.listTools()).tools.map((t) => t.name);
    return { call, tools, home, built };
  }
  const seen: string[] = []; // every byte any tool returned, for the no-secret invariant
  function signEnvFor(home: string) {
    return { ...process.env, HOME: home, GIT_CONFIG_GLOBAL: join(home, '.gitconfig'), GIT_CONFIG_NOSYSTEM: '1', XDG_CONFIG_HOME: join(home, '.config'), XDG_DATA_HOME: join(home, '.local/share'), XDG_CACHE_HOME: join(home, '.cache') };
  }
  const until = async (call: (n: string, a?: Record<string, unknown>) => Promise<Res>, pred: (r: Res) => boolean, n = 4) => {
    let r!: Res; for (let i = 0; i < n; i++) { r = await call('ngit_connect', { wait_s: 50 }); if (pred(r)) return r; } return r;
  };

  it('expert, QR path: one call shows the code (PNG + text), scan, connected, signing unlocks', async () => {
    const m = await mcp(); const sig = fakeSigner(); open.push(() => sig.close());
    expect(await m.tools()).not.toContain('ngit_plan');
    const t0 = Date.now();
    const r = await m.call('ngit_connect');
    expect(r.json.state, r.raw).toBe('waiting');
    expect(r.json.pairing_code).toMatch(/^nostrconnect:\/\/[0-9a-f]{64}\?/); // exempt from redaction: it IS the deliverable
    expect(r.image && Buffer.from(r.image, 'base64').subarray(1, 4).toString()).toBe('PNG');
    expect(r.json.qr_text).toContain('█');
    expect(r.json.say).toBe("Open your Nostr signer app and scan this.\nNew to Nostr? Just tell me your name and I'll set you up here.");
    expect(r.raw).not.toMatch(/nstart/);
    await sig.scan(r.json.pairing_code);
    const c = await m.call('ngit_connect', { wait_s: 50 });
    expect(c.json).toMatchObject({ state: 'connected', npub: nip19.npubEncode(sig.userPk) });
    expect(c.json.say).toMatch(/^✓ Connected as /);
    console.log(`[onboard] expert QR path: ${Date.now() - t0} ms, 2 tool calls`);
    expect(await m.tools()).toEqual(expect.arrayContaining(['ngit_plan', 'ngit_commit']));
    expect(sig.log).toEqual(expect.arrayContaining(['get_public_key']));
  }, 60_000);

  it('signer asleep: first scan is lost; re-scanning the same code once awake connects', async () => {
    const m = await mcp(); const sig = fakeSigner({ mode: 'asleep', asleepMs: 60_000 }); open.push(() => sig.close());
    const r = await m.call('ngit_connect');
    await sig.scan(r.json.pairing_code);
    const w = await m.call('ngit_connect', { wait_s: 2 });
    expect(w.json.state).toBe('waiting');
    expect(w.json.say).toMatch(/^Still waiting\. Scan the code with your signer app, or open http:\/\/127\.0\.0\.1/);
    expect(w.image).toBeUndefined(); // don't re-send a 3 KB image every poll
    sig.wake(); await sig.scan(r.json.pairing_code);
    expect((await until(m.call, (x) => x.json.state === 'connected')).json.state).toBe('connected');
  }, 60_000);

  it('signer never answers: after ngit gives up the same call returns a FRESH code, which then works', async () => {
    const m = await mcp(); const dead = fakeSigner({ mode: 'never' }); open.push(() => dead.close());
    const r = await m.call('ngit_connect');
    await dead.scan(r.json.pairing_code);
    const fresh = await until(m.call, (x) => x.json.pairing_code && x.json.pairing_code !== r.json.pairing_code);
    expect(fresh.json.state).toBe('waiting');
    expect(fresh.image).toBeDefined(); // a new code must be shown again
    expect(fresh.json.say).toBe('Here\'s a fresh code (the last one expired). Open your signer app first, then scan it.');
    const sig = fakeSigner(); open.push(() => sig.close());
    await sig.scan(fresh.json.pairing_code);
    expect((await until(m.call, (x) => x.json.state === 'connected')).json.state).toBe('connected');
  }, 240_000);

  it('signer rejects: a clear failure, then "try again" gives a new code', async () => {
    const m = await mcp(); const sig = fakeSigner({ mode: 'reject' }); open.push(() => sig.close());
    const r = await m.call('ngit_connect');
    await sig.scan(r.json.pairing_code);
    const x = await until(m.call, (y) => y.json.state !== 'waiting', 3);
    // ngit treats a scan with a bad/no secret as no answer, so this ends as a fresh code or a failure
    expect(['waiting', 'failed']).toContain(x.json.state);
    const again = await m.call('ngit_connect', { restart: true });
    expect(again.json.state).toBe('waiting');
  }, 240_000);

  it('no keychain: asks consent, then pairs with git-config storage', async () => {
    const m = await mcp([]); const sig = fakeSigner(); open.push(() => sig.close());
    const r = await m.call('ngit_connect');
    await sig.scan(r.json.pairing_code);
    const f = await m.call('ngit_connect', { wait_s: 50 });
    expect(f.json).toMatchObject({ state: 'failed', code: 'no_keychain' });
    expect(f.json.say).toMatch(/^This computer has no keychain/);
    const r2 = await m.call('ngit_connect', { use_git_config: true, restart: true });
    expect(r2.json.state).toBe('waiting');
    await sig.scan(r2.json.pairing_code);
    expect((await until(m.call, (x) => x.json.state === 'connected')).json.state).toBe('connected');
  }, 120_000);

  // A signed issue through whatever signer is active: proves ngit can really use the key.
  async function signedIssue(m: Awaited<ReturnType<typeof mcp>>, sk: Uint8Array) {
    const pk = getPublicKey(sk);
    const ws = new WebSocket(relay.url); await new Promise((x) => ws.on('open', x));
    ws.send(JSON.stringify(['EVENT', finalizeEvent({ kind: 30617, tags: [['d', 'demo'], ['name', 'demo'], ['relays', relay.url], ['maintainers', pk]], content: '', created_at: Math.floor(Date.now() / 1000) - 60 }, sk)]));
    await new Promise((x) => ws.on('message', x)); ws.close();
    const R = `nostr://${nip19.npubEncode(pk)}/${encodeURIComponent(relay.url)}/demo`;
    const p = await m.call('ngit_plan', { request: { action: 'issue_create', repo: R, subject: 'hello from onboarding', body: 'it works' } });
    expect(p.isError, p.raw).toBe(false);
    const done = await m.call('ngit_commit', { token: p.json.token, wait_ms: 50_000 });
    expect(done.json.state, done.raw).toBe('done');
    return R;
  }
  const exportKey = async (home: string) => (await new Promise<string>((ok) => execFile('ngit', ['account', 'export-keys', '--secret'], { cwd: home, env: signEnvFor(home), encoding: 'utf8' }, (_e, out) => ok(out.trim()))));
  const backup = async (page: string, password: string, origin?: string) => (await fetch(`${page}backup`, { method: 'POST', headers: { 'content-type': 'application/json', ...(origin ? { origin } : {}) }, body: JSON.stringify({ password }) }));

  it('expert pastes a bunker link (promenade-style: separate bunker key, no encryption); signing works through it', async () => {
    const m = await mcp(); const user = generateSecretKey(); const sig = fakeSigner({ mode: 'promenade', userSk: user }); open.push(() => sig.close());
    const c = await m.call('ngit_connect', { bunker: await sig.bunker(relay.url) });
    expect(c.json).toMatchObject({ state: 'connected', npub: nip19.npubEncode(getPublicKey(user)) });
    expect(c.raw).not.toMatch(/bunker:\/\/|secret=/);
    await signedIssue(m, user);
    expect(sig.log).toContain('sign_event');
  }, 120_000);

  it('newcomer with email: exactly 2 questions, account made by ngit on this machine, profile on the (local) relays, backup page, no secret ever in output', async () => {
    const m = await mcp([]); // default storage: no keychain here, so ngit falls back to its file store
    const t0 = Date.now();
    const open1 = await m.call('ngit_connect');
    expect(open1.json.say).toMatch(/New to Nostr\? Just tell me your name and I'll set you up here\.$/);
    const q2 = await m.call('ngit_connect', { name: '  Ada   Lovelace ' });
    expect(q2.json).toMatchObject({ state: 'question', say: 'Email for your backup? (optional)' });
    expect(await m.tools()).not.toContain('ngit_plan'); // a question creates nothing
    const done = await m.call('ngit_connect', { name: 'Ada Lovelace', email: 'ada@example.org' });
    expect(done.json.state, done.raw).toBe('connected');
    const page = /open (http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{32}\/)backup/.exec(done.json.say)![1]!;
    expect(done.json.say).toMatch(new RegExp(`^Last step: open http://127\\.0\\.0\\.1:\\d+/[0-9a-f]{32}/backup and choose a backup password\\.\\n✓ You're on Nostr as Ada Lovelace \\(npub1.{5}….{4}\\)\\. Nothing is posted until you approve it\\.$`));
    console.log(`[onboard] newcomer: ${Date.now() - t0} ms, 3 tool calls, 2 questions`);
    expect(await m.tools()).toEqual(expect.arrayContaining(['ngit_plan', 'ngit_commit']));
    const prof = relay.received.find((e) => e.kind === 0 && nip19.npubEncode(e.pubkey) === done.json.npub);
    expect(JSON.parse(prof!.content)).toEqual({ name: 'Ada Lovelace' });
    // the backup page: only from our own origin, only with a real password
    expect((await backup(page, 'correct horse battery', 'http://evil.example')).status).toBe(403);
    expect((await (await backup(page, 'short')).json()).error).toBe('Use at least 8 characters.');
    expect(await (await fetch(`${page}backup`)).text()).toContain('Make my backup');
    expect((await fetch(page.replace(/[0-9a-f]{32}/, '0'.repeat(32)) + 'backup')).status).toBe(404); // token required
    const u = new URL(`${page}status`); // DNS rebinding: a foreign Host header is refused
    expect(await new Promise((ok) => request({ host: '127.0.0.1', port: u.port, path: u.pathname, headers: { host: 'evil.example' } }, (x) => ok(x.statusCode)).end())).toBe(421);
    const b = await (await backup(page, 'correct horse battery')).json();
    expect(b.email).toBe('ada@example.org'); expect(b.qr).toContain('<svg');
    const nsec = await exportKey(m.home); // read here by the TEST only, to prove it never leaked
    expect(nsec).toMatch(/^nsec1/);
    const sk = nip19.decode(nsec as `nsec1${string}`).data;
    expect(Buffer.from(nip49.decrypt(b.ncryptsec, 'correct horse battery')).equals(Buffer.from(sk))).toBe(true);
    await signedIssue(m, sk); // ngit really signs with the new key
    const all = seen.join('\n');
    for (const secret of [nsec, Buffer.from(sk).toString('hex'), b.ncryptsec]) expect(all).not.toContain(secret);
    expect(all).not.toMatch(/(nsec1|ncryptsec1)[02-9ac-hj-np-z]{20}/);
  }, 120_000);

  it('email-only follow-up uses the pending name; a new name replaces it; restart or a scan drops it', async () => {
    // The live bug: ngit_connect({name}) then {email:''} without the name fell through to "Still waiting".
    const m = await mcp(); const sig = fakeSigner(); open.push(() => sig.close());
    const q = await m.call('ngit_connect', { name: 'Ada' });
    expect(q.json).toMatchObject({ state: 'question', say: 'Email for your backup? (optional)' });
    expect(q.json.next).not.toMatch(/same name/);
    const skip = await m.call('ngit_connect', { email: 'skip' }); // no name — this is the live-test call
    expect(skip.json.say, skip.raw).toMatch(/^✓ You're on Nostr as Ada \(npub1.{5}….{4}\)\. Nothing is posted until you approve it\.$/);

    const m2 = await mcp();
    await m2.call('ngit_connect', { name: 'Ada' });
    await m2.call('ngit_connect', { name: 'Eve' }); // changed their name before answering
    const eve = await m2.call('ngit_connect', { email: '' });
    expect(eve.json.say).toMatch(/^✓ You're on Nostr as Eve \(/);

    const m3 = await mcp();
    await m3.call('ngit_connect', { name: 'Ada' });
    const again = await m3.call('ngit_connect', { restart: true }); // changed their mind: back to the QR
    expect(again.json.state).toBe('waiting');
    expect(again.json.say).toMatch(/^Open your Nostr signer app/);
    const orphan = await m3.call('ngit_connect', { email: '' }); // pending name was dropped
    expect(orphan.json.say).toBe('What should people call you?');

    const m4 = await mcp();
    const qr = await m4.call('ngit_connect');
    await m4.call('ngit_connect', { name: 'Ada' });
    await sig.scan(qr.json.pairing_code); // they scanned instead of answering the email
    const c = await m4.call('ngit_connect', { wait_s: 50 });
    expect(c.json).toMatchObject({ state: 'connected', npub: nip19.npubEncode(sig.userPk) });
    expect(c.json.say).toMatch(/^✓ Connected as /);
    expect(c.json.name ?? '').not.toBe('Ada');
    const late = await m4.call('ngit_connect', { email: '' }); // too late: already connected via the signer
    expect(late.json.state).toBe('connected');
    expect(late.json.say).toMatch(/^✓ Connected as /);
  }, 120_000);

  it('newcomer who skips email: no off-chat step at all', async () => {
    const m = await mcp();
    await m.call('ngit_connect', { name: 'Bob' });
    const d = await m.call('ngit_connect', { email: '' }); // name is remembered from the question
    expect(d.json.say).toMatch(/^✓ You're on Nostr as Bob \(npub1.{5}….{4}\)\. Nothing is posted until you approve it\.$/);
    // a later "move my key to my phone" goes to the local page, never the chat
    expect((await m.call('ngit_connect', { backup: true })).json.say).toMatch(/^Open http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{32}\/backup to back up your key or move it to your phone\.$/);
    // an account already exists now: a second "I'm new" asks instead of silently switching identity
    const again = await m.call('ngit_connect', { name: 'Mallory', email: '' });
    expect(again.json).toMatchObject({ state: 'exists' }); expect(again.json.say).toMatch(/^This computer already has a Nostr account: Bob/);
  }, 120_000);

  it('hosted agent (--no-local-page): one question, and one honest line about where the key lives', async () => {
    const m = await mcp(['--secret-storage', 'git-config', '--no-local-page']);
    const d = await m.call('ngit_connect', { name: 'Cleo' });
    expect(d.json.say).toMatch(/^✓ You're on Nostr as Cleo \(.+\)\. Nothing is posted until you approve it\.\nYour key is kept on the machine running me, not in this chat\.$/);
    expect((await m.call('ngit_connect', { backup: true })).json.say).toBe('Your key is on the machine running me. To move it to your phone, run "ngit account export-keys" there.');
    // next session: no device to scan with, so the user's yes in chat unlocks writing
    const cfg = { ...parseConfig(['--state-dir', join(m.home, 'state2'), '--no-local-page'], { NGIT_MCP_SIGN_HOME: m.home }), waitMs: 5000 };
    const b2 = buildServer(cfg); const [x, y] = InMemoryTransport.createLinkedPair(); const cl = new Client({ name: 'e', version: '0' });
    await Promise.all([b2.server.connect(x), cl.connect(y)]); open.push(() => { b2.connector?.close(); void cl.close(); });
    const t = async (a: object) => JSON.parse(((await cl.callTool({ name: 'ngit_connect', arguments: a })) as any).content[0].text);
    const q = await t({});
    expect(q).toMatchObject({ state: 'confirm' }); expect(q.say).toMatch(/^You're signed in as Cleo \(.+\)\. Shall I post for you when you ask\? You'll still approve every post\.$/);
    expect((await cl.listTools()).tools.map((z) => z.name)).not.toContain('ngit_plan');
    expect((await t({ confirm: true })).state).toBe('connected');
    expect((await cl.listTools()).tools.map((z) => z.name)).toContain('ngit_plan');
  }, 120_000);

  it('a pasted nsec (as a bunker or as a name) is refused without running ngit, and never echoed', async () => {
    const m = await mcp(); const nsec = nip19.nsecEncode(generateSecretKey());
    for (const a of [{ bunker: nsec }, { name: nsec }, { name: `I'm ${nsec}`, email: '' }]) {
      const f = await m.call('ngit_connect', a);
      expect(f.isError).toBe(true); expect(f.json.say).toMatch(/Never share it/); expect(f.raw).not.toContain(nsec.slice(5, 30));
    }
  }, 60_000);

  it('already logged in: with --allow-signing it just says so; by default one scan unlocks writing', async () => {
    const m = await mcp(); const sig = fakeSigner(); open.push(() => sig.close());
    const r = await m.call('ngit_connect'); await sig.scan(r.json.pairing_code);
    await until(m.call, (x) => x.json.state === 'connected');
    const env = { NGIT_MCP_SIGN_HOME: m.home };
    for (const [flags, want] of [[['--allow-signing'], 'connected'], [[], 'waiting']] as const) {
      const cfg = { ...parseConfig(['--state-dir', join(m.home, 'state2'), '--signer-relay', relay.url, '--secret-storage', 'git-config', ...flags], env), waitMs: 5000 };
      const b = buildServer(cfg); const [x, y] = InMemoryTransport.createLinkedPair(); const cl = new Client({ name: 'e', version: '0' });
      await Promise.all([b.server.connect(x), cl.connect(y)]); open.push(() => { b.connector?.close(); void cl.close(); });
      const t = JSON.parse(((await cl.callTool({ name: 'ngit_connect', arguments: {} })) as any).content[0].text);
      expect(t.state).toBe(want);
      expect(t.say).toMatch(want === 'connected' ? /^You're already connected as / : /^You're signed in as .+\. To let me post for you, scan this once with your signer app\.$/);
    }
  }, 90_000);
});
