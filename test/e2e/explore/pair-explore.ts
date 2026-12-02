import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { startRelay } from '../relay.js';
import { fakeSigner } from '../fake-signer.js';
const relay = await startRelay();
const mk = () => { const home = mkdtempSync(join(tmpdir(), 'pe-'));
  writeFileSync(join(home, '.gitconfig'), '[user]\n\tname = e\n\temail = e@invalid\n[nostr]\n\tsigner-socket = false\n');
  const env: any = { ...process.env, XDG_RUNTIME_DIR: home, DBUS_SESSION_BUS_ADDRESS: '', HOME: home, GIT_CONFIG_GLOBAL: join(home, '.gitconfig'), GIT_CONFIG_NOSYSTEM: '1', XDG_CONFIG_HOME: join(home, '.config'), XDG_DATA_HOME: join(home, '.local/share'), XDG_CACHE_HOME: join(home, '.cache'), NGIT_SECRET_STORAGE: 'file' };
  for (const k of ['NGIT_RELAY_DEFAULT_SET', 'NGIT_RELAY_ANNOUNCEMENT_INDEXER_SET', 'NGIT_RELAY_BLASTER_SET', 'NGIT_RELAY_SIGNER_FALLBACK_SET']) env[k] = relay.url;
  return { home, env }; };
const red = (s: string) => s.replace(/secret=[^&\s"\\]+/g, 'secret=[R]').replace(/nsec1\w+|nbunksec1\w+/g, '[S]');
const sh = (args: string[], o: any) => new Promise<any>((res) => execFile('ngit', args, { ...o, encoding: 'utf8', timeout: 60000 }, (e, out, err) => res({ code: e ? (e as any).code : 0, out, err })));
for (const mode of ['ok', 'promenade'] as const) {
  const { home, env } = mk(); const t0 = Date.now();
  const sig = fakeSigner({ mode: mode === 'promenade' ? 'promenade' : 'ok' });
  if (mode === 'ok') {
    const p = spawn('ngit', ['account', 'login', '--nostrconnect', '--json', '--offline', '--secret-storage', 'git-config', '--signer-relay', relay.url], { cwd: home, env });
    let buf = '';
    p.stderr.on('data', async (d) => { buf += d; for (const l of buf.split('\n')) { try { const j = JSON.parse(l); if (j.type === 'action_required' && !(p as any).scanned) { (p as any).scanned = 1; console.log('uri after', Date.now() - t0, 'ms'); await sig.scan(j.details.uri); } } catch {} } });
    let out = ''; p.stdout.on('data', (d) => out += d);
    await new Promise((r) => p.on('close', r));
    console.log(mode, 'login exit', p.exitCode, Date.now() - t0, 'ms', red(out), red(buf).slice(-600));
  } else {
    const b = await sig.bunker(relay.url);
    const r = await sh(['account', 'login', '--bunker-url', b, '--json', '--offline', '--secret-storage', 'git-config'], { cwd: home, env });
    console.log(mode, 'bunker login', r.code, Date.now() - t0, 'ms', red(r.out), red(r.err).slice(-800));
  }
  const w = await sh(['account', 'whoami', '--json', '--offline'], { cwd: home, env });
  console.log('whoami', red(w.out).slice(0, 600), 'expected', sig.userPk.slice(0, 12), 'signer log', sig.log);
  sig.close();
}
process.exit(0);
