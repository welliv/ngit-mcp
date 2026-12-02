# Onboarding: connecting your Nostr identity, inside the chat

Reading needs no setup. Writing (opening a PR, commenting, filing an issue) needs a Nostr
identity. The connector never shows a key to the model, never asks for one, and refuses one
if it is pasted.

## The design, in one sentence

The first time you ask for a write, the agent shows **one message that works for everyone**:
a QR code for people who have a signer app, and "just tell me your name" for people who don't.
What you do next answers the question "are you new to Nostr?", so nobody has to be asked it.
A newcomer's email and encrypted backup are mandatory: the account isn't done until the backup is in their own inbox.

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

**Newcomer: two questions in the chat, then one page. The email backup is mandatory**

> **Agent:** *(same first message)*
> **User:** I'm new, call me Ada
> **Agent:** Email for your backup?
> **User:** ada@example.org
> **Agent:** Almost there. Open ‹local page›/backup and choose a passphrase.
>
> *(on the page: passphrase twice, tick "I saved my passphrase", Continue; "Open my email app", send; tick "I sent it…", Finish. The agent polls with `wait_s=50`.)*
>
> **Agent:** ✓ You're on Nostr as Ada (npub1d8s78…sstl). Your encrypted backup is in your email. Nothing is posted until you approve it.

**The email can't be skipped.** If the user says "skip" or "no" or sends nothing, the agent says one line and asks again:
"I need your email: your encrypted backup goes there, and it's the only way back in if you lose this device. What is it?"
A malformed address gets "That email doesn't look right. Try again."

If the user only says "I'm new", the agent first asks "What should people call you?". After the email question the
name is remembered for the session, so the follow-up only needs the email. A new name
replaces it. Scanning the QR or saying "start over" drops it.

**Why this order (page-driven creation).** The key is created only when the user submits a valid passphrase on the page. Until then
there is no key, no profile on any relay and no unlocked tool. If they close the tab, nothing exists. The alternative (create
the account in chat, then insist on the backup) leaves an unbacked account if they walk away. Writing unlocks only after the user ticks
"I sent it, and I can see it in my inbox or sent folder". If they quit between the passphrase and that tick, the account exists
but a marker file in the state dir makes every later session return to the backup page instead of the "Shall I post for you?" yes.

**The page (local, token-locked, 127.0.0.1)**

Step 1, before anything exists:
> **Protect your account**
> Your key stays on this computer. Choose a passphrase to lock your backup, then email the backup to yourself.
> [Passphrase] [Same again] *(both `type=password`)*
> At least 12 characters. A few random words work well.
> **If you lose this passphrase, nobody, including us, can recover your account.**
> ☐ I saved my passphrase somewhere safe  *(Continue stays disabled until ticked)*

Step 2, after the passphrase is accepted (the account is created and the key encrypted):
> **✓ Your backup is ready**
> Send it to yourself so you can always get back in.
> [Open my email app] *(a `mailto:` to their address; subject "Your Nostr account"; body: npub, ncryptsec, "Remember to save your passphrase in a safe place! If you lose it, nobody can recover your account.")*
> *(the ncryptsec in a box; "No email app? Copy this, or download it as a file." The file holds npub + ncryptsec only.)*
> ☐ I sent it, and I can see it in my inbox or sent folder → [Finish]

Step 3: "✓ All done. Go back to your chat."

Passphrase rules (the connector checks them, not just the page): at least 12 characters, at most 256, at least 5 different characters,
normalised with NFKC (as nstart does). The two fields must match and the checkbox must be ticked or the POST is refused.

**There is no plain-nsec download, copy or QR anywhere.** Only the NIP-49 `ncryptsec` leaves the connector, and only to the user's own browser page.

**Hosted agent (`--no-local-page`): refused**

> **User:** I'm new, I'm Cleo
> **Agent:** I can't set up a new account from here: the backup step needs a page on your own computer. Create an account in a signer app such as Amber or nsec.app, then scan the code.

The mandatory backup needs a page the user's browser can reach on the connector's machine. A hosted agent has none, so we
refuse rather than create an account that has no backup. Weakening the rule for hosted users would break the promise for exactly
the people who can least recover. The opening message on a hosted agent also drops the "just tell me your name" line.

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
| Weak or mismatched passphrase (page) | Use at least 12 characters. A few random words work well. / Mix it up a little: that one repeats too much. / The two passphrases are different. / Please tick the box to say you saved your passphrase. |
| Quit before confirming the email | New session: Still waiting for your backup. Open ‹local page›/backup *(chat "yes" can't skip it)* |
| Newcomer on a hosted agent | I can't set up a new account from here: … *(see above)* |
| Name too long or empty | Please give me a name of up to 50 characters. |
| No OS keychain, signer login | This computer has no keychain to keep the connection. Can I save it in your git settings instead? … *(keys made here don't need this: ngit falls back to its own file store)* |
| Someone pastes an nsec (as a bunker or a name) | That looks like a private key. Never share it, not even with me. Use a signer app instead. |
| "Back up my key again" | Open ‹local page›/backup to make a fresh backup of your key. *(hosted: "Your key is on the machine running me. To move it to your phone, run "ngit account export-keys" there.")* |

## Counts

| | Expert | Newcomer, local | Newcomer, hosted |
|---|---|---|---|
| Questions we ask | 0 | **2** (name, email) | refused with 1 line |
| User actions | scan + approve | 2 chat answers, then on the page: passphrase ×2, 1 tick, Continue, send mail, 1 tick, Finish (**5 page steps**) | none |
| Leaves the chat | no | once, for one page | no |
| Tool calls | 2 | 3 (name, email, poll) | 1 |
| Words we show | 38 | 34 (about 57 with one skip re-ask) | 31 |
| Time (real ngit, local relay, excluding human time) | 0.3 s | 0.5 s (scrypt log_n 16 included) | 0 s |

The previous version sent newcomers to nstart.me: six screens in another tab, two decisions,
and it couldn't return to hosted agents at all. The version before this had an optional email and unlocked writing straight away.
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
1. The page POSTs the passphrase to the connector, over 127.0.0.1 and from the page's own
   origin. (First submission: only now does the connector run `ngit account create`.)
2. The connector reads the key with `ngit --signer <npub> account export-keys --secret`
   through a pipe.
3. It encrypts the key with NIP-49 (`nip49.encrypt(sk, passphrase, 16, 0x02)`: version 0x02, scrypt log_n 16,
   key-security byte 0x02, nstart's defaults), zeroes it, and returns `{ncryptsec, npub, email}`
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

The address is kept in memory only to fill the link (and is lost on a restart; see limits).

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
- **The email isn't verified.** We can't see the user's mailbox. The "I sent it, and I can see it" tick is the user's word. A mistyped address would send the backup to a stranger, but it is encrypted with a passphrase only the user knows.
- **`mailto:` can fail.** No mail app, or a client that truncates long bodies. The page also offers copy and a download (npub + ncryptsec only).
- **Passphrase strength is a simple rule** (12+ characters, 5+ distinct). It is not a guarantee against a weak phrase; scrypt log_n 16 slows guessing but doesn't stop it.
- **Quit midway.** A key exists after the passphrase is submitted even if the email is never confirmed. Tools stay locked (this process and later ones, via a marker), but if the user abandons everything an account and its published profile remain. The email address is lost on restart, so the resumed page's mail link has no recipient. `--allow-signing` is the operator's explicit opt-in and bypasses the lock.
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
