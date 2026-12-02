# ngit-mcp

**Let an AI assistant read and work with git repositories that live on Nostr. It is safe by default.**

[ngit](https://ngit.dev) is a way to host git repos on Nostr. There is no GitHub: pull requests,
issues and comments are signed events on relays. `ngit-mcp` connects that world to any MCP host
(Claude Desktop, Cursor, Grok Bot and others), so an assistant can:

- **Read**: a repo's maintainers and servers, the PR and issue lists, full threads with CI, the
  actual code diff of a PR, and a live feed of "what happened since…".
- **Act** (only when you switch it on): open or update a PR, comment, create an issue, label,
  close or reopen, merge. Each action is shown to you as a plan first, and **your own signer app
  signs it**. The server never holds a key.

## Why it's nice

| | |
|---|---|
| ⚡ **Fast** | Repeat reads take about **0.2 ms** instead of about 560 ms, and stay fresh via a live relay subscription. With `--warm`, the first read is instant too. |
| 👋 **Connect in the chat** | Ask for a write and you get one message: a QR for your signer app, or "reply with your name and email". New to Nostr? One answer, then one local page that opens by itself: type a passphrase twice, click to email yourself the encrypted backup, click once it's sent. The key is made on this machine, never shown to the AI, and nothing is finished until the backup is in your inbox. No terminal, no config. See [ONBOARDING.md](ONBOARDING.md). |
| 🔒 **Can't post until you connect** | Signing tools stay off until you pair a signer in this session, which is a physical act on your own device. Reads need no setup and run in a private, keyless home that cannot reach a signer. |
| 🧾 **Plan → approve → commit** | Every write is a plan with an exact preview and a token. The token is a hash of the exact command, so what you approved is exactly what runs. |
| 🔁 **Never posts twice** | Before any retry it checks the relays for the event. If the relays can't be reached, it refuses instead of guessing. |
| 🛡️ **Prompt-injection fencing** | Anything other people wrote comes back inside `<untrusted author=… role=…>`, so the assistant knows what is data and what is an instruction. |
| 🤐 **No secrets in output** | Keys and bunker secrets are redacted from every response, including errors. |

## Install

Requires Node ≥ 20 and [ngit](https://ngit.dev/install) on your `PATH`.

```bash
git clone <this repo> ngit-mcp && cd ngit-mcp
npm install && npm run build
```

### Add it to your MCP host

```json
{
  "mcpServers": {
    "ngit": {
      "command": "node",
      "args": ["/path/to/ngit-mcp/dist/index.js",
               "--warm", "nostr://npub1…/relay.ngit.dev/my-repo"]
    }
  }
}
```

That's all the setup there is. Reading works at once. The first time you ask for a write, the
assistant calls `ngit_connect` and shows you this:

> Open your Nostr signer app and scan this.
> New to Nostr? Reply with your name and email.
> ‹QR›

Scan it and approve, and you get "✓ Connected as you". Or reply "Ada, ada@example.org": you get
"Last step: I opened your browser", a page where you pick a passphrase and email yourself the encrypted key,
then "✓ You're on Nostr as Ada (npub…). Nothing is posted until you approve it." From then on every
write is shown to you as a plan first, and your signer app asks before signing. The full
script and every failure case are in [ONBOARDING.md](ONBOARDING.md).

Optional flags:

| Flag | Effect |
|---|---|
| `--allow-signing` | Enables `ngit_plan` and `ngit_commit` from the start for the ngit account that is already logged in, with no pairing needed. |
| `--read-only` | No writing at all: removes `ngit_connect` and the signing tools. Always wins. |
| `--secret-storage <auto\|file\|git-config>` | Passed to `ngit account login`. Without an OS keychain the assistant asks before falling back to `git-config`. |
| `--no-open` | Don't open the backup page in your browser; the link stays in the chat. Same as `NGIT_MCP_OPEN=0`. It never opens on a machine with no screen. |
| `--no-local-page` | For servers that don't run on your computer: no `127.0.0.1` pairing or backup page. The QR still works. Newcomer account creation is refused (the mandatory backup needs the page) and they are pointed to a signer app. |
| `--signer-relay <url>` | Override the pairing relays. |
| `--warm <repo>` | Preloads a repo at startup, so the first call is instant. |
| `--lockdown` | Hides text from people who are not maintainers or in `--allow-npub`. |
| `--allow-npub <npub>` | Marks extra people as trusted. |
| `--repo-allowlist <repo,…>` | Refuses every other repo. Entries must use npub or naddr form. |
| `--allow-local-git` | Lets `ngit_pr_diff` fetch over plain http from 127.0.0.1 or localhost, for a local GRASP server. Off by default, because PR clone URLs are chosen by whoever opened the PR. |
| `--state-dir <dir>` | Where caches live (default `~/.local/state/ngit-mcp`). |

## Tools

| Tool | What it does |
|---|---|
| `ngit_repo` | Name, maintainers, git servers, health |
| `ngit_list` | `type: pr \| issue`, with optional status, label and author filters |
| `ngit_get` | One PR or issue with its comment thread (PRs include CI) |
| `ngit_pr_diff` | Diffstat and unified diff of a PR, fetched straight from its git servers |
| `ngit_activity` | New PRs, issues, comments, status changes and updates since a time (live) |
| `ngit_connect` | Connects your identity. It returns the QR (as an image and as text) and waits with `wait_s`, or takes a pasted `bunker://` link, or starts a newcomer account from `name` + `email` (both required, in any order; the local page then creates it and makes the backup). `backup` points to the page for a fresh backup. Refuses anything that looks like a private key. |
| `ngit_plan` | *(signing)* Builds an exact plan and token for pr_open, pr_update, comment, issue_create, status, label or merge. Publishes nothing. |
| `ngit_commit` | *(signing)* Runs a plan by token. Your signer app asks you to approve. Call it again with the same token to check progress; it never publishes twice. |

Every read accepts `fresh: true` to force a network round trip. Repos can be written as `nostr://<npub>/<relay>/<id>`, `naddr1…`, or with a NIP-05 owner such as `nostr://dan@gitworkshop.dev/relay.ngit.dev/ngit`.

## Demo (real output, read-only, against a public repo)

```
> tools: ngit_repo, ngit_list, ngit_get, ngit_pr_diff, ngit_activity
> ngit_repo  (610.7 ms, fetched)
  name=<untrusted author="npub1m5tu…" role="maintainer">routstrd-remote</untrusted>  maintainers=1
> ngit_list type=pr  (555.3 ms, fetched)  count=2
  [open] <untrusted author="npub1626p…" role="other">feat(npubs): per-npub model allowlist and expiry</untrusted>
  [applied] <untrusted author="npub1m5tu…" role="maintainer">feat(admin): seed the container's own identity as the first admin</untrusted>
> ngit_list type=pr again  (0.9 ms, memory)
> ngit_get type=pr  (549.0 ms)  comments=0
> ngit_pr_diff  (1455 ms cold / 1.4 ms warm)   6 files changed, 667 insertions(+), 30 deletions(-)
> ngit_activity since=0  (2.5 ms)  events=5
```

To reproduce it, run `npx tsx scripts/demo.ts [repo]`. A signing session looks like this:

```
assistant → ngit_plan {action:"comment", on:"pr", id:"nevent1…", body:"LGTM"}
server    ← {token:"ngp_3f…", signer:"npub1you…", preview:{what:"Comment on pr", body:"LGTM"},
             commands:[["ngit","--repo","nostr://…","pr","comment","nevent1…","--body=LGTM","--json"]]}
assistant: "I'll post 'LGTM' on PR #… as npub1you… — OK?"   you: "yes"
assistant → ngit_commit {token:"ngp_3f…"}          (your phone asks you to approve; you tap Approve)
server    ← {state:"done", attempt:1, result:{…}}
```

## Speed (real MCP round trips, routstrd-pro on relay.ngit.dev)

| Tool | Raw `ngit` CLI | ngit-mcp cold | ngit-mcp warm p50 | with `--warm`, first call |
|---|---|---|---|---|
| repo | 545–1361 ms | 1215 ms | 0.22 ms | 7 ms |
| pr list | ≈570 ms | 540 ms | 0.35 ms | 1 ms |
| pr view | ≈560 ms | 553 ms | 0.44 ms | — |
| issue list | ≈560 ms | 539 ms | 0.12 ms | 1 ms |
| pr diff | (no equivalent) | 1484 ms | 1.5–1.9 ms | — |
| activity | (no equivalent) | 2 ms | 0.6 ms | — |

A cold read is ngit itself, because ngit stays the source of truth. Every later read is served from
memory and refreshed in the background. A live relay subscription marks it stale as soon as anything
changes. Raw numbers are in `bench/` (`npm run bench`).

## Tests

```bash
npm test               # 80 tests (35 property checks, a 5,040-run model check of the
                       # signing protocol, the real server process); fakes, no network (≈60 s)
./test/e2e/run.sh      # 29 tests: real ngit + git-remote-nostr + real signatures with a
                       # throwaway key, against a local relay AND a local GRASP server
                       # (relay + git smart-HTTP enforcing GRASP push rules), inside a
                       # network namespace with NO internet (needs unshare)
```

The onboarding e2e pairs real ngit with a scripted NIP-46 signer (throwaway keys) in these
modes: ok, asleep, never answers, rejects, no keychain, already logged in, and a
pasted promenade-style bunker followed by a signed issue through it. It also runs the
newcomer wizard (mandatory email, passphrase rules, abandon-and-resume, and hosted refusal) using real `ngit account create` against
a local relay. That covers the backup page (its ncryptsec decrypts to the exact key ngit
stores, with log_n 16 and ksb 0x02; nothing unlocks before the email is confirmed) and a signed issue with the new key, and it checks every byte of tool output for the
key. The backup page is also driven in real headless Chrome under its Content-Security-Policy.

The e2e covers the whole PR lifecycle: open → diff → update (revision) → stale-plan refusal →
comment → draft/ready → merge and publish. It also checks that a rogue push is rejected by the
GRASP rules.
`INVARIANTS.md` lists the 27 invariants, how each is proved or checked, and the 22 bugs we
fixed. Each bug has a regression test, and a meta-test fails if one is missing
(`test/regressions.test.ts`). `LOOPS.md` is the build diary.

## Limitations

- A cold read costs one ngit call (about 0.55–1.2 s). Use `--warm` for the repos you care about.
- A key created in the chat signs without asking on a device; the approval is the plan step
  in the chat. Import your emailed backup into a signer app for a second factor. On a hosted agent the
  key lives on the host. See ONBOARDING.md, limits.
- The signer is whichever ngit account is active in your environment. The connector never
  holds keys. Tests use throwaway keys only; the QR pairing was checked once live with a real
  phone signer.
- Plans live in memory. After a restart, make a new plan. The new plan warns
  (`possible_duplicate`) if you published a matching event in the last 10 minutes.
- The GRASP server used in the e2e is a minimal test implementation written for this project,
  not ngit-grasp itself. ngit 3.2.0 and git-remote-nostr are the real thing.
- `ngit_pr_diff` fetches from https clone URLs named in the PR. That means it can reach any
  https host the PR author chose, but only to read git objects.
- Short lowercase words (≤20 letters, such as status values) are left unfenced by design.
