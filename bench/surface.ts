// Size of the tool surface an agent must read every session (listTools JSON).
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
const dir = process.argv[2] ?? '.';
for (const extra of [[], ['--allow-signing']]) {
  const c = new Client({ name: 'surface', version: '0' });
  await c.connect(new StdioClientTransport({ command: 'node', args: [`${dir}/dist/index.js`, '--no-live', ...extra], stderr: 'ignore' }));
  const t = (await c.listTools()).tools;
  console.log(`${extra.join(' ') || 'read-only'}\ttools=${t.length}\tschema_bytes=${JSON.stringify(t).length}`);
  await c.close();
}
