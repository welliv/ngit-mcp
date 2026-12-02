// MCP tool surface.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { Reader, STATUSES, type Runner } from './reads.js';
import { Signer, type ActionInput } from './plan.js';
import { redact, assertEventId, assertLabel, shape, hexId, type Trust } from './safety.js';
import { run } from './run.js';
import type { Config } from './config.js';
import type { Pool, RepoRef } from './nostr.js';

export const VERSION = '0.1.0';
type Json = Record<string, unknown>;
export function text(v: unknown, isError = false) {
  return { content: [{ type: 'text' as const, text: redact(JSON.stringify(v, null, 2)) }], ...(isError ? { isError: true } : {}) };
}
export async function guard(fn: () => Promise<unknown>) {
  try { return text(await fn()); } catch (e) {
    const err = e as { code?: string; message?: string; retryable?: boolean };
    return text({ error: { code: err.code ?? 'internal', message: String(err.message ?? e), retryable: !!err.retryable } }, true);
  }
}

const repo = z.string().describe('nostr://<npub>/<relay>/<identifier> or naddr1...');
const fresh = z.boolean().optional().describe('force a network refresh instead of serving the live cache');
const RO = { readOnlyHint: true, openWorldHint: true } as const;

export function buildServer(cfg: Config, deps: { runner?: Runner; pool?: Pool } = {}) {
  const runner = deps.runner ?? run;
  const reader = new Reader(cfg, runner, deps.pool);
  const server = new McpServer({ name: 'ngit-mcp', version: VERSION });

  const read = (name: string, description: string, extra: z.ZodRawShape, fn: (a: Json & { repo: string; fresh?: boolean }, r: RepoRef, t: () => Promise<Trust>) => Promise<unknown>) =>
    server.registerTool(name, { description, inputSchema: { repo, ...extra, fresh }, annotations: RO },
      ((a: Json & { repo: string }) => guard(async () => {
        // fn starts its own fetch first; trust then joins it (single-flight) or runs alongside.
        const r = reader.ref(a.repo); let tp: Promise<Trust> | undefined; const t = () => (tp ??= reader.trust(r));
        const res = fn(a, r, t); t(); return res;
      })) as never);
  const meta = (m: Record<string, unknown>) => ({ _meta: m });

  read('ngit_repo', 'Repository metadata: name, maintainers (confirmed/invited), git servers, health, default branch tip.', {}, async (a, r, t) => {
    const { out, meta: m } = await reader.ngit(r, 'repo', [], a.fresh);
    const d = out.data as Json;
    return { ...(shape(d, String(d.selected_maintainer ?? ''), await t()) as Json), ...meta(m) };
  });
  const type = z.enum(['pr', 'issue']);
  read('ngit_list', 'List pull requests or issues (default: open + draft). Text written by others is wrapped in <untrusted> tags.',
    { type, status: z.array(z.enum(STATUSES)).optional(), label: z.string().optional(), author: z.string().optional().describe('npub filter') }, async (a, r, t) => {
      const args = [...(Array.isArray(a.status) && a.status.length ? [`--status=${[...new Set(a.status)].join(',')}`] : []), ...(a.label ? [`--label=${assertLabel(String(a.label))}`] : [])];
      const { out, meta: m } = await reader.ngit(r, `${a.type as 'pr' | 'issue'} list`, args, a.fresh);
      const items = (out.data as Json[]).filter((i) => !a.author || i.author === a.author);
      return { items: shape(items, '', await t()), count: items.length, ...meta(m) };
    });
  read('ngit_get', 'One PR or issue with its full comment thread (PRs include CI results in `ci`).', { type, id: z.string().describe('nevent1... or 64-hex') }, async (a, r, t) => {
    const { out, meta: m } = await reader.ngit(r, `${a.type as 'pr' | 'issue'} view`, [assertEventId(String(a.id)), '--comments'], a.fresh);
    return { ...(shape(out.data, '', await t()) as Json), ...meta(m) };
  });

  server.registerTool('ngit_pr_diff', { description: 'The code change of a PR: diffstat + unified diff (merge-base..tip), fetched from its git servers.', inputSchema: { repo, id: z.string(), max_bytes: z.number().int().min(1000).max(2_000_000).optional() }, annotations: RO },
    ({ repo: rp, id, max_bytes }) => guard(async () => {
      const r = reader.ref(rp);
      const [d, t] = await Promise.all([reader.prDiff(r, id, max_bytes), reader.trust(r)]);
      return shape(d, d.author, t);
    }));

  server.registerTool('ngit_activity', { description: 'What happened since a time: new PRs/issues, comments, status changes, PR updates (live). Use to watch for replies.', inputSchema: { repo, since: z.number().int().optional().describe('unix seconds; default: last 7 days'), id: z.string().optional().describe('only activity on this PR/issue') }, annotations: RO },
    ({ repo: rp, since, id }) => guard(async () => {
      const r = reader.ref(rp);
      const [idx, t] = await Promise.all([reader.index(r), reader.trust(r)]);
      if (Date.now() / 1000 - idx.lastSync > cfg.maxAgeMs / 1000) await idx.sync();
      const root = id ? hexId(assertEventId(id)) : undefined;
      const ev = idx.activity(since ?? Math.floor(Date.now() / 1000) - 7 * 86400, root);
      return { events: shape(ev, '', t), count: ev.length, relays: idx.relays };
    }));

  let signer: Signer | undefined;
  if (!cfg.readOnly) {
    signer = new Signer(reader, runner);
    const s = signer;
    const action = z.discriminatedUnion('action', [
      z.object({ action: z.literal('pr_open'), repo, checkout: z.string(), base: z.string().describe('commits base..HEAD are proposed'), subject: z.string(), description: z.string(), target_branch: z.string().optional() }),
      z.object({ action: z.literal('pr_update'), repo, checkout: z.string(), base: z.string(), pr: z.string() }),
      z.object({ action: z.literal('comment'), repo, on: z.enum(['pr', 'issue']), id: z.string(), body: z.string(), reply_to: z.string().optional() }),
      z.object({ action: z.literal('issue_create'), repo, subject: z.string(), body: z.string(), labels: z.array(z.string()).optional() }),
      z.object({ action: z.literal('status'), repo, on: z.enum(['pr', 'issue']), id: z.string(), to: z.enum(['close', 'reopen', 'draft', 'ready', 'resolved', 'applied']), reason: z.string().optional() }),
      z.object({ action: z.literal('label'), repo, on: z.enum(['pr', 'issue']), id: z.string(), labels: z.array(z.string()) }),
      z.object({ action: z.literal('merge'), repo, checkout: z.string(), pr: z.string() }),
    ]);
    server.registerTool('ngit_plan', { description: 'Step 1 of 2 for ANY write. Builds an exact plan (who signs, what text, which commits, the exact command) and returns a token. Publishes NOTHING. Show the plan to the user before ngit_commit.', inputSchema: { request: action }, annotations: { readOnlyHint: true, openWorldHint: false } },
      ({ request }) => guard(async () => { const { token, plan } = await s.plan(request as ActionInput); return { token, signer: plan.signer, repo: plan.repo, preview: plan.preview, commands: plan.steps.map((x) => [x.bin, ...x.args]), expires_in_s: Math.round(cfg.planTtlMs / 1000), next: 'Ask the user to approve, then call ngit_commit with this token. Their signer app will also ask.' }; }));
    server.registerTool('ngit_commit', { description: 'Step 2 of 2: execute a plan by token. Signs with the user\'s own signer (they approve on their device) and publishes publicly. Irreversible. Never retries by itself; calling it again with the same token reports progress and never publishes twice.', inputSchema: { token: z.string(), wait_ms: z.number().int().min(0).max(55_000).optional() }, annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true } },
      ({ token, wait_ms }) => guard(() => s.commit(token, wait_ms)));
  }
  return { server, reader, signer };
}
