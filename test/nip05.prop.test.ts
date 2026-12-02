import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import { nip19, generateSecretKey, getPublicKey } from 'nostr-tools';
import { Nip05, parseRepo } from '../src/nostr.js';

const PK = getPublicKey(generateSecretKey());
const fakeFetch = (body: unknown, status = 200, seen: string[] = []) => (async (url: string | URL) => { seen.push(String(url)); return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status }); }) as unknown as typeof fetch;

describe('NIP-05 repo owners', () => {
  it('alice@example.com resolves to the npub form, hitting only https://<domain>/.well-known/nostr.json', async () => {
    const seen: string[] = [];
    const n = new Nip05(fakeFetch({ names: { alice: PK } }, 200, seen));
    const u = await n.resolve('nostr://alice@example.com/relay.example.com/my-repo');
    expect(u).toBe(`nostr://${nip19.npubEncode(PK)}/relay.example.com/my-repo`);
    expect(parseRepo(u).pubkey).toBe(PK);
    expect(seen).toEqual(['https://example.com/.well-known/nostr.json?name=alice']);
    await n.resolve('nostr://alice@example.com/relay.example.com/my-repo');
    expect(seen.length).toBe(1); // cached
  });
  it('npub and naddr URLs are never rewritten and never fetch', async () => {
    const seen: string[] = [];
    const n = new Nip05(fakeFetch({}, 200, seen));
    await fc.assert(fc.asyncProperty(fc.stringMatching(/^[a-z0-9.%-]{1,30}$/), fc.stringMatching(/^[a-z0-9-]{1,20}$/), async (relay, id) => {
      const u = `nostr://${nip19.npubEncode(PK)}/${relay}/${id}`;
      expect(await n.resolve(u)).toBe(u);
    }), { numRuns: 300 });
    expect(seen.length).toBe(0);
  });
  it('bad answers are invalid_input, never a guess', async () => {
    for (const [body, status] of [[{ names: {} }, 200], [{ names: { alice: 'npub1xyz' } }, 200], ['<html>', 200], [{ names: { alice: PK } }, 404], ['x'.repeat(70_000), 200]] as const) {
      const n = new Nip05(fakeFetch(body, status));
      await expect(n.resolve('nostr://alice@example.com/r/x')).rejects.toMatchObject({ code: 'invalid_input' });
    }
  });
  it('names that are not plain NIP-05 (path tricks, ports, userinfo) are never fetched', async () => {
    const seen: string[] = [];
    const n = new Nip05(fakeFetch({ names: { a: PK } }, 200, seen));
    for (const u of ['nostr://a@evil.com:8080/r/x', 'nostr://a@evil.com#/r/x', 'nostr://a@localhost/r/x', 'nostr://a@127.0.0.1/r/x', 'nostr://a@10.0.0.1/r/x', 'nostr://a@b@evil.com/r/x', 'nostr://a/b@evil.com/x']) {
      await n.resolve(u).catch(() => {});
    }
    expect(seen).toEqual([]);
  });
});
