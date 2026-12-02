# Onboarding: connecting your Nostr identity, inside the chat

Reading needs no setup. Writing (opening a PR, commenting, filing an issue) needs your identity,
and the connector never sees your key. You connect a **signer**, an app that holds your key
and asks you before it signs anything.

## The design, in one sentence

When you first ask for a write, the agent shows **one message that works for everyone**: a QR
code for people who have a signer app, and a link for people who don't. Your action answers the
question "are you new to Nostr?", so nobody has to answer it.

Why not ask the question first? Asking costs a round trip and a decision, and an expert has to
read past it. The message keeps your words, "New to Nostr?", as the label of the link.

## The script (exact words)

**Expert (has Amber, nsec.app, Primal, …)**

> **Agent:** Scan this with your Nostr signer app.
> New to Nostr? Create your account here (about 2 minutes): ‹link›
> ‹QR code›
>
> *(scan → approve in the signer app)*
>
> **Agent:** ✓ Connected as Ada (npub1kzd63…2t2w). Nothing is posted until you approve it. Not you? Say "switch account".

**Newcomer**

> **Agent:** *(same first message)*
>
> *(click the link → nstart: welcome → your name → save your backup → email, which you can skip → a signer is created for you → "Go back to ngit")*
>
> **Browser:** ✓ You're connected. Signed in as Ada. Go back to your chat.
>
> **Agent:** ✓ Connected as Ada (npub1…). Nothing is posted until you approve it. Not you? Say "switch account".

**Pasting a bunker link instead:** "here's my bunker://…" gives ✓ Connected as … in one call.

## Every failure

| What happens | What the user sees |
|---|---|
| Still scanning, or the QR got lost | Still waiting. Scan the code with your signer app, or open ‹local page with a big QR›. |
| Signer asleep: the scan was lost | Same as above. Re-scanning the same code once the app is open works (tested). |
| Signer never answered (ngit gives up after 120 s) | Here's a fresh code (the last one expired). Open your signer app first, then scan it. ‹new QR, in the same turn› |
| Wrong account | Every success names the account. "switch account" gives a new code. |
| Already logged in with ngit | You're signed in as Ada (…). To let me post for you, scan this once with your signer app. *(With `--allow-signing`: "You're already connected as …")* |
| Walked away / still in nstart after 3 expired codes | No rush. Say "connect" when you're ready. The account link keeps working. *(the agent stops polling; nstart's return address stays valid for the session, and finishing nstart still connects)* |
| nstart finished without a signer (old browser, no WASM) | Your account is ready, but this browser couldn't set up its signer. Open the same link in Chrome, Firefox or Safari to finish. |
| No OS keychain (headless Linux) | This computer has no keychain to keep the connection. Can I save it in your git settings instead? It's a link to your signer, not your key, and you can revoke it in the signer app. *(yes → a new code)* |
| Someone pastes an nsec | That looks like a private key. Never share it, not even with me. Use a signer app instead. |
| Bad bunker link | That doesn't look like a bunker:// link. Copy it again from your signer app. |

## Counts (before → after)

"Before" is the README flow from loop 10: read the README, open a terminal, run
`ngit account login`, pick nostrconnect, scan, edit the host config to add `--allow-signing`,
restart the host, then return to the chat. Newcomers had no path at all.

| | Before (expert) | After (expert) | Before (newcomer) | After (newcomer) |
|---|---|---|---|---|
| Steps the user takes | 9 | **2** (scan, approve) | 15+ (find an app, make a key, then the 9) | **6** nstart screens + 1 click back |
| Decisions | 4 (login method, which flag, config file, restart) | **0** | unbounded | **2** (name, backup password), email optional |
| Leaves the chat | yes, terminal + config file | no | yes | one browser tab, then back |
| Words read from us | README ≈ 120 | **34** | — | **34** (+ nstart's own text) |
| Tool calls | — | 2 | — | 2 (the agent polls while you're in nstart) |
| Time with the fake signer | — | 0.3 s | — | 0.25 s after nstart returns |

Measured in `bench/onboard-walkthrough.txt` (real ngit, fake signer, netns). Human time is
the scan for experts (about 10 s). nstart says its flow takes about 2 minutes.

## How it works

- `ngit_connect` (no args) starts `ngit account login --nostrconnect --json`. It reads the
  `nostrconnect://` URI from ngit's JSON-lines stderr and returns `say`, the QR as a PNG image,
  `qr_text` for hosts that can't show images, the local page and the nstart link.
  `ngit_connect {wait_s: 50}` waits and wakes on any outcome.
- **Signing unlock.** `ngit_plan` and `ngit_commit` are registered but disabled until a pairing
  completes in this session. The first success enables them and the host gets
  `tools/list_changed`. That is a physical act on the user's own device, which no prompt
  injection can perform (I1). `--allow-signing` keeps the old "on from the start" behaviour, and
  `--read-only` removes `ngit_connect` and both signing tools.
- **The local page** runs on `127.0.0.1:<random>/<128-bit token>/` and checks the Host header.
  It has a big QR with live status, and `/back` is nstart's return address. nstart redirects
  to `…/back#nostr-login=bunker://…`, the page strips the fragment from history and POSTs it to
  `/login`, and the connector runs `ngit account login --bunker-url`.
- **The nstart link:**
  `https://nstart.me/?an=ngit&at=web&ac=<our /back>&afb=yes&aan=yes&aac=yes&asf=yes`
  - forces the bunker step
  - never returns an nsec or ncryptsec
  - skips the follow step

## nstart: what it supports, and its limits

Read from the source at commit 0e089c1 and run locally.

- **Steps:** welcome → yourself (name, picture, about) → download (backup of nsec or
  ncryptsec, optional password) → email (optional, sends the ncryptsec through the nstart
  server) → bunker → follow → back or finish. Keys are made in the browser and kept in
  sessionStorage, which is cleared on return.
- **App params:**
  - `an`, `at` (web | popup | modal | android | ios) and `ac` are needed together; without
    all three every app param is ignored.
  - `afb`/`asb` force or skip the bunker step.
  - `aan`/`aac` suppress returning the nsec or ncryptsec.
  - `asf` skips follows; `s` suggests follows.
  - `aa` sets the accent, `am` the theme, `al` the language, `rn` the referrer.
  - `arr`/`awr` set relays. **Bug:** they are read swapped (`awr` → readRelays, `arr` →
    writeRelays).
- **Return value:** the bunker URI, else the ncryptsec (unless `aac`), else `null` (if
  `aan`), else the nsec. For web/popup it is sent as `ac#nostr-login=<token>`; for modal it
  is posted as `postMessage({type:'WIZARD_COMPLETE'})`.
- **The bunker** is promenade (FROST 2-of-3, coordinator `wss://promenade.fiatjaf.com`), so it
  needs WASM. The bunker key is not the user key. It supports connect, get_public_key and
  sign_event but **no encrypt/decrypt**, which is enough for ngit (tested with a fake signer
  that behaves the same way).
- nstart sends analytics to its own server.
- Without `ac`, the finish page shows the bunker as a QR on wide screens only.

## Known limits

- **Remote hosts.** If the MCP server doesn't run on the user's computer (a hosted agent), the
  `127.0.0.1` return address can't be reached. With `--no-local-page` (`NGIT_MCP_REMOTE=1`) the
  QR still works, since it goes over relays. Newcomers get a plain nstart link and are told to
  scan with a signer app afterwards. A future MCP Apps view could embed nstart's modal and
  hand back the bunker without it going through the model; that is not built.
- **Elicitation is not used.** Hosts disagree on it (some auto-decline or don't support it),
  and one message in plain chat works everywhere.
- **ngit 3.2.0 keychain.** `--secret-storage file` is not honoured for remote-signer logins.
  Without an OS keychain only `git-config` (plaintext) works, so we ask first.
- **Not tested for real:**
  - a real promenade bunker or nstart.me (that would publish to public relays)
  - a real phone signer
  - QR rendering in each host's UI
