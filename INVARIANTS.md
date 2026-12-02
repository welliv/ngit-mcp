# Invariants

Each one is named in the tests (`rg "I4" test`). "Proof" means an argument that holds for all
inputs; "model-checked" means exhaustive over a bounded scope; "property" means fast-check
random testing (hundreds to thousands of cases per run).

| # | Invariant | How it is established | Counterexamples found |
|---|-----------|----------------------|-----------------------|
| I1 | Read-only mode (the default) cannot sign: no signing tool exists, and the read path only spawns `repo`, `pr/issue list/view` (ngit) or `fetch/cat-file/merge-base/diff` (git), in a keyless HOME | Structural (the tools are not registered) + property over random calls | — |
| I2 | Every signing spawn is exactly a step of a plan whose token verifies | Model-checked (4,032 executions) + property: a tampered or unknown token never runs | — |
| I3 | A token commits to the exact argv: different plans give different tokens | Proof: `canonical()` is injective (JSON string escapes are injective; arrays and objects are delimited and keys sorted, so the encoding is prefix-free), and SHA-256 is collision-resistant. Property: changing any argv byte changes the token | — |
| I4 | No hidden retries: never more signing spawns than `ngit_commit` calls, and each step runs at most once | Model-checked | #3: two concurrent commits double-published a PR → per-token lock |
| I5 | An event is published at most once per plan, whatever the signer and relays do | Model-checked over 8 failure modes; real e2e against a local relay (`already_published`) | #4: relays down during a retry → republish → `reconcile_inconclusive` |
| I6 | Text written by others is always inside one unbreakable `<untrusted>` fence, including fields ngit may add later | Property (fuzzed fragments, look-alike `<`, zero-width chars, unknown nested fields) | #1: `"<\n/UNTRUSTED"` escaped the fence. #5: unknown fields were not fenced |
| I7 | No secret (nsec, nbunksec, ncryptsec, bunker/nostrconnect secrets) reaches any tool output | Property: secrets injected at any position, in JSON, stderr and error paths; `text()` always redacts | — |
| I8 | Replaceable events converge: the newest `created_at` wins, and the lowest id breaks ties, regardless of arrival order | Proof: (created_at desc, id asc) is a strict total order on distinct events, so "keep the max" is a commutative and associative fold. Property: random permutations | — |
| I9 | The read environment carries no key, no signer socket and no user git config | Property over random parent environments | — |
| I10 | The signing environment never carries injected NSEC/BUNKER variables | Property | — |
| I11 | A failed refresh never replaces good data. Once one read has succeeded, later reads always return a value | Property (2,000 random ok/fail/fresh sequences) | #7: a relay outage poisoned the cache (found by the real e2e) |
| — | User values never look like flags (a leading `-` is rejected; values are passed as `--opt=value`) | Property | #2: label `-` was accepted |
