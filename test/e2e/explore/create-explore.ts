import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { startRelay } from '../relay.js';
const relay = await startRelay();
const red = (s: string) => s.replace(/(nsec1|ncryptsec1|nbunksec1)[0-9a-z]+/g, '$1[S]').replace(/[0-9a-f]{64}/g, '[HEX64]');
const sh = (args: string[], env: any, home: string) => new Promise<any>((res) => execFile('ngit', args, { cwd: home, env, encoding: 'utf8', timeout: 60000 }, (e, out, err) => res({ code: e ? (e as any).code : 0, out, err })));
for (const storage of ['auto', 'file']) {
  const home = mkdtempSync(join(tmpdir(), 'ce-'));
  writeFileSync(join(home, '.gitconfig'), '[user]\n\tname = e\n\temail = e@invalid\n[nostr]\n\tsigner-socket = false\n');
  const env: any = { ...process.env, DBUS_SESSION_BUS_ADDRESS: '', HOME: home, GIT_CONFIG_GLOBAL: join(home, '.gitconfig'), GIT_CONFIG_NOSYSTEM: '1', XDG_CONFIG_HOME: join(home, '.config'), XDG_DATA_HOME: join(home, '.local/share'), XDG_CACHE_HOME: join(home, '.cache') };
  for (const k of ['NGIT_RELAY_DEFAULT_SET', 'NGIT_RELAY_ANNOUNCEMENT_INDEXER_SET', 'NGIT_RELAY_BLASTER_SET', 'NGIT_RELAY_SIGNER_FALLBACK_SET']) env[k] = relay.url;
  const t0 = Date.now();
  const r = await sh(['account', 'create', '--name', 'Ada Lovelace', '--json', '--secret-storage', storage], env, home);
  console.log(storage, 'create', r.code, Date.now() - t0, 'ms\nOUT', red(r.out), '\nERR', red(r.err).slice(-800));
  console.log('relay got', relay.received.map((e) => [e.kind, e.content.slice(0, 80), JSON.stringify(e.tags).slice(0, 120)]));
  const w = await sh(['account', 'whoami', '--json', '--offline'], env, home);
  console.log('whoami', JSON.stringify(JSON.parse(w.out).accounts[0].signers));
  const x = await sh(['account', 'export-keys', '--secret', '--json'], env, home);
  console.log('export', x.code, red(x.out).slice(0, 300), red(x.err).slice(0, 300));
  const x2 = await sh(['account', 'export-keys', '--secret'], env, home);
  console.log('export plain', x2.code, red(x2.out).slice(0, 300), red(x2.err).slice(0, 300));
  const files = await sh(['ls-files'], env, home); void files;
  relay.received.length = 0;
}
process.exit(0);
