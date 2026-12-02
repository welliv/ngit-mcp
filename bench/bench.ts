// End-to-end latency of every read tool through a real MCP stdio client.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const REPO = 'nostr://npub1m5tu2t8fynfw46hcm779qtnltt74uc6fzmf6t0l2zxwsy5uutens6mxx2f/relay.ngit.dev/routstrd-pro';
const PR = 'nevent1qqsxr46386t7qhma9z629mnnyjtp2psw8pkr6mh2qlg0znw627g832cpz3mhxue69uhhyetvv9ujumn8d96zuer9wcwax52j';
const ISSUE = 'nevent1qqswgnc26l7wl6sf69dshddu85flupjgxx9f3n9k9ghq7xzry9ert3gpz3mhxue69uhhyetvv9ujumn8d96zuer9wclxpldq';
const N = Number(process.env.N ?? 50);
const extra = (process.env.ARGS ?? '').split(' ').filter(Boolean);
const state = mkdtempSync(join(tmpdir(), 'ngit-mcp-bench-'));
const t = new StdioClientTransport({ command: 'node', args: ['dist/index.js', '--state-dir', state, ...extra], env: { ...process.env, PATH: `${process.env.HOME}/.local/bin:${process.env.PATH}` } as Record<string, string>, stderr: 'ignore' });
const c = new Client({ name: 'bench', version: '0' });
await c.connect(t);
if (process.env.WARM_WAIT) await new Promise((r) => setTimeout(r, Number(process.env.WARM_WAIT)));
const calls: Array<[string, Record<string, unknown>]> = [
  ['ngit_repo', { repo: REPO }],
  ['ngit_list', { repo: REPO, type: 'pr', status: ['open', 'draft', 'closed', 'applied'] }],
  ['ngit_get', { repo: REPO, type: 'pr', id: PR }],
  ['ngit_list', { repo: REPO, type: 'issue' }],
  ['ngit_get', { repo: REPO, type: 'issue', id: ISSUE }],
  ['ngit_pr_diff', { repo: REPO, id: PR }],
  ['ngit_activity', { repo: REPO, since: 0 }],
];
const q = (xs: number[], p: number) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(p * xs.length))]!;
const rows: string[] = [];
for (const [name, args] of calls) {
  const t0 = performance.now();
  const r = await c.callTool({ name, arguments: args });
  const cold = performance.now() - t0;
  if (r.isError) { rows.push(`${name}\tERROR ${JSON.stringify(r.content).slice(0, 300)}`); continue; }
  const warm: number[] = [];
  for (let i = 0; i < N; i++) { const s = performance.now(); await c.callTool({ name, arguments: args }); warm.push(performance.now() - s); }
  const fr: number[] = [];
  if (name !== 'ngit_pr_diff' && name !== 'ngit_activity') for (let i = 0; i < 3; i++) { const s = performance.now(); await c.callTool({ name, arguments: { ...args, fresh: true } }); fr.push(performance.now() - s); }
  rows.push(`${name}${args.type ? `(${args.type})` : ''}\tcold=${cold.toFixed(0)}ms\twarm_p50=${q(warm, 0.5).toFixed(2)}ms\twarm_p99=${q(warm, 0.99).toFixed(2)}ms${fr.length ? `\tfresh_p50=${q(fr, 0.5).toFixed(0)}ms` : ''}`);
}
console.log(rows.join('\n'));
await c.close();
