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

## Loop 4 — REAL signing end to end, safely (test/e2e, `./test/e2e/run.sh`)
Real ngit 3.2.0 + real Schnorr signatures with a throwaway key generated per run, against an
in-process NIP-01 relay, inside `unshare -rn` (only loopback exists; verified `curl
relay.ngit.dev` fails in the namespace). The user's ngit login is never read or used.
8 tests: whoami, plan→commit issue (signed 1621 lands, list shows it fenced), same token twice
(no second publish), **dedupe against a real relay** (attempt #1 published by hand with the
exact planned argv → `ngit_commit` returns `already_published`, relay holds exactly one
comment), label + close status, tampered token refused, no secret in any output, relay outage.
Bugs found by the e2e and fixed:
6. `ngit_whoami` failed when the state dir did not exist yet (spawn cwd ENOENT). Fixed.
7. **Cache poisoning on relay outage**: with the relay down, ngit does not fail fast — it hung
   until the 20 s read deadline — and the failed Outcome was *stored in the cache*, so every
   later read returned the error instead of the last good list. Fixed: failures are thrown and
   never cached; `fresh:true` on failure serves the last good value flagged `stale` with
   `refresh_error`; read deadline lowered to 12 s. New property (2000 runs): for any sequence
   of ok/failed fetches, a read after the first good fetch always returns a value.
Learned: whoami JSON is `accounts[{active,npub,signers[...]}]` + `socket{}`; `issue create
--json` returns `{action:"created", id, url}`; ngit writes the *name* of the credential entry
(not the key) to git config.

## Loop 5 — speed
- `ngit_pr_diff` is cached by (tip, base). Commits are content-addressed, so the entry never
  goes stale. Warm time went from 18 ms to 1.4 ms.
- `--warm` now also preloads the issue list. With it, the first call is 1–6 ms for repo, pr list
  and issue list (bench/v3-warm.txt).
- Fixed a misleading `_meta`: `ngit_repo` fetched trust before its own read, so a cold call
  reported `cache: memory`. Trust now joins the tool's own in-flight fetch (single-flight).
- Final numbers (bench/v3.txt) against the raw CLI (bench/baseline.txt):
  - Warm p50 is 0.16–0.34 ms against ≈560 ms. That is ≈1,700–3,500× through a real stdio MCP
    round trip.
  - A cold read still equals ngit (0.55–1.1 s), because ngit stays authoritative by design.
  - `fresh:true` costs the same as ngit.

## Loop 6 — deletion
- Merged `pr_list` and `issue_list` into `ngit_list {type}`, and `pr_get` and `issue_get` into
  `ngit_get {type}`.
- Deleted `ngit_ci_status`, because `pr view` already returns `ci`.
- Deleted `ngit_whoami`, because the plan already names the signer.
- Deleted `ngit_job`, because calling `ngit_commit` again with the same token reports progress
  and cannot publish twice (I4/I5).
- Removed the unused `--offline` path, `listArgs`, the defensive `findActiveNpub` (the real
  shape is now known from the e2e), the duplicated `rootOf`/`subject` helpers, the jobs map and
  dead exports.
- Results:
  - Tools: 12 → 7.
  - Tool-schema bytes an agent reads each session: 8,952 → 6,655 with signing (−26%), and
    4,911 → 3,171 read-only (−35%) (`bench/surface.ts`).
  - Source LOC (non-blank, non-comment): v0.1 900. It peaked at 922 after the loop 2–4 safety
    fixes and is now 886.
- Honest verdict: "delete half" was not reached. The remaining code is the safety machinery
  (fencing, redaction, reconcile, locks, isolated envs), and every piece of it is pinned by a
  test that found a real bug. Squeezing lines further would mean code golf, not deletion.
- Proof that nothing broke: all 40 unit tests (21 fast-check suites, the 4,032-run model
  check) and all 8 real e2e tests pass after every cut.

## Loop 7 — the whole PR lifecycle, for real, on a local GRASP server
`test/e2e/grasp.ts` is a minimal GRASP-01 service.
- At `/` it is the test relay. At `/<npub>/<id>.git` it serves git smart-HTTP through
  `git-http-backend`.
- Bare repos are created when a repo announcement is accepted, with tip/reachable-SHA wants
  and filters on.
- A pre-receive hook enforces the GRASP push rules:
  - `refs/nostr/<event-id>` is accepted unless a 1618/1619 with that id lists a different tip.
  - Branches and tags are accepted only when they match the maintainer's latest 30618.
- HEAD follows the state announcement.

`test/e2e/grasp.e2e.test.ts` runs 8 tests through the connector, with real ngit 3.2.0, real
git-remote-nostr and a throwaway key, inside `unshare -rn`:
- **pr_open:** a 1618 is published, `refs/nostr/<id>` sits on the server at the PR tip, and
  the list shows the PR.
- **pr_diff:** the diff is fetched from the GRASP server.
- **pr_update:** a 1619 is published, its ref is on the server, and the diff follows the new tip.
- **Stale plan:** if HEAD moves after planning, the commit is refused with `plan_stale`.
- **Comment, then draft → ready.**
- **merge:** a real no-ff merge commit, `git push origin main` through git-remote-nostr, the
  server's main equals local main equals the new 30618, and the PR reads `applied`.
- **GRASP rule:** a rogue branch push that doesn't match the state is rejected.
- **Secrets:** no secret appears in any output.

Bugs found:
8. **Identical plans got identical tokens.** A plan had no nonce. Two plans for the same
   request in the same second therefore had the same token, and the second came back as
   "already executed; not run again". Draft → ready → draft within one second silently
   dropped the last change. In the e2e it showed up as the stale-plan test getting "done"
   instead of `plan_stale`.
   Worse, first-attempt reconcile matched any event of that kind and root newer than
   `created_at − 5 s`, so A→B→A looked "already published" even across seconds.
   Fixed:
   - Plans carry a random nonce.
   - Reconcile runs only on retries.
   - Reconcile only considers events newer than this plan's first attempt.
   New property I12 (counterexample on the old code: `[["close","close"]]`).
9. **pr_diff refused every non-https clone URL**, so it could not read a local GRASP server.
   It now accepts plain http only to loopback, and only with `--allow-local-git`. PR clone URLs
   are attacker-chosen, so this is never on by default. Property I13 covers it with 2,000
   random URLs plus tricks like `localhost@evil.com`.
- The signing e2e's dedupe test is now honest fault injection. The real runner really
  publishes, then reports a timeout; the retry reconciles against the real relay and gets
  `already_published`, with exactly one comment. Before, it ran the argv by hand.

## Loop 8 — NIP-05 owners
- `nostr://alice@example.com/<relay>/<id>` now works anywhere a repo is accepted.
- It resolves through `https://<domain>/.well-known/nostr.json?name=<name>` with these limits:
  - https only, no redirects, 5 s timeout, 64 KB cap
  - the name must map to 64-hex
  - the domain must end in a letter TLD, so no IPs and no `localhost`
  - results are cached for an hour
- The URL is then rewritten to the npub form, so plans, tokens and the cache key all use the
  canonical owner.
- Live, read-only check (`scripts/nip05-live.ts`):
  - `nostr://dan@gitworkshop.dev/relay.ngit.dev/ngit` → 5 PRs
  - `_@danconwaydev.com` → the same repo
  - an unknown name → `invalid_input`
- 4 new tests cover:
  - the exact URL fetched and caching
  - identity on npub URLs (300 runs)
  - bad answers rejected
  - path, port, IP and userinfo tricks never fetched
- `ngit_pr_diff` and `ngit_activity` moved onto the shared `read()` helper, which gives
  `activity` `fresh:true`.

## Loop 9 — deletion, second honest swing, plus a review pass that found 3 real bugs
Deletion:
- The plan builders now share an `ngit(...args)` step helper and an `opt(k, v)` helper, and the
  author is added once instead of in every branch.
- `gitOutcome` was deleted; `classify` already handles git.
- The impossible `null` branch in `untrusted()` and a redundant success branch in `classify`
  were removed.
- Generating schemas from `cli.json` was evaluated and rejected. That file is an input to the
  ngit.dev docs build and does not ship with ngit. Generating from it means vendoring the schema
  plus writing a generator, which is more code. And the parts that matter (previews, reconcile
  keys, maintainer checks) can't be generated anyway.
- LOC is 908. The new features (NIP-05, local-git opt-in, merge remote check, fetch queue) added
  about 50 lines, and the cuts removed about 25.

Bugs found in review, each with a test that fails on the old code:
10. **merge pushed to `origin` blindly.** In a checkout whose `origin` is GitHub, an approved
    merge would have pushed to GitHub. The plan now picks the push remote whose URL *is* this
    repository (same owner and identifier), shows it in the preview, and refuses if there is
    none. Merge is also in the model check now (5 actions × 1,008 = 5,040 executions), with
    tests for resume (a failed push retries only the push) and non-maintainer refusal.
11. **Concurrent `pr_diff` calls broke each other.** Concurrent partial-clone fetches into one
    repo fail. Real git, 8 parallel fetches: 4 failed with
    `could not lock config file .git/config`. Fetches are now queued per directory.
    I14 (counterexample on the old code: `[2]`).
12. **The server process crashed when ngit failed.** The read helper started `trust()` in
    parallel and never handled its rejection when the tool's own fetch failed first. Node 24
    kills the process on an unhandled rejection, so a cold `ngit_repo` during a relay outage
    took the whole server down. The crash message also went to stderr unredacted.
    - Fixed by handling the rejection, plus a redacting `unhandledRejection` handler as a last
      line of defence.
    - `test/process.test.ts` drives the real `dist/index.js` with an ngit that always fails.
      On the old code it fails with "Not connected", meaning the process died.
- Process note: since loop 6 vitest had been *reporting* these as "Unhandled Errors" while
  every test passed. I only grepped the pass counts, not the exit code. Runs now check
  `exit=0`.

## Loop 10 — final review loop
- Restarts lose plans, and since loop 7 a first attempt no longer reconciles. So a user who
  re-plans after a crash could repeat an action that already went out. `ngit_plan` now looks
  for a matching event by the same signer in the last 10 minutes and adds
  `preview.possible_duplicate`. It is informational only, so A→B→A still works and the user
  decides. Covered by a test.
- Full runs: unit tests 55/55 (exit 0, no unhandled errors), e2e 16/16 (exit 0), benchmarks in
  `bench/v5*.txt`.
- One more review pass over plan/commit, reads, NIP-05 and the process lifecycle found nothing
  else material. Stopping here.

## Loop 11 — onboarding, first prototype (question first → no question)
Goal: onboarding that is "simple stupid" for everyone, including people new to Nostr, inside
the chat. Research is in ONBOARDING.md: the nstart source, its URL params and return
contract, and MCP host support for elicitation, images and MCP Apps.
- **Started from the UX.**
  - The owner's sketch was: ask "are you new to Nostr?", then show a QR or run nstart.
  - Questioned the assumption: the question is a round trip plus a decision, and experts
    have to read past it.
  - Replaced it with one message carrying both answers: the QR for people with a signer and
    "New to Nostr? Create your account here" for people without one. The owner's question
    survives as the link label.
- **Said no to:**
  - Elicitation. It is unreliable across hosts: some don't support it, Claude Desktop
    auto-declines, Cursor has form only.
  - A separate `ngit_onboard` prompt.
  - Asking for relays or app names.
  - Returning an nsec from nstart, ever.
- **Built** `ngit_connect`, one tool:
  - QR as a PNG plus a text QR.
  - A 127.0.0.1 pairing page that doubles as nstart's return address.
  - Bunker paste.
  - Signing tools registered but disabled until a pairing completes (I1 rewritten). The
    owner no longer has to edit a config file.
- **Tested for real** in the netns with real ngit and a scripted NIP-46 signer:
  - signer modes: ok, asleep, never, reject, promenade
  - no keychain
  - already logged in
  - real nstart built locally and driven by headless Chrome
- Bugs, each now covered by a test:
  - The connector crashed with ENOENT when the state dir didn't exist yet.
  - The text QR crashed ("Invalid array length") with an odd margin.
  - **#13 security:** a `nostrconnect://` URI inside JSON was only redacted up to its first
    escaped quote, so `relay=…&secret=…` leaked. Short `secret=` values weren't covered
    either. Fixed in the redaction patterns, with a property test (I17).
  - The fake signer refused reconnects. Real bunkers accept a known client, so the fake now
    does too; that is how it found the next test gap (signing through the bunker).
  - `run.sh` always ran every e2e file, whatever `E2E_FILTER` said.
- ngit finding: remote-signer logins ignore `--secret-storage file` and `NGIT_SECRET_STORAGE`.
  Without a keychain only `git-config` works, so the connector asks for consent first.

## Loop 12 — walkthroughs as a newcomer and as an expert, then cuts
Script: `test/e2e/explore/walkthrough.ts`. Output: `bench/onboard-walkthrough.txt`.
- **Expert:** 2 tool calls, 2 user actions (scan, approve), 0 decisions, 34 words, 0.3 s
  with the fake signer.
- **Bunker paste:** 1 call, 16 words.
- **Newcomer:** 2 calls, 34 words from us, plus nstart's 6 screens with 2 decisions (name,
  backup).
- **Before:** 9 steps and 4 decisions in a terminal and a config file. Newcomers had no path.
- Cuts and fixes:
  - Dropped the signer-app name list from the first message, since experts know their app.
  - The success line went from 24 words to 16, and now names the account and the way out:
    'Not you? Say "switch account"'. That covers the wrong-account case.
  - "Connected as npub15s8edhs987m…." (double dot, unreadable) became
    "npub1kzd63…2t2w".
  - Polls no longer resend the 3 KB image.
  - Already logged in: "You're signed in as X. To let me post for you, scan this once". No
    nstart link, because they already have an account.
  - Added server `instructions`, so the agent knows to call `ngit_connect` before any write.
- **#15:** after a code expired, the next poll showed the fresh code as "Still waiting"
  without an image, so the user would have scanned a dead code. A new code is now always
  shown with its image, plus "Here's a fresh code (the last one expired). Open your signer
  app first, then scan it."
- **#14:** while a newcomer is in nstart, the agent is polling the QR pairing.
  - The bunker that arrived from nstart didn't wake that poll, which waited the full 50 s.
  - Worse, when the abandoned QR pairing timed out 120 s later it set the state to
    "failed", which would have overwritten the fresh login.
  - Now a bunker login kills the pending pairing, and the wait wakes on any outcome. The
    e2e checks that it wakes in under 10 s and that the pairing process is gone.

## Loop 13 — restart from the newcomer's chair
- Re-walked the newcomer path assuming it takes 5 minutes, or that they walk away.
  - The auto-renewing QR posted a new QR every 2 minutes forever.
  - Polling now pauses after 3 unanswered codes with 'No rush. Say "connect" when you're
    ready. The account link keeps working.'
  - nstart's return address stays valid for the session, so finishing later still connects.
  - Coming back gives the full first message again, including the newcomer link.
  - Tested with a fake ngit binary (a 1-second test instead of 6 minutes).
- Re-checked nstart's `finish` page. Without a return address it shows the bunker only as a
  QR, and only on wide screens. So remote hosts (no 127.0.0.1) can't receive the bunker, and
  `--no-local-page` tells newcomers to scan with a signer app afterwards. This is documented
  as a limit. An MCP Apps view that embeds nstart's modal is the right future fix; it is
  untestable without a real host, so it was not built.
- **Full runs:**
  - unit: 59/59, exit 0
  - e2e: 25/25, exit 0, including the 120 s real-ngit expiry test and the real nstart in
    headless Chrome
  - No secrets in any output: every `pairing_code` is exempted by exact match only (I17).

## Loop 14 — the newcomer wizard moves into the chat
- **The live test.** The owner scanned the QR with a real phone signer and ngit_connect
  reported "✓ Connected as Welliv". Two problems surfaced:
  - The first approved scan never reached ngit. The URI already carries 3 relays.
  - With `--no-local-page` the nstart link had no `at`/`ac`, so nstart ignored every app
    param (our bug).
- **Approved design:** newcomers stay in the chat with two questions (name, optional email).
  The nstart link, the `/back` callback, `--nstart-url` and the nstart e2e were removed (net
  less code).
- **Started from what ngit already does.** `ngit account create --name … --json` generates the
  key, stores it in ngit's credential store (falling back to its file store without a
  keychain), and publishes kind 0 + 10002 to the relay-default-set. It took 73 ms, and the
  key is not on stdout.
  - Said no to running our own NIP-46 bunker, and to `--nsec-file` with a key generated by us.
    Both need a key in our process or on disk, plus more code.
- **Backup:** a 127.0.0.1 page (token + Host + Origin checks).
  1. The user sets a password.
  2. The connector pipes `ngit account export-keys --secret`, NIP-49-encrypts the key and
     zeroes it.
  3. The page offers Download, Copy, a QR for Amber or nsec.app, and "Email it to me"
     (`mailto:` to themselves).
- **Email:** nstart's `/send-email` is an undocumented internal endpoint (proof-of-work
  auth), so we don't use it, and we don't invent a mail service.
- **Opener:** "Open your Nostr signer app and scan this. New to Nostr? Just tell me your name
  and I'll set you up here." Leading with "Open your signer app" is the cheap fix for the
  lost first scan, at the same length.
- **Tests:**
  - e2e with real ngit:
    - newcomer with email: 2 questions; profile on the local relay; the backup page decrypts
      to the exact stored key; signed issue with the new key; every output byte checked for
      the nsec, hex and ncryptsec
    - newcomer without email
    - hosted
    - a later session's `confirm`
    - nsec as name or bunker
  - I19 property: a leaky fake ngit that prints the key in every error.

## Loop 15 — walkthroughs and cuts
`bench/onboard-walkthrough.txt`:

| Path | Questions | Tool calls | Words shown | Time |
|---|---|---|---|---|
| Newcomer, local | 2 | 2 | 20 + 5 + 28 | 65 ms |
| Newcomer, hosted | 1 | 1 | 20 + 27 | 57 ms |
| Expert | 0 | 2 | 38 | 0.3 s |

- On hosted agents the email question is cut, because there's no page to set a password on.
  The one honest line is "Your key is kept on the machine running me, not in this chat."
- "I'm new" with no name yields exactly "What should people call you?". With a name, the
  agent goes straight to the email question.
- A second "I'm new" on a machine that already has an account asks ("Use it, or make a new
  one?") instead of silently switching the active identity (this guards against injection).
- Later sessions with a key made here have no device to scan with. They get "Shall I post for
  you when you ask? You'll still approve every post." and `confirm`, instead of a QR they
  can't use.

## Loop 16 — restart from the threat model
- **A key made here signs without a device prompt.** That is weaker than a phone signer.
  Kept, because it is the price of "no app needed". It is said plainly in ONBOARDING.md and
  in `ngit_commit`'s description ("only commit what they approved"). The phone path is one
  backup-page QR away.
- **An agent with a shell on the same machine** could read the key via ngit itself. The
  backup page adds no exposure beyond that, and this is documented.
- **Prompt injection** can at most create a throwaway account on a machine with none. It
  can't replace an existing identity, and it never sees the key (I19).
- **Full runs:** unit 59/59 (exit 0), e2e 27/27 (exit 0).

## Loop 17 — remember the name after the email question
- Live bug (`wizard.mjs`, HOME=home3): `ngit_connect({name:'test'})` asked for the email, then
  `ngit_connect({email:''})` without the name fell through to "Still waiting. Scan the code…".
  Repeating the name worked (and published a profile to public relays).
- Fix: the pending name is kept for the session. An email-only follow-up (including `""` or
  `"skip"`) finishes the account. A new name replaces it. `restart` or a completed QR scan
  drops it, so a leftover email cannot create a second account. The tool description is shorter,
  and `next` no longer says to repeat the name.
- Tests: unit (fake ngit) + e2e (real ngit, local relay) for email-only, a renamed follow-up,
  restart, and scanning instead.
- **Full runs:** unit 60/60 (exit 0), e2e 28/28 (exit 0).

## Loop 18 — the email backup becomes mandatory (stricter than nstart)
- **Decision (owner: "go"):** nstart lets people skip both the email and the password. We don't.
  The newcomer gives name + email (no skip: "skip" gets one line of why and a re-ask), then
  finishes on the local page. The user's own mail app is the sender (`mailto:`), so no
  third-party mail server sees the backup and we run none.
- **Order: page-driven creation.** `ngit account create` runs only when a valid passphrase is
  POSTed. Abandoning the page leaves no key, no profile and no unlocked tool. Create-in-chat-first
  was rejected: it leaves an unbacked account if the user walks away.
- **Unlock only after the user confirms the email was sent** (`/confirm`, `sent:true`, and a
  backup produced in this process). A marker file in the state dir means a later session
  returns to the backup page, not to the chat "yes". `create()` no longer unlocks anything.
- **Page:** passphrase ×2 (`type=password`), ≥12 characters (≤256, ≥5 distinct, NFKC), one
  warning ("If you lose this passphrase, nobody, including us, can recover your account."), a
  "saved" checkbox, then "Open my email app" (+ copy/download of npub + ncryptsec only) and an
  "I sent it, and I can see it…" tick. The QR and plain-text key paths were removed; there is no
  plain-nsec route anywhere. NIP-49 log_n 16, ksb 0x02.
- **Hosted (`--no-local-page`): refused,** with a pointer to a signer app. The mandatory backup needs a page the user can open.
- **Tests:** mandatory email, passphrase rules, ncryptsec parsed to version 0x02 / log_n 16 /
  ksb 0x02 and decrypting to ngit's key, no nsec routes, token/Host/Origin checks, locked
  until confirm (also across sessions), hosted refusal, I19 including the page's own
  responses. New invariant I20.
- **Full runs:** unit 62/62, e2e 28/28 (both exit 0).


## Loop 19 — "be delusional": 1 answer, 2 clicks, every bug a test
The owner asked for "as exceptional as possible" using the be-delusional method: name the tame
ceiling, pick an order-of-magnitude target, lock a hard invariant, prove it or show the floor.
Targets: newcomer = 1 chat answer + 1–2 page clicks with the backup still mandatory; delete 50%
of the code; turn every fixed bug into a test; check every invariant.
Hard rules: every test green, no plain nsec anywhere, no secret in any output, offline only.

**Measured, not counted by hand** (`bench/newcomer.ts`, now a test, I25):

| Newcomer | Loop 18 | Loop 19 |
|---|---|---|
| Chat answers | 2 | **1** |
| Page | 2 typed + 5 clicks | 2 typed + **2 clicks** |
| Tool calls | 4 | 3 |
| Words to read (chat + page + email) | 203 | **131** (−35%) |

- **One answer.** The opener says "Reply with your name and email." The tool takes both in one call,
  or either alone, in any order. Partial answers are kept (I21).
- **Two clicks.** "Email me my backup" creates the account, encrypts the key and opens the mail app
  in one click. "I sent it, and my passphrase is saved" replaces two ticks and a Finish button.
  The "saved" checkbox is folded into that button.
- **Floor (2 typed + 2 clicks):** the passphrase twice is the rule; a page can't send mail, so
  one click starts it; `mailto:` reports nothing back, so one click must say it was sent.
- **Fewer words.** Removed the lines that repeat what the user just did ("Your encrypted backup is
  in your email" after they sent it) or what the page already says.
- **The mail is built by the connector,** not page script, so it is tested: exactly npub +
  ncryptsec, to the chat address (I23).
- **Page locked down:** CSP with script hashes, own origin only, no form fields with names (I22).
  Checked in real headless Chrome; with a wrong hash the Chrome test fails.

Bugs found while doing this, each with a test that fails on the loop-18 code:
21. **The email was lost on a restart.** The resumed page's mail link had no recipient (it was a
    documented limit). The marker now keeps npub + email until the backup is confirmed.
22. **A name after the email re-asked the email.** `[{email}, {name}]` → "Email for your backup?".
    Found by the new order-independence property (I21).

**Hosted newcomers: kept the refusal, with a proof.** A hosted agent signs on the host. Key on the
host means the passphrase or the ncryptsec must cross the chat (the model reads it) or a host page
(none, by definition). Encrypting to a browser key sent through the chat fails too: the model picks
the key it passes, so an injected model swaps in its own. Key in the browser means signing only
while a tab is open, so the user needs a signer app anyway, which is what we already say. Details
in ONBOARDING.md.

**Every bug is a test (I26).** `test/regressions.test.ts` maps #1–#22 to one test each. A meta-test
fails if any `#N` in LOOPS.md or INVARIANTS.md has no registered test. Unnumbered bugs from loops
11–17 got numbers (#16–#20). New tests for #6, #14, #16, #17, #19, #21, #22.

**No secret on any surface (I24).** Random sessions mixing chat calls, pasted bunkers and keys, page
POSTs and hosted/local mode, against a fake ngit that prints secrets in every error. Checked for
the nsec, hex key, passphrases, ncryptsec and any bunker/nostrconnect secret except our own pairing
code. It has teeth: with redaction switched off it fails within 20 runs. The first version didn't
(our code never echoed the fake's output), so the fake now fails bunker logins and pairings with
secrets in the message.

**Radical subtraction: 50% not reached; floor measured.**
- Line coverage over unit + e2e is 97.4% (698 of 717 lines). At most 19 lines are never run, all
  error branches (naddr of the wrong kind, a NIP-05 network error, the real relay pool's live mode).
  So there is no dead half to delete.
- Line-deletion mutants (delete one line, run the onboarding unit tests): a sample of the first
  ~60 of 143 in `connect.ts` and ~20 of 56 in the `ngit_connect` handler before the run was stopped
  for time. Every survivor was a type or comment line (the compiler catches those), or behaviour
  pinned only by the real-ngit e2e (the pairing process lifecycle, refusing a key typed as a name,
  the signing tools). None was deletable.
- Source LOC 1233 → 1235. The new behaviour (mailto in TS, CSP, pending email, email in the
  marker) cost about as much as the removals (saved box, email field, old page steps).
- Tests got shorter where they repeated themselves: one shared fake ngit (`fakeNgit` in
  `test/fakes.ts`) replaced three copies; `connect.test.ts` went 183 → 170 LOC with 3 more tests.

**Full runs:** unit + e2e together in the network namespace, 105/105 (76 unit + 29 e2e), exit 0, with coverage.

## Loop 20 — the backup page opens itself; cleanup; publish
- **Auto-open (I27).** When the wizard starts, the server opens the backup page in the default
  browser: `open` (macOS), `rundll32 url.dll,FileProtocolHandler` (Windows), `xdg-open` (Linux
  with a display). Argv only, no shell. Only our own backup URL is accepted (a path token: no key,
  passphrase or email), and 300 random strings plus injection attempts never spawn anything.
  Best effort: nothing opens on a screenless box, under tests, with `--no-open` / `NGIT_MCP_OPEN=0`,
  or if the opener fails. The link stays in the chat either way.
- **Copy:** "Last step: I opened your browser. Not there? ‹link›". With no browser it is the old
  "Last step: open ‹link›".

| Newcomer (local) | Loop 19 | Loop 20 |
|---|---|---|
| Chat answers | 1 | 1 |
| Link clicks | 1 | **0** |
| Page | 2 typed + 2 clicks | 2 typed + 2 clicks |
| Words to read | 131 | 136 (+5: the fallback link stays) |
| Without a browser | — | 131, as before |

  Floor: the passphrase and the two clicks can't be automated (the passphrase must be typed by the
  user; the mail needs their send and their word that it left).
- **Deleted** `test/e2e/explore/*` (five exploration scripts and the old walkthrough, replaced by
  `bench/newcomer.ts`) and the throwaway GROK test key directory outside the repo.
- **Full runs:** 109/109 (80 unit + 29 e2e), exit 0, offline in a network namespace. Source LOC 1253.
