# Onboarding: connecting your Nostr identity, inside the chat

Reading needs no setup. Writing (opening a PR, commenting, filing an issue) needs a Nostr
identity. The connector never shows a key to the model, never asks for one, and refuses one
if it is pasted.

## The design, in one sentence

The first time you ask for a write, the agent shows **one message that works for everyone**:
a QR code for people who have a signer app, and "reply with your name and email" for people who don't.
What you do next answers "are you new to Nostr?", so nobody has to be asked it.
A newcomer's encrypted backup is mandatory: the account isn't done until it's in their own inbox.

## The script (exact words)

**Expert (has Amber, nsec.app, Primal, …)**

> **Agent:** Open your Nostr signer app and scan this.
> New to Nostr? Reply with your name and email.
> ‹QR code›
>
> *(scan → approve in the signer app)*
>
> **Agent:** ✓ Connected as Welliv (npub1626pd…3hde). Nothing is posted until you approve it. Not you? Say "switch account".

Pasting a bunker link instead ("here's my bunker://…") connects in one call.

**Newcomer: one answer in the chat, then one page**

> **Agent:** *(same first message)*
> **User:** Ada, ada@example.org
> **Agent:** Last step: I opened your browser. Not there? ‹local page›/backup
>
> *(the page opens by itself. On it: passphrase twice → **Email me my backup** → press Send in the mail app → **I sent it, and my passphrase is saved**. The agent polls with `wait_s=50`.)*
>
> **Agent:** ✓ You're on Nostr as Ada (npub1d8s78…sstl). Nothing is posted until you approve it.

**The page opens itself.** The server opens it in your default browser (`open`, `xdg-open` or `rundll32`, with no shell, and only our own
link). The link stays in the chat as a fallback. Nothing opens on a machine with no screen, in tests, with `--no-open` (or
`NGIT_MCP_OPEN=0`), or if the opener fails. Then the chat says "Last step: open ‹link›" (I27).

**Partial answers are fine.** The agent passes whatever the user gave and asks only for what's missing,
in any order: "Email for your backup?" or "What should people call you?". "I'm new" alone gets "Your name and email?".
Everything already said is remembered for the session (I21). "Start over" or scanning the QR drops it.

**The email can't be skipped.** "skip", "no" or nothing gets one line, then the question again:
"I need your email: your encrypted backup goes there, and it's the only way back in if you lose this device. What is it?"
A malformed address gets "That email doesn't look right. Try again."

**Why the page creates the account.** The key is made only when a valid passphrase is submitted. Close the tab before that
and nothing exists: no key, no profile, no unlocked tool. Writing unlocks only after "I sent it". Quit between the two and
a marker file (npub + email) sends every later session back to the page, not to the "Shall I post for you?" yes.

**The page (local, token-locked, 127.0.0.1)**

Step 1, before anything exists:
> **Pick a passphrase**
> It locks the backup you email to yourself.
> [Passphrase] [Same again] *(both `type=password`, no `name`, so never in a URL)*
> 12+ characters. A few random words work well.
> **Lose it and nobody can recover your account, not even us.**
> [Email me my backup]

That one click creates the account, NIP-49-encrypts the key and opens the user's mail app with the email ready:
to their address, subject "Your Nostr account backup", body = npub + ncryptsec + how to restore. Never the key, never the passphrase.

Step 2:
> **Press Send in your mail app**
> It didn't open? *(link: the same `mailto:`)*
> [I sent it, and my passphrase is saved]
> ▸ No mail app? *(folded: the npub + ncryptsec to copy, or download as a file)*

Step 3: "✓ Done. Go back to your chat."

Passphrase rules (checked by the connector, not just the page): 12–256 characters, at least 5 different ones, NFKC-normalised
(as nstart does). The page also checks the two fields match.

**Locked down.** The page may run only its own two scripts and talk only to its own origin (Content-Security-Policy with script
hashes, I22). Verified in real headless Chrome.

**There is no plain-nsec download, copy or QR anywhere.** Only the NIP-49 `ncryptsec` leaves the connector, and only to the user's own browser page.

**Hosted agent (`--no-local-page`): refused, and that's a proven limit**

> **User:** I'm new, I'm Cleo
> **Agent:** I can't set up a new account from here: the backup step needs a page on your own computer. Create an account in a signer app such as Amber or nsec.app, then scan the code.

The opening message on a hosted agent also drops the newcomer line. We checked whether a static page could fix this
(key made and encrypted in the browser, only the npub returned). It can't, safely:

1. **A hosted agent signs on the host.** So the key must end up either on the host, or in a signer the host can reach.
2. **Key on the host:** the passphrase (or the ncryptsec) must cross between the user and the host. The only paths are the chat,
   which the model reads, or a page on the host, which `--no-local-page` means doesn't exist. Encrypting the key to a
   browser-made public key that travels through the chat looks safe, but the model chooses what it passes to the tool: an
   injected model swaps in its own public key and decrypts the key. The user can't tell.
3. **Key in the browser:** the host can only sign through it while the tab is open (a tab is not a signer). To keep posting
   the user must import it into a signer app and scan the QR, which is exactly the path we already point them to.

So every safe hosted design ends in "use a signer app". We keep the refusal and say so in one line.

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
| "skip" / no email | I need your email: your encrypted backup goes there, and it's the only way back in if you lose this device. What is it? |
| Bad email | That email doesn't look right. Try again. |
| Weak or mismatched passphrase (page) | Use at least 12 characters. A few random words work well. / Mix it up a little: that one repeats too much. / The two passphrases are different. |
| Only a name, or only an email | Email for your backup? / What should people call you? *(what they already said is kept)* |
| Quit before confirming the email | New session: Still waiting for your backup: open ‹local page›/backup *(chat "yes" can't skip it; the mail still goes to their address)* |
| Newcomer on a hosted agent | I can't set up a new account from here: … *(see above)* |
| Name too long or empty | Please give me a name of up to 50 characters. |
| No OS keychain, signer login | This computer has no keychain to keep the connection. Can I save it in your git settings instead? … *(keys made here don't need this: ngit falls back to its own file store)* |
| Someone pastes an nsec (as a bunker or a name) | That looks like a private key. Never share it, not even with me. Use a signer app instead. |
| "Back up my key again" | Open ‹local page›/backup to make a fresh backup of your key. *(hosted: "Your key is on the machine running me. To move it to your phone, run "ngit account export-keys" there.")* |

## Counts

Measured from the code by `bench/newcomer.ts`, held by a test (I25).

| | Expert | Newcomer, local (loop 18 → 19) | Newcomer, hosted |
|---|---|---|---|
| Chat answers | 0 | 2 → **1** (name + email together) | refused with 1 line |
| Link clicks | — | 1 → **0** (loop 20: the page opens itself) | — |
| Page | — | 2 typed fields + 5 clicks → 2 typed fields + **2 clicks** | — |
| Leaves the chat | no | once, for one page | no |
| Tool calls | 2 | 4 → 3 | 1 |
| Words the user reads (chat + page + email) | 35 → 32 | 203 → 131 → **136** (loop 20: +5 words, −1 click) | unchanged |

The honest floor for the page is 2 typed fields + 2 clicks: the passphrase twice is the rule; one click must start the
mail (a page can't send email by itself); and one click must say it was sent, because a `mailto:` link reports nothing back.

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
1. The page POSTs the passphrase to the connector, over 127.0.0.1 and from the page's own
   origin. (First submission: only now does the connector run `ngit account create`.)
2. The connector reads the key with `ngit --signer <npub> account export-keys --secret`
   through a pipe.
3. It encrypts the key with NIP-49 (`nip49.encrypt(sk, passphrase, 16, 0x02)`: version 0x02, scrypt log_n 16,
   key-security byte 0x02, nstart's defaults), zeroes it, and returns `{ncryptsec, npub, mailto}`
   to that browser page only.

The model only ever sees the page's URL. The passphrase never goes through chat or tool output.

**The profile.** ngit publishes kind 0 `{"name": …}` and a kind 10002 relay list to its
default relays when the account is created (after the passphrase, not before). In every test the relays are a local relay inside a network namespace.

## Email backup: what we chose

nstart emails the `ncryptsec` through its own server: `POST /send-email` on nstart.me.
It is undocumented and meant for nstart's own UI, so we don't borrow it, and we don't run a mail service of our own.
Instead the page opens a `mailto:` to the user's address and **their own mail app is the sender**.
No third party sees the backup, and no mail server is trusted.

We are stricter than nstart: the email and passphrase are mandatory, and the account isn't "done" until the user confirms
the mail is in their inbox or sent folder. nstart lets people skip both.

The address is kept in memory to fill the link, and in the state-dir marker until the backup is confirmed, so a restart doesn't lose it.

## Known limits

- **Keys made here sign without asking.** A signer app asks on your phone before every
  signature; a key made by `ngit account create` doesn't. The gate is the plan → approve →
  commit flow in the chat, plus the "Shall I post for you?" confirmation in later sessions.
  For a second factor, put the key in a signer app (import the ncryptsec from the email) and connect with the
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
- **Hosted agents can't create accounts.** There is no page the user can reach (127.0.0.1 on the host), so we refuse and point to a signer app.
- **The email isn't verified.** We can't see the user's mailbox. The "I sent it" click is the user's word. A mistyped address would send the backup to a stranger, but it is encrypted with a passphrase only the user knows.
- **`mailto:` can fail.** No mail app, or a client that truncates long bodies. The page also offers copy and a download (npub + ncryptsec only).
- **Passphrase strength is a simple rule** (12+ characters, 5+ distinct). It is not a guarantee against a weak phrase; scrypt log_n 16 slows guessing but doesn't stop it.
- **Quit midway.** A key exists after the passphrase is submitted even if the email is never confirmed. Tools stay locked (this process and later ones, via a marker), but if the user abandons everything an account and its published profile remain. `--allow-signing` is the operator's explicit opt-in and bypasses the lock.
- **Webmail as the mail handler.** If the browser hands `mailto:` to a webmail site, the tab may navigate there. Back returns to the page (the account already exists; submitting the passphrase again re-makes the backup).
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
  - importing the emailed ncryptsec into a real signer app
  - mail apps' handling of the `mailto:` body
