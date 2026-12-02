// Onboarding invariants that need no network: the link we hand nstart, what we refuse to
// touch, and what redaction lets through.
import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import { generateSecretKey, nip19 } from 'nostr-tools';
import { Connector } from '../src/connect.js';
import { text } from '../src/server.js';
import { testConfig } from './fakes.js';

const hex = (n: number) => fc.uint8Array({ minLength: n / 2, maxLength: n / 2 }).map((b) => Buffer.from(b).toString('hex'));
const never = async () => { throw new Error('must not run ngit'); };

describe('onboarding', () => {
  it('nstart link: always the safe params, any configured base, callback round-trips exactly', () => {
    fc.assert(fc.property(fc.webUrl(), fc.option(fc.webUrl(), { nil: undefined }), (base, cb) => {
      const c = new Connector(testConfig(['--nstart-url', base]), never as never, () => {});
      const u = new URL(c.nstartLink(cb));
      const q = Object.fromEntries(u.searchParams);
      expect(q).toMatchObject({ an: 'ngit', afb: 'yes', aan: 'yes', aac: 'yes', asf: 'yes' }); // bunker forced, nsec/ncryptsec never returned
      if (cb) expect([q.at, q.ac]).toEqual(['web', cb]); else expect(q.at ?? q.ac).toBeUndefined(); // nstart needs an+at+ac together
    }), { numRuns: 200 });
  });

  it('refuses anything that looks like a private key, without ever running ngit', async () => {
    const c = new Connector(testConfig(), never as never, () => {});
    const sk = generateSecretKey();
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
    expect(first.json.say).toMatch(/^Scan this with your Nostr signer app\.\nNew to Nostr\?/);
    const codes = new Set([first.json.pairing_code]);
    for (let i = 0; i < 2; i++) {
      const r = await s.call('ngit_connect', { wait_s: 2 });
      expect(r.json.say).toBe("Here's a fresh code (the last one expired). Open your signer app first, then scan it.");
      codes.add(r.json.pairing_code);
    }
    expect(codes.size).toBe(3);
    const p = await s.call('ngit_connect', { wait_s: 2 });
    expect(p.json).toMatchObject({ state: 'paused', say: 'No rush. Say "connect" when you\'re ready. The account link keeps working.' });
    const again = await s.call('ngit_connect', {}); // the user came back
    expect(again.json.say).toMatch(/^Scan this with your Nostr signer app\.\nNew to Nostr\?/); // the newcomer link is back
    await s.close();
  }, 30_000);
});
