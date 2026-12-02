#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { parseConfig } from './config.js';
import { buildServer } from './server.js';
import { redact } from './safety.js';

const cfg = parseConfig(process.argv.slice(2));
const { server, reader } = buildServer(cfg);
for (const r of cfg.warm) reader.ref(r).then((ref) => { reader.warm(ref); reader.ngit(ref, 'repo', []).catch(() => {}); reader.ngit(ref, 'pr list', ['--status=open,draft,closed,applied']).catch(() => {}); reader.ngit(ref, 'issue list', []).catch(() => {}); }, () => { /* bad --warm */ });
// Last line of defence: a stray rejection must never kill the server (Node's default), and
// its message is redacted like everything else we emit.
process.on('unhandledRejection', (e) => process.stderr.write(`ngit-mcp: unhandled: ${redact(String((e as Error)?.message ?? e))}\n`));
await server.connect(new StdioServerTransport());
process.stderr.write(`ngit-mcp ready (${cfg.readOnly ? 'read-only' : 'signing enabled'})\n`);
const bye = () => { reader.close(); process.exit(0); };
process.on('SIGINT', bye); process.on('SIGTERM', bye); process.stdin.on('close', bye);
