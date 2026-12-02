// Onboarding: connect the user's Nostr identity with no manual. One message offers both
// paths at once: a QR for people who have a signer app, and a link for people who don't.
// The connector never sees a private key: pairing is NIP-46 (nostrconnect:// or bunker://),
// and nstart is asked never to return an nsec or ncryptsec.
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import QRCode from 'qrcode';
import { classify, signEnv } from './run.js';
import { ToolError, type Runner } from './reads.js';
import type { Config } from './config.js';

export type State =
  | { state: 'idle' }
  | { state: 'waiting'; uri: string; since: number }
  | { state: 'connected'; npub: string; name?: string; paired: boolean }
  | { state: 'failed'; code: string; message: string };

const NSEC_LIKE = /\b(nsec1|ncryptsec1)[02-9ac-hj-np-z]{10,}|^[0-9a-f]{64}$/i;
const BUNKER = /^bunker:\/\/[0-9a-f]{64}\?\S+$/;
const KEYCHAIN = /credential store is unavailable|cannot access the OS credential store/i;

export class Connector {
  st: State = { state: 'idle' };
  prior: { npub: string; name?: string } | undefined; // already logged in, but writing not unlocked yet
  private proc: ChildProcess | undefined;
  private page: { server: Server; base: string; token: string } | undefined;
  private storage: string | undefined;
  constructor(private cfg: Config, private runner: Runner, private onPaired: (npub: string) => void, private now = Date.now) { this.storage = cfg.secretStorage; }

  private env() { mkdirSync(this.cfg.stateDir, { recursive: true }); return signEnv(process.env, this.cfg.signHome); }
  private storeArgs() { return this.storage ? ['--secret-storage', this.storage] : []; }

  /** The active ngit account, if any (never a secret). */
  async whoami(): Promise<{ npub: string; name?: string } | undefined> {
    const r = await this.runner(this.cfg.ngitBin, ['account', 'whoami', '--json', '--offline'], { cwd: this.cfg.stateDir, env: this.env(), timeoutMs: 10_000 });
    const d = classify(r).data as { accounts?: Array<{ active?: boolean; npub?: string; name?: string }> } | null;
    const a = d?.accounts?.find((x) => x.active && x.npub);
    return a ? { npub: a.npub!, ...(a.name && a.name !== a.npub ? { name: a.name } : {}) } : undefined;
  }

  private async finish(ok: boolean, out: string, err: string) {
    if (ok) {
      const w = await this.whoami().catch(() => undefined);
      if (w) { this.st = { state: 'connected', ...w, paired: true }; this.onPaired(w.npub); return; }
      this.st = { state: 'failed', code: 'not_connected', message: 'paired, but ngit shows no active account' }; return;
    }
    const o = classify({ code: 1, stdout: out, stderr: err, timedOut: false, ms: 0 });
    const msg = o.error?.message ?? 'pairing failed';
    this.st = { state: 'failed', code: KEYCHAIN.test(msg) ? 'no_keychain' : o.error?.code === 'signer_timeout' || /did not respond|timed out/i.test(msg) ? 'signer_timeout' : o.error?.code ?? 'ngit_error', message: msg };
  }

  /** Start a nostrconnect pairing (ngit prints the URI, then waits for the signer). */
  private start(): Promise<void> {
    this.proc?.kill();
    const args = ['account', 'login', '--nostrconnect', '--json', ...this.storeArgs(), ...this.cfg.signerRelays.flatMap((r) => ['--signer-relay', r])];
    const p = spawn(this.cfg.ngitBin, args, { cwd: this.cfg.stateDir, env: this.env(), stdio: ['ignore', 'pipe', 'pipe'] });
    this.proc = p;
    let out = '', err = '';
    return new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new ToolError('ngit_error', 'ngit did not print a pairing code')), 15_000);
      p.stdout!.setEncoding('utf8').on('data', (d: string) => { out += d; });
      p.stderr!.setEncoding('utf8').on('data', (d: string) => {
        err += d;
        for (const l of d.split('\n')) {
          try { const j = JSON.parse(l); if (j.type === 'action_required' && typeof j.details?.uri === 'string') { this.st = { state: 'waiting', uri: j.details.uri, since: this.now() }; clearTimeout(t); resolve(); } } catch { /* progress text */ }
        }
      });
      p.on('close', (code) => {
        clearTimeout(t);
        if (this.proc !== p) return;
        this.proc = undefined;
        if (this.st.state !== 'waiting') reject(new ToolError('ngit_error', classify({ code, stdout: out, stderr: err, timedOut: false, ms: 0 }).error?.message ?? 'ngit exited'));
        void this.finish(code === 0, out, err);
      });
      p.on('error', (e) => { clearTimeout(t); reject(new ToolError('ngit_missing', String(e.message))); });
    });
  }

  /** Log in with a bunker:// URL (pasted by an expert, or handed back by nstart). */
  async bunker(url: string): Promise<State> {
    const u = url.trim();
    if (NSEC_LIKE.test(u)) throw new ToolError('invalid_input', 'That looks like a private key. Never share it, not even with me. Use a signer app instead.');
    if (!BUNKER.test(u)) throw new ToolError('invalid_input', 'That doesn\'t look like a bunker:// link. Copy it again from your signer app.');
    const p = this.proc; this.proc = undefined; p?.kill(); // a pending QR pairing must not overwrite this login when it times out
    const r = await this.runner(this.cfg.ngitBin, ['account', 'login', '--bunker-url', u, '--json', ...this.storeArgs()], { cwd: this.cfg.stateDir, env: this.env(), timeoutMs: 90_000 });
    await this.finish(r.code === 0 && !r.timedOut, r.stdout, r.stderr);
    return this.st;
  }

  /** The one entry point. Returns what to show; never blocks longer than waitMs. */
  async connect(o: { bunker?: string; waitMs?: number; restart?: boolean; useGitConfig?: boolean }): Promise<State> {
    if (o.useGitConfig) this.storage = 'git-config';
    if (o.bunker) return this.bunker(o.bunker);
    if (this.st.state === 'connected' && this.st.paired && !o.restart) return this.st;
    if (this.st.state !== 'waiting' || o.restart || !this.proc) {
      if (this.st.state === 'idle' && !o.restart) {
        const w = await this.whoami().catch(() => undefined);
        if (w && !this.cfg.readOnly) { this.st = { state: 'connected', ...w, paired: false }; return this.st; }
        this.prior = w;
      }
      await this.start();
    }
    // wake on any outcome: the QR pairing ending, or a bunker arriving from nstart via the local page
    for (const end = this.now() + (o.waitMs ?? 0); this.st.state === 'waiting' && this.now() < end;) await new Promise((r) => setTimeout(r, 200));
    return this.st;
  }

  /** A pairing page on 127.0.0.1 (big QR, live status) that is also nstart's return point. */
  async localPage(): Promise<{ page: string; callback: string } | undefined> {
    if (!this.cfg.localPage) return undefined;
    if (!this.page) {
      const token = randomBytes(16).toString('hex');
      const server = createServer((req, res) => void this.handle(req, res, token));
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
      server.unref();
      this.page = { server, token, base: `http://127.0.0.1:${(server.address() as { port: number }).port}` };
    }
    return { page: `${this.page.base}/${this.page.token}/`, callback: `${this.page.base}/${this.page.token}/back` };
  }

  nstartLink(callback?: string): string {
    const q = new URLSearchParams({ an: 'ngit', ...(callback ? { at: 'web', ac: callback } : {}), afb: 'yes', aan: 'yes', aac: 'yes', asf: 'yes' });
    return `${this.cfg.nstartUrl.replace(/\/+$/, '')}/?${q}`;
  }

  private async handle(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse, token: string) {
    const host = req.headers.host ?? '', port = this.page ? new URL(this.page.base).port : '';
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) { res.writeHead(421).end(); return; } // DNS rebinding
    const path = (req.url ?? '').split('?')[0];
    const send = (code: number, type: string, body: string) => res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' }).end(body);
    if (path === `/${token}/status`) return send(200, 'application/json', JSON.stringify(publicState(this.st)));
    if (path === `/${token}/login` && req.method === 'POST') {
      let body = ''; for await (const c of req) { body += c; if (body.length > 4096) return send(413, 'text/plain', 'too large'); }
      if (body === 'null' || !body) { this.st = { state: 'failed', code: 'nstart_no_signer', message: 'nstart finished without a signer connection' }; return send(200, 'application/json', JSON.stringify(publicState(this.st))); }
      const st = await this.bunker(body).catch((e) => ({ state: 'failed', code: e.code ?? 'error', message: String(e.message) }) as State);
      return send(200, 'application/json', JSON.stringify(publicState(st)));
    }
    if (path === `/${token}/back`) return send(200, 'text/html; charset=utf-8', BACK_HTML);
    if (path === `/${token}/`) {
      const svg = this.st.state === 'waiting' ? await QRCode.toString(this.st.uri, { type: 'svg', margin: 2 }) : '';
      return send(200, 'text/html; charset=utf-8', pageHtml(svg, this.nstartLink((await this.localPage())?.callback)));
    }
    send(404, 'text/plain', 'not found');
  }

  close() { this.proc?.kill(); this.page?.server.close(); }
}

export const publicState = (s: State) => s.state === 'waiting' ? { state: s.state } : s.state === 'failed' ? { state: s.state, code: s.code } : s;
export const qrPng = (uri: string) => QRCode.toBuffer(uri, { type: 'png', margin: 2, scale: 6, errorCorrectionLevel: 'L' }).then((b) => b.toString('base64'));
export const qrText = (uri: string) => QRCode.toString(uri, { type: 'utf8', margin: 2, errorCorrectionLevel: 'L' });

const STYLE = '<meta name="viewport" content="width=device-width,initial-scale=1"><style>body{font:18px system-ui;max-width:28rem;margin:3rem auto;text-align:center;color:#222}svg{width:100%;max-width:22rem}a{color:#7c3aed}</style>';
const pageHtml = (svg: string, nstart: string) => `<!doctype html><title>Connect to ngit</title>${STYLE}
<h1 id=h>${svg ? 'Scan with your Nostr signer app' : 'Connect to ngit'}</h1>${svg}<p id=s></p>
<p>New to Nostr? <a href="${nstart.replace(/"/g, '&quot;')}">Create your account</a> (about 2 minutes).</p>
<script>setInterval(async()=>{const s=await (await fetch('status')).json();if(s.state==='connected'){document.getElementById('h').textContent='\\u2713 Connected';document.querySelector('svg')?.remove();document.getElementById('s').textContent='Signed in as '+(s.name||s.npub)+'. You can go back to your chat.'}},1500)</script>`;
// nstart returns here with #nostr-login=<bunker://…|null>. Strip it from history at once.
const BACK_HTML = `<!doctype html><title>Connecting…</title>${STYLE}<h1 id=h>Connecting…</h1><p id=s></p>
<script>(async()=>{const h=location.hash;history.replaceState(null,'',location.pathname);const m=/^#nostr-login[=:](.*)$/.exec(h);
const r=await (await fetch('login',{method:'POST',body:m?(/^bunker%3A/i.test(m[1])?decodeURIComponent(m[1]):m[1]):''})).json();
document.getElementById('h').textContent=r.state==='connected'?'\\u2713 You\\'re connected':'Almost there';
document.getElementById('s').textContent=r.state==='connected'?'Signed in as '+(r.name||r.npub)+'. Go back to your chat.':'Go back to your chat; it will show you the next step.'})()</script>`;
