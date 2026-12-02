// Prints what a user actually sees on each path (exact `say` text), with timings and counts.
// Run inside the netns: unshare -rn bash -c 'ip link set lo up && npx tsx test/e2e/explore/walkthrough.ts'
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { startRelay } from '../relay.js';
import { fakeSigner } from '../fake-signer.js';
import { parseConfig } from '../../../src/config.js';
import { buildServer } from '../../../src/server.js';

process.env.PATH = `${process.env.HOME}/.local/bin:${process.env.PATH}`; process.env.DBUS_SESSION_BUS_ADDRESS = '';
const relay = await startRelay();
for (const k of ['NGIT_RELAY_DEFAULT_SET', 'NGIT_RELAY_ANNOUNCEMENT_INDEXER_SET', 'NGIT_RELAY_BLASTER_SET', 'NGIT_RELAY_SIGNER_FALLBACK_SET']) process.env[k] = relay.url;
const words = (s: string) => s.replace(/https?:\/\/\S+/g, 'LINK').split(/\s+/).filter(Boolean).length;
async function session(title: string, extra: string[] = []) {
  const home = mkdtempSync(join(tmpdir(), 'walk-'));
  writeFileSync(join(home, '.gitconfig'), '[user]\n\tname = w\n\temail = w@invalid\n[nostr]\n\tsigner-socket = false\n');
  const b = buildServer({ ...parseConfig(['--state-dir', join(home, 's'), '--signer-relay', relay.url, '--secret-storage', 'git-config', ...extra], { NGIT_MCP_SIGN_HOME: home }), waitMs: 5000 });
  const [x, y] = InMemoryTransport.createLinkedPair(); const cl = new Client({ name: 'w', version: '0' });
  await Promise.all([b.server.connect(x), cl.connect(y)]);
  let calls = 0, shown = 0; const t0 = Date.now();
  console.log(`\n=== ${title}`);
  const call = async (a: Record<string, unknown> = {}) => {
    calls++; const r = await cl.callTool({ name: 'ngit_connect', arguments: a }) as any;
    const j = JSON.parse(r.content[0].text); const img = r.content.some((c: any) => c.type === 'image');
    if (j.state !== 'waiting' || !a.wait_s || j.say?.startsWith('Here')) { shown += words(j.say); console.log(`  [${Date.now() - t0} ms] agent → user: ${JSON.stringify(j.say.replace(/https?:\/\/\S+/g, '<link>'))}${img ? ' + QR image' : ''}`); }
    return j;
  };
  return { call, b, cl, done: () => { console.log(`  → ${calls} tool calls, ${shown} words shown, ${Date.now() - t0} ms`); b.connector?.close(); void cl.close(); } };
}
{ const s = await session('expert, QR'); const sig = fakeSigner({ userSk: undefined });
  const r = await s.call(); console.log('  user: scans the QR, taps approve'); await sig.scan(r.pairing_code); await s.call({ wait_s: 50 }); s.done(); sig.close(); }
{ const s = await session('expert, signer asleep'); const sig = fakeSigner({ mode: 'asleep', asleepMs: 1e9 });
  const r = await s.call(); console.log('  user: scans, but the signer app is asleep (request lost)'); await sig.scan(r.pairing_code);
  await s.call({ wait_s: 3 }); console.log('  user: opens the app, scans again'); sig.wake(); await sig.scan(r.pairing_code); await s.call({ wait_s: 50 }); s.done(); sig.close(); }
{ const s = await session('expert, pastes a bunker link'); const sig = fakeSigner({ mode: 'promenade' });
  console.log('  user: "here is my bunker link"'); await s.call({ bunker: await sig.bunker(relay.url) }); s.done(); sig.close(); }
{ const s = await session('newcomer, with email'); console.log('  user: "I\'m new, call me Ada"');
  await s.call({ name: 'Ada' }); console.log('  user: "ada@example.org"'); await s.call({ name: 'Ada', email: 'ada@example.org' });
  console.log('  user: opens the page, types a password twice, clicks "Make my backup", then Download / Email it to me'); s.done(); }
{ const s = await session('newcomer, skips email'); console.log('  user: "new here, I\'m Bob"');
  await s.call({ name: 'Bob' }); console.log('  user: "skip"'); await s.call({ name: 'Bob', email: '' }); s.done(); }
{ const s = await session('newcomer on a hosted agent (--no-local-page)', ['--no-local-page']); console.log('  user: "I\'m new, I\'m Cleo"');
  await s.call({ name: 'Cleo' }); s.done(); }
{ const s = await session('someone pastes an nsec');
  try { await s.call({ bunker: 'nsec1' + 'q'.repeat(58) }); } catch {} s.done(); }
await relay.close(); process.exit(0);
