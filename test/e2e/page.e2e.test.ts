// The backup page in a real browser (headless Chrome over the DevTools protocol), under its real
// Content-Security-Policy: two passphrase fields, one click (account created, key encrypted,
// mail app opened), one click to confirm. Fake ngit, temp dirs, loopback only.
import { describe, it, expect } from 'vitest';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import * as nip49 from 'nostr-tools/nip49';
import { run } from '../../src/run.js';
import { testConfig, fakeNgit, connect as mcp, FakeNet } from '../fakes.js';

const CHROME = ['/usr/bin/google-chrome', '/usr/bin/chromium'].find((p) => existsSync(p));
const d = process.env.NGIT_MCP_E2E === '1' && CHROME ? describe : describe.skip;

async function chrome() {
  const prof = mkdtempSync(join(tmpdir(), 'ngit-chrome-'));
  const p = spawn(CHROME!, ['--headless=new', '--no-sandbox', '--disable-gpu', '--no-first-run', `--user-data-dir=${prof}`, '--remote-debugging-port=0', 'about:blank'], { stdio: 'ignore' });
  let port = '';
  for (let i = 0; i < 100 && !port; i++) { await new Promise((r) => setTimeout(r, 100)); try { port = readFileSync(join(prof, 'DevToolsActivePort'), 'utf8').split('\n')[0]!; } catch { /* starting */ } }
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json() as Array<{ type: string; webSocketDebuggerUrl: string }>;
  const ws = new WebSocket(targets.find((t) => t.type === 'page')!.webSocketDebuggerUrl);
  await new Promise((r) => ws.on('open', r));
  let id = 0; const pending = new Map<number, (v: any) => void>(); const events: any[] = [];
  ws.on('message', (m) => { const j = JSON.parse(String(m)); if (j.id && pending.has(j.id)) { pending.get(j.id)!(j); pending.delete(j.id); } else events.push(j); });
  const send = (method: string, params: object = {}) => new Promise<any>((r) => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
  const js = async (expr: string) => (await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true })).result?.result?.value;
  await send('Runtime.enable'); await send('Page.enable'); await send('Log.enable');
  return { send, js, events, close: () => { ws.close(); p.kill('SIGKILL'); } };
}

d('backup page in real Chrome', () => {
  it('works under its CSP: type twice, "Email me my backup" opens mail with npub + ncryptsec, "I sent it" unlocks writing', async () => {
    const f = fakeNgit(); const s = await mcp(testConfig([], { NGIT_MCP_NGIT_BIN: f.bin }), run as never, new FakeNet());
    const say = (await s.call('ngit_connect', { name: 'Ada', email: 'ada@example.org' })).json.say as string;
    const url = /http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{32}\/backup/.exec(say)![0];
    const b = await chrome();
    try {
      await b.send('Page.navigate', { url }); await new Promise((r) => setTimeout(r, 800));
      expect(await b.js(`document.querySelector('h1').textContent`)).toBe('Pick a passphrase');
      // mismatch is caught in the page
      await b.js(`document.getElementById('p').value='correct horse battery staple';document.getElementById('q').value='something else entirely';document.getElementById('b').click()`);
      expect(await b.js(`document.getElementById('e').textContent`)).toBe('The two passphrases are different.');
      // the happy path: one click
      await b.js(`document.getElementById('q').value='correct horse battery staple';document.getElementById('b').click()`);
      for (let i = 0; i < 50 && !(await b.js(`!document.getElementById('d').hidden`)); i++) await new Promise((r) => setTimeout(r, 100));
      expect(await b.js(`document.querySelector('#d h1').textContent`)).toBe('Press Send in your mail app');
      const href = await b.js(`document.getElementById('m').href`) as string;
      const mail = new URL(href); expect(mail.protocol + mail.pathname).toBe('mailto:ada@example.org');
      const body = mail.searchParams.get('body')!;
      const nc = /ncryptsec1[02-9ac-hj-np-z]+/.exec(body)![0];
      expect(Buffer.from(nip49.decrypt(nc, 'correct horse battery staple')).equals(Buffer.from(f.sk))).toBe(true);
      expect(body).toContain(f.npub);
      expect(await b.js(`document.getElementById('p').value + document.getElementById('q').value`)).toBe(''); // fields cleared
      expect(await s.client.listTools().then((t) => t.tools.map((x) => x.name))).not.toContain('ngit_plan'); // not yet
      await b.js(`document.getElementById('c').click()`);
      for (let i = 0; i < 30 && !(await b.js(`!document.getElementById('z').hidden`)); i++) await new Promise((r) => setTimeout(r, 100));
      expect(await b.js(`document.querySelector('#z h1').textContent`)).toBe('\u2713 Done');
      expect((await s.call('ngit_connect', {})).json.state).toBe('connected');
      expect(await s.client.listTools().then((t) => t.tools.map((x) => x.name))).toContain('ngit_plan');
      const csp = b.events.filter((e) => JSON.stringify(e).includes('Content Security Policy') || JSON.stringify(e).includes('Content-Security-Policy'));
      expect(csp, JSON.stringify(csp).slice(0, 500)).toEqual([]); // the page never tripped its own policy
    } finally { b.close(); await s.close(); }
  }, 60_000);
});
