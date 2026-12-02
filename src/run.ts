// Process execution: no shell, hard deadlines, isolated environments.
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

export interface RunResult { code: number | null; stdout: string; stderr: string; timedOut: boolean; ms: number; }
export interface RunOpts { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; maxBytes?: number; }

/** Spawn `bin args` (never through a shell). Kills the whole process group on deadline. */
export function run(bin: string, args: readonly string[], o: RunOpts): Promise<RunResult> {
  const t0 = performance.now();
  const max = o.maxBytes ?? 32 * 1024 * 1024;
  return new Promise((resolve) => {
    const p = spawn(bin, args as string[], { cwd: o.cwd, env: o.env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    let out = '', err = '', timedOut = false, done = false;
    p.stdout.setEncoding('utf8').on('data', (d: string) => { if (out.length < max) out += d; });
    p.stderr.setEncoding('utf8').on('data', (d: string) => { if (err.length < max) err += d; });
    const kill = (sig: NodeJS.Signals) => { try { if (p.pid) process.kill(-p.pid, sig); } catch { /* gone */ } };
    const timer = setTimeout(() => { timedOut = true; kill('SIGTERM'); setTimeout(() => kill('SIGKILL'), 2000).unref(); }, o.timeoutMs);
    const finish = (code: number | null) => {
      if (done) return; done = true; clearTimeout(timer);
      resolve({ code, stdout: out, stderr: err, timedOut, ms: performance.now() - t0 });
    };
    p.on('error', (e) => { err += String(e); finish(127); });
    p.on('close', (code) => finish(code));
  });
}

const PASS_ENV = ['PATH', 'LANG', 'LC_ALL', 'TZ', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY'];

/** Environment for READ commands: a private HOME with no keys, no signer socket, no
 * user git config. A read can therefore never reach a signer, even if ngit wanted to. */
export function readEnv(stateDir: string, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const home = join(stateDir, 'read-home');
  const gitconfig = join(stateDir, 'read-gitconfig');
  if (!existsSync(gitconfig)) {
    mkdirSync(home, { recursive: true });
    writeFileSync(gitconfig, '[nostr]\n\tsigner-socket = false\n[user]\n\tname = ngit-mcp-reader\n\temail = reader@invalid\n');
  }
  const env: NodeJS.ProcessEnv = {};
  for (const k of Object.keys(base)) if (PASS_ENV.includes(k) || /^NGIT_(RELAY|HTTP)_[A-Z_]+$/.test(k)) env[k] = base[k];
  Object.assign(env, {
    HOME: home, XDG_CONFIG_HOME: join(home, '.config'), XDG_DATA_HOME: join(home, '.local/share'),
    XDG_CACHE_HOME: join(home, '.cache'), GIT_CONFIG_GLOBAL: gitconfig, GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0', NGIT_SECRET_STORAGE: 'file',
  });
  return env;
}

/** Environment for SIGNING commands: the user's own environment (their ngit login),
 * minus variables that could inject a key we did not intend to use. */
export function signEnv(base: NodeJS.ProcessEnv = process.env, homeOverride?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base, GIT_TERMINAL_PROMPT: '0' };
  for (const k of Object.keys(env)) if (/NSEC|NBUNKSEC|BUNKER/i.test(k)) delete env[k];
  if (homeOverride) Object.assign(env, { HOME: homeOverride, XDG_CONFIG_HOME: join(homeOverride, '.config'), XDG_DATA_HOME: join(homeOverride, '.local/share'), XDG_CACHE_HOME: join(homeOverride, '.cache'), GIT_CONFIG_GLOBAL: join(homeOverride, '.gitconfig'), GIT_CONFIG_NOSYSTEM: '1' });
  return env;
}

// ---------- ngit output parsing ----------
export interface Progress { type?: string; id?: string; state?: string; operation?: string; details?: Record<string, unknown>; message?: string; level?: string; [k: string]: unknown; }

/** stdout is one JSON document. Returns undefined if it is not valid JSON. */
export function parseStdout(stdout: string): unknown {
  const s = stdout.trim();
  if (!s) return undefined;
  try { return JSON.parse(s); } catch { return undefined; }
}
/** stderr is JSON Lines mixed with plain git/subprocess text. Never throws. */
export function parseStderr(stderr: string): { events: Progress[]; text: string[] } {
  const events: Progress[] = [], text: string[] = [];
  for (const line of stderr.split(/\r?\n/)) {
    const l = line.trim();
    if (!l) continue;
    if (l.startsWith('{')) {
      try { const v = JSON.parse(l); if (v && typeof v === 'object' && !Array.isArray(v)) { events.push(v as Progress); continue; } } catch { /* plain */ }
    }
    text.push(l);
  }
  return { events, text };
}

export type ErrorCode =
  | 'signer_timeout' | 'signer_rejected' | 'signer_unavailable' | 'deadline_exceeded'
  | 'relay_unreachable' | 'git_server_rejected' | 'not_a_git_repo' | 'not_found'
  | 'not_maintainer' | 'ambiguous_repo' | 'invalid_input' | 'ngit_missing' | 'ngit_error';
export const RETRYABLE: ReadonlySet<ErrorCode> = new Set(['signer_timeout', 'signer_unavailable', 'deadline_exceeded', 'relay_unreachable']);

export interface Outcome { ok: boolean; data?: unknown; error?: { code: ErrorCode; message: string }; warnings: string[]; }

const RULES: Array<[RegExp, ErrorCode]> = [
  [/failed to find a git repository|not a git repository|could not find repository/i, 'not_a_git_repo'],
  [/(signer|bunker|nip-?46|remote sign|nostr connect).{0,80}(time[d]?[ -]?out|no (response|reply)|did not respond|timeout)|(time[d]?[ -]?out|timeout).{0,80}(signer|bunker|nip-?46|signature)/is, 'signer_timeout'],
  [/(signer|bunker|signature).{0,60}(reject|denied|declined|refused)|(reject|denied|declined).{0,40}(sign)/is, 'signer_rejected'],
  [/(no|missing) (signer|account|login)|not logged in|signer (is )?(locked|unavailable)|login required/i, 'signer_unavailable'],
  [/not (a|an authorised|an authorized) maintainer|only (the )?(author|maintainers?)|permission denied/i, 'not_maintainer'],
  [/ambiguous/i, 'ambiguous_repo'],
  [/couldn't find|could not find|not found|no such/i, 'not_found'],
  [/invalid (id|input|argument)|unexpected argument|error: (the argument|unrecognized)/i, 'invalid_input'],
  [/(all|every) relays? (failed|unreachable)|failed to (publish|send) to any relay|no relays? (accepted|reachable)/i, 'relay_unreachable'],
  [/(rejected|failed to push|remote rejected|pre-receive hook declined)/i, 'git_server_rejected'],
];
/** Non-fatal notices worth surfacing, e.g. a mirror that already holds the ref. */
const WARN: Array<[RegExp, string]> = [
  [/reference already exists/i, 'already_present: a git server already holds this ref (idempotent, not an error)'],
  [/not connected|connection (refused|reset|closed)|timed out|timeout/i, 'relay_degraded: at least one relay or server did not respond'],
];

export function classify(r: RunResult): Outcome {
  const data = parseStdout(r.stdout);
  const { events, text } = parseStderr(r.stderr);
  const blob = [r.stderr, typeof data === 'object' && data && 'error' in data ? String((data as { error: unknown }).error) : ''].join('\n');
  const warnings = new Set<string>();
  for (const [re, w] of WARN) if (re.test(blob)) warnings.add(w);
  for (const e of events) {
    const f = (e.details as { failed?: unknown } | undefined)?.failed;
    if (typeof f === 'number' && f > 0) warnings.add(`relay_degraded: ${f} relay check(s) failed during ${e.operation ?? e.id ?? 'operation'}`);
  }
  const status = typeof data === 'object' && data && !Array.isArray(data) ? (data as { command_status?: unknown }).command_status : undefined;
  if (r.timedOut) return { ok: false, error: { code: 'deadline_exceeded', message: 'command exceeded its deadline and was stopped' }, warnings: [...warnings] };
  if (r.code === 127 && /ENOENT/.test(r.stderr)) return { ok: false, error: { code: 'ngit_missing', message: 'ngit (or git) binary not found on PATH' }, warnings: [] };
  if (r.code === 0 && status !== 'error' && data !== undefined) return { ok: true, data, warnings: [...warnings] };
  if (r.code === 0 && data === undefined && status === undefined) return { ok: true, data: null, warnings: [...warnings] };
  let code: ErrorCode = 'ngit_error';
  for (const [re, c] of RULES) if (re.test(blob)) { code = c; break; }
  const message = (typeof data === 'object' && data && 'error' in data ? String((data as { error: unknown }).error) : text.slice(-5).join('\n')) || `exit ${r.code}`;
  return { ok: false, error: { code, message: message.slice(0, 2000) }, warnings: [...warnings] };
}
