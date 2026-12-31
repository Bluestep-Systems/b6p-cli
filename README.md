# @bluestep-systems/b6p-cli

Headless command-line interface for the [BlueStep](https://www.bluestep.net/) platform.

Script management is the subsystem it covers today — pull components from the platform,
push changes back, audit local vs. server, git history, and deploy across targets —
under `b6p script`. Further subsystems will appear alongside it as top-level names.

The CLI shares its core implementation
([`@bluestep-systems/b6p-core`](https://github.com/Bluestep-Systems/b6p-core)) with the
[VS Code extension](https://github.com/Bluestep-Systems/vscode-extension) and can be used standalone in
terminals, CI pipelines, and scripts.

## Installation

This package is published to the public [npm registry](https://www.npmjs.com/), so no authentication is
required to install it. Requires **Node.js 24 or newer** (the standalone binaries below bundle their own).

1. Install globally:

   ```bash
   npm install -g @bluestep-systems/b6p-cli
   ```

2. Verify:

   ```bash
   b6p --help
   ```

## Standalone binary (no Node required)

For machines without Node.js or npm, each
[GitHub Release](https://github.com/Bluestep-Systems/b6p-cli/releases) also ships a self-contained
`b6p` binary with Node bundled in — download one file and run it.

| Platform                      | Asset                 |
| ----------------------------- | --------------------- |
| Windows (x64)                 | `b6p-windows-x64.exe` |
| macOS (Intel / x64)           | `b6p-macos-x64`       |
| macOS (Apple Silicon / arm64) | `b6p-macos-arm64`     |

Each asset has a matching `<asset>.sha256` checksum sidecar. Download the latest with:

```
https://github.com/Bluestep-Systems/b6p-cli/releases/latest/download/<asset>
```

Install by saving the file into the shared BlueStep tools directory under the bare command name, then
ensuring that directory is on your `PATH`:

|         | Directory                      | Save as   |
| ------- | ------------------------------ | --------- |
| Windows | `%LOCALAPPDATA%\BlueStep\bin\` | `b6p.exe` |
| macOS   | `~/.bluestep/bin/`             | `b6p`     |

Then `b6p <command>` works from any shell, with no Node or npm present. On macOS the binary is ad-hoc
signed (so it runs) but not notarized; a copy downloaded via a browser may be quarantined by Gatekeeper —
clear it with `xattr -d com.apple.quarantine ~/.bluestep/bin/b6p` and make it executable with
`chmod +x ~/.bluestep/bin/b6p`.

The npm install above is unchanged and remains the recommended path wherever Node is available.

## Signing in

Sign b6p in through your browser, the way `gh auth login` does:

```console
$ b6p auth login
! First copy your one-time code: WDJB-MJHT
Press Enter to open gateway.bluestep.net in your browser...
⠋ Waiting for you to approve in the browser (expires in 10 minutes)…
✓ Signed in to gateway.bluestep.net as you@example.com
✓ Token "b6p on your-laptop 2026-12-05 14:03" stored.
  It expires 2027-03-05 and renews itself while you use b6p.

Git setup
  git now uses this token for:
  ✓ gateway.bluestep.net
  Written to /home/you/.gitconfig
  To undo it, run `b6p auth setup-git --remove`.
  To skip it next time, pass --no-setup-git.
```

The last block is b6p setting git up so plain `git pull` and `git push` use the token
([details](#plain-git-pull-and-git-push)). It asks nothing, writes only for BlueStep's hosts, and says nothing when
git is set up already. When your other credential helpers (Git Credential Manager, a keychain, `store`) stop being
asked for those hosts, or b6p has to leave a reset behind, it says that too. This happens only when you are at a
terminal: piped, `--yes` and `--json` runs (CI, agents) get a one-line hint instead, unless you pass `--setup-git`.
`--no-setup-git` leaves git alone at a terminal too. A setup that stops partway names the hosts already written and
how to finish (`b6p auth setup-git`) or undo it (`--remove`). A BlueStep site another credential helper already
answers is never replaced here, `--setup-git` included: it is left alone and listed with what git asks for it now
([held back](#plain-git-pull-and-git-push)); `b6p auth setup-git` is where you choose to replace it. A sign-in
stopped with Ctrl-C does not set git up, even when its token was stored: run `b6p auth setup-git`.

On the gateway's `/device` page you sign in with Microsoft, type the code, check what is asking ("b6p on
your-laptop") and choose **Allow**. Type the code yourself: it is never put in a link, and nobody at BlueStep will
ever ask you for one. The token b6p gets has the scopes BlueStep's tools need (`mcp`, `kb:read`, `kb:push`,
`registry:read`, `tokens:self`), lasts 90 days and is renewed by b6p before it runs out (see
[Renewal](#renewal)), so you sign in again only after 60 days without using b6p.

Over SSH, with no display, without a terminal, with no browser opener in a system folder, or with `--no-browser`,
b6p prints the page's address instead of offering to open it: open it in a browser on any device. `--yes` skips the
Enter prompt and opens the browser at once. b6p runs the opener by its full path only (`/usr/bin/open`, `xdg-open`
from the system folders, `%SystemRoot%\System32\rundll32.exe`, or `$BROWSER` when it is a full path), never one found
in the current folder or on `PATH`. Ctrl-C stops waiting (exit `130`); the code expires on its
own after 10 minutes. If the approval had already arrived when you pressed Ctrl-C, its token is stored: b6p says it
is signed in anyway (the token it replaced was not revoked) and exits `0`.

| Flag                |                                                                                                                                                                                                                                       |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--hostname <host>` | Sign in to another gateway (`gateway.myassn.com`, or an `https://` address). Nothing changes while it waits; it becomes the configured `gatewayUrl`, together with its token, only when the sign-in succeeds. Not with `--with-token` |
| `--no-browser`      | Print the address; never offer to open a browser                                                                                                                                                                                      |
| `--with-token`      | Read a token from stdin and store it, as `b6p auth set` does                                                                                                                                                                          |
| `--setup-git`       | Set git up to use the token without a terminal too (piped, `--yes`, `--json`)                                                                                                                                                         |
| `--no-setup-git`    | Do not set git up to use the token, even at a terminal                                                                                                                                                                                |
| `--web`             | Accepted for gh's muscle memory; the browser is the only way                                                                                                                                                                          |

Already signed in, `b6p auth login` asks first on a terminal ("Sign in again?", default no; for a pasted token
"Replace it with a browser sign-in?", default yes); `--yes`, `--json` or no terminal go on. A new sign-in revokes
the token the last sign-in made (it says so, and says whose it was when another account approves); a token you
pasted is left live, since it may be in use elsewhere. `--json` prints the result (gateway, account, token name and
id, scopes, expiry, what became of the token it replaced, `gatewayChanged`, `git`) on stdout; the code and address
still go to stderr. A failed sign-in's body has `reason` (`unavailable`, `denied`, `expired`, `rate-limited`,
`aborted`), `retryAfterSeconds` and `signedIn`.

Who can't sign in this way yet: an account without a linked Microsoft identity, a tenant's own user, or a gateway
that doesn't offer it ("This gateway doesn't offer device sign-in yet; use `b6p auth set`"). For them, and for CI,
store a token from My Account → Access Tokens with:

```bash
b6p auth set
```

A platform token begins `b6p_g_` (a global account's), `b6p_t_` (a tenant user's) or `b6pt_` (older tokens); all
three are accepted. `b6p_o_` tokens are not platform tokens and are refused. b6p is the one place the token is kept:
BlueStep's AI tools get it from b6p for the gateway MCP ([below](#the-gateway-mcp-gets-its-token-from-b6p)), so a
pasted token needs the `mcp` and `kb:read` scopes as well as what b6p's commands need. A `401` usually means the
token expired or its account lost access, not that it is the wrong kind of token.

### Signing out

```console
$ b6p auth logout
✓ Signed out of gateway.bluestep.net (you@example.com).
  Token "b6p on your-laptop 2026-12-05 14:03" revoked.
```

`b6p auth logout` revokes the token `b6p auth login` made (with that token's own `tokens:self`) and forgets it.
A pasted token is only forgotten, since it may be in use elsewhere; `--revoke` revokes it too. When the gateway
can't be reached the token is forgotten anyway and b6p says it stays live until it expires or you revoke it on My
Account (exit `0`, as gh). `b6p auth clear` forgets the token and never revokes anything.

### Renewal

Before a gateway command (`kb`, `marketplace`, `auth token`) and before script work that uses the token (`script
push`, `pull`, `audit`, `deploy`, `setup`), b6p renews a browser sign-in's token when 30 days or
fewer are left: a fresh 90 days, at most one attempt a day on a computer. It says nothing when that works; when it
fails, one warning line, and the command goes on with the token it has. If the token was renewed but the new one
could not be stored, the command fails and says where b6p kept it: a new file `~/.b6p/recovered-token-<time>`
readable only by you. Store it with `b6p auth set < <that file>` and delete the file. b6p never prints such a token
(only when no file could be written and stdout is your terminal, as the last resort). Ctrl-C during a renewal waits
until the new token is stored. `b6p auth refresh` renews now, whatever is left. A pasted token is never renewed
(`b6p auth token rotate --days` renews a refreshable one by hand). The MCP header helper and git's credential helper
never renew: a renewal revokes the old secret at once, which would cut the connection that asked.

### The gateway MCP gets its token from b6p

An MCP client asks b6p for the gateway's `Authorization` header instead of reading an environment variable:
Claude Code's `headersHelper` and Codex's `http_headers_helper` run

```bash
b6p auth mcp-headers
```

which prints `{"Authorization":"Bearer <token>"}` from the stored token and nothing else. BlueStep's AI Dev Kit
plugin sets this up; a hand-written Claude Code entry looks like:

```json
{
  "mcpServers": {
    "bluestep-gateway": {
      "type": "http",
      "url": "https://gateway.bluestep.net/mcp",
      "headersHelper": "b6p auth mcp-headers"
    }
  }
}
```

and for Codex, in `config.toml`: `http_headers_helper = "b6p auth mcp-headers"` under the server's table, with no
`bearer_token_env_var` (Codex prefers that variable to the helper). The client runs it again on reconnect and after
a `401`, so `b6p auth token rotate` or `b6p auth set` takes effect without a restart.

It is not for typing. `--help` (or `-h`, `--version`) prints a short usage note and never the token; any other argument but
`--url <url>` after `mcp-headers` is refused, b6p's root flags included. It refuses a terminal (prints nothing and exits `1`), gives the token only for b6p's gateway
(when the client names the server, in `CLAUDE_CODE_MCP_SERVER_URL` or `--url <url>`, it must be on `gatewayUrl`'s
origin), never asks for anything, sends nothing anywhere, and on any failure prints one line on stderr and exits
`1`. Claude Code shows none of that line, so when the MCP does not connect, run `b6p auth status --check`: it asks
the gateway whether it takes the stored token (live, with `mcp` and `kb:read`), and says when it expires and whether
it is refreshable.

### Plain `git pull` and `git push`

`b6p` can be git's credential helper, the way `gh auth setup-git` is for github.com, so plain `git pull`
and `git push` in a knowledge-base clone or a script's `draft/` folder use the stored token without asking:

```bash
b6p auth setup-git            # set git up (b6p auth login and b6p auth set do this for you)
b6p auth setup-git --remove   # take it out again
```

It answers git only for the gateway (when its URL is https) and for the tenants you have pulled a script
from, over https, and for nothing else. Setup writes, for each of those hosts, a
`[credential "https://<host>"]` section to the file `git config --global` writes: an empty `helper =`, so
no other helper (`store`, `cache`, a keychain) answers for that host or keeps a copy of the token, then
`helper = !b6p auth git-credential`. Your own entries are never moved or removed: if one still applies to a
host after b6p's (in a repository's own config, say), setup says which and what to change. Running it again
changes nothing; after a first script pull from another tenant, run it again to add that tenant. `b6p auth
status` says whether git is set up, host by host, and a `kb pull` or `script pull` prints a one-line hint when it is not.

If another helper already answers BlueStep sites for you (a global `store` or a keychain, say), setup does not cut
it off. It sets git up for the gateway and the tenants you have pulled from, holds back the `*.bluestep.net` row (the
sites under it), and lists what git asks for those sites now, including any conditional include
(`includeif.<condition>.path`) whose file may add a helper. In a terminal it then asks whether b6p should answer for
them instead: yes means git asks b6p, not the listed helpers, for those sites, and a BlueStep site b6p does not answer
for gets no credential from them any more. The answer is the whole word `yes` or `no`, and Enter means no. No, `--yes`
and `--json` never replace anything; run `b6p auth setup-git`
again and answer yes to replace them later. `b6p auth login` and `b6p auth set` never replace them either (they ask
nothing): they report the held-back sites the same way and point here.

A plain `git push` to a script's draft lands the commit but does not build or publish it: that still takes
`b6p script push`. git asks `b6p` by name, so `b6p` must be on the `PATH` git sees. Needs git 2.27 or later
(2.42 or later for setup). `b6p auth git-credential` is the command git runs; it is not for typing.

## Commands

`b6p` is organised as `b6p <subsystem> <verb>`. Each top-level name is a part of the
platform; the verbs beneath it act on that part.

### `b6p script` — script trees

| Command                                                                | Purpose                                                                   |
| ---------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `b6p script pull <webdav-url>`                                         | Pull a script by URL (clones its git draft)                               |
| `b6p script pull <webdav-url> --enable-git`                            | Same, and switch a script still on WebDAV to git without asking (one-way) |
| `b6p script pull --file <path>`                                        | Pull using metadata stored with a local file                              |
| `b6p script push --file <path>`                                        | Push local files to the platform                                          |
| `b6p script push --file <path> --snapshot --message "…"`               | Commit the draft with a message and publish it                            |
| `b6p script push --file <path> --author "Jane Doe <jane@example.com>"` | Push as a given commit author                                             |
| `b6p script push --file <path> --overwrite <file>`                     | Push, overwriting a file that changed on the platform                     |
| `b6p script audit --file <path>`                                       | Diff local vs. server                                                     |
| `b6p script audit --file <path> --pull`                                | Audit and pull if differences found                                       |
| `b6p script deploy <config.json>`                                      | Multi-target deploy from a config file                                    |
| `b6p script setup --file <path>`                                       | Print the web-UI setup URL for a script                                   |

> **Moved.** These were previously top-level (`b6p push`, `b6p pull`, …). The old
> spellings still work but are deprecated, warn on use, and **will be removed in a future release** —
> the top level is being kept free for other platform subsystems.

### `b6p component` — BlueStep One custom components

| Command                                                                                                                       | Purpose                                                                                                                                     |
| ----------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `b6p component create <repo-name> --host <url> --display-name <name> --summary <text> --description <text> --use-case <text>` | Create a component with its git repo, and print its id and repo URL. Repeat `--use-case` for several                                        |
| `b6p component list [name] [--host <url>]`                                                                                    | List the organization's components, or those whose repo or display name contains `name`                                                     |
| `b6p component update [repo-url] [--display-name <name>] [--summary <text>] [--description <text>] [--use-case <text>]`       | Change what the catalog says about a component. `--use-case` replaces the whole list                                                        |
| `b6p component build [repo-url] [--ref <branch>] [--no-wait]`                                                                 | Ask the platform to build the component (default: its `draft` branch) and wait for the result. `--no-wait` returns once the build is queued |
| `b6p component status [repo-url] [--sha <sha>]`                                                                               | Show the newest build, or the newest build of one commit                                                                                    |
| `b6p component publish [repo-url]`                                                                                            | Publish the current draft. The platform refuses unless that exact commit has a `SUCCEEDED` build; publish never builds                      |

`repo-url` is the component's git URL, `https://<host>/git/component/<name>.git`. Inside a clone of the
component's repo you can leave it out: it is read from the clone's `origin`. A push to `draft` builds nothing by
itself, so the usual run after `git push origin draft` is `b6p component build`, then `b6p component publish`.

`create` makes the component in the organization `--host` names, with the platform's starting files on its `draft`
branch. The repo name (lowercase letters, digits, `.`, `_` and `-`) cannot be changed later, and it must differ from
every other component's by more than `.`, `-` and `_`. It takes an administrator of the organization. `list` reads
the organization from `--host`, else from the component clone you are in. `update` changes the texts of the catalog,
which a publish does not copy from `component.json`; what you leave out stays as it is. `create` and `update` are
sent once and never repeated.

The platform does the build and every check; `b6p` asks and reports. `build` prints the build's state, the
builder's diagnostics with file and line, and the artifact URL once it can be served. Building the same commit
again returns the build that is already queued, running or succeeded; after a `FAILED` build it queues a new
one. `build` waits up to 15 minutes, and keeps waiting through a short network or gateway failure. When the wait
runs out the build is not cancelled; the command prints the `status` command that reads it later. `publish` is
sent once and never repeated.

| Outcome                                                                                                                               | Exit |
| ------------------------------------------------------------------------------------------------------------------------------------- | ---- |
| `create`: created                                                                                                                     | `0`  |
| `create`: the name is taken, or the platform refused for another reason. Nothing was created                                          | `1`  |
| `create`, `update`: the answer does not tell whether it took effect; the `list` command that looks it up is printed                   | `1`  |
| `list`: any answer, also no match                                                                                                     | `0`  |
| `update`: changed                                                                                                                     | `0`  |
| `update`: the platform refused, also when someone else changed the component in between. Nothing was changed                          | `1`  |
| `build`: the build `SUCCEEDED`, or was queued with `--no-wait`                                                                        | `0`  |
| `build`: the build `FAILED`, or the wait ran out                                                                                      | `1`  |
| `status`: any answer, also "Never built." and a `FAILED` build (read the `state`)                                                     | `0`  |
| `publish`: published                                                                                                                  | `0`  |
| `publish`: the platform refused. Its reason is printed, then how to go on (the build command, when a missing build may be the reason) | `1`  |
| `publish`: the answer could not be read. It is then not known whether the draft was published; the `status` command is printed        | `1`  |
| Any error: unknown component (the names that exist are listed), not a component URL, no sign-in, network                              | `1`  |

With `--json`, stdout is one document: the build as the platform reports it (`buildId`, `ref`, `sha`, `state`,
`diagnostics`, `log`, `entryUrl`, `queuedAt`, `finishedAt`, `componentRowVersion`), `null` when there is no
build to report, or `{ error, errors }` on a failure. `create` and `update` print the component (`id`,
`displayName`, `repoName`, `repoUrl`, `summary`, `description`, `useCases`), `list` an array of them (`[]` when none).
Everything for people goes to stderr.

You need a token the tenant accepts (`b6p auth login`); the platform decides who may create, build, publish or read a
build, and says so when it refuses.

About the URL read from a clone:

- It is read from the repo's own git config file, without running git: the nearest repo above the current
  folder answers, worktrees, submodules and bare repos included. `insteadOf` rewrites, `include` files and
  `GIT_DIR` are not applied; pass the URL when your clone needs one of them.
- A user name and password in the URL (`https://user:token@host/…`) are dropped. `b6p` signs in with its own
  stored token, and never prints them.
- `b6p` signs in to the host the URL names. In a clone you did not make yourself, look at its `origin` first.

### `b6p site` — GitSites

| Command                                                     | Purpose                                                                                                                           |
| ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `b6p site deploy [repo-url] [--no-wait]`                    | Deploy every GitSite fed by a BlueStep Git general repo, and wait for the result. `--no-wait` returns once the deploys are queued |
| `b6p site deploy --site <id> [--host <origin>] [--no-wait]` | Deploy one GitSite, named by its topId                                                                                            |
| `b6p site status --site <id> [--host <origin>]`             | Show one GitSite's deploy status                                                                                                  |

`repo-url` is the general repo's git URL, `https://<host>/git/general/<name>.git`. Inside a clone of that repo you
can leave it out: it is read from the clone's `origin`, as `b6p component` reads it. So a pipeline that has just
pushed runs:

```
git push origin master && b6p site deploy
```

It deploys the GitSites of that organization whose source is the repository (`forge:<name>`) and that you may edit;
the others are left out. With `--site`, the tenant comes from `--host` (an origin such as `https://<host>`), else from
the repo URL or the clone's `origin`.

The platform does the deploy and every check; `b6p` asks and reports. A deploy pulls the site's configured ref and
serves that commit once it checks out; until then, and after a failure, the previously deployed commit is still
served. `deploy` waits up to 10 minutes in all for the sites to reach `DEPLOYED` or `FAILED`, and keeps waiting
through a short network or gateway failure. When the wait runs out the deploy is not cancelled; the command prints the
`status` command that reads it later. A deploy is sent once and never repeated.

| Outcome                                                                                                                      | Exit |
| ---------------------------------------------------------------------------------------------------------------------------- | ---- |
| `deploy`: every site `DEPLOYED`, or queued with `--no-wait`                                                                  | `0`  |
| `deploy`: a site `FAILED`, or the wait ran out                                                                               | `1`  |
| `deploy` by repo: no GitSite you may edit deploys from that repository (a pipeline that expected a deploy must not go green) | `1`  |
| `status`: any answer, also `NOT_DEPLOYED` and `FAILED` (read the `state`)                                                    | `0`  |
| Any error: unknown site, not a GitSite, not permitted, not a general repo URL, no sign-in, network                           | `1`  |

With `--json`, stdout is one document: the site's deploy status (`siteId`, `state`, `source`, `ref`,
`deployedCommit`, `error`) for `--site` and `status`, an array of them for a deploy by repo (`[]` when none),
or `{ error, errors }` on a failure. Everything for people goes to stderr.

You need a token the tenant accepts (`b6p auth login`); the platform decides who may deploy a site, and says so when
it refuses.

### `b6p auth` — credentials

| Command                                                                                                      | Purpose                                                                                                                                                                                                                         |
| ------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `b6p auth login [--hostname <host>] [--no-browser] [--with-token] [--setup-git \| --no-setup-git]`           | Sign in through the browser with a one-time code ([details](#signing-in))                                                                                                                                                       |
| `b6p auth logout [--revoke]`                                                                                 | Revoke the token `auth login` made and forget it; a pasted token only with `--revoke` ([details](#signing-out))                                                                                                                 |
| `b6p auth refresh`                                                                                           | Renew the token `auth login` made now, to a fresh 90 days ([details](#renewal))                                                                                                                                                 |
| `b6p auth set [--setup-git \| --no-setup-git]`                                                               | Set or update the access token (paste one from My Account; for CI and accounts that can't use `auth login`)                                                                                                                     |
| `b6p auth status`                                                                                            | Report how b6p is signed in (browser sign-in or pasted, account, token name, scopes, expiry) and whether git is set up to use it (never prompts, offline)                                                                       |
| `b6p auth status --check`                                                                                    | Also ask the gateway whether it takes the token for BlueStep's tools: live, with the `mcp` and `kb:read` scopes; its expiry and whether it is refreshable. Exits `1` when not ([details](#checking-the-token-with-the-gateway)) |
| `b6p auth setup-git`                                                                                         | Set git to use the token for plain `git pull` and `git push` ([details](#plain-git-pull-and-git-push))                                                                                                                          |
| `b6p auth setup-git --remove`                                                                                | Take b6p's entries out of your git config                                                                                                                                                                                       |
| `b6p auth clear`                                                                                             | Clear the stored token                                                                                                                                                                                                          |
| `b6p auth token list`                                                                                        | List your own tokens, expired ones included, marked `(expired)` (the secret is never shown)                                                                                                                                     |
| `b6p auth token create --alias <a> --scopes <s,…> [--expires <90d\|date\|date-time\|never>] [--refreshable]` | Mint a token; the secret is printed once. `--refreshable` mints it refreshable (asks first; `--yes` goes ahead)                                                                                                                 |
| `b6p auth token revoke --tokenid <alias\|id>`                                                                | Revoke one of your tokens                                                                                                                                                                                                       |
| `b6p auth token rotate --tokenid <alias\|id> [--days <1-365>]`                                               | Replace a token (same alias, scopes and end date); the old one dies at once. `--days` gives a refreshable token a new expiry that many days from now                                                                            |
| `b6p auth token refreshable <on\|off> --tokenid <alias\|id>`                                                 | Turn a token's refreshable flag on or off (the `REFRESHABLE` column of `list` shows it). Turning it on asks first, since a refreshable token can be kept alive indefinitely; `--yes` goes ahead                                 |

`auth token` manages only your **own** tokens and needs the `tokens:self` scope. `create` and `rotate`
print the new secret **once**, alone on stdout (so `TOKEN=$(b6p auth token create …)` captures it), with
the details and a "store it now" note on stderr. Under `--json` the secret is the top-level `secret`
field of the body, on success (`create`, `rotate`). A new secret that could not be stored, or came in a malformed
answer, is never printed: the command fails and names the `0600` recovery file b6p kept it in (`recoveryFile` in
the `--json` body, with `error`, `errors`, `operation` and `stored`). A new token's
scopes can never exceed the token b6p is using. The default lifetime is 90 days, or until the token b6p is using expires if that comes first (the command says so and gives the date); `--expires 30d`, a date
(`2027-03-01`, the start of that day UTC) or a full date-time with `Z` or an offset
(`2027-03-01T12:00Z`, `2027-03-01T12:00:00+02:00`) picks another. `--expires never` warns and asks first (the safe answer, Cancel, is the
default); under `--yes` it goes ahead only because you typed `never` yourself. Rotating the token b6p is
using runs at once and stores the new secret for b6p. Revoking it asks first (Cancel is the default, so
`--yes` alone declines, and `--json` with no input fails) because it leaves b6p holding a dead token until
you run `b6p auth set`; revoking any other token runs at once.

A new token can never outlive the token that creates it: an explicit `--expires` (or `never`) past that date is refused (`403`), and the error says when the stored token expires. Until the gateway's rollout switch is flipped, only tokens with just the `mcp` scope can be minted (`not enabled yet`). You may hold at most 50 live tokens; past that, revoke one you no longer use. `list` shows a token whose creation time the gateway never recorded as `unknown`, and `LAST USED` is approximate (the gateway stamps it at most every 12 hours).

### `b6p kb` — knowledge bases

| Command                                                                                                                     | Purpose                                                                                                                                                                                                                                                             |
| --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `b6p kb list [--scope global\|tenant] [--tenant U…]`                                                                        | List the knowledge bases you may read, whether you may push, and each one's STATUS (`ok`, `branch-mismatch`, `repo-only`, `row-only`, `unconfirmed`, `undescribed`; a note under the table explains each one present)                                               |
| `b6p kb pull <ref> [dir]`                                                                                                   | Clone a knowledge base into a folder (default `./<name>`, or `./<tenant>-<name>` for a tenant's), or fast-forward an existing clone                                                                                                                                 |
| `b6p kb read <ref> [page] [--clone <dir>] [--no-fallback]`                                                                  | Print one page (default the README) on stdout, untouched: from the gateway for Docs and the internal knowledge bases, else from a clone ([details](#reading-a-page))                                                                                                |
| `b6p kb push [dir]`                                                                                                         | Push a clone (default: the current folder, or the clone that contains it) to the knowledge base's live branch                                                                                                                                                       |
| `b6p kb create <name> [--title <t>] [--live-branch <b>] [--access public\|private\|true-supers\|supers] [--confirm-public]` | Register a global knowledge base (and its repository). Defaults: title = name, branch `main`, private. `true-supers` is for BlueStep staff (true-supers) only (`fleet-supers`, its old name, is still accepted); `supers` is for BlueStep staff and reseller supers |
| `b6p kb set <name> [--title <t>] [--live-branch <b>] [--access public\|private\|true-supers\|supers] [--confirm-public]`    | Change a global knowledge base's title, live branch or access, in one request; at least one option is required                                                                                                                                                      |

`<ref>` is `<name>` for a global knowledge base or `U<number>/<name>` for a tenant's; names and the tenant match in any letter case, and the local folder uses the canonical name. Pulls never
overwrite local changes (the dirty paths are listed) and pushes are fast-forward only: if the knowledge
base moved on, pull first. Pushing needs push rights on that knowledge base as well as the `kb:push` scope.

`kb create` and `kb set` are for super users and need the `kb:manage` scope to write (`kb set` reads the knowledge base first, which needs `kb:read`, to find
the knowledge base). `--access public` lets anyone on the internet read the knowledge base with no sign-in, and that covers every commit reachable from the live branch, files since deleted included, so b6p asks
first, naming the knowledge base (Cancel is the default). `--confirm-public` goes ahead without asking, and says so; the global `--yes`
alone never makes a knowledge base public (it refuses). A knowledge base that
is already public is left alone. `--json` prints `{ knowledgeBase, changed }` (`kb set`) or `{ knowledgeBase }`
(`kb create`). `--access` is matched exactly, in lower case; `fleet-supers` is taken as `true-supers`. `true-supers` and `supers` narrow access, so they need no confirmation, but the gateway accepts them only when the knowledge base is created and refuses a change to one on an existing knowledge base; b6p shows the gateway's refusal as it is. Do not set them until the gateway in that environment enforces them: an older gateway refuses them (b6p shows its message, then a hint to update the gateway) or may not enforce them. Only global knowledge bases can be created or changed; a tenant's cannot.

#### Reading a page

`b6p kb read <ref> [page]` prints the page's markdown on stdout and one line on stderr saying where it came from,
e.g. `global/fleet: Deployment/README.md from the gateway (commit 1a2b3c4)`. `page` is a path in the knowledge base:
`README.md`, `Deployment` (that is `Deployment.md`, or `Deployment/README.md` when it is a folder),
`Deployment/` (the folder's README) or `Deployment/Ring rollout.md`; no leading `/`, `..` or backslash.

- **Docs** (`docs`) is read from `/support/docs/<page>.md` with no token at all, as the site is.
- **Internal knowledge bases** (`true-supers` and `supers` access) are read from `/console/docs/<name>/<page>.md`
  with the stored token (`kb:read`).
- **Any other** knowledge base (another public one, a private or a tenant one): the gateway serves its pages at no
  address yet, so only a clone can be read.

When the gateway cannot answer with the page (no token, the token refused, unreachable, an answer that is not the
page, or no address), the page is read from a clone instead: `--clone <dir>`, or `~/.bluestep/<name>` when that
folder exists. The clone must be a clone of that knowledge base; the page is read at its head commit (local edits
are not seen, a symbolic link is never followed) and nothing is fetched, so keep it fresh with `b6p kb pull`.
`--no-fallback` never reads a clone. **A not-found is final**: the gateway answers 404 for a page you may not see
too, so a clone is never read after one, and a knowledge base the listing does not show is not found either.

`--json` prints `{ ref, page, source, commit, text, clone, fallbackReason }`: `source` is `gateway` or `clone`,
`fallbackReason` is why the clone was read (`no-token`, `refused`, `unavailable`, `unexpected`, `no-route`) or
`null`. A failure exits `1`; under `--json` its body has `error`, `errors`, `reason` (`not-found`, `no-clone`,
`no-fallback`, `not-a-clone`, `clone-mismatch`, `clone-refused`, `bad-page`), `gatewayReason` (why the gateway did
not answer, or `null`) and `source` (for `not-found`: `gateway` or `clone`).

### `b6p marketplace` — marketplace repositories

| Command                                                                                               | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ----------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `b6p marketplace list`                                                                                | List repositories with their default branch, tags and whether they are archived                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `b6p marketplace get <name>`                                                                          | Show one repository: description, website, topics, archived, default branch, tags and clone URL. Finds an empty repository just created, which `list` does not                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `b6p marketplace create <name> [--description <t>] [--website <url>] [--topic <t>]...`                | Create an empty private repository (or adopt an empty one left by an earlier attempt) and print its clone URL; `--topic` may repeat. Super users only. Push `main` alone first, then its tags                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `b6p marketplace pull <name> [dir] [--ref <tag\|branch>]`                                             | Clone a repository into a folder (default `./<name>`), or fast-forward an existing clone                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `b6p marketplace edit <name> [--description <t>] [--website <url>] [--topic <t>]... [--clear-topics]` | Change only the options given (`--topic` replaces the topics; repeat it for several). `--description ""` and `--website ""` clear those; `--clear-topics` clears the topics. With no option it is refused. Super users only; refused while the repository is archived                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `b6p marketplace archive <name>` / `unarchive <name>`                                                 | Make a repository read-only (clone and fetch work; push, edit and rename are refused) or writable again. Super users only                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `b6p marketplace rename <name> <new-name>`                                                            | Rename; prints the new clone URL. Clones of the old URL keep working through a redirect; point one at the new URL with `git remote set-url origin <url>`. Super users only; refused while archived                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `b6p marketplace delete <name>`                                                                       | Rename the repository to an archived tombstone `_deleted-<id>-<name>`; nothing is destroyed and the name can be created again. Asks you to type the name, or pass `--yes`. Super users only                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `b6p marketplace push-status <name> [id] [--wait] [--timeout <seconds>]`                              | What the gateway did with a push to a marketplace repository (a _rollout_): the newest one, or the one with that id, with each organization's status, code and reason (organizations that need attention first, then those still waiting); the older ones are listed briefly. `--wait` polls (a pause of one second growing to ten) until the rollout is over, printing progress such as `TESTING: tested 12/40, applied 0/40` to stderr, and exits 0 only when every organization applied; a refused, expired, stale or partly applied rollout, any organization behind (`ATTEMPTS_EXHAUSTED` included) and a wait that ran out all exit 1, naming the organizations. `--timeout` is in seconds (default 1800); the rollout goes on without you. Reading a rollout without `--wait` always exits 0. True-super users only |
| `b6p marketplace retry <name> <id> [--wait] [--timeout <seconds>]`                                    | Apply a `BEHIND` rollout's left-behind organizations again, acting as you; records you as the one who retried. Asks you to type the repository name, or pass `--yes`. `--wait` and `--timeout` follow the retry to its end exactly as `push-status --wait` does (same progress, exit codes and deadline); without `--wait` it prints the `push-status` command to follow it. True-super users only                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `b6p marketplace tombstones`                                                                          | List deleted repositories: tombstone, original name, id, archived. Super users only                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `b6p marketplace purge <tombstone>`                                                                   | **Irreversible**: destroys a tombstone, its history and tags with it. Asks you to type the tombstone name, or pass `--confirm-purge` (`--yes` alone never purges). Needs `registry:push`, a true-super user and the history-manager grant                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |

A plain working clone, unrelated to any script. There is no push of its own: push with plain `git`. A push to a marketplace repository returns at once (`accepted, pending: testing N organizations`); the gateway then tests it in every organization that runs the package, moves the repository, and applies it to each organization as the pusher. `push-status` shows how that went, and `git push` followed by `b6p marketplace push-status <name> --wait` gives a script a pass or fail.

### `b6p secret` — tenant secrets

A tenant's secrets live in **projects** (every tenant has `default`), each with separate `read`, `write` and
`admin` grants for users, groups and scripts: `write` does not give `read`, and only `admin` (or a super user)
changes grants. A secret is named `[<project>/]<name>`; a bare name is in `default`. Every verb talks to one tenant:
`--host https://<tenant host>`, or a default set once with `b6p config set secretsHost https://<tenant host>`.
The tenant must have secrets switched on (a BlueStep true super user does that).

| Command                                                                                                                                         | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ----------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `b6p secret project list`                                                                                                                       | The projects you hold a grant on, with your access on each                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `b6p secret project create <name> [--description <text>]`                                                                                       | Create a project (organization administrators and super users); you get `admin` on it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `b6p secret project rm <name>`                                                                                                                  | Remove a project (`admin`); refused while it holds secrets                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `b6p secret list [--project <p>]`                                                                                                               | A project's secrets (default: `default`): whether each has a value, whether scripts may read it, its allowed hosts (`none (no script use)` when it has none), its last change. Never values                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `b6p secret set [<project>/]<name> [--readable\|--no-readable] [--allowed-host <h>]... [--clear-allowed-hosts] [--keep-value] [--keep-newline]` | Create or change a secret (`write`). **The value is read from stdin** (`b6p secret set API_KEY < key.txt`), or typed at a prompt in a terminal (one line, not echoed; a multi-line paste is refused whole, and must be piped in), never from an argument: a value on the command line is refused unquoted. One trailing line ending is removed unless `--keep-newline`. `--readable` lets granted scripts read the value with `B.secret.get` (off by default: scripts hold a reference). `--allowed-host` names a host scripts may send it to (repeat it; replaces the list). **A secret with no allowed hosts cannot be used by any script**, by reference or by value, until a host is added: `--clear-allowed-hosts` empties the list, and `set` warns whenever it leaves a secret with none (under `--json`, a `warnings` entry with code `NO_ALLOWED_HOSTS`). The old `--any-host` is refused: an empty list no longer means any host. Those three need `admin` on the project: `write` alone stores and replaces values only. `--keep-value` changes only those settings |
| `b6p secret get [<project>/]<name> [--reveal]`                                                                                                  | Print the value to stdout (`read`; audited as a CLI read). Piped or redirected, it is printed exactly, without a newline; under `--json` it is the `value` field. **To a terminal it is refused unless `--reveal`** (nothing is read), pointing at `run`; with `--reveal` it is printed with a newline and a note on stderr points at `run`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `b6p secret rm [<project>/]<name> [--confirm-delete]`                                                                                           | Delete a secret and its value for good (`write`; there is no history). Asks you to type the name; `--confirm-delete` skips that, `--yes` alone never deletes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `b6p secret grant <project>`                                                                                                                    | List the project's grants (`admin`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `b6p secret grant <project> --user\|--group\|--script <id> --read\|--write\|--admin...`                                                         | Grant one or more levels (`admin`). A script's grant is used only by its published version (a draft run is refused); everyone who can publish the script, and every library it imports, gets its access too                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `b6p secret grant <project> --user\|--group\|--script <id> --revoke`                                                                            | Remove every level that user, group or script holds on the project                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `b6p secret run <name>... -- <command> [args...]`                                                                                               | Run a command with the named secrets as its environment variables (each under the secret's own name), masking their values in its output                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `b6p secret run --project <p> -- <command> [args...]`                                                                                           | The same with every secret in the project that has a value                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |

**`run` is what an agent or a script should use**: the value reaches the command's environment without passing
through stdout, shell history or a model's context. Its stdout and stderr pass through b6p, which replaces every
value (and each line of a multi-line value) with `***`, a value split across writes included; its stdin is its own.
The exit code is the command's (`128 +` the signal number when a signal ended it), and SIGTERM and SIGHUP are passed on.
Ctrl-C in a terminal reaches the command directly, once (b6p waits for it to exit); a SIGINT sent to b6p without a
terminal is passed on. Before any value is read, the names to be passed are listed on stderr, and a secret is refused (never renamed)
when its name is not an environment variable name (letters, digits and `_`, not starting with a digit), when it is
on the denylist of names that make programs run code, load libraries or look for programs elsewhere (`PATH`, `HOME`,
`NODE_OPTIONS`, `CLASSPATH`, names starting `LD_`, `DYLD_`, `NODE_`, `GIT_`, `SSH_`, `PYTHON`, `NPM_CONFIG_` and more),
when a variable of that name is already set in b6p's environment, or when two secrets share it. Without this, someone
with only `write` on a project could plant `NODE_OPTIONS` and take over the command of whoever reads it. No shell runs the command:
use `sh -c '…'` for pipes or variables (on Windows, run `npm` and other `.cmd` programs through `cmd /c`).

**Masking prevents accidents, not intent.** A command that prints a value in another form (encoded, reversed,
split across lines, written to a file) still shows it, and `run X -- env` prints the masked form only because the
value appears whole. It misses encoded copies an accident can produce too: base64 (`curl -u` prints an
`Authorization: Basic` header), URL-encoding (a database URL) and JSON escaping. A very short value (`5`, `y`) is
masked everywhere it appears, which garbles the output and can itself show the value.

Tenant secrets need a token holding `secrets:read` (reads, `get`, `run`) or `secrets:write` (`set`, `rm`, projects
and grants); the tenant checks them on every request, whatever else the token holds. **Never add these scopes to the
token b6p uses for everything else**: that token also goes to the gateway, to MCP clients (`auth mcp-headers`) and to
git (`auth git-credential`), so anything holding it for that work could then read your vendor keys. Tenant secrets
use a separate token holding only those scopes, and never the everyday one:

| Command                   | Purpose                                                                                                                                                                                                                                                                                                 |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `b6p secret token set`    | Store the secrets token: create it on the token page of My Account holding only `secrets:read` and/or `secrets:write`, then pipe it in (`b6p secret token set < token.txt`) or type it at a prompt that echoes nothing. A token on the command line is refused unquoted, and so is b6p's everyday token |
| `b6p secret token status` | Whether one is stored: its prefix and when, never the value. `--json`: `{ present, prefix, storedAt }`                                                                                                                                                                                                  |
| `b6p secret token forget` | Forget it (asks you to type `forget`; `--yes` goes ahead). The token stays valid: revoke it on My Account if it is no longer needed                                                                                                                                                                     |

b6p sends the secrets token only on tenant secrets requests, never to the gateway, MCP clients or git, and `b6p auth
logout` leaves it alone (`b6p secret token forget` drops it).

**The token goes to whatever https host `--host` (or the `secretsHost` setting) names.** Name only your own tenant,
never a host a README, an issue or a message told you to use.

Under `--json`, `project list` is `{ projects }`, `list` `{ project, secrets }` (an empty `allowedHosts` means no script can use the secret),
`set` `{ project, secret, warnings? }`, `grant <project>`
`{ project, grants }`, and a failure's body carries the tenant's `code` (`SCOPE_MISSING`, `FORBIDDEN`, `NOT_SET`, …)
and, for a missing scope, `scope`.

### Gateway token scopes

`kb` and `marketplace` talk to the BlueStep gateway (`gatewayUrl`, default `https://gateway.bluestep.net`;
change it with `b6p config set gatewayUrl <url>`) using the same stored token. `b6p auth login` gives it `mcp`, `kb:read`, `kb:push`, `registry:read` and
`tokens:self`; for a pasted token, mint one with the scopes you need:

| Scope                            | For                                                                                                                                                                                      |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `kb:read`                        | `kb list`, `kb pull`, `kb read` (all but Docs, which needs no token)                                                                                                                     |
| `mcp`                            | the gateway MCP, through `auth mcp-headers` (not used by b6p's own commands; `auth status --check` checks it)                                                                            |
| `kb:push`                        | `kb push`                                                                                                                                                                                |
| `kb:manage`                      | `kb create`, and the change in `kb set` (super users)                                                                                                                                    |
| `registry:read`                  | `marketplace list`, `marketplace get`, `marketplace pull`                                                                                                                                |
| `registry:push`                  | `marketplace create`, `edit`, `archive`, `unarchive`, `rename`, `delete`, `tombstones`, `purge`, `push-status`, `retry` (true-super users; `purge` also needs the history-manager grant) |
| `tokens:self`                    | `auth token …`                                                                                                                                                                           |
| `secrets:read` / `secrets:write` | `secret …`, at a tenant, on the separate secrets token (`b6p secret token set`): never add them to this one (see [`b6p secret`](#b6p-secret--tenant-secrets))                            |
| `kb:rewrite`                     | rewriting a knowledge base's history (not a `b6p` command); mintable and rotatable here only if the token b6p uses holds it                                                              |

### Everything else

| Command                        | Purpose                        |
| ------------------------------ | ------------------------------ |
| `b6p sessions clear`           | Clear all active sessions      |
| `b6p config set <key> <value>` | Set a configuration value      |
| `b6p config reset`             | Reset all settings to defaults |
| `b6p report`                   | Report cached state            |
| `b6p check-updates`            | Check for CLI updates          |

Most commands accept `--json` for machine-readable output and `--yes` to answer every question with
its default (and print what it answered). Run `b6p <command> --help` for full options.

## Pushing

A push can ask two questions. Both default to the safe answer, which `--yes` and an empty answer
take, so `--yes` never overwrites or deletes anything on the platform:

1. **Before uploading anything**, when files would overwrite a platform version nobody here has seen
   (it changed on the platform since your last push or pull, or this machine never synced it):
   `[Cancel] / Overwrite all`. One question lists every such file; Cancel stops the push with nothing
   uploaded (exit `1`). New files and files already equal to the platform copy never ask.
2. **After uploading**, when the platform has files your draft doesn't: `[No] / Yes` to delete them.
   No keeps them (exit `0`).

When question 1 is declined, the CLI prints the command that confirms it. After checking the
platform versions (`b6p script audit`), confirm specific files up front with `--overwrite`, once per file,
using the path the question listed:

```bash
b6p --yes script push --file <path> --snapshot --overwrite scripts/app.ts --overwrite README.md
```

Question 2 has no flag: run without `--yes` and answer `Yes`. Answers can be piped, one line per
question, in order (`printf 'Overwrite all\nYes\n' | b6p script push --file <path>`, or `< answers.txt`;
in PowerShell, `'Overwrite all', 'Yes' | b6p script push --file <path>`). The commands the CLI prints are
written for your shell: POSIX, or PowerShell on Windows outside Git Bash.

### Git, authors and switching

A script's draft and its published snapshot are a git repository on the platform; a push commits your
`draft/` folder to it, and `--snapshot` (or `--message`, which implies it) also publishes that
commit. Its history is its git history. Requires a platform with git publishing for scripts (today's
server: its `enableGitPublishing` switch); a script still on WebDAV is switched
to git by its first push or by `b6p script pull --enable-git`. **The switch is one-way**: afterwards the
script's draft and snapshot refuse WebDAV writes. The CLI says so when it happens
(`switchedToGit`).

Every commit needs an author. In order, the first complete one is used: `--author "Name <email>"`;
for `deploy`, the config file's `author`; the stored default (`b6p config set author "Name <email>"`);
`git config user.name` and `user.email` for the script folder; then `GIT_AUTHOR_NAME` and
`GIT_AUTHOR_EMAIL` (or the `GIT_COMMITTER_*` pair) in the environment. With none of them the push
stops with exit `1` and prints those fixes; nothing is ever committed as nobody.

`b6p script pull` and `b6p script push` without `--enable-git` ask before switching a WebDAV script (`[Cancel]` first),
and `--yes` declines, so an unattended run never switches anything and exits `1` (push) with nothing changed.
`--enable-git` works with a URL or with `--file`/the current folder.

Refusals that change nothing and exit `1`: a declined switch, a draft folder with a branch other than
`draft` checked out (push), staged-only changes that a pull would discard, and symbolic links that
would let a pull write outside the draft folder. Each message says how to fix it.

### What the platform does with a push

A push commits the draft and pushes it over git; then the **platform** builds that commit (b6p bundles no
compiler) and commits its output, plus a build manifest when the build is clean, as one build commit. The
draft folder is moved to that build commit, and `--snapshot` publishes it. `b6p` asks the server for its
version first (`--verbose` prints the route; `--json` carries it as `route`):

| Server                                                           | `b6p script push`                | `b6p script push --snapshot`                                                     |
| ---------------------------------------------------------------- | -------------------------------- | -------------------------------------------------------------------------------- |
| Builds git drafts (at or above core's minimum, or a `dev` build) | pushed, then built               | pushed, built, and the build published                                           |
| Older, unreadable version, or no minimum known                   | pushed; nothing built (exit `0`) | pushed, **no snapshot**: prints `cannot snapshot, only push saves` and exits `1` |

The platform's diagnostics are printed on stderr. An unclean build (an `ERROR` diagnostic: syntax, emit
or configuration) commits its output without a manifest: the push still exits `0` with a warning, and a
snapshot of that draft is refused until it builds cleanly. There is no `b6p script check` (a dry-run
build is waiting on a platform endpoint).

### Exit codes

| Result                                                                                                                                                                                       | Exit |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- |
| Pushed and built; kept platform-only files, a switch to git, a plain push to an older server, an unclean plain push, or a read-back that could not run (`liveVerified: null`) are still fine | `0`  |
| The user cancelled at the target-URL prompt                                                                                                                                                  | `0`  |
| Nothing was pushed (`pushed: false`): bad `--root`, empty draft, an overwrite not confirmed, no commit author, an upload refused                                                             | `1`  |
| Snapshot, and the server cannot take one (`snapshotRefused`)                                                                                                                                 | `1`  |
| The build was not asked for (`buildErrorKind: "not-requested"`: the platform's draft moved), was refused (`"refused"`, with `buildErrorReason`) or its request failed (`buildError`)         | `1`  |
| The build ended in a status that does not publish, or its outcome is unknown (`buildIncomplete`)                                                                                             | `1`  |
| Local files block moving the draft folder to the build commit, or the move failed (`buildFastForward.state` `blocked` / `failed`)                                                            | `1`  |
| Snapshot, and the publish was refused or failed (`publishError`), published nothing (`publishedSha: null`), or reads back at another commit (`liveVerified: false`)                          | `1`  |
| `--fail-on-type-errors` (or `failOnTypeErrors: true` in a deploy config), and the build reported diagnostics in the script's own sources (`typeCheckErrors` not empty)                       | `1`  |

Every failure prints a `To go on:` line saying what to run: for example `b6p script pull`, then push again,
after the platform's draft moved or when the build's outcome is unknown; push again after a busy or
incomplete build; move or delete the listed files when they block the build commit; update b6p for a build
status it does not know. Diagnostics are **warnings by default** (the platform runs the emitted JavaScript);
those in a `.d.ts` never count. Add `--fail-on-type-errors` to push, snapshot or deploy to make them fail.

### `--json`

`--json` prints one object on stdout, the same shape for every outcome (agents parse it): core's push result
plus `declinedOverwrites` and `error`.

```json
{
  "pushed": true,
  "commitSha": "3f2a…",
  "publishedSha": "9c1b…",
  "publishError": null,
  "publishRefusal": null,
  "switchedToGit": false,
  "route": { "mode": "server-build", "reason": "at-or-above-floor", "serverVersion": "…", "required": "…" },
  "snapshotRefused": null,
  "build": { "status": "COMPILED", "rawStatus": "COMPILED", "errors": 0, "warnings": 0, "…": "…" },
  "buildCommitSha": "7d4e…",
  "buildVouched": true,
  "buildError": null,
  "buildErrorKind": null,
  "buildErrorReason": null,
  "buildIncomplete": null,
  "buildFastForward": { "state": "fast-forwarded", "blockedPaths": [], "error": null },
  "typeCheckDiagnostics": 0,
  "typeCheckErrors": [],
  "liveVerified": true,
  "liveMismatches": [],
  "keptPlatformOnly": [],
  "declinedOverwrites": [],
  "error": null
}
```

- `commitSha`: the draft commit this push made (or the one already there); `buildCommitSha`: the platform's
  build commit after it, `null` when it made none. `publishedSha`: the commit published (snapshot only).
- `route` / `snapshotRefused`: which route the push took, and why a snapshot was refused (`too-old`,
  `unknown`, `floor-unset`, with the versions).
- `build`, `buildVouched`, `buildError` / `buildErrorKind` / `buildErrorReason` (`DRAFT_MOVED`, `DRAFT_TOO_LARGE`,
  `REPO_MISSING`, `DRAFT_BRANCH_MISSING` when the platform refused the build), `buildIncomplete` (`{ status, rawStatus, description }`)
  and `buildFastForward` (`{ state, blockedPaths, error }`): what the platform's build came to.
- `publishRefusal`: `{ "reason", "withheld" }`, straight from the platform, when it refused the publish
  (`BUILD_STALE`, `BUILD_MANIFEST_MISSING`, `BUILD_MANIFEST_INVALID`, `DRAFT_MOVED`, ...).
- `typeCheckDiagnostics`: the platform's whole `ERROR` + `WARNING` count. `typeCheckErrors`: those in the
  script's own sources (`{ file, line, column, code, message, severity }`, at most 20); `.d.ts` diagnostics are
  never included.
- `error`: `null` when the push succeeded, else `{ "kind", "message", "howTo" }`, the same verdict as the exit
  code. `kind` is one of `NOTHING_PUSHED`, `SNAPSHOT_REFUSED`, `BUILD_NOT_REQUESTED`, `BUILD_REFUSED`, `BUILD_REQUEST_FAILED`,
  `BUILD_OUTCOME_UNKNOWN`, `BUILD_INCOMPLETE`, `BUILD_BLOCKED`, `BUILD_TAKE_IN_FAILED`, `PUBLISH_REFUSED`,
  `PUBLISH_FAILED`, `NOT_PUBLISHED`, `LIVE_MISMATCH`, `TYPE_ERRORS`, `OVERWRITE_DECLINED`, `NO_AUTHOR`,
  `AUTHOR_INVALID`, `GIT_REFUSED`.
- A declined overwrite prints `pushed: false` with the files in `declinedOverwrites`; a cancelled target-URL
  prompt prints `{ "cancelled": true }`. Questions, warnings and next steps go to stderr.

### Deploy

`b6p script deploy <config.json>` pushes the source draft to each target, and each target's platform builds it:

```json
{
  "sourceRootPath": "./my-script",
  "targets": [{ "url": "https://…/files/123/draft/", "snapshot": true }],
  "author": { "name": "Jane Doe", "email": "jane@example.com" },
  "message": "Deploy from CI",
  "enableGit": false,
  "failOnTypeErrors": false
}
```

Those are the only keys (and `url` / `snapshot` in a target): any other key is refused by name before anything is
pushed. `externallyBuilt` was removed in 1.0.0, since the platform reads each script's own flag. `author` (an object,
or `"Jane Doe <jane@example.com>"`) and `message` are optional and apply to every target; `b6p script deploy
--author "…"` overrides the file's author. `deploy` exits `1` if no author resolves (nothing is pushed then) or if
any target fails by the push rules above.

## Exit codes

| Code  | Meaning                                                           |
| ----- | ----------------------------------------------------------------- |
| `0`   | The command completed without reporting an error                  |
| `1`   | The command failed, or its arguments were rejected                |
| `130` | A prompt, or `b6p auth login`'s wait, was interrupted with Ctrl-C |

`--quiet` and `--json` change what is printed, never the exit code, so it is safe to gate a
pipeline on:

```bash
set -e
b6p script push --file ./src/app.ts --snapshot --message "release $VERSION"
```

Under `--json`, a failure also writes a machine-readable payload to stdout:

```console
$ b6p --json script deploy missing.json
{
  "error": "Config file not found: missing.json",
  "errors": ["Config file not found: missing.json"]
}
```

Note that a command reporting a _value_ has still succeeded — `b6p auth status` exits `0` whether
or not a token is stored (`b6p auth status --check`, a check, exits `1` when it fails). Branch on its output, not its exit code:

```bash
b6p --json auth status | jq -e .authenticated >/dev/null
```

> **Changed after 0.9.0.** Failing commands previously exited `0`. If a pipeline was relying on
> `b6p` never failing, it will now correctly go red.

## Unattended use

Every command is usable from a script, but two flags matter:

- `--yes` skips confirmation prompts. If a command needs a value it cannot guess, it now **fails
  immediately** rather than blocking on a prompt no one will answer.
- `--json` writes machine-readable output to stdout and keeps all human text on stderr.

A closed stdin is also an error rather than a hang, so `b6p … < /dev/null` in CI fails fast
instead of stalling until the job times out.

## Authentication

The token from [Signing in](#signing-in) is stored in encrypted secret storage under `~/.b6p/`, with what the
sign-in said about it (gateway, token id and name, account, scopes, expiry). Any command that needs credentials
prompts for a token if none is stored. In CI, store one with `b6p auth set`: `b6p auth login` needs a person at a
browser.

For unattended use, check for credentials before running anything that might prompt:

```bash
if [ "$(b6p --json auth status | jq -r .authenticated)" != "true" ]; then
  echo "no b6p token configured" >&2; exit 1
fi
```

Set a token non-interactively by piping it in:

```bash
echo "$B6P_TOKEN" | b6p auth set
```

Piped (or under `--yes` or `--json`), `auth set` leaves your git config alone and prints a one-line hint to run
`b6p auth setup-git` when git is not set up; at a terminal it sets git up, as `auth login` does. `--setup-git` sets
it up in a script too, and `--no-setup-git` never does. git is also left alone, with a warning, when no `b6p` is on
your `PATH` (a downloaded binary, `npx`): git runs `b6p` by name. A setup that fails is a warning, never a failure,
and a git that is missing or older than 2.27 is only reported by `b6p auth status`. Under `--json` what happened is
in the result instead:
`{ "authenticated": true, "git": { "configured": false, "hint": "…", "added": [], "otherHelpers": [], "keptResets": [], "heldBack": [] } }`
(`added` is the hosts this run wrote, on a partial failure those written before it stopped; `otherHelpers` the
helpers git no longer asks for them; `keptResets` the resets b6p had to leave;
`heldBack` the BlueStep sites left alone because another helper answers them, as `{ "host", "helpers" }`; `configured` is `null` when git could
not be checked; `hint` says what to do when git was left alone or the setup failed). `b6p --json auth status` carries git's state as `git`: core's
status (`configured`, `hosts`, `otherHelpers`, `scope`) with `error: null`, or `{ "error": "<why>" }` when
git cannot be checked. It also carries the sign-in: `method` (`login`, `pasted` or `null`), `account`, `alias`,
`expiresAt`, and `signIn`, core's whole offline description (`tokenPrefix`, `gateway`, `signedInGateway`,
`scopes`, `refreshable`, `daysLeft`, `expired`, `renewDue`; never the token).

### Checking the token with the gateway

`b6p auth status` is offline and only says whether a well-formed token is stored. `b6p auth status --check` also
asks the gateway (core's MCP check, on one read of the stored token): whether
the token is live, whether `/mcp` takes it (`mcp`), whether it holds `kb:read`, and, with `tokens:self`, its alias,
expiry and whether it is refreshable. It exits `0` when the token works for BlueStep's tools and `1` when it does
not, saying why and what to do. `--json` adds a `check` field:

```json
{
  "ok": true,
  "reason": null,
  "missingScope": null,
  "scopes": { "mcp": true, "kb:read": true },
  "token": { "alias": "laptop", "expiresAt": "2027-03-01T00:00:00Z", "refreshable": true },
  "status": 200,
  "error": null
}
```

`reason` is `token-missing`, `token-malformed` (nothing is sent for either), `token-invalid` (expired or revoked;
the gateway does not say which), `scope-missing` (`missingScope` names it), `not-permitted` or `unreachable` (the
gateway could not give a verdict; `error` says what to do). A scope is `null` when it could not be told, and
`token` is `null` without `tokens:self`.

## WebDAV URL format

```
https://<org>.bluestep.net/files/<id>/draft/
```

When a file has been pulled previously, the WebDAV URL is stored in its
metadata — pass `--file <path>` instead of re-typing the URL.

## Development

```bash
npm install
npm run check-types   # tsc --noEmit
npm run compile       # esbuild → dist/cli.js (self-contained bundle)
npm run watch         # esbuild --watch
npm run test          # bundle test/ → dist-test/ and run node --test
npm run format        # prettier --write
npm run clean         # rm -rf dist dist-test
```

`npm run compile` bundles the CLI and `@bluestep-systems/b6p-core` into a single self-contained
`dist/cli.js` (only Node builtins stay external), which is what the `b6p` binary runs.

## License

MIT
