import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import { redact, containsSecret, wrap, neutralise, assertEventId, assertRev, assertLabel, assertText } from '../src/safety.js';
import { readEnv, signEnv } from '../src/run.js';
import { nip19, generateSecretKey } from 'nostr-tools';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const RUNS = Number(process.env.PROP_RUNS ?? 3000);
const bech = fc.stringMatching(/^[02-9ac-hj-np-z]{20,70}$/);
const hex = fc.stringMatching(/^[0-9a-f]{64}$/);
const secret = fc.oneof(
  fc.constant(null).map(() => nip19.nsecEncode(generateSecretKey())),
  bech.map((b) => `nbunksec1${b}`),
  bech.map((b) => `ncryptsec1${b}`),
  hex.map((h) => `bunker://${h}?relay=wss://r.example&secret=abc123`),
  hex.map((h) => `nostrconnect://${h}?relay=wss%3A%2F%2Fr&secret=s3cr3t`),
  hex.map((h) => `"secret": "${h}"`), hex.map((h) => `nsec=${h}`), hex.map((h) => `client_key:${h}`),
);
const noise = fc.string({ unit: fc.constantFrom('a', 'Z', ' ', '\n', '"', '/', ':', '=', '1', 'n', 's', 'e', 'c', '{', '}', '\\', 'x') , maxLength: 40 });

describe('I7: no secret survives redaction', () => {
  it('secret embedded anywhere is removed (incl. glued to letters)', () => {
    fc.assert(fc.property(noise, secret, noise, (a, s, b) => {
      const out = redact(a + s + b);
      expect(containsSecret(out)).toBe(false);
      const core = s.replace(/^.*?([0-9a-f]{64}|1[02-9ac-hj-np-z]{20,}).*$/s, '$1');
      expect(out.includes(core) && core.length >= 20 && !/^[0-9a-f]{64}$/.test(core) ? out : '').toBe('');
    }), { numRuns: RUNS });
  });
  it('redaction survives JSON.stringify of any structure holding secrets', () => {
    fc.assert(fc.property(fc.array(fc.tuple(noise, secret)), (xs) => {
      const text = JSON.stringify({ items: xs.map(([n, s]) => ({ note: n + s })) }, null, 2);
      expect(containsSecret(redact(text))).toBe(false);
    }), { numRuns: RUNS / 3 });
  });
  it('is idempotent', () => { fc.assert(fc.property(fc.string(), (s) => redact(redact(s)) === redact(s)), { numRuns: RUNS }); });
});

describe('I6: untrusted fence cannot be broken from inside', () => {
  const frag = fc.string({ unit: fc.constantFrom('<', '/', ' ', '\t', '\n', 'untrusted', 'UNTRUSTED', 'Untrusted', '>', '\u200b', 'a', '&lt;', '\u00a0', '\uff1c'), maxLength: 30 });
  it('wrapped text has exactly one opening and one closing fence', () => {
    fc.assert(fc.property(frag, (t) => {
      const w = wrap(t, 'a'.repeat(64), 'other');
      const all = w.match(/[<\uff1c\u2039\u3008\ufe64][\s\u200b-\u200d\u2060\ufeff]*\/?[\s\u200b-\u200d\u2060\ufeff]*untrusted/gi) ?? [];
      const opens = all.filter((m) => !m.includes('/')), closes = all.filter((m) => m.includes('/'));
      expect(opens.length).toBe(1); expect(closes.length).toBe(1);
      expect(w.endsWith('</untrusted>')).toBe(true);
    }), { numRuns: RUNS });
  });
  it('neutralise is idempotent', () => { fc.assert(fc.property(frag, (t) => neutralise(neutralise(t)) === neutralise(t)), { numRuns: RUNS }); });
});

describe('argument injection: user values can never become flags', () => {
  it('ids, revs, labels reject anything starting with "-"', () => {
    fc.assert(fc.property(fc.string({ maxLength: 80 }), (s) => {
      for (const f of [assertEventId, assertRev, assertLabel]) {
        let v: string | undefined; try { v = f('-' + s); } catch { v = undefined; }
        expect(v).toBeUndefined();
      }
    }), { numRuns: RUNS });
  });
  it('assertText rejects NUL', () => { expect(() => assertText('a\0b')).toThrow(); });
});

describe('I9/I10: environments', () => {
  const dir = mkdtempSync(join(tmpdir(), 'env-'));
  const envArb = fc.dictionary(fc.stringMatching(/^[A-Z_]{1,12}$/), fc.string({ maxLength: 20 }));
  it('read env: private HOME, no signer socket, nothing secret-looking passes through', () => {
    fc.assert(fc.property(envArb, fc.constantFrom('NOSTR_NSEC', 'NGIT_NBUNKSEC', 'BUNKER_URL', 'HOME', 'GIT_CONFIG_GLOBAL', 'NGIT_SECRET_STORAGE'), fc.string(), (base, k, v) => {
      const e = readEnv(dir, { ...base, [k]: v, HOME: '/home/user' });
      expect(e.HOME).toBe(join(dir, 'read-home'));
      expect(e.GIT_CONFIG_GLOBAL).toBe(join(dir, 'read-gitconfig'));
      for (const key of Object.keys(e)) expect(/NSEC|NBUNKSEC|BUNKER/i.test(key)).toBe(false);
    }), { numRuns: RUNS / 3 });
  });
  it('sign env strips key-injection variables', () => {
    fc.assert(fc.property(envArb, (base) => {
      const e = signEnv({ ...base, NGIT_NSEC: 'nsec1x', MY_BUNKER: 'bunker://x' });
      for (const key of Object.keys(e)) expect(/NSEC|NBUNKSEC|BUNKER/i.test(key)).toBe(false);
    }), { numRuns: RUNS / 3 });
  });
});

describe('I13: PR clone URLs (attacker-chosen) can only make us fetch https, or loopback http when opted in', async () => {
  const { fetchable } = await import('../src/reads.js');
  it('random URLs', () => {
    fc.assert(fc.property(fc.oneof(fc.webUrl(), fc.constantFrom('http://127.0.0.1:8080/x.git', 'http://localhost/x', 'http://[::1]:1/x', 'file:///etc', 'ssh://h/x', 'http://127.0.0.1.evil.com/x', 'http://localhost@evil.com/x', 'git://h/x', 'ext::sh -c x')), fc.boolean(), (u, local) => {
      const ok = fetchable(u, local);
      if (ok) expect(/^https:\/\//.test(u) || (local && /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?\//.test(u))).toBe(true);
      if (!local && !u.startsWith('https://')) expect(ok).toBe(false);
      if (/evil\.com/.test(u) && !u.startsWith('https://')) expect(ok).toBe(false);
    }), { numRuns: 2000 });
  });
});
