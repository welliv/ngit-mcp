// MCP tool surface.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { Reader, ToolError, shapeItem, listArgs, STATUSES, type Runner } from './reads.js';
import { Signer, type ActionInput } from './plan.js';
import { redact, InputError, untrusted, assertEventId, wrap } from './safety.js';
import { run } from './run.js';
import type { Config } from './config.js';
import type { Pool } from './nostr.js';

export const VERSION = '0.1.0';
type Json = Record<string, unknown>;
export function text(v: unknown, isError = false) {
  return { content: [{ type: 'text' as const, text: redact(JSON.stringify(v, null, 2)) }], ...(isError ? { isError: true } : {}) };
}
export async function guard(fn: () => Promise<unknown>) {
  try { return text(await fn()); } catch (e) {
    const err = e as ToolError & InputError;
    return text({ error: { code: err.code ?? 'internal', message: String(err.message ?? e), retryable: !!err.retryable } }, true);
  }
}
function unwrap(out: { ok: boolean; data?: unknown; error?: { code: string; message: string }; warnings: string[] }) {
  if (!out.ok) throw new ToolError(out.error!.code, out.error!.message, out.error!.code === 'relay_unreachable');
  return out.data;
}

const repo = z.string().describe('nostr://<npub>/<relay>/<identifier> or naddr1...');
const fresh = z.boolean().optional().describe('force a network refresh instead of serving the live cache');
const RO = { readOnlyHint: true, openWorldHint: true } as const;

export function buildServer(cfg: Config, deps: { runner?: Runner; pool?: Pool } = {}) {
  const runner = deps.runner ?? run;
  const reader = new Reader(cfg, runner, deps.pool);
  const server = new McpServer({ name: 'ngit-mcp', version: VERSION });

  server.registerTool('ngit_repo', { description: 'Repository metadata: name, maintainers (confirmed/invited), git servers, health, default branch tip.', inputSchema: { repo, fresh }, annotations: RO },
    ({ repo: rp, fresh: f }) => guard(async () => {
      const r = reader.ref(rp);
      const { out, meta } = await reader.ngit(r, 'repo', [], f);
      const t = await reader.trust(r);
      const d = unwrap(out) as Json;
      return { ...d, description: untrusted(String(d.description ?? ''), String(d.selected_maintainer ?? ''), t), _meta: meta };
    }));

  for (const kind of ['pr', 'issue'] as const) {
    server.registerTool(`ngit_${kind}_list`, { description: `List ${kind === 'pr' ? 'pull requests' : 'issues'} (default: open + draft). Text written by others is wrapped in <untrusted> tags.`, inputSchema: { repo, status: z.array(z.enum(STATUSES)).optional(), label: z.string().optional(), author: z.string().optional().describe('npub filter'), fresh }, annotations: RO },
      ({ repo: rp, status, label, author, fresh: f }) => guard(async () => {
        const r = reader.ref(rp);
        const [{ out, meta }, t] = await Promise.all([reader.ngit(r, `${kind} list`, listArgs(status, label), f), reader.trust(r)]);
        const items = (unwrap(out) as Json[]).filter((i) => !author || i.author === author);
        return { items: items.map((i) => shapeItem(i as never, t)), count: items.length, _meta: meta };
      }));
    server.registerTool(`ngit_${kind}_get`, { description: `One ${kind} with its comment thread${kind === 'pr' ? ' and CI' : ''}.`, inputSchema: { repo, id: z.string().describe('nevent1... or 64-hex'), fresh }, annotations: RO },
      ({ repo: rp, id, fresh: f }) => guard(async () => {
        const r = reader.ref(rp);
        const [{ out, meta }, t] = await Promise.all([reader.ngit(r, `${kind} view`, [assertEventId(id), '--comments'], f), reader.trust(r)]);
        return { ...shapeItem(unwrap(out) as never, t), _meta: meta };
      }));
  }

  server.registerTool('ngit_ci_status', { description: 'CI results for a PR or commit, with the trust context of each signer. Read ci.state / ci.conclusion.', inputSchema: { repo, target: z.string().describe('PR nevent or commit id'), fresh }, annotations: RO },
    ({ repo: rp, target, fresh: f }) => guard(async () => {
      const r = reader.ref(rp);
      if (!/^[0-9a-f]{7,64}$/.test(target)) assertEventId(target);
      const { out, meta } = await reader.ngit(r, 'ci status', [target], f);
      return { ...(unwrap(out) as Json), _meta: meta };
    }));

  server.registerTool('ngit_pr_diff', { description: 'The code change of a PR: diffstat + unified diff (merge-base..tip), fetched from its git servers.', inputSchema: { repo, id: z.string(), max_bytes: z.number().int().min(1000).max(2_000_000).optional() }, annotations: RO },
    ({ repo: rp, id, max_bytes }) => guard(async () => {
      const r = reader.ref(rp);
      const [d, t] = await Promise.all([reader.prDiff(r, id, max_bytes), reader.trust(r)]);
      return { ...d, patch: untrusted(d.patch, d.author, t) };
    }));

  server.registerTool('ngit_activity', { description: 'What happened since a time: new PRs/issues, comments, status changes, PR updates (live). Use to watch for replies.', inputSchema: { repo, since: z.number().int().optional().describe('unix seconds; default: last 7 days'), id: z.string().optional().describe('only activity on this PR/issue') }, annotations: RO },
    ({ repo: rp, since, id }) => guard(async () => {
      const r = reader.ref(rp);
      const [idx, t] = await Promise.all([reader.index(r), reader.trust(r)]);
      if (Date.now() / 1000 - idx.lastSync > cfg.maxAgeMs / 1000) await idx.sync();
      const root = id ? (await import('./safety.js')).hexId(assertEventId(id)) : undefined;
      const ev = idx.activity(since ?? Math.floor(Date.now() / 1000) - 7 * 86400, root);
      return { events: ev.map((e) => ({ ...e, content: untrusted(e.content, e.author, t), ...(e.subject ? { subject: untrusted(e.subject, e.author, t) } : {}) })), count: ev.length, relays: idx.relays };
    }));

  let signer: Signer | undefined;
  if (!cfg.readOnly) {
    signer = new Signer(reader, runner);
    const s = signer;
    server.registerTool('ngit_whoami', { description: 'Which Nostr identity would sign (npub + backend). Never returns secrets.', inputSchema: {}, annotations: RO },
      () => guard(async () => { const w = await s.whoami(reader.cfg.stateDir); return { npub: w.npub }; }));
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
    server.registerTool('ngit_commit', { description: 'Step 2 of 2: execute a plan by token. Signs with the user\'s own signer (they approve on their device) and publishes publicly. Irreversible. Never retries by itself.', inputSchema: { token: z.string(), wait_ms: z.number().int().min(0).max(55_000).optional() }, annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true } },
      ({ token, wait_ms }) => guard(() => s.commit(token, wait_ms)));
    server.registerTool('ngit_job', { description: 'Status of a signing job started by ngit_commit.', inputSchema: { job_id: z.string() }, annotations: RO },
      ({ job_id }) => guard(async () => s.job(job_id)));
  }
  void wrap;
  return { server, reader, signer };
}
