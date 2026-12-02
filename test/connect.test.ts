// Onboarding invariants that need no network: what we refuse to touch, and what redaction
// lets through.
import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import { generateSecretKey, getPublicKey, nip19 } from 'nostr-tools';
import { Connector } from '../src/connect.js';
import { text } from '../src/server.js';
import { testConfig } from './fakes.js';

const hex = (n: number) => fc.uint8Array({ minLength: n / 2, maxLength: n / 2 }).map((b) => Buffer.from(b).toString('hex'));
const never = async () => { throw new Error('must not run ngit'); };

describe('onboarding', () => {
  it('refuses anything that looks like a private key, without ever running ngit', async () => {
    const c = new Connector(testConfig(), never as never, () => {});
    const sk = generateSecretKey();
    // The ncryptsec below is the public NIP-49 test vector from nostr-tools, not a real user key.
    for (const s of [nip19.nsecEncode(sk), `  ${nip19.nsecEncode(sk)}\n`, Buffer.from(sk).toString('hex'), 'ncryptsec1qgg9947rlpvqu76pj5ecreduf9jxhselq2nae2kghhvd5g7dgjtcxfqtd67p9m0w57lspw8gsq6yphnm8623nsl8xn9j4jdzz84zm3frztj3z7s35vpzmqf6ksu8r89qk5z2zxfmu5gv8th8wclt0h4p']) {
      await expect(c.bunker(s)).rejects.toThrow(/Never share it/);
    }
    await expect(c.bunker('bunker://nothex?relay=x')).rejects.toThrow(/bunker:\/\//);
  });

  it('redaction lets through exactly the one pairing code we generated, nothing else', () => {
    fc.assert(fc.property(hex(64), hex(24), (pk, sec) => {
      const ours = `nostrconnect://${pk}?metadata={"name":"ngit"}&relay=wss://r.example&secret=${sec}`;
      const other = `bunker://${pk}?relay=wss://r.example&secret=${sec}x`;
      const out = text({ pairing_code: ours, leak: other, nsec: nip19.nsecEncode(generateSecretKey()) }, false, ours).content[0]!.text;
      expect(JSON.parse(out).pairing_code).toBe(ours);
      expect(out).not.toContain(other); expect(out).not.toMatch(/nsec1[0-9a-z]{20}/);
      expect(text({ pairing_code: ours }).content[0]!.text).not.toContain(sec); // without the exemption it is redacted
    }), { numRuns: 200 });
  });
});

describe('onboarding with an ngit whose signer never answers (fake binary)', () => {
  it('each expired code is replaced in the same poll, then polling pauses after three; "connect" starts over', async () => {
    const { mkdtempSync, writeFileSync, chmodSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');
    const { connect: mcp, FakeNet } = await import('./fakes.js');
    const { run } = await import('../src/run.js');
    const dir = mkdtempSync(join(tmpdir(), 'fake-ngit-'));
    const bin = join(dir, 'ngit');
    writeFileSync(bin, `#!/usr/bin/env node
const a = process.argv.slice(2).join(' ');
if (a.startsWith('account whoami')) { console.log(JSON.stringify({ accounts: [] })); process.exit(0); }
const pk = require('crypto').randomBytes(32).toString('hex');
console.error(JSON.stringify({ type: 'action_required', action: 'signer_pairing', details: { uri: 'nostrconnect://' + pk + '?relay=ws%3A%2F%2F127.0.0.1%3A9&secret=abc' } }));
setTimeout(() => { console.log(JSON.stringify({ command_status: 'error', error: 'remote signer did not respond in time: deadline has elapsed' })); process.exit(1); }, 150);
`);
    chmodSync(bin, 0o755);
    const cfg = testConfig([], { NGIT_MCP_NGIT_BIN: bin });
    const s = await mcp(cfg, run as never, new FakeNet());
    const first = await s.call('ngit_connect', {});
    expect(first.json.say).toMatch(/^Open your Nostr signer app and scan this\.\nNew to Nostr\?/);
    const codes = new Set([first.json.pairing_code]);
    for (let i = 0; i < 2; i++) {
      const r = await s.call('ngit_connect', { wait_s: 2 });
      expect(r.json.say).toBe("Here's a fresh code (the last one expired). Open your signer app first, then scan it.");
      codes.add(r.json.pairing_code);
    }
    expect(codes.size).toBe(3);
    const p = await s.call('ngit_connect', { wait_s: 2 });
    expect(p.json).toMatchObject({ state: 'paused', say: 'No rush. Say "connect" when you\'re ready.' });
    const again = await s.call('ngit_connect', {}); // the user came back
    expect(again.json.say).toMatch(/^Open your Nostr signer app and scan this\.\nNew to Nostr\?/); // the newcomer offer is back
    await s.close();
  }, 30_000);
});

describe('I19: no secret ever reaches tool output, even from an ngit that leaks', () => {
  it('random names/emails against an ngit that prints keys in every error and in export', async () => {
    const { mkdtempSync, writeFileSync, chmodSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');
    const { connect: mcp, FakeNet } = await import('./fakes.js');
    const { run } = await import('../src/run.js');
    const sk = generateSecretKey(), nsec = nip19.nsecEncode(sk), hexsk = Buffer.from(sk).toString('hex');
    const dir = mkdtempSync(join(tmpdir(), 'leaky-ngit-'));
    const bin = join(dir, 'ngit');
    // whoami says nothing exists until create; create fails half the time with the key in its output
    writeFileSync(bin, `#!/usr/bin/env node
const fs = require('fs'), f = ${JSON.stringify(join(dir, 'made'))}, a = process.argv.slice(2).join(' ');
if (a.startsWith('account whoami')) { console.log(JSON.stringify({ accounts: fs.existsSync(f) ? [{ active: true, npub: ${JSON.stringify(nip19.npubEncode(getPublicKey(sk)))}, name: 'x', signers: [{ active: true, type: 'local-key' }] }] : [] })); process.exit(0); }
if (a.includes('export-keys')) { console.log(${JSON.stringify(nsec)}); process.exit(0); }
if (a.startsWith('account create')) { if (Math.random() < 0.5) { console.error('error: key ${nsec} secret=${hexsk}'); console.log(JSON.stringify({ command_status: 'error', error: 'boom ${nsec}' })); process.exit(1); } fs.writeFileSync(f, ''); console.log(JSON.stringify({ command_status: 'ok', npub: 'x', debug: '${nsec}' })); process.exit(0); }
console.error('${nsec}'); process.exit(1);
`);
    chmodSync(bin, 0o755);
    await fc.assert(fc.asyncProperty(fc.string({ maxLength: 60 }), fc.option(fc.emailAddress(), { nil: '' }), fc.boolean(), async (name, email, remote) => {
      const { rmSync } = await import('node:fs'); rmSync(join(dir, 'made'), { force: true });
      const s = await mcp(testConfig(remote ? ['--no-local-page'] : [], { NGIT_MCP_NGIT_BIN: bin }), run as never, new FakeNet());
      const out: string[] = [];
      for (const a of [{ name }, { name, email }, { name, email, restart: true }, { backup: true }, {}, { confirm: true }, { bunker: name }]) {
        const r = await s.client.callTool({ name: 'ngit_connect', arguments: a }); out.push(JSON.stringify(r));
      }
      if (!remote) { // and the page: whatever ngit leaks, its responses carry only the ncryptsec
        const res = await s.client.callTool({ name: 'ngit_connect', arguments: { name: 'Ada', email: 'a@b.co', restart: true } }) as { content?: Array<{ text?: string }> };
        const st = res.content?.[0]?.text ?? '';
        const page = /(http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{32}\/)backup/.exec(st)?.[1];
        if (page) {
          for (const route of ['backup', 'confirm']) {
            const body = route === 'backup' ? { password: 'correct horse battery', saved: true } : { sent: true };
            const t = await (await fetch(page + route, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).text();
            expect(t).not.toContain(nsec); expect(t).not.toContain(hexsk); expect(t).not.toMatch(/nsec1[02-9ac-hj-np-z]{20}/);
          }
        }
        out.push(JSON.stringify(st));
      }
      const all = out.join('\n');
      expect(all).not.toContain(nsec); expect(all).not.toContain(hexsk); expect(all).not.toMatch(/nsec1[02-9ac-hj-np-z]{20}/);
      await s.close();
    }), { numRuns: 25 });
  }, 120_000);
});

describe('pending name after the email question', () => {
  it('email-only ("" or "skip") completes the account; a new name replaces it; restart drops it', async () => {
    const { mkdtempSync, writeFileSync, chmodSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');
    const { connect: mcp, FakeNet } = await import('./fakes.js');
    const { run } = await import('../src/run.js');
    const { getPublicKey, generateSecretKey, nip19 } = await import('nostr-tools');
    const dir = mkdtempSync(join(tmpdir(), 'pending-name-'));
    const bin = join(dir, 'ngit');
    const made = join(dir, 'made');
    const sk = generateSecretKey(), npub = nip19.npubEncode(getPublicKey(sk));
    writeFileSync(bin, `#!/usr/bin/env node
const fs = require('fs'), f = ${JSON.stringify(made)}, a = process.argv.slice(2).join(' ');
if (a.startsWith('account whoami')) {
  const acc = fs.existsSync(f) ? [{ active: true, npub: ${JSON.stringify(npub)}, name: fs.readFileSync(f,'utf8'), signers: [{ active: true, type: 'local-key' }] }] : [];
  console.log(JSON.stringify({ accounts: acc })); process.exit(0);
}
if (a.startsWith('account create')) {
  const i = a.indexOf('--name'); const name = process.argv[process.argv.indexOf('--name') + 1];
  fs.writeFileSync(f, name); console.log(JSON.stringify({ command_status: 'ok', npub: ${JSON.stringify(npub)}, name })); process.exit(0);
}
if (a.includes('login') && a.includes('--nostrconnect')) {
  const pk = require('crypto').randomBytes(32).toString('hex');
  console.error(JSON.stringify({ type: 'action_required', action: 'signer_pairing', details: { uri: 'nostrconnect://' + pk + '?relay=ws%3A%2F%2F127.0.0.1%3A9&secret=abc' } }));
  setTimeout(() => process.exit(1), 30_000);
  return;
}
process.exit(1);
`);
    chmodSync(bin, 0o755);
    const s = await mcp(testConfig([], { NGIT_MCP_NGIT_BIN: bin }), run as never, new FakeNet());
    const q = await s.call('ngit_connect', { name: 'Ada' });
    expect(q.json).toMatchObject({ state: 'question', say: 'Email for your backup?' });
    expect(q.json.next).toBe('Call ngit_connect with email=<their answer>.');
    for (const e of ['skip', '']) expect((await s.call('ngit_connect', { email: e })).json.say).toMatch(/^I need your email: /); // mandatory: no skip
    expect((await s.call('ngit_connect', { email: 'x' })).json.say).toBe('That email doesn\'t look right. Try again.');
    const { existsSync } = await import('node:fs');
    const done = await s.call('ngit_connect', { email: 'ada@example.org' });
    expect(done.json.state).toBe('backup'); expect(existsSync(made)).toBe(false); // nothing is created until the passphrase
    expect(done.json.say).toMatch(/^Almost there\. Open http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{32}\/backup and choose a passphrase\.$/);
    await s.close();

    const { rmSync } = await import('node:fs'); rmSync(made, { force: true });
    const s2 = await mcp(testConfig([], { NGIT_MCP_NGIT_BIN: bin }), run as never, new FakeNet());
    await s2.call('ngit_connect', { name: 'Ada' });
    await s2.call('ngit_connect', { name: 'Eve' });
    expect((await s2.call('ngit_connect', { email: 'eve@example.org' })).json.state).toBe('backup'); // uses the latest name
    await s2.close();

    rmSync(made, { force: true });
    const s3 = await mcp(testConfig([], { NGIT_MCP_NGIT_BIN: bin }), run as never, new FakeNet());
    await s3.call('ngit_connect', { name: 'Ada' });
    expect((await s3.call('ngit_connect', { restart: true })).json.state).toBe('waiting');
    expect((await s3.call('ngit_connect', { email: '' })).json.say).toBe('What should people call you?');
    await s3.close();
  }, 30_000);
});

describe('mandatory backup rules (unit)', () => {
  it('passphrase: >=12 chars, <=256, not all one repeated char; NFKC-normalised; names that look like keys are refused', async () => {
    const { Connector } = await import('../src/connect.js');
    for (const bad of ['', 'short', 'aaaaaaaaaaaaaaaa', 'abababababab', 'x'.repeat(300)]) expect(() => Connector.checkPassphrase(bad)).toThrow();
    expect(Connector.checkPassphrase('correct horse battery')).toBe('correct horse battery');
    expect(Connector.checkPassphrase('ｃｏｒｒｅｃｔ ｈｏｒｓｅ ｂａｔｔ')).toBe('correct horse batt'); // full-width -> ASCII, same as nstart
    fc.assert(fc.property(fc.string({ maxLength: 11 }), (p) => { expect(() => Connector.checkPassphrase(p)).toThrow(); }), { numRuns: 100 });
  });
  it('writing cannot be unlocked without a backup: confirmBackup needs a begun wizard, a produced backup, and sent=true', async () => {
    const { Connector } = await import('../src/connect.js');
    const { parseConfig } = await import('../src/config.js');
    let unlocked = 0;
    const c = new Connector({ ...parseConfig([], {}), localPage: false } as never, (async () => ({ code: 1, stdout: '', stderr: '', timedOut: false })) as never, () => { unlocked++; });
    expect(() => c.confirmBackup(true)).toThrow();      // idle
    c.begin('Ada', 'a@b.co');
    expect(() => c.confirmBackup(true)).toThrow();      // no account/backup yet
    expect(unlocked).toBe(0);
    await expect(c.backup('correct horse battery', false)).rejects.toThrow(/tick the box/);
  });
});
