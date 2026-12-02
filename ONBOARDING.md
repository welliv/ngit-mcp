# Onboarding: connecting your Nostr identity, inside the chat

Reading needs no setup. Writing (opening a PR, commenting, filing an issue) needs a Nostr
identity. The connector never shows a key to the model, never asks for one, and refuses one
if it is pasted.

## The design, in one sentence

The first time you ask for a write, the agent shows **one message that works for everyone**:
a QR code for people who have a signer app, and "just tell me your name" for people who don't.
What you do next answers the question "are you new to Nostr?", so nobody has to be asked it.

## The script (exact words)

**Expert (has Amber, nsec.app, Primal, …)**

> **Agent:** Open your Nostr signer app and scan this.
> New to Nostr? Just tell me your name and I'll set you up here.
> ‹QR code›
>
> *(scan → approve in the signer app)*
>
> **Agent:** ✓ Connected as Welliv (npub1626pd…3hde). Nothing is posted until you approve it. Not you? Say "switch account".

Pasting a bunker link instead ("here's my bunker://…") connects in one call.

**Newcomer: two questions, everything in the chat**

> **Agent:** *(same first message)*
> **User:** I'm new, call me Ada
> **Agent:** Email for your backup? (optional)
> **User:** ada@example.org
> **Agent:** Last step: open ‹local page›/backup and choose a backup password.
> ✓ You're on Nostr as Ada (npub1px5kw…j8f4). Nothing is posted until you approve it.

If the user only says "I'm new", the agent first asks "What should people call you?". That is
question 1, and the email is question 2. After the email question, the name is remembered for
the session, so the follow-up only needs the email (including "" or "skip"). A new name
replaces it. Scanning the QR or saying "start over" drops it.

If they skip the email ("skip"), the last message is just the ✓ line. There is no step
outside the chat at all.

The backup page is the only step outside the chat:
1. Type a password twice.
2. Click **Make my backup**.
3. Then use one of:
   - **Download**
   - **Copy**
   - **Email it to me** (opens your own mail app, already addressed to you)
   - a QR code, which Amber or nsec.app can import ("move your key to your phone")

**Hosted agent (`--no-local-page`): one question**

> **User:** I'm new, I'm Cleo
> **Agent:** ✓ You're on Nostr as Cleo (npub1p6et6…fm72). Nothing is posted until you approve it.
> Your key is kept on the machine running me, not in this chat.

There's no email question, because there's no page the user could open to set a password.

## Every failure

| What happens | What the user sees |
|---|---|
| Still scanning, or the QR got lost | Still waiting. Scan the code with your signer app, or open ‹local page with a big QR›. |
| Approved, but the answer never arrived (seen live: signer asleep, or the relay dropped it) | Re-scanning the same code works while it is valid. After ngit's 120 s window: "Here's a fresh code (the last one expired). Open your signer app first, then scan it." The new QR comes in the same turn. |
| Three codes expire unanswered | No rush. Say "connect" when you're ready. |
| Wrong account | Every success names the account. "switch account" gives a new code. |
| Already connected with a signer, new session | You're signed in as Ada (…). To let me post for you, scan this once with your signer app. |
| Account made here, new session | You're signed in as Ada (…). Shall I post for you when you ask? You'll still approve every post. *(yes → `confirm`)* |
| "I'm new" on a computer that already has an account | This computer already has a Nostr account: Bob (…). Use it, or make a new one? |
| Bad email | That email doesn't look right. Try again, or say skip. |
| Name too long or empty | Please give me a name of up to 50 characters. |
| No OS keychain, signer login | This computer has no keychain to keep the connection. Can I save it in your git settings instead? … *(keys made here don't need this: ngit falls back to its own file store)* |
| Someone pastes an nsec (as a bunker or a name) | That looks like a private key. Never share it, not even with me. Use a signer app instead. |
| "Move my key to my phone" | Open ‹local page›/backup to back up your key or move it to your phone. *(hosted: "Your key is on the machine running me. To move it to your phone, run "ngit account export-keys" there.")* |

## Counts

| | Expert | Newcomer, local | Newcomer, hosted |
|---|---|---|---|
| Questions we ask | 0 | **2** (name, email) | **1** (name) |
| User actions | scan + approve | 2 answers (+ password page if they gave an email) | 1 answer |
| Leaves the chat | no | only for the backup password, and only with an email | no |
| Tool calls | 2 | 2 | 1 |
| Words we show | 38 | 20 + 5 + 28 | 20 + 27 |
| Time (real ngit, local relay) | 0.3 s | 0.07 s | 0.06 s |

The previous version sent newcomers to nstart.me: six screens in another tab, two decisions,
and it couldn't return to hosted agents at all. The version before that had no newcomer path.
Measurements are in `bench/onboard-walkthrough.txt`.

## How the key is made and used (and why this way)

The connector runs **`ngit account create --name <name> --json`** on its own machine.

- **Key creation and storage.** ngit generates the key and puts it straight into its own
  credential store: the OS keychain, or ngit's file store when there is no keychain. It also
  publishes the profile.
- **Never in the connector's output.** Its stdout is `{action:"created", npub, published}`,
  and the connector never echoes ngit's output on this path.
- **Signing.** ngit signs with that key like any local key. No bunker process has to stay
  running.

**Rejected alternatives:**
- **A local NIP-46 bunker run by the connector.** It would need a long-lived key file of our
  own, a process that must be up for every signature, and more code, all to hide a key that
  ngit can already hold.
- **`ngit account login --nsec-file` from a key we generate.** It works, but it means a key
  in our memory and a temp file on disk, for no gain.

**The one time the connector touches the key** is the backup page:
1. The page POSTs the password to the connector, over 127.0.0.1 and from the page's own
   origin.
2. The connector reads the key with `ngit --signer <npub> account export-keys --secret`
   through a pipe.
3. It encrypts the key with NIP-49 (scrypt log_n 16), zeroes it, and returns the
   `ncryptsec` to that browser page only.

The model only ever sees the page's URL.

**The profile.** ngit publishes kind 0 `{"name": …}` and a kind 10002 relay list to its
default relays. We keep this because "What should people call you?" is only useful if people
can see the name. In every test the relays are a local relay inside a network namespace.

## Email backup: what we chose

nstart emails the `ncryptsec` through its own server: `POST /send-email` on nstart.me, with
`{to, ncryptsec, npub}` and a signed Nostr event with 20-bit proof of work as authorization.
It is technically callable by anyone, but it is undocumented (it's not in nstart's
APPS-INTEGRATION.md) and meant for nstart's own UI. Using it would mean borrowing someone
else's mail server without asking, so we don't. We also don't run a mail service of our own. Instead the backup page gives the
encrypted backup to the user and offers **"Email it to me"**, a `mailto:` link to the address
they gave. Their own mail app sends it to themselves.

The address is kept in memory only to fill that link. It is never stored or sent anywhere by
us.

## Known limits

- **Keys made here sign without asking.** A signer app asks on your phone before every
  signature; a key made by `ngit account create` doesn't. The gate is the plan → approve →
  commit flow in the chat, plus the "Shall I post for you?" confirmation in later sessions.
  For a second factor, move the key to your phone with the backup page and connect with the
  QR.
- **Prompt injection.** Injected text could ask the agent to "create an account". On a
  computer with no account, that would make a throwaway identity and publish its profile. On
  a computer that already has an account it is refused ("already has a Nostr account"). It
  never touches an existing key.
- **Where the key lives.** It lives on the machine that runs the connector. On a hosted agent
  that is the host, and we say so in the chat. If the agent also has a shell on that machine,
  the key is only as private as that shell is, because it could run `ngit account
  export-keys` itself. The backup page adds nothing an agent with a shell doesn't already
  have.
- **Hosted agents.** There is no backup page (the user can't reach 127.0.0.1 on the host), so
  moving the key to a phone means running `ngit account export-keys` on that machine.
- **The lost first scan.** In the live test the approval of the first scan never reached
  ngit. The URI already lists three relays (bucket.coracle.social, nos.lol, relay.ditto.pub),
  so adding relays wasn't clearly the fix, and we couldn't reproduce it without the phone.
  What we did:
  - The first message now starts with "Open your Nostr signer app".
  - The same code can be re-scanned.
  - An expired code is replaced in the same turn.
- **Elicitation is not used.** Hosts disagree on it, and plain chat works everywhere.
- **The nstart link was removed.** With `--no-local-page` it lacked `at`/`ac`, so nstart
  ignored all of `afb`/`aan`/`aac`/`asf`. On local hosts it worked, but it took the user out
  of the chat for six screens. The in-chat wizard replaces it.
- **ngit 3.2.0.** `--secret-storage file` is not honoured for remote-signer logins (the
  `no_keychain` question). Keys from `account create` do fall back to the file store
  correctly.
- **Not tested for real:**
  - publishing a real profile to public relays
  - a real phone importing the ncryptsec QR
  - mail apps' handling of the `mailto:` body
