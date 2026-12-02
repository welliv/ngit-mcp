// Onboarding: connect the user's Nostr identity with no manual. One message serves both kinds
// of user: a QR for people who have a signer app, and "tell me your name" for people who don't.
// Signer owners pair over NIP-46 (we never see a key). Newcomers get a key made by
// `ngit account create` on this machine, straight into ngit's credential store; the model never
// sees it. A newcomer's backup is mandatory: on a local page they pick a passphrase, we NIP-49
// encrypt the key (log_n 16, ksb 0x02) and they email it to themselves from their own mail app.
// The account is created only when they submit the passphrase, and writing unlocks only when
// they confirm the email was sent.
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { randomBytes, createHash } from 'node:crypto';
import { mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import QRCode from 'qrcode';
import { nip19 } from 'nostr-tools';
import * as nip49 from 'nostr-tools/nip49';
import { classify, signEnv } from './run.js';
import { ToolError, type Runner } from './reads.js';
import type { Config } from './config.js';

export type State =
  | { state: 'idle' }
  | { state: 'waiting'; uri: string; since: number }
  | { state: 'backup'; name: string; email: string; npub?: string }  // newcomer: passphrase page + email still to do
  | { state: 'connected'; npub: string; name?: string; paired: boolean; localKey?: boolean; created?: boolean }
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
  pending: { name?: string; email?: string } = {}; // a newcomer's partial answers, so any follow-up can omit what they already said
  private backedUp = false;         // a backup was produced in this process (needed before it can be confirmed)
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
      if (w) { this.st = { state: 'connected', ...w, paired: true }; this.pending = {}; this.onPaired(w.npub); return; }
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

  static checkName(name: string): string {
    const n = name.trim().replace(/\s+/g, ' ');
    if (NSEC_LIKE.test(n) || /\b(nsec|ncryptsec)1/i.test(n)) throw new ToolError('invalid_input', 'That looks like a private key. Never share it, not even with me. Use a signer app instead.');
    if (!n || n.length > 50 || /[\u0000-\u001f\u007f]/.test(n)) throw new ToolError('invalid_input', 'Please give me a name of up to 50 characters.');
    return n;
  }
  static checkPassphrase(p: string): string {
    const chars = [...p.normalize('NFKC')];
    if (chars.length < 12) throw new ToolError('invalid_input', 'Use at least 12 characters. A few random words work well.');
    if (chars.length > 256) throw new ToolError('invalid_input', 'That passphrase is too long.');
    if (new Set(chars).size < 5) throw new ToolError('invalid_input', 'Mix it up a little: that one repeats too much.');
    return p.normalize('NFKC');
  }

  /** A newcomer has given a name and email. Nothing exists yet: the page creates the account. */
  begin(name: string, email: string, npub?: string) {
    const p = this.proc; this.proc = undefined; p?.kill();
    this.backedUp = false;
    this.st = { state: 'backup', name, email, ...(npub ? { npub } : {}) };
  }
  private marker() { return join(this.cfg.stateDir, 'backup-pending'); }
  /** An account created here whose backup email was never confirmed (survives restarts). */
  unfinished(): { npub: string; email: string } | undefined {
    try { const t = readFileSync(this.marker(), 'utf8').trim(); return t.startsWith('{') ? JSON.parse(t) : { npub: t, email: '' }; } catch { return undefined; }
  }
  private async create(name: string, email: string): Promise<string> {
    const r = await this.runner(this.cfg.ngitBin, ['account', 'create', '--name', name, '--json', ...this.storeArgs()], { cwd: this.cfg.stateDir, env: this.env(), timeoutMs: 60_000 });
    const w = r.code === 0 && !r.timedOut ? await this.whoami().catch(() => undefined) : undefined;
    if (!w) throw new ToolError('create_failed', 'I couldn\'t create your account. Please try again.'); // never echo ngit's output here
    writeFileSync(this.marker(), JSON.stringify({ npub: w.npub, email })); // until they confirm the email, a restart must not unlock writing
    return w.npub;
  }

  /** Create the account if the wizard is waiting for one, then NIP-49-encrypt its key with the passphrase.
   * Returns what the page needs: the ncryptsec, and a mailto: that sends npub + ncryptsec to the user. */
  async backup(password: string): Promise<{ ncryptsec: string; npub: string; mailto: string }> {
    const pw = Connector.checkPassphrase(password);
    const s = this.st;
    let npub: string;
    if (s.state === 'backup') { s.npub ??= await this.create(s.name, s.email); npub = s.npub; }
    else { const w = await this.whoami(); if (!w?.localKey) throw new ToolError('invalid_input', 'no local key to back up'); npub = w.npub; }
    const r = await this.runner(this.cfg.ngitBin, ['--signer', npub, 'account', 'export-keys', '--secret'], { cwd: this.cfg.stateDir, env: this.env(), timeoutMs: 20_000 });
    const m = /nsec1[02-9ac-hj-np-z]{58}/.exec(r.stdout);
    if (r.code !== 0 || !m) throw new ToolError('ngit_error', 'ngit could not read the key');
    const sk = nip19.decode(m[0] as `nsec1${string}`).data;
    try { const ncryptsec = nip49.encrypt(sk, pw, 16, 0x02); this.backedUp = true; return { ncryptsec, npub, mailto: mailto(s.state === 'backup' ? s.email : '', npub, ncryptsec) }; } finally { sk.fill(0); }
  }

  /** The user says the email is sent: only now is the account done and writing unlocked. */
  confirmBackup(sent: boolean) {
    const s = this.st;
    if (s.state === 'connected' && s.localKey && this.backedUp && sent) return; // a fresh backup of an account that is already unlocked
    if (s.state !== 'backup' || !s.npub || !this.backedUp || !sent) throw new ToolError('invalid_input', 'Make your backup first, then confirm you sent it.');
    rmSync(this.marker(), { force: true });
    this.st = { state: 'connected', npub: s.npub, name: s.name, paired: true, localKey: true, created: true };
    this.onPaired(s.npub);
  }

  /** The one entry point. Returns what to show; never blocks longer than waitMs. */
  async connect(o: { bunker?: string; waitMs?: number; restart?: boolean; useGitConfig?: boolean; confirm?: boolean }): Promise<State> {
    if (o.useGitConfig) this.storage = 'git-config';
    if (o.bunker) return this.bunker(o.bunker);
    if (this.st.state === 'connected' && this.st.paired && !o.restart) return this.st;
    if (this.st.state !== 'waiting' && this.st.state !== 'backup' || o.restart || (this.st.state === 'waiting' && !this.proc)) {
      if ((this.st.state === 'idle' || this.st.state === 'confirm') && !o.restart) {
        const w = await this.whoami().catch(() => undefined);
        const u = this.unfinished();
        if (w?.localKey && this.cfg.localPage && u?.npub === w.npub) { this.begin(w.name ?? '', u.email, w.npub); return this.st; } // backup never finished
        if (w && !this.cfg.readOnly) { this.st = { state: 'connected', ...w, paired: false }; return this.st; }
        if (w?.localKey) { // no device to scan with: the user's yes in chat is the gate
          if (o.confirm) { this.st = { state: 'connected', ...w, paired: true }; this.pending = {}; this.onPaired(w.npub); } else this.st = { state: 'confirm', ...w };
          return this.st;
        }
        this.prior = w;
      }
      await this.start();
    }
    // wake on any outcome (the QR pairing ending, or a login from another call)
    for (const end = this.now() + (o.waitMs ?? 0); (this.st.state === 'waiting' || this.st.state === 'backup') && this.now() < end;) await new Promise((r) => setTimeout(r, 200));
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
    const send = (code: number, type: string, body: string) => res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY', 'content-security-policy': CSP }).end(body);
    if (path === `/${token}/status`) return send(200, 'application/json', JSON.stringify(publicState(this.st)));
    if ((path === `/${token}/backup` || path === `/${token}/confirm`) && req.method === 'POST') {
      if (req.headers.origin && req.headers.origin !== this.page!.base) return send(403, 'text/plain', 'forbidden');
      let body = ''; for await (const c of req) { body += c; if (body.length > 1024) return send(413, 'text/plain', 'too large'); }
      try {
        const j = JSON.parse(body) as { password?: unknown; sent?: unknown };
        if (path.endsWith('/confirm')) { this.confirmBackup(j.sent === true); return send(200, 'application/json', '{"ok":true}'); }
        return send(200, 'application/json', JSON.stringify(await this.backup(String(j.password ?? ''))));
      } catch (e) { return send(400, 'application/json', JSON.stringify({ error: e instanceof ToolError ? e.message : 'Something went wrong. Please try again.' })); }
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

export const publicState = (s: State) => s.state === 'waiting' || s.state === 'backup' ? { state: s.state } : s.state === 'failed' ? { state: s.state, code: s.code } : s;
/** Open the backup page in the user's default browser. Best effort: true only if the opener started.
 * No shell (argv only), and only our own backup URL is ever passed, which carries no secret. */
export function openUrl(url: string, env: NodeJS.ProcessEnv = process.env, platform = process.platform, spawnFn: typeof spawn = spawn): Promise<boolean> {
  if (!/^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{32}\/backup$/.test(url) || env.NGIT_MCP_OPEN === '0' || env.VITEST) return Promise.resolve(false);
  const cmd: [string, string[]] | undefined = platform === 'darwin' ? ['open', [url]]
    : platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', url]]
    : env.DISPLAY || env.WAYLAND_DISPLAY ? ['xdg-open', [url]] : undefined; // a box with no screen has no browser to open
  if (!cmd) return Promise.resolve(false);
  return new Promise((resolve) => {
    try {
      const p = spawnFn(cmd[0], cmd[1], { stdio: 'ignore', detached: true, shell: false });
      p.once('error', () => resolve(false)); p.once('spawn', () => { p.unref(); resolve(true); });
    } catch { resolve(false); }
  });
}
export const qrPng = (uri: string) => QRCode.toBuffer(uri, { type: 'png', margin: 2, scale: 6, errorCorrectionLevel: 'L' }).then((b) => b.toString('base64'));
export const qrText = (uri: string) => QRCode.toString(uri, { type: 'utf8', margin: 2, errorCorrectionLevel: 'L' });

// What the user's mail app sends to themselves: npub + ncryptsec, never the key or passphrase.
export const mailto = (to: string, npub: string, ncryptsec: string) => `mailto:${encodeURIComponent(to).replace('%40', '@')}?subject=${encodeURIComponent('Your Nostr account backup')}&body=${encodeURIComponent(
  `Your Nostr account: ${npub}\n\nYour encrypted key: ${ncryptsec}\n\nKeep this email. To use it, import the encrypted key into a signer app such as Amber or nsec.app and type your passphrase. Only your passphrase opens it.`)}`;

const STYLE = '<meta name="viewport" content="width=device-width,initial-scale=1"><style>body{font:18px system-ui;max-width:28rem;margin:3rem auto;text-align:center;color:#222}svg{width:100%;max-width:22rem}a{color:#7c3aed}input{font:inherit;margin:.2rem}button{font:inherit;padding:.5rem 1rem}</style>';
const QR_JS = "setInterval(async()=>{const s=await (await fetch('status')).json();if(s.state==='connected'){document.getElementById('h').textContent='\\u2713 Connected';document.querySelector('svg')?.remove();document.getElementById('s').textContent='Signed in as '+(s.name||s.npub)+'. You can go back to your chat.'}},1500)";
const pageHtml = (svg: string) => `<!doctype html><title>Connect to ngit</title>${STYLE}
<h1 id=h>${svg ? 'Open your signer app and scan this' : 'Connect to ngit'}</h1>${svg}<p id=s></p><script>${QR_JS}</script>`;
// The one off-chat step, and mandatory for newcomers: passphrase twice, one click (creates the
// account, encrypts, opens their mail app), one click to say it is sent. The passphrase goes to
// 127.0.0.1 only; the encrypted key is shown here, in their browser, and nowhere else.
const BACKUP_JS = `const $=(i)=>document.getElementById(i);const post=(u,o)=>fetch(u,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(o)}).then((r)=>r.json());
$('f').onsubmit=async(ev)=>{ev.preventDefault();if($('p').value!==$('q').value){$('e').textContent='The two passphrases are different.';return}
$('b').disabled=true;$('e').textContent='Locking your key…';const r=await post('backup',{password:$('p').value});$('b').disabled=false;
if(r.error){$('e').textContent=r.error;return}$('p').value=$('q').value='';$('f').hidden=true;$('d').hidden=false;$('t').value=r.npub+'\\n\\n'+r.ncryptsec;
$('m').href=r.mailto;$('dl').href='data:text/plain;charset=utf-8,'+encodeURIComponent(r.npub+'\\n\\n'+r.ncryptsec+'\\n');location.href=r.mailto};
$('c').onclick=async()=>{const r=await post('confirm',{sent:true});if(r.error){$('e2').textContent=r.error;return}$('d').hidden=true;$('z').hidden=false};`;
const BACKUP_HTML = `<!doctype html><title>Back up your Nostr account</title>${STYLE}
<form id=f><h1>Pick a passphrase</h1><p>It locks the backup you email to yourself.</p>
<p><input id=p type=password autocomplete=new-password placeholder=Passphrase minlength=12 required><br><input id=q type=password autocomplete=new-password placeholder="Same again" required></p>
<p><small>12+ characters. A few random words work well.</small></p>
<p><b>Lose it and nobody can recover your account, not even us.</b></p>
<p><button id=b>Email me my backup</button></p><p id=e style=color:#b00></p></form>
<div id=d hidden><h1>Press Send in your mail app</h1><p><a id=m>It didn't open?</a></p>
<p><button id=c>I sent it, and my passphrase is saved</button></p><p id=e2 style=color:#b00></p>
<details><summary><small>No mail app?</small></summary><textarea id=t readonly rows=4 style=width:100%></textarea><a id=dl download=nostr-backup.txt>Download</a></details></div>
<div id=z hidden><h1>\u2713 Done</h1><p>Go back to your chat.</p></div>
<script>${BACKUP_JS}</script>`;
// The page may run only its own two scripts and talk only to its own origin.
const sha = (js: string) => `'sha256-${createHash('sha256').update(js).digest('base64')}'`;
const CSP = `default-src 'none'; script-src ${sha(QR_JS)} ${sha(BACKUP_JS)}; style-src 'unsafe-inline'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;
