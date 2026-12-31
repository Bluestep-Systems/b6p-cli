# b6p-cli — agent rules

Single-package CLI `@bluestep-systems/b6p-cli`: the `b6p` command, published to public npm and
installed globally (`npm i -g @bluestep-systems/b6p-cli`). It is a thin front-end over
[`@bluestep-systems/b6p-core`](https://github.com/Bluestep-Systems/b6p-core) — the vscode-free core
shared with the [`vscode-extension`](https://github.com/Bluestep-Systems/vscode-extension). Entry
point [src/index.ts](src/index.ts) (version injection and `parseAsync` only); the command tree is
[src/program.ts](src/program.ts) and [src/commands/](src/commands/); terminal adapters for core's provider interfaces in
[src/providers/](src/providers/).

## Hard constraints

- **The command tree is noun-first: `b6p <subsystem> <verb>`.** The top level is a namespace of platform
  subsystems (`script`, `component`, `site`, `auth`, `kb`, `marketplace`, `secret`, `sessions`, `config`), each owning its verbs. **Never add a top-level
  verb for platform work** (`b6p push` re-creates the collision the noun-first tree removed); `report`
  and `check-updates` are the two grandfathered exceptions, since they act on this installation. Add a
  command by writing `src/commands/<noun>.ts` exporting `register<Noun>Commands(program)` and adding one
  line to `registerCommands` in [src/commands/index.ts](src/commands/index.ts). The hidden
  `push`/`pull`/`audit`/`deploy`/`setup` aliases are a deprecation shim (removal unscheduled); do not
  add more, and do not hand-edit one half of a pair, since both come from one registrar so they cannot
  drift. [test/commandTree.test.ts](test/commandTree.test.ts) asserts the shape.
- **Command actions run inside `withCore`** ([src/context.ts](src/context.ts)). It owns SDK construction
  and the `finally` that disposes core, stops the spinner and closes readline; an action that builds its
  own providers or skips that teardown leaks an stdin handle and hangs the process. Emit
  machine-readable output with `ctx.emitJson(...)`, not a hand-rolled `--json` check.
- **A command that fails must exit non-zero.** Core reports most failures through `Prompt.error` and
  returns normally, so a `FailureTracker` ([src/exit.ts](src/exit.ts)) counts that channel and sets
  `process.exitCode` as each failure is recorded. Report a genuine failure with `ctx.fail(...)` and a
  *negative answer* with `prompt.info` (`b6p auth status` with no token is a success). **Never count
  `Logger.error`**: it is diagnostic and core logs recoverable conditions to it; counting it once made
  a successful first `script pull` exit `1`. Never make the exit code depend on `--json`/`--quiet`/
  `--verbose`; prefer `process.exitCode` to `process.exit()`, which can truncate a stdout write. Exit
  codes: `0`, `1`, and `130` for Ctrl-C at a prompt (`PromptCancelledError`). `script deploy` exits `1`
  when any target failed: core reports it through `Prompt.error`, and [src/deployRun.ts](src/deployRun.ts) reads
  its per-target results.
- **Cross-package code goes through `@bluestep-systems/b6p-core`** — never relative paths into the
  core source. Shared orchestration belongs in core; this repo only adapts it to a terminal.
- **`b6p-core` is a bundled `devDependency`**, not a runtime one: esbuild inlines it (and
  `commander`, `fast-xml-parser`, …) into a single `dist/cli.js`, with only Node builtins external.
  If you externalize a package in [esbuild.js](esbuild.js), move it back to `dependencies` or
  `npm install` of the published CLI breaks.
- **Never use `any`.** If it seems unavoidable, leave a `//HUMAN-REVIEW-NEEDED` comment explaining
  why; a human who later accepts it adds `//REASON-FOR-ANY`. **Nothing enforces this** — there is no
  linter, so an explicit `any` compiles silently (`noImplicitAny` still catches the implicit case).
  Enforce it by reading the diff, not by trusting the build.
- **The npm artifact must stay unchanged by binary work.** Never alter `publish.yml`, the `bin`
  mapping, or `package.json` `files`/`dependencies` to accommodate the standalone binaries.
- **Keep types accurate** — correct signatures, never implied; types shared with the extension belong
  in core, not here.
- **Number formatting**: underscores for thousands (`1_000`, `10_000_000`).
- **New platform subsystems sit beside `script`, not on the root object.** Script-tree operations
  hang off core's `ScriptService` at `core.script` (`push`/`pull`/`audit`/`deploy`/`getSetupUrl`);
  account-level operations (`updateCredentials`, `report`, `setConfig`, `checkForUpdates`) stay
  directly on `core`.
- **`b6p component build | status | publish` only word what core's `core.component` answers**
  ([src/commands/component.ts](src/commands/component.ts)). The platform builds, checks and refuses; the CLI
  sends nothing of its own to `/gql`. Each verb's outcome handling is a function over a small interface
  (`runBuild` / `runStatus` / `runPublish` over `ComponentOps` and `ComponentIo`), tested without a terminal;
  a new outcome gets a branch there and a test. Rules that are easy to break:
  - The repo URL is optional inside a clone: `origin` is read from the repo's own git config by file read (a
    worktree's or submodule's `.git` file and a bare repo included), never by running git, and the nearest
    repo answers. `insteadOf`, `include`, `GIT_DIR` are not applied.
  - A URL's user name and password are dropped before anything else sees it (`withoutCredentials`): a
    clone's origin often carries a token, and the user never typed that URL.
  - A printed command goes through `componentCommand`: quoted per `ShellDialect`, and without the URL when it
    came from the clone.
  - Exit `1` through `ctx.fail`: a `FAILED` build, a wait that ran out, a publish that did not come back as
    published, a refused URL. Exit `0`: "never built", a `FAILED` build read by `status`, a queued build.
  - After a failed publish, `publishFailureHint` says "Nothing was published" only when the platform
    refused (`fromPlatform`); for an answer that could not be read it says the outcome is unknown and offers
    `status`. It offers `build` only as the usual reason, never as fact, and not for `FORBIDDEN`.
  - The builder's text is printed through `printable` (no terminal control characters).
- **`b6p marketplace push-status` only words what core's rollout calls answer** ([src/rolloutOutput.ts](src/rolloutOutput.ts); polling and
  its backoff live in core's `waitForRollout`). Reading a rollout exits `0` whatever its stage (a refused push is an answer);
  only `--wait` fails, and it passes only when `fullyApplied` (stage `APPLIED`, no organization `BEHIND` or `REFUSED`). Progress
  goes through `prompt.info` (stderr, silent under `--json`), never stdout. Organizations are named as the gateway names them, those needing attention first, then the waiting ones. `retry --wait` shares
  `push-status --wait`'s `followRollout` (one polling, progress, exit-code and deadline path); do not copy it.
- **Gateway commands (`kb`, `marketplace`, `auth token`) wrap their body in `runGateway`**
  ([src/gatewayRun.ts](src/gatewayRun.ts)), which turns a core `Err.Gateway*` into
  `ctx.fail(describeGatewayError(err))` so the exit code is non-zero. The "how to fix" text lives only in
  [src/gatewayErrors.ts](src/gatewayErrors.ts); core's messages never say how to respond. A new gateway
  error class needs a branch there and a line in its test. A minted token secret is printed once, alone,
  to stdout (a field under `--json`), only on an explicit `auth token create`/`rotate` success, and is never put in a
  log, error text or stderr. A secret core received but did not store (`GatewayTokenStoreError`,
  `GatewayOffContractTokenError` with `stored: false`) is NEVER printed: `reportUnstoredSecret` names core's
  `recoveryFile` (a `0600` file in `~/.b6p`) and fails; only when there is no file AND stdout is a TTY without
  `--json` is it printed there, as the last resort. Login, renewal and refresh go through the same function. `auth token revoke` of the stored token asks via `confirmRevokeCurrent` (Cancel first, `destructive`; `--yes` alone
  declines). Stdout writes go through `writeStdout`, which pauses the spinner first. Every `--json` success body that
  carries a secret has it in a top-level `secret` field; failure bodies carry `recoveryFile` instead. `--expires
  never` runs through `confirmNeverExpires` ([src/tokenExpiry.ts](src/tokenExpiry.ts)): safe option first
  and `destructive`, and proceeds under `--yes` only because the flag was typed.
- **Durable state is core's**, via its `SharedFilePersistence`. The CLI only adapts I/O, prompting,
  logging and progress to a terminal. The one platform-specific piece injected into it is
  `WindowsRestartManagerLockDiagnoser` ([src/lockDiagnoser/](src/lockDiagnoser/)), which names the
  processes holding a file when a Windows `rename` fails — best-effort, never throws.
- **Prompts are answered from a line queue.** Most users drive `b6p` through an agent whose stdin is
  not a TTY and ends at once, so [CliPrompt](src/providers/CliPrompt.ts) keeps one `line` listener
  and queues lines: one line answers one prompt, however they arrive, and end of input with the
  queue empty throws `NonInteractiveInputError`. Don't go back to `question()` per prompt: it drops
  a line that arrives with no question pending and never settles at end of input.
- **No custom gateway behaviour here.** `kb create` / `kb set` call core's `gateway.kb.create` / `read` / `update`; anything the
  gateway needs that core lacks (headers, a route, an error class) is added to b6p-core and released first, then wired.
- **`push`'s exit code, error line and `--json` body come from [src/pushOutcome.ts](src/pushOutcome.ts)**,
  as pure functions with their own tests: `pushProblem` is the one verdict (exit code, `--json`'s
  `error` `{ kind, message, howTo }` and the "To go on:" line), and a deploy target is judged by the same
  function. `--json` is one shape for every push outcome (core's `PushResult` plus `declinedOverwrites`
  and `error`); add fields there, never a second shape. A snapshot push to a server without the git
  build prints exactly `cannot snapshot, only push saves` (`SNAPSHOT_REFUSED_LINE`, exit 1); scripts
  match on it, so do not reword it. Core says what happened and why; the "how to go on" lines (the
  commands to run, `--overwrite` and delete commands) are the CLI's, quoted per `ShellDialect` (POSIX,
  or PowerShell on Windows without `MSYSTEM`/`SHELL`).
- **`b6p auth git-credential` is run by git, not people** (hidden; written into git config by `auth setup-git`).
  [src/index.ts](src/index.ts) recognises `argv[2..] = ["auth", "git-credential", …]` by position
  (`isGitCredentialHelperArgv`) and runs `runGitCredentialHelper` before Commander parses anything. Its stdout is
  exactly `core.gitCredential.answer(action, stdin)` and nothing else; it always exits `0` (errors, unhandled
  rejections from core's background cache hydration, stream errors of any code, extra flags, a too-old Node), and
  the token never reaches stderr or a log. It runs `withCore` with `quiet`, so no spinner, prompt or JSON body. Setup, status and the pull hints'
  wording is in [src/gitSetup.ts](src/gitSetup.ts); what is set up and why is core's.
- **`auth login` and `auth set` set git up without asking, only when a person is at a terminal**
  (`autoGitSetup` in [src/gitSetupRun.ts](src/gitSetupRun.ts); stdin a TTY, no `--yes`, no `--json`). Piped,
  `--yes` and `--json` runs get the hint and no git config written: setup's empty `helper =` stops the user's own
  helpers for those hosts, and a CI runner or agent never agreed to that. `--setup-git` opts a script in,
  `--no-setup-git` opts a terminal out (`gitSetupMode`). What changed is said in full (`autoSetupBlocks`): hosts,
  file, how to undo it, the helpers no longer asked (`otherHelpers`) and kept resets, the same facts
  `b6p auth setup-git` prints. It never fails the command (the token is stored by then): a failed setup is a warning,
  and one that stopped partway reads git again and names the hosts written (`partialSetupLine`), never "not set up".
  With no `b6p` on the `PATH` (`b6pOnPath`, a file check that runs nothing) it writes nothing and warns: git runs the
  helper by name. Do not bring the question back: a prompt after the Enter prompt is where the doubled echo lived.
  It never passes `replaceSiteHelpers`, `--setup-git` included: a held-back site is reported (`leftAloneBlock`) and replacing it is `b6p auth setup-git`'s question (`settleHeldBack`).
  Under `--json` the `git` field is `{ configured, hint, added, otherHelpers, keptResets, heldBack }`.
- **Reports are blocks** ([src/terminalStyle.ts](src/terminalStyle.ts), printed by `CliPrompt.block`): a blank line, a short
  heading, one fact per line, with a tone (`ok`, `warn`, `error`, `plain`). `auth status`, `auth setup-git` and the git
  report after `auth login` / `auth set` use them; write a new report the same way, as a pure function that returns a
  `Block`, tested through `renderBlock(block, false)`. Never write an escape code by hand: color is decided once, by
  `colorEnabled` (both streams a terminal, no `NO_COLOR`, no `CI`), through Node's own `styleText`, no dependency.
  Blocks are not shown under `--json`, so a line the user must see there too carries `alert`, printed as one
  `WARNING:` line. `--json`'s `hint` texts stay one line each (`B6P_NOT_ON_PATH`, `partialSetupLine`), apart from the block's wording.
- **A readline interface closed on purpose keeps its `close` listeners** (`CliPrompt.discardRL` marks it instead):
  one of them is readline's own, and without it the closed interface stays on stdin and echoes every key of the next
  prompt a second time.
- **`b6p auth mcp-headers` is run by an MCP client, not people** (hidden; Claude Code's `headersHelper`, Codex's
  `http_headers_helper`). [src/index.ts](src/index.ts) recognises every command line whose first two non-flag words are
  `auth mcp-headers` (`mcpHeadersHelperArgs`; root flags such as `--json` or `--help` before or between them included)
  and runs `runMcpHeadersHelper` ([src/mcpHeadersHelper.ts](src/mcpHeadersHelper.ts)) before Commander and before
  `main()`'s stdout handler, so a closed stdout exits `1`, never `0`. Its stdout is exactly `{"Authorization":"Bearer …"}` from `core.gateway.mcpHeaders` (offline, the URL from
  `CLAUDE_CODE_MCP_SERVER_URL` or `--url` held to the gateway's origin by core) and nothing else. Unlike
  `git-credential` it exits `1` on every failure (never `{}` with `0`, which would connect unauthenticated), with one
  fixed line from `MCP_HEADERS_LINES` on stderr (a failed stdout write too): never an error message, an argument or the
  environment. A TTY on
  stdout is refused before the token store is opened. Its core session is `silent` (`withCore`'s `silent`, core's
  `B6PProviders.silent`): core writes no log line or progress. Root flags are ignored. Why a token is refused is
  `b6p auth status --check`'s to say ([src/authCheck.ts](src/authCheck.ts), over `core.gateway.mcpCheck` alone: its
  verdict, row and `scopes` come from one token read, so the CLI never adds a second gateway call to it), since
  Claude Code shows the helper's stderr nowhere.
- **Sign-in is core's (`core.gateway.signIn`); the CLI only words it and adapts it to a terminal.** `b6p auth
  login` / `logout` / `refresh` live in [src/loginRun.ts](src/loginRun.ts), every line they print in
  [src/signIn.ts](src/signIn.ts) (pure, tested), opening a browser and when not to (SSH, no display, no TTY,
  `--no-browser`, no trusted opener) in [src/browser.ts](src/browser.ts). Openers run by absolute path only
  (`%SystemRoot%\System32\rundll32.exe`, `/usr/bin/open`, `xdg-open` from system folders, `$BROWSER` only when absolute),
  never by name: a file in the checkout or on `PATH` must never run in their place. The code and the `/device` address go to stderr through
  `prompt.notice` (shown under `--json` too); the code is never put in a URL; nothing here sees the token. Prompts
  only on a TTY and never under `--yes`/`--json` (`--yes` skips the Enter prompt and opens the browser). `--hostname`
  is core's `login({ gateway })`: the CLI writes no setting; core switches `gatewayUrl` with the token, after the
  store. Ctrl-C aborts the signal the Enter prompt also listens to. Ctrl-C while polling aborts core's signal and exits `130` (or `0`, saying so, when the approval had already been
  stored: `aborted` with `signedIn`).
  `GatewayDeviceLoginError`'s reasons are worded in [src/gatewayErrors.ts](src/gatewayErrors.ts).
- **Renewal runs in `runGateway`** (`renewBeforeGatewayWork`, core's `renewIfDue`): before every gateway command's
  body, silent on success, one `prompt.warn` line on failure, and a renewed-but-unstored token (either error)
  fails the command through `reportUnstoredSecret` (the recovery file's path). Core holds Ctrl-C until a rotation's
  replacement is stored. Only the sign-in commands pass `noRenew`. The script commands,
  and the component commands, which use the token at tenants, renew the same way through `withCoreRenewing`. **Never renew from
  `auth mcp-headers` or `auth git-credential`** (a rotation revokes the old secret at once, cutting the connection
  that asked); both run before Commander and outside `runGateway`, so keep it that way.
- **Token prefixes are core's** (`Gateway.TOKEN_PREFIXES`: `b6p_g_`, `b6p_t_`, `b6pt_`; `b6p_o_` reserved and
  refused). Prose names all three (`TOKEN_PREFIXES_TEXT`); never write `b6pt_` alone as "the" token format.
- **`b6p kb read` prints the page untouched** (`writeStdout`, no newline added) and one stderr line saying where it
  came from (`readSourceLine`). Routes, page rules, the clone checks and "a 404 is final" are core's
  (`core.gateway.kb.readPage`); the CLI only picks the default clone (`~/.bluestep/<name>` when it exists) and words
  `GatewayKbPageError` in [src/gatewayErrors.ts](src/gatewayErrors.ts).
- **`b6p secret` ([src/commands/secret.ts](src/commands/secret.ts)) only words what core's `core.secrets` answers**, and
  never lets a value out except where asked. Rules that are easy to break:
  - A value enters only through stdin or `readHiddenLine` (`set`), and leaves only through `get`'s stdout (a field
    under `--json`; to a terminal only with `--reveal`, refused before any read otherwise, per ruling 2026-12-16) and
    `run`'s child environment. Never in argv, a log line, an error, a `--json` error body or stderr. `set` captures any extra operand, a hidden `--value` and unknown options
    (`allowUnknownOption`) so it can refuse them **without quoting them**: commander's own excess-argument and
    unknown-option errors echo what was typed.
  - The tenant is `--host`, else the `secretsHost` setting; core checks the origin before the token is sent. Every verb
    runs through `runSecrets`, which words `Err.Secrets*` in [src/secretErrors.ts](src/secretErrors.ts) (the "how"
    lives only there; a new core secrets error needs a branch and a test) and renews the sign-in first
    (`withCoreRenewing`). Names reach output only through `redactTokenShapes`.
  - `run` ([src/secretRun.ts](src/secretRun.ts)): the command is what follows the raw `--` (`splitRunArgs`, since
    commander drops it); every name is checked as an environment variable name, and for clashes, before any value is
    read (no renaming); no shell; stdio through `SecretMasker` (exact bytes, across chunks, longest value wins, a
    possible prefix held back); exit code `exitCodeOf` the child's; signals per `signalPlan`: SIGTERM/SIGHUP forwarded, SIGINT forwarded only when b6p is not in its terminal's foreground group (there the child already has it; b6p only keeps a listener so it stays alive). It prevents accidents, not
    intent: say so wherever it is described.
  - `run` refuses, before reading any value, a name `envNameRefusal` refuses (the shared denylist, kept identical to
    web's and pinned by a test, or a variable already set in b6p's environment) and lists the names it passes on stderr. Ctrl-C forwarding
    is decided by `terminalDeliversSigint` (b6p in its terminal's foreground group, from `ps` by absolute path; never
    from stdin alone).
  - `set`'s terminal prompt is `readHiddenLine` ([src/hiddenInput.ts](src/hiddenInput.ts)), not `CliPrompt`: it echoes
    nothing, refuses a multi-line paste whole and drains the rest of it, so no line is left for the shell.
  - Text from the tenant is printed through `shown` ([src/secretText.ts](src/secretText.ts): token shapes redacted,
    every control character dropped); a refusal's text is scrubbed of the value just sent (`withoutValues`).
  - No help or error may tell users to add `secrets:*` to b6p's everyday token (ruling 2026-12-16): secrets use a
    separate, secrets-only token, core's (`core.secrets.setToken` / `tokenStatus` / `forgetToken`), managed by
    `b6p secret token set | status | forget`. `set` reads it as `secret set` reads a value (stdin, or
    `readHiddenLine`; argv, a hidden `--token`/`--value` and unknown options refused unquoted); `status` never prints
    it. The CLI never reads either token itself.
  - `set` with `--readable`/`--no-readable`/`--allowed-host`/`--clear-allowed-hosts` runs as operation `set-settings`: those
    need project `admin` (ruling 2026-12-16), and its FORBIDDEN text says so.
  - An empty allowed-hosts list means **no script can use the secret** (by reference or by value; web #2213, ruling
    2026-12-18), never "any host": every display says so, `set` warns (stderr; `warnings` under `--json`) when it
    leaves one empty, and the old `--any-host` is refused by name, never mapped onto `--clear-allowed-hosts`.
  - `rm` goes through `confirmByTyping` with `--confirm-delete` (`--yes` alone never deletes).
- **A deploy config with an unknown key is refused by name** before anything is pushed
  (`deployConfigKeyProblem` in [src/deployRun.ts](src/deployRun.ts)), at the top level and in each
  target. Adding a config key means adding it to `DEPLOY_CONFIG_KEYS` / `DEPLOY_TARGET_KEYS`.

## Commands

```bash
npm run compile       # bundle → dist/cli.js (esbuild, production)
npm run build:sea     # standalone binary for this OS (Node SEA)
npm run watch         # rebuild on change
npm run check-types   # type-check only — the one semantic gate
npm run format        # prettier --write (.prettierrc: 120 width, 2-space, semicolons, es5 commas)
npm run format-check  # prettier --check
npm test              # bundle test/**/*.test.ts → dist-test/, run node --test
npm run clean
```

Run `npm run format` before committing. Smoke-test with `node dist/cli.js --help` (CI does this after
every compile). Tests are TS under [test/](test/), compiled rather than loader-run so they execute on
the whole CI Node matrix.

## Build and distribution

- Node **>=24** (`engines`; CI matrix 24 and 26, publish/release build on 24; `@types/node` stays on ^24 so no newer APIs creep in). ES2022 / Node16, `strict`. Base options in `tsconfig.base.json`, `noEmit: true` in `tsconfig.json`
  — esbuild produces the artifact, not the compiler. `types: ["node"]` is set deliberately.
- **`typescript` is an exact-pinned 7.0.2 devDependency, a build tool only** (`check-types`). Nothing in
  `dist/cli.js` or the SEA bundles a compiler: the platform builds every push
  ([docs/adr/0003-server-side-compile.md](docs/adr/0003-server-side-compile.md)), and
  [test/noCompiler.test.ts](test/noCompiler.test.ts) fails the build if a compiler reaches the bundle.
- Two artifacts from the same `dist/cli.js`: the npm package (primary) and standalone SEA binaries per
  OS/arch attached to each GitHub Release. → [docs/adr/0001-standalone-binary-toolchain.md](docs/adr/0001-standalone-binary-toolchain.md)

## Documentation, in the same change

| File | Update when |
|------|-------------|
| `README.md` | commands, flags, install or usage change |
| `AGENTS.md` (this file) | architecture, providers, conventions or process change |
| `CHANGELOG.md` | any user-visible change, fix, or breaking change |

`CLAUDE.md` is a one-line bridge to this file; do not put rules there. Outdated documentation is
worse than none — if uncertain, leave a `//HUMAN-REVIEW-NEEDED` note.

All AI-generated or AI-modified JSDoc **must** carry `@lastreviewed null`; a human replaces `null`
with the review date. Nothing enforces this here — b6p-core has a CI ratchet test for the new-block
case and this repo does not.

## Branch, commit, PR, ClickUp

- **Branches** carry the ClickUp id with the `CU-` prefix: `CU-<taskid>` or
  `<type>/<slug>-CU-<taskid>`. That exact spelling is what ClickUp's GitHub integration matches.
- **Commits** are conventional (`fix(scope):`, `feat:`, `docs:`, `release: vX.Y.Z — summary`) and
  reference the task as `(CU-<taskid>)`. AI-authored commits carry their `Co-Authored-By` trailer.
- **PRs** target `master` and must pass CI; address automated review rounds as follow-up commits on
  the same branch.
- **Feedback-pipeline lifecycle**: once a fix has shipped (see below) and you have checked it against
  the published release of the consumer the reporter uses (b6p-cli or the VS Code extension), prepare the
  close of the reporting ClickUp task: a task comment with the versions, PRs and what you verified (and
  what you could not), and the `resolution-note` for the reporter (plain words: what was wrong, what
  changed, which version has it, how to get it — no paths, ids or hashes). **Show the user both and wait
  for their OK before you write anything to ClickUp**: the close webhook emails the note verbatim, and
  closing again sends nothing, so a wrong note cannot be corrected. Then, in this order: post the comment;
  set `resolution` to `shipped` and the note; only then set the status to `Closed`; close the linked
  GitHub issue as completed, with a short comment naming the version. If another repo still owes part of
  the task, only comment on your part and leave it open. **Don't use "check on 20"** — that status is only
  for platform (`web`) fixes waiting to be checked on namespace 20. A fix that fails its check goes to
  "rejected fix" with the failing check cited.
- **"Shipped" means the consumer release is published** (npm publish on a version tag, binaries on
  the GitHub Release) — a fix in core reaches users only when this CLI or the extension releases with
  the bumped core, not when a PR merges upstream.
- **Line endings**: repo blobs are LF. On a CRLF checkout a local `format-check` can false-fail on
  every file while CI passes — trust CI, and never commit a mass reformat for line-ending noise.
- **Release notes**: user-facing release notes live only in the `releases-ai-dev-kit` knowledge base
  (component `b6p-cli`), written with `/platform-tools:release-notes b6p-cli vX.Y.Z`: never in README
  changelogs, GitHub Release bodies (those stay the CHANGELOG block), ClickUp or chat. Whoever pushes the
  version tag and publishes its GitHub Release (that publish also builds the binaries) writes them right
  after: a release with user-facing changes is not finished until its article
  is pushed; one with none gets no article. The knowledge base is public: no PR numbers, CU ids or customer
  names.

Where a guideline is genuinely impractical you may override it, with a `//HUMAN-REVIEW-NEEDED`
comment saying why and what a human must check.
