// The real server process (dist/index.js) over stdio, with an ngit that always fails.
import { describe, it, expect } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { REPO } from './fakes.js';

describe('regression: a failing ngit must never crash the server (unhandled rejection in trust())', () => {
  it('every read tool errors cleanly, repeatedly, and the process stays up', async () => {
    const t = new StdioClientTransport({ command: process.execPath, args: ['dist/index.js', '--no-live', '--state-dir', mkdtempSync(join(tmpdir(), 'ngit-mcp-proc-'))], env: { ...process.env, NGIT_MCP_NGIT_BIN: 'false', NGIT_MCP_GIT_BIN: 'false' } as Record<string, string>, stderr: 'pipe' });
    const c = new Client({ name: 'proc', version: '0' });
    await c.connect(t);
    for (let i = 0; i < 3; i++) for (const [name, args] of [['ngit_repo', {}], ['ngit_list', { type: 'pr' }], ['ngit_get', { type: 'issue', id: 'a'.repeat(64) }]] as const) {
      const r = await c.callTool({ name, arguments: { repo: REPO, fresh: true, ...args } });
      expect(r.isError).toBe(true);
      await new Promise((res) => setTimeout(res, 20));
    }
    expect((await c.listTools()).tools.length).toBe(5);
    await c.close();
  }, 30_000);
});
