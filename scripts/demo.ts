// Prints a short, real demo transcript (read-only) against a public repo.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
const REPO = process.argv[2] ?? 'nostr://npub1m5tu2t8fynfw46hcm779qtnltt74uc6fzmf6t0l2zxwsy5uutens6mxx2f/relay.ngit.dev/routstrd-pro';
const c = new Client({ name: 'demo', version: '0' });
await c.connect(new StdioClientTransport({ command: 'node', args: ['dist/index.js'], env: { ...process.env } as Record<string, string>, stderr: 'ignore' }));
const call = async (name: string, args: Record<string, unknown>) => {
  const t0 = performance.now();
  const r = await c.callTool({ name, arguments: args }) as { content: Array<{ text: string }> };
  return { j: JSON.parse(r.content[0]!.text), ms: (performance.now() - t0).toFixed(1) };
};
const say = (s: string) => console.log(s);
say(`> tools: ${(await c.listTools()).tools.map((t) => t.name).join(', ')}`);
let r = await call('ngit_repo', { repo: REPO });
say(`> ngit_repo  (${r.ms} ms, ${r.j._meta.cache})\n  name=${r.j.name}  maintainers=${r.j.confirmed_maintainers?.length}  grasp=${JSON.stringify(r.j.grasp_servers)}`);
r = await call('ngit_list', { repo: REPO, type: 'pr', status: ['open', 'draft', 'closed', 'applied'] });
say(`> ngit_list type=pr  (${r.ms} ms, ${r.j._meta.cache})  count=${r.j.count}`);
for (const p of r.j.items.slice(0, 3)) say(`  [${p.status}] ${p.subject}`);
const pr = r.j.items[0];
r = await call('ngit_list', { repo: REPO, type: 'pr', status: ['open', 'draft', 'closed', 'applied'] });
say(`> ngit_list type=pr again  (${r.ms} ms, ${r.j._meta.cache})`);
r = await call('ngit_get', { repo: REPO, type: 'pr', id: pr.id });
say(`> ngit_get type=pr  (${r.ms} ms)  comments=${r.j.comment_count}  target=${r.j.target_branch}`);
r = await call('ngit_pr_diff', { repo: REPO, id: pr.id, max_bytes: 1000 });
say(`> ngit_pr_diff  (${r.ms} ms)  tip=${String(r.j.tip).slice(0, 12)}  from ${r.j.server}\n${String(r.j.stat).split('\n').slice(-3).map((l) => '  ' + l).join('\n')}`);
r = await call('ngit_activity', { repo: REPO, since: 0 });
say(`> ngit_activity since=0  (${r.ms} ms)  events=${r.j.count}`);
await c.close();
