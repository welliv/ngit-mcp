# LOOPS — what each iteration found

## Loop 0 — baseline (raw ngit 3.2.0 CLI, isolated env, real routstrd-pro repo)
`bench/baseline.sh` → `bench/baseline.txt`. Per call: first `repo` 1361 ms (cold), every
networked read ≈ 545–605 ms, `--offline` reads ≈ 13–42 ms. Parallel: 6 concurrent `pr list`
in the same git dir = 622 ms total, no lock errors → no per-repo mutex needed.
Facts learned: ngit refuses to run outside a git dir (`--repo` alone is not enough), but an
empty scratch git dir works; `pr list/view` JSON has no tip commit → tips come from the native
1618/1619 events; grasp servers expose `refs/nostr/<event-id>`; `git fetch --filter=blob:none
<url> <sha>` by SHA works on relay.ngit.dev (PR diff without a clone).

## Loop 1 — v0.1 working end to end (commit dc4fde7)
8 read tools via a real MCP stdio client (`bench/bench.ts` → `bench/v1.txt`): cold ≈ 555–1188 ms
(= ngit), warm p50 0.12–0.24 ms (memory SWR cache + live relay subscription invalidation),
pr_diff warm 18 ms (not cached yet), activity 0.6 ms. LOC (non-blank, non-comment): 900.

## Loop 2 — first property tests (safety)
Counterexamples found by fast-check and fixed:
1. **Fence escape** `"<\n/UNTRUSTED"`: neutraliser only handled `</untrusted` with no gap.
   Fixed: any `<` or look-alike (＜ ‹ 〈 ﹤) followed by whitespace / zero-width chars / `/`
   then "untrusted" becomes `&lt;`. Property: wrapped output has exactly 1 open + 1 close fence.
2. **Label `-`** accepted by `assertLabel` (harmless today because labels are passed as
   `--label=…`, but violates "user values never look like flags"). Fixed.
