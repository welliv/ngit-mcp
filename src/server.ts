// MCP tool surface.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { Reader, STATUSES, type Runner } from './reads.js';
import { Signer, type ActionInput } from './plan.js';
import { redact, assertEventId, assertLabel, shape, hexId, type Trust } from './safety.js';
import { run } from './run.js';
import { Connector, qrPng, qrText, openUrl, type State } from './connect.js';
import type { Config } from './config.js';
import type { Pool, RepoRef } from './nostr.js';

export const VERSION = '0.1.0';
type Json = Record<string, unknown>;
/** Every byte is redacted, except `keep`: the one pairing code we generated to show the user. */
export function text(v: unknown, isError = false, keep?: string) {
  let t = JSON.stringify(v, null, 2);
  const k = keep ? JSON.stringify(keep).slice(1, -1) : undefined;
  if (k) t = t.split(k).join('\u0000KEEP\u0000');
  t = redact(t);
  if (k) t = t.split('\u0000KEEP\u0000').join(k);
  return { content: [{ type: 'text' as const, text: t }], ...(isError ? { isError: true } : {}) };
}
export async function guard(fn: () => Promise<unknown>) {
  try { return text(await fn()); } catch (e) {
    const err = e as { code?: string; message?: string; retryable?: boolean };
    return text({ error: { code: err.code ?? 'internal', message: String(err.message ?? e), retryable: !!err.retryable } }, true);
  }
}

const repo = z.string().describe('nostr://<npub or name@domain>/<relay>/<identifier>, or naddr1...');
const fresh = z.boolean().optional().describe('force a network refresh instead of serving the live cache');
const RO = { readOnlyHint: true, openWorldHint: true } as const;

export function buildServer(cfg: Config, deps: { runner?: Runner; pool?: Pool; fetch?: typeof fetch; open?: (url: string) => Promise<boolean> } = {}) {
  const runner = deps.runner ?? run;
  const reader = new Reader(cfg, runner, deps.pool, deps.fetch);
  const server = new McpServer({ name: 'ngit-mcp', version: VERSION }, cfg.neverSign ? {} : { instructions: 'Reading needs no setup. To post anything for the user (PR, comment, issue), call ngit_connect first if ngit_plan is not listed; it shows them how to connect, or sets up a new Nostr account, in the chat.' });

  const read = (name: string, description: string, extra: z.ZodRawShape, fn: (a: Json & { repo: string; fresh?: boolean }, r: RepoRef, t: () => Promise<Trust>) => Promise<unknown>) =>
    server.registerTool(name, { description, inputSchema: { repo, ...extra, fresh }, annotations: RO },
      ((a: Json & { repo: string }) => guard(async () => {
        // fn starts its own fetch first; trust then joins it (single-flight) or runs alongside.
        const r = await reader.ref(a.repo); let tp: Promise<Trust> | undefined; const t = () => (tp ??= reader.trust(r));
        const res = fn(a, r, t); t().catch(() => { /* fn reports its own errors; never leave this unhandled */ }); return res;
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

  read('ngit_pr_diff', 'The code change of a PR: diffstat + unified diff (merge-base..tip), fetched from its git servers.', { id: z.string(), max_bytes: z.number().int().min(1000).max(2_000_000).optional() }, async (a, r, t) => {
    const d = await reader.prDiff(r, String(a.id), a.max_bytes as number | undefined);
    return shape(d, d.author, await t());
  });
  read('ngit_activity', 'What happened since a time: new PRs/issues, comments, status changes, PR updates (live). Use to watch for replies.', { since: z.number().int().optional().describe('unix seconds; default: last 7 days'), id: z.string().optional().describe('only activity on this PR/issue') }, async (a, r, t) => {
    const idx = await reader.index(r);
    if (a.fresh || Date.now() / 1000 - idx.lastSync > cfg.maxAgeMs / 1000) await idx.sync();
    const ev = idx.activity((a.since as number | undefined) ?? Math.floor(Date.now() / 1000) - 7 * 86400, a.id ? hexId(assertEventId(String(a.id))) : undefined);
    return { events: shape(ev, '', await t()), count: ev.length, relays: idx.relays };
  });

  let signer: Signer | undefined, connector: Connector | undefined;
  if (!cfg.neverSign) {
    signer = new Signer(reader, runner);
    const s = signer;
    const gated: Array<{ enable(): void; disable(): void }> = [];
    // Signing stays off until the user pairs a signer in THIS session (a physical act no
    // prompt injection can perform), unless the operator passed --allow-signing.
    let shown: string | undefined, renewals = 0;
    const c = connector = new Connector(cfg, runner, () => gated.forEach((t) => t.enable()));
    server.registerTool('ngit_connect', { description: 'Connect the user\'s Nostr identity. Call with no arguments, show `say` (and the QR, or `qr_text` if you cannot show images), then wait_s=50 until connected. For a new user, pass their name and email (both required; pass whichever they gave, `say` asks for the rest), show them the page link, then wait_s=50 until connected. Never ask for, accept or repeat an nsec.',
      inputSchema: { wait_s: z.number().int().min(0).max(55).optional(), bunker: z.string().optional().describe('a bunker:// link the user pasted'),
        new_user: z.boolean().optional().describe('they said they are new but gave no name or email'), name: z.string().optional().describe('new user: what people should call them'), email: z.string().optional().describe('new user: their email (required, the backup is sent there)'),
        confirm: z.boolean().optional().describe('only when the user said yes to state "confirm"'), backup: z.boolean().optional().describe('they want to back up or move their key'),
        restart: z.boolean().optional().describe('new code / switch account / make a new account anyway'), use_git_config: z.boolean().optional().describe('only after the user agreed, when state is no_keychain') },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true } },
      async (a) => {
        try {
          const local = await c.localPage();
          // A newcomer's answers are remembered until the wizard starts, so any follow-up can omit what
          // they already said. restart with neither drops them (they changed their mind).
          if (a.restart && a.name === undefined && a.email === undefined) c.pending = {};
          if (a.name !== undefined) c.pending.name = Connector.checkName(a.name);
          const email = a.email?.trim();
          if (email !== undefined && EMAIL.test(email)) c.pending.email = email;
          const already = c.st.state === 'connected' && c.st.paired && !a.restart;
          // a leftover answer after they scanned instead must not start a new wizard
          if (!already && (a.new_user || a.name !== undefined || email !== undefined)) {
            // The backup is mandatory and needs a page on this computer; a hosted agent has none.
            if (!local) { c.pending = {}; return text({ state: 'unavailable', say: 'I can\'t set up a new account from here: the backup step needs a page on your own computer. Create an account in a signer app such as Amber or nsec.app, then scan the code.', next: 'Call ngit_connect with no arguments to show the QR.' }); }
            const { name, email: mail } = c.pending;
            if (!name) return text({ state: 'question', say: mail || email !== undefined ? 'What should people call you?' : 'Your name and email?', next: 'Call ngit_connect with what they gave: name and/or email.' });
            if (!mail) return text({ state: 'question', say: email === undefined ? 'Email for your backup?' : /^(skip|no|)$/i.test(email) ? 'I need your email: your encrypted backup goes there, and it\'s the only way back in if you lose this device. What is it?' : 'That email doesn\'t look right. Try again.', next: 'Call ngit_connect with email=<their answer>.' });
            const prior = await c.whoami().catch(() => undefined);
            if (prior && !a.restart && c.unfinished()?.npub !== prior.npub) return text({ state: 'exists', npub: prior.npub, say: `This computer already has a Nostr account: ${who(prior)}. Use it, or make a new one?`, next: 'Use it: call ngit_connect with no arguments. New one: call again with restart=true.' });
            c.begin(name, mail, prior && !a.restart ? prior.npub : undefined);
            c.pending = {};
            const opened = cfg.openBrowser && await (deps.open ?? openUrl)(`${local}backup`).catch(() => false);
            return await onboardView(c, c.st, opened ? 'opened' : 'new', local);
          }
          if (a.backup) {
            const w = c.st.state === 'connected' ? c.st : await c.whoami().catch(() => undefined);
            return text({ state: 'backup', say: !w?.localKey ? 'Your key lives in your signer app, so back it up there.'
              : local ? `Open ${local}backup to make a fresh backup of your key.` : 'Your key is on the machine running me. To move it to your phone, run "ngit account export-keys" there.' });
          }
          const before = c.st.state === 'waiting' ? c.st.uri : undefined;
          let st = await c.connect({ ...(a.bunker ? { bunker: a.bunker } : {}), waitMs: (a.wait_s ?? 0) * 1000, restart: !!a.restart, useGitConfig: !!a.use_git_config, confirm: !!a.confirm });
          const expired = st.state === 'failed' && st.code === 'signer_timeout';
          renewals = a.wait_s ? renewals + (expired ? 1 : 0) : 0;
          // fresh code in the same turn, but stop after three unanswered codes (they walked away)
          if (expired && renewals > 2) return text({ state: 'paused', say: 'No rush. Say "connect" when you\'re ready.' });
          if (expired) st = await c.connect({ restart: true });
          const fresh = st.state === 'waiting' && st.uri !== shown;
          if (st.state === 'waiting') shown = st.uri;
          return await onboardView(c, st, fresh ? (a.wait_s && (before || expired) ? 'renewed' : 'new') : 'same', local);
        } catch (e) { const err = e as { code?: string; message?: string }; return text({ state: 'failed', code: err.code ?? 'internal', say: String(err.message ?? e) }, true); }
      });
    const action = z.discriminatedUnion('action', [
      z.object({ action: z.literal('pr_open'), repo, checkout: z.string(), base: z.string().describe('commits base..HEAD are proposed'), subject: z.string(), description: z.string(), target_branch: z.string().optional() }),
      z.object({ action: z.literal('pr_update'), repo, checkout: z.string(), base: z.string(), pr: z.string() }),
      z.object({ action: z.literal('comment'), repo, on: z.enum(['pr', 'issue']), id: z.string(), body: z.string(), reply_to: z.string().optional() }),
      z.object({ action: z.literal('issue_create'), repo, subject: z.string(), body: z.string(), labels: z.array(z.string()).optional() }),
      z.object({ action: z.literal('status'), repo, on: z.enum(['pr', 'issue']), id: z.string(), to: z.enum(['close', 'reopen', 'draft', 'ready', 'resolved', 'applied']), reason: z.string().optional() }),
      z.object({ action: z.literal('label'), repo, on: z.enum(['pr', 'issue']), id: z.string(), labels: z.array(z.string()) }),
      z.object({ action: z.literal('merge'), repo, checkout: z.string(), pr: z.string() }),
    ]);
    gated.push(server.registerTool('ngit_plan', { description: 'Step 1 of 2 for ANY write. Builds an exact plan (who signs, what text, which commits, the exact command) and returns a token. Publishes NOTHING. Show the plan to the user before ngit_commit.', inputSchema: { request: action }, annotations: { readOnlyHint: true, openWorldHint: false } },
      ({ request }) => guard(async () => { const { token, plan } = await s.plan(request as ActionInput); return { token, signer: plan.signer, repo: plan.repo, preview: plan.preview, commands: plan.steps.map((x) => [x.bin, ...x.args]), expires_in_s: Math.round(cfg.planTtlMs / 1000), next: 'Ask the user to approve, then call ngit_commit with this token. Their signer app will also ask.' }; })));
    gated.push(server.registerTool('ngit_commit', { description: 'Step 2 of 2: execute a plan by token. Signs with the user\'s signer (a signer app asks them on their device; a key created here signs without asking, so only commit what they approved) and publishes publicly. Irreversible. Never retries by itself; calling it again with the same token reports progress and never publishes twice.', inputSchema: { token: z.string(), wait_ms: z.number().int().min(0).max(55_000).optional() }, annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true } },
      ({ token, wait_ms }) => guard(() => s.commit(token, wait_ms))));
    if (cfg.readOnly) gated.forEach((t) => t.disable());
  }
  return { server, reader, signer, connector };
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const who = (s: { npub: string; name?: string }) => { const short = `${s.npub.slice(0, 10)}…${s.npub.slice(-4)}`; return s.name ? `${s.name} (${short})` : short; };

/** What the user sees. Every sentence earns its place; the agent shows `say` verbatim. */
async function onboardView(c: Connector, st: State, view: 'new' | 'renewed' | 'same' | 'opened', local: string | undefined) {
  if (st.state === 'backup') return text({ state: 'backup', say: view === 'opened' ? `Last step: I opened your browser. Not there? ${local}backup` : `${view === 'same' ? 'Still waiting for your backup:' : 'Last step:'} open ${local}backup`,
    next: 'Show `say`, then call ngit_connect with wait_s=50 until connected.' });
  if (st.state === 'connected' && st.created) return text({ state: 'connected', npub: st.npub, name: st.name, say: `\u2713 You're on Nostr as ${who(st)}. Nothing is posted until you approve it.` });
  if (st.state === 'connected') return text({ state: 'connected', npub: st.npub, ...(st.name ? { name: st.name } : {}),
    say: st.paired ? `\u2713 Connected as ${who(st)}. Nothing is posted until you approve it. Not you? Say "switch account".` : `You're already connected as ${who(st)}.` });
  if (st.state === 'confirm') return text({ state: 'confirm', npub: st.npub, say: `You're signed in as ${who(st)}. Shall I post for you when you ask? You'll still approve every post.`, next: 'If they say yes, call ngit_connect with confirm=true.' });
  if (st.state === 'failed') {
    const say: Record<string, string> = {
      no_keychain: 'This computer has no keychain to keep the connection. Can I save it in your git settings instead? It\'s a link to your signer, not your key, and you can revoke it in the signer app.',
      invalid_input: 'That doesn\'t look like a bunker:// link. Copy it again from your signer app.',
    };
    return text({ state: 'failed', code: st.code, say: say[st.code] ?? `Connecting didn't work: ${st.message.slice(0, 200)}. Say "try again" for a new code.` }, true);
  }
  if (st.state !== 'waiting') return text({ state: st.state });
  const say = view === 'same' ? `Still waiting. Scan the code with your signer app${local ? `, or open ${local}` : ''}.`
    : view === 'renewed' ? 'Here\'s a fresh code (the last one expired). Open your signer app first, then scan it.'
    : c.prior ? `You're signed in as ${who(c.prior)}. To let me post for you, scan this once with your signer app.`
    : local ? 'Open your Nostr signer app and scan this.\nNew to Nostr? Reply with your name and email.'
    : 'Open your Nostr signer app and scan this.\nNew to Nostr? Create an account in a signer app such as Amber or nsec.app, then scan.';
  const waited = view === 'same';
  const res = text({ state: 'waiting', say, pairing_code: st.uri, ...(local ? { page: local } : {}), ...(waited ? {} : { qr_text: await qrText(st.uri) }),
    next: 'Show `say` to the user, with the QR image. Then call ngit_connect with wait_s=50 until state is "connected".' + (local ? ' If they give their name or email instead, call ngit_connect with name and/or email.' : '') }, false, st.uri);
  return waited ? res : { content: [...res.content, { type: 'image' as const, data: await qrPng(st.uri), mimeType: 'image/png' }] };
}
