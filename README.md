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
| 🔒 **Read-only unless you say so** | Signing tools do not even exist until you pass `--allow-signing`. Reads run in a private, keyless home that cannot reach a signer. |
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

The server starts read-only. To let the assistant propose writes, add `"--allow-signing"`.
First log in yourself with `ngit account login`, using a remote signer such as Amber or
nsec.app. Optional flags:

| Flag | Effect |
|---|---|
| `--allow-signing` | Registers `ngit_plan` and `ngit_commit`. `--read-only` always wins. |
| `--warm <repo>` | Preloads a repo at startup, so the first call is instant. |
| `--lockdown` | Hides text from people who are not maintainers or in `--allow-npub`. |
| `--allow-npub <npub>` | Marks extra people as trusted. |
| `--repo-allowlist <repo,…>` | Refuses every other repo. |
| `--state-dir <dir>` | Where caches live (default `~/.local/state/ngit-mcp`). |

## Tools

| Tool | What it does |
|---|---|
| `ngit_repo` | Name, maintainers, git servers, health |
| `ngit_list` | `type: pr \| issue`, with optional status, label and author filters |
| `ngit_get` | One PR or issue with its comment thread (PRs include CI) |
| `ngit_pr_diff` | Diffstat and unified diff of a PR, fetched straight from its git servers |
| `ngit_activity` | New PRs, issues, comments, status changes and updates since a time (live) |
| `ngit_plan` | *(signing)* Builds an exact plan and token for pr_open, pr_update, comment, issue_create, status, label or merge. Publishes nothing. |
| `ngit_commit` | *(signing)* Runs a plan by token. Your signer app asks you to approve. Call it again with the same token to check progress; it never publishes twice. |

Every read accepts `fresh: true` to force a network round trip.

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
| repo | 545–1361 ms | 1093 ms | 0.34 ms | 6 ms |
| pr list | ≈570 ms | 570 ms | 0.23 ms | 1 ms |
| pr view | ≈560 ms | 538 ms | 0.25 ms | — |
| issue list | ≈560 ms | 572 ms | 0.16 ms | 1 ms |
| pr diff | (no equivalent) | 1455 ms | 1.4 ms | — |
| activity | (no equivalent) | 1 ms | 0.5 ms | — |

A cold read is ngit itself, because ngit stays the source of truth. Every later read is served from
memory and refreshed in the background. A live relay subscription marks it stale as soon as anything
changes. Raw numbers are in `bench/` (`npm run bench`).

## Tests

```bash
npm test               # 40 tests / 21 property suites, uses fakes, no network (≈45 s)
./test/e2e/run.sh      # real ngit + real signatures, throwaway key, local relay,
                       # inside a network namespace with NO internet (needs unshare)
```

`INVARIANTS.md` lists the 11 invariants, how each is proved or checked, and the 7 bugs
that property testing and model checking found. `LOOPS.md` is the build diary.

## Limitations

- Repo owners must be given as an npub or naddr. NIP-05 names (`alice@example.com`) are not resolved.
- A cold read costs one ngit call (about 0.55–1.1 s). Use `--warm` for the repos you care about.
- `pr_open`, `pr_update` and `merge` have been model-checked with fakes. They have not yet run
  end to end against a local git server; comment, issue, label and status have.
- The signer is whichever ngit account is active in your environment.
- Short lowercase words (≤20 letters, such as status values) are left unfenced by design.
