// Every bug we ever fixed has a test that fails on the old code. This file is the registry
// (checked against LOOPS.md and INVARIANTS.md, so a new "#N" without a test fails CI), plus the
// regression and property tests that had no home yet. Offline: fake ngit, temp dirs.
import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import { readFileSync, rmSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateSecretKey, getPublicKey, nip19 } from 'nostr-tools';
import * as nip49 from 'nostr-tools/nip49';
import { mailto, qrPng, qrText } from '../src/connect.js';
import { run } from '../src/run.js';
import { testConfig, fakeNgit, connect as mcp, FakeNet } from './fakes.js';
import { measure } from '../bench/newcomer.js';

// id → [test file, a fragment of the test's title]
export const REGRESSIONS: Record<string, [string, string]> = {
  '#1': ['safety.prop.test.ts', 'exactly one opening and one closing fence'],          // "<\n/UNTRUSTED" escaped the fence
  '#2': ['safety.prop.test.ts', 'reject anything starting with "-"'],                  // label "-" was accepted
  '#3': ['signing.model.test.ts', 'I4 no auto-retry'],                                // two concurrent commits double-published
  '#4': ['signing.model.test.ts', 'relay network fully down during reconcile'],       // relays down on retry → republish
  '#5': ['server.prop.test.ts', 'any string field of any PR/issue/comment JSON'],     // unknown fields were not fenced
  '#6': ['regressions.test.ts', '#6 a state dir that does not exist yet'],            // spawn cwd ENOENT
  '#7': ['parse.prop.test.ts', 'reads return the last good value'],                   // relay outage poisoned the cache
  '#8': ['signing.model.test.ts', 'two identical requests are two plans'],            // identical plans, identical tokens
  '#9': ['safety.prop.test.ts', 'random URLs'],                                       // local GRASP unreachable (http loopback opt-in)
  '#10': ['signing.model.test.ts', 'origin pointing elsewhere'],                      // merge pushed to origin blindly
  '#11': ['server.prop.test.ts', 'any number of concurrent diffs'],                   // concurrent fetches: "could not lock config"
  '#12': ['process.test.ts', 'the process stays up'],                                 // unhandled rejection killed the server
  '#13': ['connect.test.ts', '#13 redaction lets through exactly the one pairing code'], // nostrconnect secret leaked from JSON
  '#14': ['connect.test.ts', '#14 a pasted bunker ends a pending QR pairing'],        // expiring QR overwrote a fresh login
  '#15': ['connect.test.ts', '#15 #18 each expired code is replaced'],                // fresh code shown as "Still waiting", no image
  '#16': ['regressions.test.ts', '#16 QR rendering never throws'],                    // text QR crashed with an odd margin
  '#17': ['regressions.test.ts', '#17 run.sh honours E2E_FILTER'],                    // run.sh ran every file whatever the filter
  '#18': ['connect.test.ts', '#15 #18 each expired code is replaced'],                // auto-renewing QR posted forever
  '#19': ['regressions.test.ts', '#19 no nstart link in any mode'],                   // nstart link without at/ac ignored app params
  '#20': ['connect.test.ts', 'email-only ("" or "skip") completes the account'],      // email-only follow-up lost the pending name
  '#21': ['regressions.test.ts', '#21 the email survives a restart'],                 // resumed backup page had no mail recipient
  '#22': ['connect.test.ts', 'reaches the backup page with the latest name'],         // name after email re-asked the email
};

describe('I26: every fixed bug has a regression test', () => {
  it('each registry entry names a real test, and every #N in LOOPS.md / INVARIANTS.md is registered', () => {
    for (const [id, [file, title]] of Object.entries(REGRESSIONS)) {
      const src = readFileSync(join(__dirname, file), 'utf8');
      expect(src.includes(title) && /\bit\(/.test(src), `${id}: no test "${title}" in ${file}`).toBe(true);
    }
    const docs = readFileSync(join(__dirname, '../LOOPS.md'), 'utf8') + readFileSync(join(__dirname, '../INVARIANTS.md'), 'utf8');
    for (const id of new Set(docs.match(/(?<![\w&])#\d+\b/g))) expect(REGRESSIONS[id], `${id} is in the docs but has no regression test`).toBeDefined();
  });
});

const session = (bin: string, flags: string[] = [], env: Record<string, string> = {}) => mcp(testConfig(flags, { NGIT_MCP_NGIT_BIN: bin, ...env }), run as never, new FakeNet());
const PAGE = /(http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{32}\/)backup/;
const post = (page: string, route: string, body: unknown) => fetch(page + route, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const PASS = 'correct horse battery staple';

describe('regressions without a home', () => {
  it('#6 a state dir that does not exist yet: connecting and the wizard still work', { timeout: 30_000 }, async () => {
    const f = fakeNgit(); const dir = join(mkdtempSync(join(tmpdir(), 'ngit-mcp-nodir-')), 'not', 'yet');
    const s = await mcp({ ...testConfig([], { NGIT_MCP_NGIT_BIN: f.bin }), stateDir: dir }, run as never, new FakeNet());
    expect((await s.call('ngit_connect', {})).json.state).toBe('waiting');
    expect((await s.call('ngit_connect', { name: 'Ada', email: 'a@b.co' })).json.state).toBe('backup');
    await s.close();
  });

  it('#16 QR rendering never throws, for any pairing code', async () => {
    await fc.assert(fc.asyncProperty(fc.string({ minLength: 1, maxLength: 400 }), async (u) => {
      expect((await qrText(u)).length).toBeGreaterThan(0); expect((await qrPng(u)).length).toBeGreaterThan(0);
    }), { numRuns: 50 });
  });

  it('#17 run.sh honours E2E_FILTER', () => {
    expect(readFileSync(join(__dirname, 'e2e/run.sh'), 'utf8')).toMatch(/vitest run \$\{E2E_FILTER:-test\/e2e\}/);
  });

  it('#19 no nstart link in any mode (local or hosted), in any first message', { timeout: 30_000 }, async () => {
    for (const flags of [[], ['--no-local-page']]) {
      const s = await session(fakeNgit().bin, flags);
      for (const a of [{}, { new_user: true }, { name: 'Ada' }, { name: 'Ada', email: 'a@b.co' }]) expect((await s.call('ngit_connect', a)).raw).not.toMatch(/nstart/i);
      await s.close();
    }
  });

  it('#21 the email survives a restart: the resumed page still mails the backup to the user', async () => {
    const f = fakeNgit(); const cfg = testConfig([], { NGIT_MCP_NGIT_BIN: f.bin });
    const s = await mcp(cfg, run as never, new FakeNet());
    const page = PAGE.exec((await s.call('ngit_connect', { name: 'Ada', email: 'ada@example.org' })).json.say)![1]!;
    expect((await post(page, 'backup', { password: PASS })).status).toBe(200); // account exists, email not confirmed
    await s.close();
    const s2 = await mcp(cfg, run as never, new FakeNet()); // same state dir: a restart
    const r = await s2.call('ngit_connect', {});
    expect(r.json.say).toMatch(/^Still waiting for your backup: open /);
    const b = await (await post(PAGE.exec(r.json.say)![1]!, 'backup', { password: PASS })).json();
    expect(new URL(b.mailto).pathname).toBe('ada@example.org');
    await s2.close();
  }, 60_000);
});

describe('the backup page', () => {
  it('I22: it can run only its own scripts and talk only to its own origin; the passphrase is never in a URL', { timeout: 30_000 }, async () => {
    const s = await session(fakeNgit().bin);
    const page = PAGE.exec((await s.call('ngit_connect', { name: 'Ada', email: 'a@b.co' })).json.say)![1]!;
    for (const path of ['backup', '']) {
      const res = await fetch(page + path); const html = await res.text(); const csp = res.headers.get('content-security-policy')!;
      expect(csp).toMatch(/default-src 'none'/); expect(csp).toMatch(/connect-src 'self'/); expect(csp).toMatch(/form-action 'none'/);
      const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]!);
      expect(scripts.length).toBe(1);
      for (const js of scripts) expect(csp).toContain(`'sha256-${createHash('sha256').update(js).digest('base64')}'`); // else the page is dead
      expect(html).not.toMatch(/<input[^>]*\bname=/); expect(html).not.toMatch(/method=get/i); // nothing a form could put in a URL
    }
    await s.close();
  });

  it('no route ever returns a plain key: any path, any method, before and after the account exists', async () => {
    const f = fakeNgit(); const s = await session(f.bin);
    const page = PAGE.exec((await s.call('ngit_connect', { name: 'Ada', email: 'a@b.co' })).json.say)![1]!;
    const seg = fc.constantFrom('nsec', 'export', 'key', 'download', 'backup', 'confirm', 'status', '', '..', 'backup/', '%2e%2e');
    const probe = fc.asyncProperty(fc.array(seg, { maxLength: 3 }), fc.constantFrom('GET', 'POST', 'PUT'), async (path, method) => {
      const res = await fetch(page + path.join('/'), { method, ...(method === 'GET' ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: PASS, sent: false }) }) });
      const t = await res.text();
      expect(t).not.toContain(f.nsec); expect(t).not.toContain(f.hex); expect(t).not.toContain(PASS); expect(t).not.toMatch(/nsec1[02-9ac-hj-np-z]{20}/);
    });
    await fc.assert(probe, { numRuns: 40 });                       // before the account exists
    expect((await post(page, 'backup', { password: PASS })).status).toBe(200);
    await fc.assert(probe, { numRuns: 40 });                       // after (a POST to backup re-encrypts: slow, so fewer runs hit it)
    await s.close();
  }, 180_000);

  it('I23: every mailto carries exactly the npub and the ncryptsec, to the address given, and nothing else secret', () => {
    fc.assert(fc.property(fc.emailAddress(), fc.string({ minLength: 12, maxLength: 40 }), (to, pw) => {
      const sk = generateSecretKey(), npub = nip19.npubEncode(getPublicKey(sk));
      const nc = nip49.encrypt(sk, pw, 1, 0x02); // log_n 1: the format, fast; the real cost is tested in the e2e
      const u = new URL(mailto(to, npub, nc));
      expect(u.protocol).toBe('mailto:'); expect(decodeURIComponent(u.pathname)).toBe(to);
      const body = u.searchParams.get('body')!;
      expect(body).toContain(npub); expect(body).toContain(nc);
      expect(body).not.toContain(nip19.nsecEncode(sk)); expect(body).not.toContain(Buffer.from(sk).toString('hex'));
      if (pw.trim().length >= 4) expect(body).not.toContain(pw);
    }), { numRuns: 300 });
  });
});

describe('I24: no secret on any surface, whatever the user, the agent and ngit do', () => {
  // Random sessions: any mix of chat calls (including pasted bunkers and keys) and page POSTs,
  // against an ngit that prints the key, its hex, a bunker secret and a nostrconnect secret in
  // every error. Checked on every byte of every tool result and every page response.
  const call = fc.oneof(
    fc.record({ name: fc.constantFrom('Ada', 'Eve') }), fc.record({ email: fc.constantFrom('a@b.co', 'skip') }),
    fc.record({ name: fc.constant('Ada'), email: fc.constant('a@b.co') }), fc.constant({ new_user: true }), fc.constant({}),
    fc.constant({ wait_s: 1 }), fc.constant({ restart: true }), fc.constant({ confirm: true }), fc.constant({ backup: true }),
    fc.constant({ bunker: `bunker://${'4'.repeat(64)}?relay=wss://r.example&secret=s3cr3tvalue` }), fc.constant({ use_git_config: true }));
  const pageStep = fc.oneof(fc.record({ password: fc.constantFrom(PASS, 'another good phrase', 'short') }), fc.record({ sent: fc.boolean() }));
  it('random sessions × leaky ngit: tool output never carries nsec, hex key, ncryptsec, passphrase or a foreign bunker/nostrconnect secret', async () => {
    const f = fakeNgit({ leak: true, pairing: 'expire' });
    await fc.assert(fc.asyncProperty(fc.array(fc.oneof(call, pageStep), { minLength: 1, maxLength: 8 }), fc.boolean(), async (steps, hosted) => {
      f.reset(); const s = await session(f.bin, hosted ? ['--no-local-page'] : []);
      const tool: string[] = [], pageOut: string[] = [], codes: string[] = [], ncs: string[] = [];
      let page: string | undefined;
      for (const st of steps as Array<Record<string, unknown>>) {
        if ('password' in st || 'sent' in st) {
          if (!page) continue;
          const t = await (await post(page, 'password' in st ? 'backup' : 'confirm', st)).text(); pageOut.push(t);
          try { const j = JSON.parse(t); if (j.ncryptsec) ncs.push(j.ncryptsec); } catch { /* error text */ }
          continue;
        }
        const r = await s.client.callTool({ name: 'ngit_connect', arguments: st }) as { content: Array<{ text?: string }> };
        const t = r.content.map((c) => c.text ?? '').join('\n'); tool.push(t);
        try { const j = JSON.parse(r.content[0]!.text!); if (j.pairing_code) codes.push(j.pairing_code); } catch { /* */ }
        page = PAGE.exec(t)?.[1] ?? page;
      }
      const all = tool.join('\n'), every = all + pageOut.join('\n');
      for (const x of [f.nsec, f.hex, f.bunkerSecret, 's3cr3tvalue', PASS, 'another good phrase']) expect(every).not.toContain(x);
      for (const nc of ncs) expect(all).not.toContain(nc);                 // the ncryptsec goes to the page only
      expect(all.replace(/nostrconnect:\/\/[^"\s]+/g, (u) => (codes.includes(u) ? '' : u))).not.toMatch(/secret=(?!\[REDACTED\])/); // only our own pairing code
      await s.close();
    }), { numRuns: 30 });
  }, 180_000);
});

describe('I25: the newcomer budget (measured by bench/newcomer.ts)', () => {
  it('1 chat answer, 2 typed fields, 2 clicks, at most 135 words to read, and the account is connected', async () => {
    const m = await measure();
    expect(m).toMatchObject({ chat_answers: 1, page: { typed: 2, clicks: 2 }, final: 'connected' });
    expect(m.words.total).toBeLessThanOrEqual(135);
  }, 60_000);
});
