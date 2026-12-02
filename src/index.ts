#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { parseConfig } from './config.js';
import { buildServer } from './server.js';

const cfg = parseConfig(process.argv.slice(2));
const { server, reader } = buildServer(cfg);
for (const r of cfg.warm) { try { const ref = reader.ref(r); reader.warm(ref); reader.ngit(ref, 'repo', []).catch(() => {}); reader.ngit(ref, 'pr list', ['--status=open,draft,closed,applied']).catch(() => {}); reader.ngit(ref, 'issue list', []).catch(() => {}); } catch { /* bad --warm */ } }
await server.connect(new StdioServerTransport());
process.stderr.write(`ngit-mcp ready (${cfg.readOnly ? 'read-only' : 'signing enabled'})\n`);
const bye = () => { reader.close(); process.exit(0); };
process.on('SIGINT', bye); process.on('SIGTERM', bye); process.stdin.on('close', bye);
