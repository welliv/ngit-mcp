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
import { bech32 } from '@scure/base';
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
    expect(r.json.say).toBe('Open your Nostr signer app and scan this.\nNew to Nostr? Reply with your name and email.');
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
  const post = async (page: string, route: 'backup' | 'confirm', body: object, origin?: string) => fetch(`${page}${route}`, { method: 'POST', headers: { 'content-type': 'application/json', ...(origin ? { origin } : {}) }, body: JSON.stringify(body) });

  it('expert pastes a bunker link (promenade-style: separate bunker key, no encryption); signing works through it', async () => {
    const m = await mcp(); const user = generateSecretKey(); const sig = fakeSigner({ mode: 'promenade', userSk: user }); open.push(() => sig.close());
    const c = await m.call('ngit_connect', { bunker: await sig.bunker(relay.url) });
    expect(c.json).toMatchObject({ state: 'connected', npub: nip19.npubEncode(getPublicKey(user)) });
    expect(c.raw).not.toMatch(/bunker:\/\/|secret=/);
    await signedIssue(m, user);
    expect(sig.log).toContain('sign_event');
  }, 120_000);

  // ---- newcomer wizard: the email backup is mandatory ----
  const PASS = 'correct horse battery staple';
  const wizard = async (m: Awaited<ReturnType<typeof mcp>>, name = 'Ada Lovelace', email = 'ada@example.org') => {
    await m.call('ngit_connect', { name });
    const r = await m.call('ngit_connect', { email });
    expect(r.json.state, r.raw).toBe('backup');
    return /(http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{32}\/)backup/.exec(r.json.say)![1]!;
  };
  const accounts = (home: string) => new Promise<number>((ok) => execFile('ngit', ['account', 'whoami', '--json', '--offline'], { cwd: home, env: signEnvFor(home), encoding: 'utf8' }, (_e, out) => { try { ok(JSON.parse(out).accounts?.length ?? 0); } catch { ok(0); } }));
  const sessionOn = async (home: string, flags: string[] = []) => {
    const cfg = { ...parseConfig(['--state-dir', join(home, 'state'), '--signer-relay', relay.url, '--secret-storage', 'git-config', ...flags], { NGIT_MCP_SIGN_HOME: home }), waitMs: 1000, signDeadlineMs: 45_000 };
    const b = buildServer(cfg); const [x, y] = InMemoryTransport.createLinkedPair(); const cl = new Client({ name: 'e', version: '0' });
    await Promise.all([b.server.connect(x), cl.connect(y)]); open.push(() => { b.connector?.close(); void cl.close(); });
    const call = async (n: string, a: object = {}) => { const r = (await cl.callTool({ name: n, arguments: a })) as any; seen.push(JSON.stringify(r)); return JSON.parse(r.content[0].text); };
    return { call, tools: async () => (await cl.listTools()).tools.map((z) => z.name) };
  };
  const parts = (nc: string) => { const b = bech32.fromWords(bech32.decode(nc as `ncryptsec1${string}`, 5000).words); return { version: b[0], logn: b[1], ksb: b[2 + 16 + 24] }; };

  it('newcomer: name, required email, passphrase page, mail, confirm: connected only then; backup is NIP-49 log_n 16 ksb 2; no secret in any output', async () => {
    const m = await mcp(); const relayBefore = relay.received.length;
    const open1 = await m.call('ngit_connect');
    expect(open1.json.say).toBe('Open your Nostr signer app and scan this.\nNew to Nostr? Reply with your name and email.');
    const q2 = await m.call('ngit_connect', { name: 'Ada Lovelace' });
    expect(q2.json).toMatchObject({ state: 'question', say: 'Email for your backup?' });
    // the email cannot be skipped
    for (const e of ['', 'skip', 'no']) expect((await m.call('ngit_connect', { email: e })).json.say).toBe('I need your email: your encrypted backup goes there, and it\'s the only way back in if you lose this device. What is it?');
    expect((await m.call('ngit_connect', { email: 'nope' })).json.say).toBe('That email doesn\'t look right. Try again.');
    expect(await accounts(m.home)).toBe(0);
    const d = await m.call('ngit_connect', { email: 'ada@example.org' });
    expect(d.json.state).toBe('backup');
    expect(d.json.say).toMatch(/^Last step: open http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{32}\/backup$/);
    const page = /(http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{32}\/)backup/.exec(d.json.say)![1]!;
    // nothing exists yet: no key, no profile, writing locked
    expect(await accounts(m.home)).toBe(0); expect(relay.received.length).toBe(relayBefore); expect(await m.tools()).not.toContain('ngit_plan');
    const html = await (await fetch(`${page}backup`)).text();
    for (const s of ['Lose it and nobody can recover your account, not even us.', 'Email me my backup', 'I sent it, and my passphrase is saved', 'type=password']) expect(html).toContain(s);
    expect(html).not.toMatch(/nsec1/);
    // token, host and origin checks
    expect((await fetch(page.replace(/[0-9a-f]{32}/, '0'.repeat(32)) + 'backup')).status).toBe(404);
    const foreign = await new Promise<number>((ok) => { const u = new URL(`${page}backup`); request({ host: u.hostname, port: u.port, path: u.pathname, headers: { host: 'evil.example' } }, (r) => { r.resume(); ok(r.statusCode!); }).end(); });
    expect(foreign).toBe(421); // DNS rebinding
    expect((await post(page, 'backup', { password: PASS }, 'http://evil.example')).status).toBe(403);
    expect((await post(page, 'confirm', { sent: true }, 'http://evil.example')).status).toBe(403);
    for (const r of ['nsec', 'export', 'key', 'download']) expect((await fetch(`${page}${r}`)).status).toBe(404); // no plain-nsec route
    // passphrase rules (server side), each failure creates nothing
    const bad = async (b: object) => (await (await post(page, 'backup', b)).json()).error;
    expect(await bad({ password: 'short' })).toBe('Use at least 12 characters. A few random words work well.');
    expect(await bad({ password: 'aaaaaaaaaaaaaaaa' })).toBe('Mix it up a little: that one repeats too much.');
    expect(await bad({ password: 'x'.repeat(300) })).toBe('That passphrase is too long.');
    expect((await post(page, 'confirm', { sent: true })).status).toBe(400); // nothing to confirm yet
    expect(await accounts(m.home)).toBe(0);
    // poll like QR pairing while the user works on the page
    const polling = until(m.call, (x) => x.json.state === 'connected', 2);
    const b = await (await post(page, 'backup', { password: PASS })).json();
    expect(Object.keys(b).sort()).toEqual(['mailto', 'ncryptsec', 'npub']);
    const mail = new URL(b.mailto); // to the user, from their own mail app: npub + ncryptsec, nothing else secret
    expect(mail.protocol + mail.pathname).toBe('mailto:ada@example.org');
    const body = mail.searchParams.get('body')!; expect(body).toContain(b.npub); expect(body).toContain(b.ncryptsec); expect(body).not.toMatch(/nsec1/); expect(body).not.toContain(PASS);
    expect(await accounts(m.home)).toBe(1); expect(await m.tools()).not.toContain('ngit_plan'); // key exists, still locked
    const nsec = await exportKey(m.home); const sk = nip19.decode(nsec as `nsec1${string}`).data;
    expect(b.npub).toBe(nip19.npubEncode(getPublicKey(sk)));
    expect(Buffer.from(nip49.decrypt(b.ncryptsec, PASS)).equals(Buffer.from(sk))).toBe(true);
    expect(parts(b.ncryptsec)).toEqual({ version: 2, logn: 16, ksb: 2 });
    expect(() => nip49.decrypt(b.ncryptsec, 'wrong passphrase!!')).toThrow();
    expect((await post(page, 'confirm', { sent: false })).status).toBe(400);
    expect(await m.tools()).not.toContain('ngit_plan');
    expect(relay.received.some((e: any) => e?.kind === 0 && e.pubkey === getPublicKey(sk) && JSON.parse(e.content).name === 'Ada Lovelace')).toBe(true);
    expect((await post(page, 'confirm', { sent: true })).status).toBe(200);
    const done = await polling;
    expect(done.json.say).toMatch(/^✓ You're on Nostr as Ada Lovelace \(npub1.{5}….{4}\)\. Nothing is posted until you approve it\.$/);
    expect(await m.tools()).toContain('ngit_plan');
    await signedIssue(m, sk);
    // a later "back up again" uses the same page, and needs a fresh passphrase
    expect((await m.call('ngit_connect', { backup: true })).json.say).toBe(`Open ${page}backup to make a fresh backup of your key.`);
    const b2 = await (await post(page, 'backup', { password: 'another long passphrase' })).json();
    expect(Buffer.from(nip49.decrypt(b2.ncryptsec, 'another long passphrase')).equals(Buffer.from(sk))).toBe(true);
    // no secret ever reached the model
    const all = seen.join('\n');
    for (const secret of [nsec, Buffer.from(sk).toString('hex'), b.ncryptsec, b2.ncryptsec, PASS, 'another long passphrase']) expect(all).not.toContain(secret);
    expect(all).not.toMatch(/(nsec1|ncryptsec1)[02-9ac-hj-np-z]{20}/);
  }, 180_000);

  it('abandoning after the passphrase does not unlock writing, even in a later session; finishing does', async () => {
    const m = await mcp(); const page = await wizard(m, 'Dan');
    await post(page, 'backup', { password: PASS }); // account exists now, email never confirmed
    m.built.connector?.close();
    const s2 = await sessionOn(m.home);
    const r = await s2.call('ngit_connect');
    expect(r.state).toBe('backup'); expect(r.say).toMatch(/^Still waiting for your backup: open http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{32}\/backup$/);
    expect((await s2.call('ngit_connect', { confirm: true })).state).toBe('backup'); // chat cannot skip it
    expect(await s2.tools()).not.toContain('ngit_plan');
    const p2 = /(http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{32}\/)backup/.exec(r.say)![1]!;
    expect((await post(p2, 'confirm', { sent: true })).status).toBe(400); // must re-make the backup in this session first
    const resumed = await post(p2, 'backup', { password: PASS }); expect(resumed.status).toBe(200);
    expect(new URL((await resumed.json()).mailto).pathname).toBe('ada@example.org'); // the address survived the restart (#18)
    expect((await post(p2, 'confirm', { sent: true })).status).toBe(200);
    expect((await s2.call('ngit_connect')).state).toBe('connected');
    expect(await s2.tools()).toContain('ngit_plan');
    // a third session finds a finished account: the usual one-yes unlock, no backup page
    const s3 = await sessionOn(m.home);
    expect((await s3.call('ngit_connect')).state).toBe('confirm');
  }, 180_000);

  it('email-only follow-up uses the pending name; a new name replaces it; restart or a scan drops it', async () => {
    const m = await mcp();
    expect((await m.call('ngit_connect', { name: 'Ada' })).json.say).toBe('Email for your backup?');
    expect((await m.call('ngit_connect', { name: 'Eve' })).json.say).toBe('Email for your backup?'); // a new name replaces the old
    const page = /(http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{32}\/)backup/.exec((await m.call('ngit_connect', { email: 'eve@example.org' })).json.say)![1]!; // no name: the live-test call
    await post(page, 'backup', { password: PASS }); await post(page, 'confirm', { sent: true });
    expect((await m.call('ngit_connect')).json.say).toMatch(/as Eve \(/);
    const m3 = await mcp(); await m3.call('ngit_connect', { name: 'Zed' }); await m3.call('ngit_connect', { restart: true });
    expect((await m3.call('ngit_connect', { email: 'z@example.org' })).json.say).toBe('What should people call you?'); // pending name was dropped
    const m4 = await mcp(); const sig = fakeSigner(); open.push(() => sig.close());
    await m4.call('ngit_connect', { name: 'Ada' });
    const qr = await m4.call('ngit_connect', { restart: true });
    await sig.scan(qr.json.pairing_code); // they scanned instead of answering the email
    expect((await until(m4.call, (x) => x.json.state === 'connected')).json.state).toBe('connected');
    expect((await m4.call('ngit_connect', { email: 'late@example.org' })).json.state).toBe('connected'); // no wizard after pairing
  }, 180_000);

  it('hosted agent (--no-local-page): refuses to create an account (no place for the mandatory backup), points to the signer app', async () => {
    const m = await mcp(['--secret-storage', 'git-config', '--no-local-page']);
    const o = await m.call('ngit_connect');
    expect(o.json.say).toBe('Open your Nostr signer app and scan this.\nNew to Nostr? Create an account in a signer app such as Amber or nsec.app, then scan.');
    const d = await m.call('ngit_connect', { name: 'Cleo', email: 'cleo@example.org' });
    expect(d.json.state).toBe('unavailable');
    expect(d.json.say).toBe('I can\'t set up a new account from here: the backup step needs a page on your own computer. Create an account in a signer app such as Amber or nsec.app, then scan the code.');
    expect(await accounts(m.home)).toBe(0); expect(await m.tools()).not.toContain('ngit_plan');
  }, 120_000);

  it('a pasted nsec (as a bunker or as a name) is refused without running ngit, and never echoed', async () => {
    const m = await mcp(); const nsec = nip19.nsecEncode(generateSecretKey());
    for (const a of [{ bunker: nsec }, { name: nsec }, { name: `I'm ${nsec}`, email: 'a@b.co' }]) {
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
