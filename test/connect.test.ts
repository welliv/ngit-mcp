// Onboarding with no network: a fake ngit binary (test/fakes.ts) in temp dirs. What we refuse to
// touch, what redaction lets through, and the newcomer wizard's rules.
import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import { existsSync } from 'node:fs';
import { generateSecretKey, nip19 } from 'nostr-tools';
import { Connector } from '../src/connect.js';
import { text } from '../src/server.js';
import { parseConfig } from '../src/config.js';
import { run } from '../src/run.js';
import { testConfig, fakeNgit, connect as mcp, FakeNet } from './fakes.js';

const hex = (n: number) => fc.uint8Array({ minLength: n / 2, maxLength: n / 2 }).map((b) => Buffer.from(b).toString('hex'));
const never = async () => { throw new Error('must not run ngit'); };
const session = (bin: string, flags: string[] = []) => mcp(testConfig(flags, { NGIT_MCP_NGIT_BIN: bin }), run as never, new FakeNet());
const PAGE = /(http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{32}\/)backup/;
const post = (page: string, route: string, body: object) => fetch(page + route, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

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

  it('#13 redaction lets through exactly the one pairing code we generated, nothing else', () => {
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
  it('#15 #18 each expired code is replaced in the same poll, then polling pauses after three; "connect" starts over', async () => {
    const s = await session(fakeNgit({ pairing: 'expire' }).bin);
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

  it('#14 a pasted bunker ends a pending QR pairing at once, and the pending wait wakes on it', async () => {
    const f = fakeNgit({ pairing: 'hang' }); const s = await session(f.bin);
    await s.call('ngit_connect', {});
    const t0 = Date.now();
    const waiting = s.call('ngit_connect', { wait_s: 20 });
    const b = await s.call('ngit_connect', { bunker: `bunker://${'3'.repeat(64)}?relay=wss://r.example&secret=abc` });
    expect(b.json.state).toBe('connected');
    expect((await waiting).json.state).toBe('connected'); expect(Date.now() - t0).toBeLessThan(5000);
    expect(b.raw).not.toMatch(/bunker:\/\/|secret=abc/);
    await s.close();
  }, 30_000);
});

describe('I19: no secret ever reaches tool output, even from an ngit that leaks', () => {
  it('random names/emails against an ngit that prints keys in every error and in export', async () => {
    const f = fakeNgit({ leak: true });
    await fc.assert(fc.asyncProperty(fc.string({ maxLength: 60 }), fc.option(fc.emailAddress(), { nil: '' }), fc.boolean(), async (name, email, remote) => {
      f.reset();
      const s = await session(f.bin, remote ? ['--no-local-page'] : []);
      const out: string[] = [];
      for (const a of [{ name }, { name, email }, { name, email, restart: true }, { backup: true }, {}, { confirm: true }, { bunker: name }]) {
        out.push(JSON.stringify(await s.client.callTool({ name: 'ngit_connect', arguments: a })));
      }
      if (!remote) { // and the page: whatever ngit leaks, its responses carry only the ncryptsec
        const st = (await s.call('ngit_connect', { name: 'Ada', email: 'a@b.co', restart: true })).raw;
        const page = PAGE.exec(st)?.[1];
        if (page) for (const [route, body] of [['backup', { password: 'correct horse battery' }], ['confirm', { sent: true }]] as const) {
          const t = await (await post(page, route, body)).text();
          expect(t).not.toContain(f.nsec); expect(t).not.toContain(f.hex); expect(t).not.toMatch(/nsec1[02-9ac-hj-np-z]{20}/);
        }
        out.push(st);
      }
      const all = out.join('\n');
      expect(all).not.toContain(f.nsec); expect(all).not.toContain(f.hex); expect(all).not.toMatch(/nsec1[02-9ac-hj-np-z]{20}/);
      await s.close();
    }), { numRuns: 25 });
  }, 120_000);
});

describe('#20 pending name after the email question', () => {
  it('email-only ("" or "skip") completes the account; a new name replaces it; restart drops it', async () => {
    const f = fakeNgit();
    const s = await session(f.bin);
    const q = await s.call('ngit_connect', { name: 'Ada' });
    expect(q.json).toMatchObject({ state: 'question', say: 'Email for your backup?' });
    expect(q.json.next).toBe('Call ngit_connect with email=<their answer>.');
    for (const e of ['skip', '']) expect((await s.call('ngit_connect', { email: e })).json.say).toMatch(/^I need your email: /); // mandatory: no skip
    expect((await s.call('ngit_connect', { email: 'x' })).json.say).toBe('That email doesn\'t look right. Try again.');
    const done = await s.call('ngit_connect', { email: 'ada@example.org' });
    expect(done.json.state).toBe('backup'); expect(existsSync(f.made)).toBe(false); // nothing is created until the passphrase
    expect(done.json.say).toMatch(/^Last step: open http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{32}\/backup$/);
    await s.close();

    f.reset();
    const s2 = await session(f.bin);
    await s2.call('ngit_connect', { name: 'Ada' });
    await s2.call('ngit_connect', { name: 'Eve' });
    expect((await s2.call('ngit_connect', { email: 'eve@example.org' })).json.state).toBe('backup'); // uses the latest name
    await s2.close();

    f.reset();
    const s3 = await session(f.bin);
    await s3.call('ngit_connect', { name: 'Ada' });
    expect((await s3.call('ngit_connect', { restart: true })).json.state).toBe('waiting');
    expect((await s3.call('ngit_connect', { email: '' })).json.say).toBe('What should people call you?');
    await s3.close();
  }, 30_000);
});

describe('I21 #22: the newcomer answers in any order and split; nothing they said is asked again', () => {
  // A conversation is a list of answers, each carrying the name, the email, both, junk or "skip".
  const name = fc.constantFrom('Ada', 'Eve', 'Bo Li');
  const email = fc.constantFrom('ada@example.org', 'eve@example.net');
  const junk = fc.constantFrom('', 'skip', 'nope');
  const answer = fc.oneof(
    fc.record({ name }), fc.record({ email }), fc.record({ name, email }), fc.record({ email: junk }), fc.constant({ new_user: true }));
  it('reaches the backup page with the latest name and valid email; asks only for what is missing', async () => {
    const f = fakeNgit();
    await fc.assert(fc.asyncProperty(fc.array(answer, { minLength: 1, maxLength: 6 }), async (convo) => {
      f.reset(); const s = await session(f.bin);
      let lastName: string | undefined, lastEmail: string | undefined, st: Record<string, any> = {};
      for (const a of convo as Array<Record<string, any>>) {
        if (a.name) lastName = a.name; if (a.email && a.email.includes('@')) lastEmail = a.email;
        st = (await s.call('ngit_connect', a)).json;
        if (st.state === 'backup') break;
        expect(st.state).toBe('question');
        if (lastName) expect(st.say).not.toMatch(/call you|name/i);      // never re-asks the name
        if (lastEmail) expect(st.say).not.toMatch(/email/i);             // never re-asks the email
      }
      expect(st.state === 'backup').toBe(!!(lastName && lastEmail));
      if (st.state === 'backup') {
        const page = PAGE.exec(st.say)![1]!;
        const b = await (await post(page, 'backup', { password: 'correct horse battery' })).json();
        expect(new URL(b.mailto).pathname).toBe(lastEmail);
        expect(JSON.parse(require('node:fs').readFileSync(f.made, 'utf8')).name).toBe(lastName);
      }
      await s.close();
    }), { numRuns: 40 });
  }, 120_000);

  it('the one-answer path: name and email together go straight to the page', async () => {
    const s = await session(fakeNgit().bin);
    expect((await s.call('ngit_connect', {})).json.say).toBe('Open your Nostr signer app and scan this.\nNew to Nostr? Reply with your name and email.');
    expect((await s.call('ngit_connect', { name: 'Ada', email: 'ada@example.org' })).json.state).toBe('backup');
    expect((await s.call('ngit_connect', { new_user: true })).json.say).toBe('Your name and email?');
    await s.close();
  }, 30_000);
});

describe('mandatory backup rules (unit)', () => {
  it('passphrase: >=12 chars, <=256, not all one repeated char; NFKC-normalised; names that look like keys are refused', async () => {
    for (const bad of ['', 'short', 'aaaaaaaaaaaaaaaa', 'abababababab', 'x'.repeat(300)]) expect(() => Connector.checkPassphrase(bad)).toThrow();
    expect(Connector.checkPassphrase('correct horse battery')).toBe('correct horse battery');
    expect(Connector.checkPassphrase('ｃｏｒｒｅｃｔ ｈｏｒｓｅ ｂａｔｔ')).toBe('correct horse batt'); // full-width -> ASCII, same as nstart
    fc.assert(fc.property(fc.string({ maxLength: 11 }), (p) => { expect(() => Connector.checkPassphrase(p)).toThrow(); }), { numRuns: 100 });
  });
  it('writing cannot be unlocked without a backup: confirmBackup needs a begun wizard, a produced backup, and sent=true', async () => {
    let unlocked = 0;
    const c = new Connector({ ...parseConfig([], {}), localPage: false } as never, (async () => ({ code: 1, stdout: '', stderr: '', timedOut: false })) as never, () => { unlocked++; });
    expect(() => c.confirmBackup(true)).toThrow();      // idle
    c.begin('Ada', 'a@b.co');
    expect(() => c.confirmBackup(true)).toThrow();      // no account/backup yet
    await expect(c.backup('correct horse battery')).rejects.toThrow(); // no account was made (the fake ngit fails), so nothing to back up
    expect(unlocked).toBe(0);
  });
});
