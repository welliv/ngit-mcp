import { join } from 'node:path';
import { homedir } from 'node:os';

export interface Config {
  readOnly: boolean;          // default true: signing tools are not even registered
  lockdown: boolean;          // hide text from authors who are not maintainers / allow-listed
  allowNpubs: string[];
  repoAllowlist: string[] | null;
  ngitBin: string; gitBin: string;
  stateDir: string;
  maxAgeMs: number;           // memory hits older than this are refreshed in the background
  readTimeoutMs: number;
  signDeadlineMs: number;     // hard per-attempt deadline for a signing command
  waitMs: number;             // how long ngit_commit blocks before returning a pending job
  live: boolean;              // keep live relay subscriptions for cache invalidation
  allowLocalGit: boolean;     // let pr_diff fetch from http://127.0.0.1 (local GRASP)
  warm: string[];             // repos to pre-load at start-up
  signHome?: string;          // tests only: run signing commands with this HOME
  planTtlMs: number;
}

export function parseConfig(argv: string[], env: NodeJS.ProcessEnv = process.env): Config {
  const flag = (n: string) => argv.includes(`--${n}`);
  const vals = (n: string) => argv.flatMap((a, i) => a === `--${n}` && argv[i + 1] ? [argv[i + 1]!] : a.startsWith(`--${n}=`) ? [a.slice(n.length + 3)] : []);
  const num = (n: string, d: number) => { const v = vals(n).at(-1) ?? env[`NGIT_MCP_${n.toUpperCase().replace(/-/g, '_')}`]; const x = v ? Number(v) : d; return Number.isFinite(x) && x >= 0 ? x : d; };
  const list = (n: string) => vals(n).flatMap((v) => v.split(',')).map((s) => s.trim()).filter(Boolean);
  const allowSigning = flag('allow-signing') || env.NGIT_MCP_ALLOW_SIGNING === '1';
  const repoAllow = [...list('repo-allowlist'), ...(env.NGIT_MCP_REPO_ALLOWLIST?.split(',').filter(Boolean) ?? [])];
  return {
    readOnly: !allowSigning || flag('read-only'),
    lockdown: flag('lockdown') || env.NGIT_MCP_LOCKDOWN === '1',
    allowNpubs: list('allow-npub'),
    repoAllowlist: repoAllow.length ? repoAllow : null,
    ngitBin: env.NGIT_MCP_NGIT_BIN ?? 'ngit',
    gitBin: env.NGIT_MCP_GIT_BIN ?? 'git',
    stateDir: vals('state-dir').at(-1) ?? env.NGIT_MCP_STATE_DIR ?? join(homedir(), '.local/state/ngit-mcp'),
    maxAgeMs: num('max-age-ms', 30_000),
    readTimeoutMs: num('read-timeout-ms', 12_000),
    signDeadlineMs: num('sign-deadline-ms', 120_000),
    waitMs: num('wait-ms', 40_000),
    live: !flag('no-live') && env.NGIT_MCP_LIVE !== '0',
    warm: list('warm'),
    allowLocalGit: flag('allow-local-git') || env.NGIT_MCP_ALLOW_LOCAL_GIT === '1',
    ...(env.NGIT_MCP_SIGN_HOME ? { signHome: env.NGIT_MCP_SIGN_HOME } : {}),
    planTtlMs: num('plan-ttl-ms', 15 * 60_000),
  };
}
