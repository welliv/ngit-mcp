// The newcomer path through the REAL nstart app (built locally from github.com/dtonon/nstart,
// served on 127.0.0.1) in headless Chrome, inside `unshare -rn`. We can't create a real
// promenade bunker offline, so after checking nstart reads our link we hand its back page a
// bunker from the fake signer, exactly where promenade's would be, and follow it home.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { startRelay } from './relay.js';
import { fakeSigner } from './fake-signer.js';
import { parseConfig } from '../../src/config.js';
import { buildServer } from '../../src/server.js';

const NSTART = process.env.NSTART_DIR ?? '/workspace/ngit-mcp-research/nstart';
const CHROME = process.env.CHROME ?? '/usr/bin/google-chrome';
const ok = process.env.NGIT_MCP_E2E === '1' && existsSync(join(NSTART, 'build/index.js')) && existsSync(CHROME);
const d = ok ? describe : describe.skip;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

d('e2e newcomer path through the real nstart app (local build, headless Chrome)', () => {
  const procs: ChildProcess[] = []; const cleanup: Array<() => unknown> = [];
  let page!: { eval: (js: string) => Promise<any>; go: (url: string) => Promise<void> };
  let nstartUrl = '';
  beforeAll(async () => {
    const port = 20000 + Math.floor(Math.random() * 20000);
    procs.push(spawn('node', ['build'], { cwd: NSTART, env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), ORIGIN: `http://127.0.0.1:${port}` }, stdio: 'ignore' }));
    nstartUrl = `http://127.0.0.1:${port}`;
    const prof = mkdtempSync(join(tmpdir(), 'chrome-'));
    procs.push(spawn(CHROME, ['--headless=new', '--no-sandbox', '--disable-gpu', '--no-first-run', '--remote-debugging-port=0', `--user-data-dir=${prof}`, 'about:blank'], { stdio: 'ignore' }));
    let wsUrl = '';
    for (let i = 0; i < 100 && !wsUrl; i++) { await sleep(100); try { const [p] = readFileSync(join(prof, 'DevToolsActivePort'), 'utf8').split('\n'); const t = await (await fetch(`http://127.0.0.1:${p}/json/list`)).json(); wsUrl = t.find((x: any) => x.type === 'page')?.webSocketDebuggerUrl ?? ''; } catch { /* starting */ } }
    for (let i = 0; i < 100; i++) { try { await fetch(nstartUrl); break; } catch { await sleep(100); } }
    const ws = new WebSocket(wsUrl); await new Promise((r) => ws.on('open', r));
    let id = 0; const waiters = new Map<number, (v: any) => void>();
    ws.on('message', (m) => { const j = JSON.parse(String(m)); waiters.get(j.id)?.(j); });
    const cdp = (method: string, params: object = {}) => new Promise<any>((r) => { const i = ++id; waiters.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
    page = {
      eval: async (js) => (await cdp('Runtime.evaluate', { expression: js, awaitPromise: true, returnByValue: true })).result?.result?.value,
      go: async (url) => { await cdp('Page.navigate', { url }); await sleep(1500); },
    };
    cleanup.push(() => ws.close());
  }, 60_000);
  afterAll(() => { cleanup.forEach((f) => f()); procs.forEach((p) => p.kill()); });

  it('nstart accepts our link (app name, return URL, forced bunker, no nsec), and its back page lands the bunker in our connector', async () => {
    const relay = await startRelay(); cleanup.push(() => relay.close());
    for (const k of ['NGIT_RELAY_DEFAULT_SET', 'NGIT_RELAY_ANNOUNCEMENT_INDEXER_SET', 'NGIT_RELAY_BLASTER_SET', 'NGIT_RELAY_SIGNER_FALLBACK_SET']) process.env[k] = relay.url;
    const home = mkdtempSync(join(tmpdir(), 'ngit-mcp-nst-'));
    writeFileSync(join(home, '.gitconfig'), '[user]\n\tname = e2e\n\temail = e2e@invalid\n[nostr]\n\tsigner-socket = false\n');
    const built = buildServer({ ...parseConfig(['--state-dir', join(home, 'state'), '--signer-relay', relay.url, '--secret-storage', 'git-config', '--nstart-url', nstartUrl], { NGIT_MCP_SIGN_HOME: home }), waitMs: 5000 });
    const [a, b] = InMemoryTransport.createLinkedPair(); const client = new Client({ name: 'e', version: '0' });
    await Promise.all([built.server.connect(a), client.connect(b)]); cleanup.push(() => { built.connector?.close(); void client.close(); });
    const call = async (args: object = {}) => JSON.parse(((await client.callTool({ name: 'ngit_connect', arguments: args })) as any).content[0].text);
    const link = (await call()).nstart as string;
    const back = new URL(link).searchParams.get('ac')!;

    await page.go(link);
    expect(await page.eval('location.pathname')).toMatch(/^\/en\/?$/);
    const ss = JSON.parse(await page.eval('JSON.stringify(Object.fromEntries(Object.entries(sessionStorage).map(([k,v])=>[k,JSON.parse(v).value])))'));
    expect(ss).toMatchObject({ callingAppName: 'ngit', callingAppType: 'web', callingAppCode: back, forceBunker: true, avoidNsec: true, avoidNcryptsec: true, skipFollow: true });
    expect(await page.eval('document.body.innerText')).toMatch(/ngit/);
    console.log('[nstart] welcome:', (await page.eval('document.body.innerText')).replace(/\s+/g, ' ').slice(0, 300));

    // What nstart's bunker step leaves behind after promenade: a bunker URI (here served by the fake signer).
    const sig = fakeSigner({ mode: 'promenade' }); cleanup.push(() => sig.close());
    const bunker = await sig.bunker(relay.url);
    await page.eval(`sessionStorage.setItem('sessionId', JSON.stringify({type:'string',value:'t'})); sessionStorage.setItem('bunker', JSON.stringify({type:'string',value:${JSON.stringify(bunker)}})); sessionStorage.setItem('name', JSON.stringify({type:'string',value:'Ada'}))`);
    await page.go(`${nstartUrl}/en/back`);
    const text = await page.eval('document.body.innerText');
    console.log('[nstart] back page:', text.replace(/\s+/g, ' ').slice(0, 300));
    await page.eval(`document.querySelector('button[type=submit]').click()`);
    let st: any; for (let i = 0; i < 40; i++) { await sleep(250); st = await page.eval('document.getElementById("h")?.textContent'); if (st && st !== 'Connecting…') break; }
    expect(st).toBe("✓ You're connected");
    expect(await page.eval('location.href')).toBe(back); // fragment (the bunker secret) stripped from history
    expect(await page.eval('sessionStorage.length')).toBe(0); // nstart wiped its keys
    const c = await call();
    expect(c.state).toBe('connected');
    expect(c.say).toMatch(/^✓ Connected as /);
  }, 90_000);
});
