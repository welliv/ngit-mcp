import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
const c = new Client({ name: 'n5', version: '0' });
await c.connect(new StdioClientTransport({ command: 'node', args: ['/workspace/ngit-mcp/dist/index.js', '--no-live'], env: { ...process.env } as Record<string, string>, stderr: 'ignore' }));
for (const repo of ['nostr://dan@gitworkshop.dev/relay.ngit.dev/ngit', 'nostr://_@danconwaydev.com/relay.ngit.dev/ngit', 'nostr://nobody-xyz@gitworkshop.dev/relay.ngit.dev/ngit']) {
  const t0 = performance.now();
  const r = await c.callTool({ name: 'ngit_list', arguments: { repo, type: 'pr' } }) as { content: Array<{ text: string }> };
  const j = JSON.parse(r.content[0]!.text);
  console.log(repo, (performance.now() - t0).toFixed(0) + 'ms', j.error ? JSON.stringify(j.error) : `count=${j.count}`);
}
await c.close();
