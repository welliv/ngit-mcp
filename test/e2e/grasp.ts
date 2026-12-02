// A minimal GRASP-01 service for tests (127.0.0.1 only): the NIP-01 relay at `/` plus an
// unauthenticated git smart-HTTP service at /<npub>/<identifier>.git (git-http-backend).
// Push rules (pre-receive hook): refs/nostr/<event-id> is accepted unless a PR / PR-update
// event with that id lists a different tip; branches and tags only when the new value
// matches the latest repo state announcement (30618) of a maintainer.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nip19 } from 'nostr-tools';
import { startRelay } from './relay.js';
import type { NEvent } from '../../src/cache.js';

const BACKEND = execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim() + '/git-http-backend';
const HOOK = `#!/bin/sh
exec node -e '
const fs = require("fs"); const st = JSON.parse(fs.readFileSync(process.env.GRASP_STATE, "utf8"));
const lines = fs.readFileSync(0, "utf8").trim().split("\\n").filter(Boolean); let bad = 0;
for (const l of lines) { const [, nw, ref] = l.split(" ");
  const m = /^refs\\/nostr\\/([0-9a-f]{64})$/.exec(ref);
  if (m) { const tip = st.prTips[m[1]]; if (tip && tip !== nw) { console.error("grasp: " + ref + " event lists a different tip"); bad = 1; } continue; }
  if (/^refs\\/(heads|tags)\\//.test(ref)) { if (st.refs[ref] !== nw) { console.error("grasp: " + ref + " does not match the latest repo state announcement"); bad = 1; } continue; }
  console.error("grasp: ref not allowed " + ref); bad = 1; }
process.exit(bad);'
`;

export async function startGrasp() {
  const root = mkdtempSync(join(tmpdir(), 'grasp-'));
  const pushes: Array<{ repo: string; ok: boolean }> = [];
  let relay!: Awaited<ReturnType<typeof startRelay>>;
  const repoDir = (pubkey: string, id: string) => join(root, nip19.npubEncode(pubkey), `${id}.git`);
  const tag = (e: NEvent, n: string) => e.tags.find((t) => t[0] === n)?.[1];
  // Rebuild the hook's view of the world from the relay store.
  const sync = () => {
    for (const ann of relay.store.all().filter((e) => e.kind === 30617)) {
      const id = tag(ann, 'd')!, dir = repoDir(ann.pubkey, id);
      if (!existsSync(dir)) {
        mkdirSync(dir, { recursive: true });
        execFileSync('git', ['init', '-q', '--bare', dir]);
        for (const [k, v] of [['http.receivepack', 'true'], ['uploadpack.allowReachableSHA1InWant', 'true'], ['uploadpack.allowTipSHA1InWant', 'true'], ['uploadpack.allowFilter', 'true'], ['receive.advertisePushOptions', 'true']]) execFileSync('git', ['-C', dir, 'config', k!, v!]);
        writeFileSync(join(dir, 'hooks', 'pre-receive'), HOOK); chmodSync(join(dir, 'hooks', 'pre-receive'), 0o755);
      }
      const maint = new Set([ann.pubkey, ...ann.tags.filter((t) => t[0] === 'maintainers').flatMap((t) => t.slice(1))]);
      const states = relay.store.all().filter((e) => e.kind === 30618 && tag(e, 'd') === id && maint.has(e.pubkey)).sort((a, b) => b.created_at - a.created_at);
      const refs: Record<string, string> = {};
      for (const t of states[0]?.tags ?? []) if (/^refs\//.test(t[0]!)) refs[t[0]!] = t[1]!;
      const prTips: Record<string, string> = {};
      for (const e of relay.store.all()) if (e.kind === 1618 || e.kind === 1619) { const c = tag(e, 'c'); if (c) prTips[e.id] = c; }
      writeFileSync(join(dir, 'grasp-state.json'), JSON.stringify({ refs, prTips }));
      const head = tag(states[0] ?? ann, 'HEAD');
      if (head?.startsWith('ref: ')) writeFileSync(join(dir, 'HEAD'), `${head}\n`);
    }
  };
  relay = await startRelay(0, {
    onEvent: () => sync(),
    http: (req, res) => {
      const u = new URL(req.url ?? '/', 'http://x');
      const m = /^\/(npub1[0-9a-z]+)\/([^/]+\.git)(\/.*)?$/.exec(u.pathname);
      if (!m) return false;
      sync();
      const [, npub, repo, rest = '/'] = m as unknown as [string, string, string, string?];
      const dir = join(root, npub, decodeURIComponent(repo));
      if (!existsSync(dir)) { res.writeHead(404); res.end('not hosted here'); return true; }
      const env = { PATH: process.env.PATH, GIT_PROJECT_ROOT: root, GIT_HTTP_EXPORT_ALL: '1', PATH_INFO: `/${npub}/${decodeURIComponent(repo)}${rest}`, QUERY_STRING: u.search.slice(1), REQUEST_METHOD: req.method ?? 'GET', CONTENT_TYPE: String(req.headers['content-type'] ?? ''), REMOTE_ADDR: '127.0.0.1', GIT_CONFIG_NOSYSTEM: '1', HOME: root, GRASP_STATE: join(dir, 'grasp-state.json'), ...(req.headers['git-protocol'] ? { GIT_PROTOCOL: String(req.headers['git-protocol']) } : {}), ...(req.headers['content-encoding'] ? { HTTP_CONTENT_ENCODING: String(req.headers['content-encoding']) } : {}) };
      const cgi = spawn(BACKEND, [], { env });
      req.pipe(cgi.stdin);
      let head = Buffer.alloc(0), sent = false, err = '';
      cgi.stderr.on('data', (d) => { err += d; });
      cgi.stdout.on('data', (d: Buffer) => {
        if (sent) { res.write(d); return; }
        head = Buffer.concat([head, d]);
        const i = head.indexOf('\r\n\r\n'), j = i < 0 ? head.indexOf('\n\n') : -1;
        const cut = i >= 0 ? i : j; if (cut < 0) return;
        const hdr = head.subarray(0, cut).toString().split(/\r?\n/); const body = head.subarray(cut + (i >= 0 ? 4 : 2));
        let status = 200; const h: Record<string, string> = { 'access-control-allow-origin': '*' };
        for (const l of hdr) { const k = l.slice(0, l.indexOf(':')).trim(), v = l.slice(l.indexOf(':') + 1).trim(); if (/^status$/i.test(k)) status = parseInt(v, 10); else h[k] = v; }
        res.writeHead(status, h); res.write(body); sent = true;
      });
      cgi.on('close', (code) => {
        if (rest.endsWith('git-receive-pack')) pushes.push({ repo: `${npub}/${repo}`, ok: code === 0 && !/grasp:/.test(err) });
        if (!sent) { res.writeHead(500); res.end(err); } else res.end();
      });
      return true;
    },
  });
  const httpUrl = `http://127.0.0.1:${relay.port}`;
  return { ...relay, httpUrl, root, pushes, cloneUrl: (pubkey: string, id: string) => `${httpUrl}/${nip19.npubEncode(pubkey)}/${encodeURIComponent(id)}.git`,
    git: (pubkey: string, id: string, args: string[]) => execFileSync('git', ['-C', repoDir(pubkey, id), ...args], { encoding: 'utf8' }).trim() };
}
