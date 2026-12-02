// Onboarding: connect the user's Nostr identity with no manual. One message serves both kinds
// of user: a QR for people who have a signer app, and "tell me your name" for people who don't.
// Signer owners pair over NIP-46 (we never see a key). Newcomers get a key made by
// `ngit account create` on this machine, straight into ngit's credential store; the model never
// sees it. The only time this process touches it is to encrypt a backup (NIP-49) for the
// local backup page, which the user opens in their own browser.
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import QRCode from 'qrcode';
import { nip19 } from 'nostr-tools';
import * as nip49 from 'nostr-tools/nip49';
import { classify, signEnv } from './run.js';
import { ToolError, type Runner } from './reads.js';
import type { Config } from './config.js';

export type State =
  | { state: 'idle' }
  | { state: 'waiting'; uri: string; since: number }
  | { state: 'connected'; npub: string; name?: string; paired: boolean; localKey?: boolean }
  | { state: 'confirm'; npub: string; name?: string }   // a local key from an earlier session: ask before unlocking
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
  email: string | undefined;  // only used to prefill the backup page's "email it to me" link
  pendingName: string | undefined; // remembered after the email question, so a follow-up can omit the name
  backedUp = false;
  constructor(private cfg: Config, private runner: Runner, private onPaired: (npub: string) => void, private now = Date.now) { this.storage = cfg.secretStorage; }

  private env() { mkdirSync(this.cfg.stateDir, { recursive: true }); return signEnv(process.env, this.cfg.signHome); }
  private storeArgs() { return this.storage ? ['--secret-storage', this.storage] : []; }

  /** The active ngit account, if any (never a secret). */
  async whoami(): Promise<{ npub: string; name?: string; localKey?: boolean } | undefined> {
    const r = await this.runner(this.cfg.ngitBin, ['account', 'whoami', '--json', '--offline'], { cwd: this.cfg.stateDir, env: this.env(), timeoutMs: 10_000 });
    const d = classify(r).data as { accounts?: Array<{ active?: boolean; npub?: string; name?: string; signers?: Array<{ active?: boolean; type?: string }> }> } | null;
    const a = d?.accounts?.find((x) => x.active && x.npub);
    const localKey = a?.signers?.find((x) => x.active)?.type === 'local-key';
    return a ? { npub: a.npub!, ...(a.name && a.name !== a.npub ? { name: a.name } : {}), ...(localKey ? { localKey } : {}) } : undefined;
  }

  private async finish(ok: boolean, out: string, err: string) {
    if (ok) {
      const w = await this.whoami().catch(() => undefined);
      if (w) { this.st = { state: 'connected', ...w, paired: true }; this.pendingName = undefined; this.onPaired(w.npub); return; }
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

  /** Log in with a bunker:// URL pasted by someone whose signer app offers one. */
  async bunker(url: string): Promise<State> {
    const u = url.trim();
    if (NSEC_LIKE.test(u)) throw new ToolError('invalid_input', 'That looks like a private key. Never share it, not even with me. Use a signer app instead.');
    if (!BUNKER.test(u)) throw new ToolError('invalid_input', 'That doesn\'t look like a bunker:// link. Copy it again from your signer app.');
    const p = this.proc; this.proc = undefined; p?.kill(); // a pending QR pairing must not overwrite this login when it times out
    const r = await this.runner(this.cfg.ngitBin, ['account', 'login', '--bunker-url', u, '--json', ...this.storeArgs()], { cwd: this.cfg.stateDir, env: this.env(), timeoutMs: 90_000 });
    await this.finish(r.code === 0 && !r.timedOut, r.stdout, r.stderr);
    return this.st;
  }

  /** A brand-new account for someone with no signer: ngit makes the key and stores it. */
  static checkName(name: string): string {
    const n = name.trim().replace(/\s+/g, ' ');
    if (NSEC_LIKE.test(n) || /\b(nsec|ncryptsec)1/i.test(n)) throw new ToolError('invalid_input', 'That looks like a private key. Never share it, not even with me. Use a signer app instead.');
    if (!n || n.length > 50 || /[\u0000-\u001f\u007f]/.test(n)) throw new ToolError('invalid_input', 'Please give me a name of up to 50 characters.');
    return n;
  }
  async create(name: string): Promise<State> {
    const n = Connector.checkName(name);
    const p = this.proc; this.proc = undefined; p?.kill();
    const r = await this.runner(this.cfg.ngitBin, ['account', 'create', '--name', n, '--json', ...this.storeArgs()], { cwd: this.cfg.stateDir, env: this.env(), timeoutMs: 60_000 });
    if (r.code !== 0 || r.timedOut) { this.st = { state: 'failed', code: 'create_failed', message: 'ngit could not create the account' }; return this.st; } // never echo ngit's output here
    await this.finish(true, '', '');
    return this.st;
  }

  /** NIP-49-encrypt the active local key for the backup page. The key exists here only for this call. */
  async backup(password: string): Promise<string> {
    if (this.st.state !== 'connected' || !this.st.localKey) throw new ToolError('invalid_input', 'no local key to back up');
    if (password.length < 8 || password.length > 256) throw new ToolError('invalid_input', 'Use at least 8 characters.');
    const r = await this.runner(this.cfg.ngitBin, ['--signer', this.st.npub, 'account', 'export-keys', '--secret'], { cwd: this.cfg.stateDir, env: this.env(), timeoutMs: 20_000 });
    const m = /nsec1[02-9ac-hj-np-z]{58}/.exec(r.stdout);
    if (r.code !== 0 || !m) throw new ToolError('ngit_error', 'ngit could not read the key');
    const sk = nip19.decode(m[0] as `nsec1${string}`).data;
    try { return nip49.encrypt(sk, password.normalize('NFKC'), 16, 0x02); } finally { sk.fill(0); }
  }

  /** The one entry point. Returns what to show; never blocks longer than waitMs. */
  async connect(o: { bunker?: string; waitMs?: number; restart?: boolean; useGitConfig?: boolean; confirm?: boolean }): Promise<State> {
    if (o.useGitConfig) this.storage = 'git-config';
    if (o.bunker) return this.bunker(o.bunker);
    if (this.st.state === 'connected' && this.st.paired && !o.restart) return this.st;
    if (this.st.state !== 'waiting' || o.restart || !this.proc) {
      if ((this.st.state === 'idle' || this.st.state === 'confirm') && !o.restart) {
        const w = await this.whoami().catch(() => undefined);
        if (w && !this.cfg.readOnly) { this.st = { state: 'connected', ...w, paired: false }; return this.st; }
        if (w?.localKey) { // no device to scan with: the user's yes in chat is the gate
          if (o.confirm) { this.st = { state: 'connected', ...w, paired: true }; this.pendingName = undefined; this.onPaired(w.npub); } else this.st = { state: 'confirm', ...w };
          return this.st;
        }
        this.prior = w;
      }
      await this.start();
    }
    // wake on any outcome (the QR pairing ending, or a login from another call)
    for (const end = this.now() + (o.waitMs ?? 0); this.st.state === 'waiting' && this.now() < end;) await new Promise((r) => setTimeout(r, 200));
    return this.st;
  }

  /** 127.0.0.1 only: a big QR with live status (for a lost or unreadable code), and the backup page. */
  async localPage(): Promise<string | undefined> {
    if (!this.cfg.localPage) return undefined;
    if (!this.page) {
      const token = randomBytes(16).toString('hex');
      const server = createServer((req, res) => void this.handle(req, res, token).catch(() => res.writeHead(500).end()));
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
      server.unref();
      this.page = { server, token, base: `http://127.0.0.1:${(server.address() as { port: number }).port}` };
    }
    return `${this.page.base}/${this.page.token}/`;
  }

  private async handle(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse, token: string) {
    const host = req.headers.host ?? '', port = this.page ? new URL(this.page.base).port : '';
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) { res.writeHead(421).end(); return; } // DNS rebinding
    const path = (req.url ?? '').split('?')[0];
    const send = (code: number, type: string, body: string) => res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY' }).end(body);
    if (path === `/${token}/status`) return send(200, 'application/json', JSON.stringify(publicState(this.st)));
    if (path === `/${token}/backup` && req.method === 'POST') {
      if (req.headers.origin && req.headers.origin !== this.page!.base) return send(403, 'text/plain', 'forbidden');
      let body = ''; for await (const c of req) { body += c; if (body.length > 1024) return send(413, 'text/plain', 'too large'); }
      try {
        const nc = await this.backup(String(JSON.parse(body).password ?? ''));
        this.backedUp = true;
        return send(200, 'application/json', JSON.stringify({ ncryptsec: nc, qr: await QRCode.toString(nc, { type: 'svg', margin: 2 }), email: this.email ?? '' }));
      } catch (e) { return send(400, 'application/json', JSON.stringify({ error: e instanceof ToolError ? e.message : 'failed' })); }
    }
    if (path === `/${token}/backup`) return send(200, 'text/html; charset=utf-8', BACKUP_HTML);
    if (path === `/${token}/`) {
      const svg = this.st.state === 'waiting' ? await QRCode.toString(this.st.uri, { type: 'svg', margin: 2 }) : '';
      return send(200, 'text/html; charset=utf-8', pageHtml(svg));
    }
    send(404, 'text/plain', 'not found');
  }

  close() { this.proc?.kill(); this.page?.server.close(); }
}

export const publicState = (s: State) => s.state === 'waiting' ? { state: s.state } : s.state === 'failed' ? { state: s.state, code: s.code } : s;
export const qrPng = (uri: string) => QRCode.toBuffer(uri, { type: 'png', margin: 2, scale: 6, errorCorrectionLevel: 'L' }).then((b) => b.toString('base64'));
export const qrText = (uri: string) => QRCode.toString(uri, { type: 'utf8', margin: 2, errorCorrectionLevel: 'L' });

const STYLE = '<meta name="viewport" content="width=device-width,initial-scale=1"><style>body{font:18px system-ui;max-width:28rem;margin:3rem auto;text-align:center;color:#222}svg{width:100%;max-width:22rem}a{color:#7c3aed}</style>';
const pageHtml = (svg: string) => `<!doctype html><title>Connect to ngit</title>${STYLE}
<h1 id=h>${svg ? 'Open your signer app and scan this' : 'Connect to ngit'}</h1>${svg}<p id=s></p>
<script>setInterval(async()=>{const s=await (await fetch('status')).json();if(s.state==='connected'){document.getElementById('h').textContent='\\u2713 Connected';document.querySelector('svg')?.remove();document.getElementById('s').textContent='Signed in as '+(s.name||s.npub)+'. You can go back to your chat.'}},1500)</script>`;
// The one off-chat step, and only for people who asked for a backup. The encrypted key is shown
// here, in their browser, and nowhere else.
const BACKUP_HTML = `<!doctype html><title>Back up your Nostr key</title>${STYLE}
<h1>Back up your Nostr key</h1>
<form id=f><p>Choose a password. With it and this backup you can always get your account back.</p>
<p><input id=p type=password autocomplete=new-password placeholder=Password minlength=8 required> <input id=q type=password autocomplete=new-password placeholder="Same again" required></p>
<p><button>Make my backup</button></p><p id=e style=color:#b00></p></form>
<div id=d hidden><p>✓ Your backup is ready. Keep it somewhere safe.</p><div id=qr></div>
<p><textarea id=t readonly rows=4 style=width:100%></textarea></p>
<p><button id=c>Copy</button> <a id=dl download=nostr-key-backup.txt>Download</a> <a id=m hidden>Email it to me</a></p>
<p><small>Moving to your phone? In Amber or nsec.app choose import, scan this code and type your password.</small></p></div>
<script>const $=(i)=>document.getElementById(i);
$('f').onsubmit=async(ev)=>{ev.preventDefault();if($('p').value!==$('q').value){$('e').textContent='The passwords are different.';return}
$('e').textContent='Encrypting…';const r=await (await fetch('backup',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({password:$('p').value})})).json();
if(r.error){$('e').textContent=r.error;return}$('p').value=$('q').value='';$('f').hidden=true;$('d').hidden=false;$('t').value=r.ncryptsec;$('qr').innerHTML=r.qr;
const body='Your Nostr key backup (encrypted with your password):\\n\\n'+r.ncryptsec+'\\n\\nTo restore it, import it into a Nostr signer app such as Amber or nsec.app.';
$('dl').href='data:text/plain;charset=utf-8,'+encodeURIComponent(body);$('c').onclick=()=>navigator.clipboard.writeText(r.ncryptsec);
if(r.email){$('m').hidden=false;$('m').href='mailto:'+encodeURIComponent(r.email)+'?subject='+encodeURIComponent('My Nostr key backup')+'&body='+encodeURIComponent(body)}}</script>`;
