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

## Loop 3 — model checking the signing protocol + tool-level invariants
Exhaustive small-scope model check (`test/signing.model.test.ts`): every signer-outcome
sequence of length ≤2 over 8 outcomes (ok, never-answers, published-then-timeout, signer
error, reject, mirror "reference already exists", relays not connected, exit≠0 after publish)
× every commit schedule of length ≤3 over {one call, two concurrent calls} = 1008 scenarios per
action × 4 actions = 4032 executions, checking I2/I4/I5 after each.
Counterexamples found and fixed:
3. **Double publish under concurrent commits** — `outcomes=ok ops=CC` for `pr_open`: two
   simultaneous `ngit_commit` calls with one token both passed the "already running?" check
   because `pr_open` awaits `git rev-parse` before registering the job → 2 spawns, 2 PRs.
   (comment/issue/status had no await there, so they passed by luck.) Fixed with a per-token
   lock taken synchronously before the first await; concurrent callers share one execution.
4. **Double publish when relays are down during a retry** — reconcile saw zero events because
   no relay answered, concluded "not published", and published again. Fixed: every sync
   probes for the repo announcement; if no relay answers, reconcile throws, and a *retry*
   refuses with `reconcile_inconclusive` (first attempts may proceed).
5. **Unfenced attacker text in unknown fields** — `{"aa":["PWN"]}` from ngit JSON passed
   through raw: fencing was by key (subject/description/…). Fixed: deep-wrap every string by
   FORMAT allow-list (ids, hashes, enum words, numbers, timestamps stay raw); nested objects use
   their own `author`. Also deleted the per-key shaper.
