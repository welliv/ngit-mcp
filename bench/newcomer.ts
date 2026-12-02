// Measures the newcomer path from the code itself, not from hand counts: chat answers, tool
// calls, words the user reads (chat + page + email) and page controls. A simulated newcomer
// gives exactly what each message asks for. Fake ngit, temp dirs, offline.
// Run: npx tsx bench/newcomer.ts      (test/budget.test.ts holds the numbers to a budget)
import { pathToFileURL } from 'node:url';
import { fakeNgit, testConfig, connect, FakeNet } from '../test/fakes.js';
import { run } from '../src/run.js';

const words = (s: string) => s.replace(/https?:\/\/\S+/g, 'LINK').replace(/(npub1|ncryptsec1)[02-9ac-hj-np-z]+/g, 'KEY').split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;
/** The text a person sees on a page, across all its steps: no script, style or title; placeholders count. */
export const visible = (html: string) => html.replace(/<(script|style)[\s\S]*?<\/\1>/g, ' ').replace(/<title>[\s\S]*?<\/title>/, ' ')
  .replace(/placeholder="([^"]*)"|placeholder=(\S+)/g, ' $1$2 ').replace(/<[^>]+>/g, ' ').replace(/&\w+;/g, ' ');

/** `browser`: whether the server managed to open the page itself (the usual case on a desktop). */
export async function measure(browser = true) {
  const f = fakeNgit();
  const s = await connect(testConfig([], { NGIT_MCP_NGIT_BIN: f.bin }), run as never, new FakeNet(), async () => browser);
  let calls = 0, answers = 0; const chat: string[] = [];
  const call = async (a: Record<string, unknown>) => { calls++; const r = (await s.call('ngit_connect', a)).json; chat.push(r.say); return r; };
  let r = await call({});
  r = await call(/email/i.test(r.say) ? { name: 'Ada', email: 'ada@example.org' } : { name: 'Ada' }); answers++;
  while (r.state === 'question') { r = await call(/email/i.test(r.say) ? { email: 'ada@example.org' } : { name: 'Ada' }); answers++; }
  const page = /(http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{32}\/)backup/.exec(r.say)![1]!;
  const opened = /I opened your browser/.test(r.say);
  const html = await (await fetch(page + 'backup')).text();
  const post = (route: string, body: object) => fetch(page + route, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((x) => x.json());
  const b = await post('backup', { password: 'correct horse battery staple' });
  await post('confirm', { sent: true });
  r = await call({ wait_s: 1 });
  await s.close();
  const w = { chat: chat.reduce((n, x) => n + words(x), 0), page: words(visible(html)), email: words(decodeURIComponent(new URL(b.mailto).searchParams.get('body') ?? '')) };
  return {
    chat_answers: answers, tool_calls: calls, words: { ...w, total: w.chat + w.page + w.email },
    page: { typed: (html.match(/type=password/g) ?? []).length, clicks: (html.match(/type=checkbox/g) ?? []).length + (html.match(/<button/g) ?? []).length },
    opened, final: r.state, chat,
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) { console.log(JSON.stringify(await measure(), null, 1)); process.exit(0); }
