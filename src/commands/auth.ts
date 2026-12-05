import type { Command } from "commander";
import { Err, type GitCredentialSetupStatus } from "@bluestep-systems/b6p-core";
import { withCore, type CliContext, type GlobalOpts } from "../context";
import { describeGatewayError } from "../gatewayErrors";
import { formatTable, printResult, runGateway, writeStdout } from "../gatewayRun";
import {
  confirmNeverExpires,
  confirmRefreshable,
  confirmRevokeCurrent,
  parseExpires,
  parseRefreshDays,
} from "../tokenExpiry";
import { runGitCredentialHelper } from "../gitCredentialHelper";
import { gitStatusLine } from "../gitSetup";
import { answerWithCore, offerGitSetup, runRemoveGit, runSetupGit } from "../gitSetupRun";
import { mcpHeadersWithCore, runMcpHeadersHelper } from "../mcpHeadersHelper";
import { describeAuthCheck, runAuthCheck } from "../authCheck";

/**
 * Shown before delegating to the core credential prompt.
 *
 * Core 0.5.0 replaced basic auth with a bearer scheme, and its prompt asks for an
 * "access token" without saying what one looks like. Core treats the token as
 * fully opaque — it has no `b6pt_` constant and should not grow one just to
 * phrase a prompt — so naming the format is the terminal's job. A user upgrading
 * from a username/password install otherwise meets a bare token prompt with no
 * indication of what to paste.
 */
const TOKEN_HINT = "Platform access tokens begin with `b6pt_`. Paste the whole token, including that prefix.";

/**
 * Mount credential management at `b6p auth <verb>`.
 * @lastreviewed null
 */
export function registerAuthCommands(program: Command): void {
  const globals = () => program.opts<GlobalOpts>();
  const auth = program.command("auth").description("Manage credentials");

  auth
    .command("set")
    .description("Set or update the access token")
    .action(async () => {
      await withCore(globals(), async (ctx) => {
        const { core, prompt } = ctx;
        // `info` is already a no-op under --json, so this is unconditional. It
        // goes to stderr, which keeps stdout clean for JSON consumers anyway.
        prompt.info(TOKEN_HINT);
        // Branch on whether a token exists rather than always calling core's
        // `update()`. `update()` starts with getOrCreate(), so on a fresh install
        // it prompts twice — once to create, once to amend — and `echo $TOKEN |
        // b6p auth set` stored the token and *then* failed on the second prompt
        // hitting EOF. createNew() is the single-prompt path, so one piped line
        // is enough.
        if (await core.auth.hasCredentials()) {
          await core.updateCredentials();
        } else {
          await core.auth.createNew();
        }
        if (ctx.hasFailed() || !(await core.auth.hasCredentials())) {
          return;
        }
        // Offer git's credential helper once a token is stored, as `gh auth login` does. Under
        // --json the hint is the result's `git` field, since prompt.info says nothing there.
        const git = await offerGitSetup({
          interactive: process.stdin.isTTY === true && !ctx.globalOpts.yes && !ctx.globalOpts.json,
          status: () => core.gitCredential.setupStatus({ cwd: process.cwd() }),
          confirm: (message, options) => prompt.confirm(message, options),
          info: (message) => prompt.info(message),
          setup: () => runSetupGit(ctx),
        });
        ctx.emitJson({ authenticated: true, git });
      });
    });

  auth
    .command("status")
    .description(
      "Report whether an access token is stored, and whether git is set up to use it (never prompts); --check also asks the gateway"
    )
    .option(
      "--check",
      "Also ask the gateway whether it takes the token: live, with the mcp and kb:read scopes, its expiry and whether it is refreshable. Exits 1 when not"
    )
    .action(async (opts: { check?: boolean }) => {
      await withCore(
        globals(),
        async (ctx) => {
          const { core, prompt, emitJson } = ctx;
          // hasCredentials() never prompts, so this stays safe to run unattended.
          // It reports whether a *well-formed* token is stored — core validates the
          // envelope (JSON, `scheme: "bearer"`, non-empty token) and nothing more.
          // It cannot tell you the token is still valid on the server, so a `true`
          // here is "something is configured", not "this will authenticate". `--check` asks the gateway.
          const authenticated = await core.auth.hasCredentials();
          // git's credential helper: set up, not set up (and why), or git cannot be checked. A
          // negative answer here is a report too, never a failure.
          let git: GitCredentialSetupStatus | { error: string };
          try {
            git = await core.gitCredential.setupStatus({ cwd: process.cwd() });
          } catch (err) {
            // Never fail `auth status` over git: scripts branch on its answer, not its exit code.
            git = { error: err instanceof Error ? err.message : String(err) };
          }
          const gitJson = "error" in git ? git : { ...git, error: null };
          // Without --check it stays offline and instant (hooks use it), and reporting "no" is this command
          // working correctly, so it stays exit 0.
          const check = opts.check ? await runAuthCheck(core.gateway) : undefined;
          emitJson(check === undefined ? { authenticated, git: gitJson } : { authenticated, git: gitJson, check });
          ctx.spinner.stop();
          prompt.info(authenticated ? "Access token stored." : "No access token stored — run `b6p auth set`.");
          prompt.info(gitStatusLine(git));
          if (check !== undefined) {
            // --check is a check: a token the gateway will not take for BlueStep's tools is a failure, exit 1.
            const said = describeAuthCheck(check);
            for (const line of said.info) {
              prompt.info(line);
            }
            if (said.failure !== null) {
              ctx.fail(said.failure);
            }
          }
        },
        opts.check ? "Checking the token with the gateway…" : undefined
      );
    });

  auth
    .command("setup-git")
    .description(
      "Set git to use b6p's token for git pull and git push to the gateway and the tenants you pull scripts from"
    )
    .option("--remove", "Take b6p's entries out of your git config again")
    .action(async (opts: { remove?: boolean }) => {
      await withCore(
        globals(),
        async (ctx) => {
          await (opts.remove ? runRemoveGit(ctx) : runSetupGit(ctx));
        },
        "Setting up git…"
      );
    });

  // Run by git, never by a person: `git` runs `b6p auth git-credential get|store|erase` with the
  // request on stdin (written by `setup-git`). index.ts recognises that command line and runs the
  // helper before Commander parses anything (runGitCredentialHelper: stdout carries core's answer
  // and nothing else, exit always 0). This registration keeps the name reserved and out of help;
  // its action is the same helper, for a program built some other way.
  auth
    .command("git-credential [action]", { hidden: true })
    .description("git's credential helper (set up by `b6p auth setup-git`)")
    .allowUnknownOption()
    .allowExcessArguments()
    .action(async (action: string | undefined) => {
      await runGitCredentialHelper(action, answerWithCore);
    });

  // Run by an MCP client, never by a person: Claude Code's `headersHelper` / Codex's `http_headers_helper` run
  // `b6p auth mcp-headers` and read the gateway's Authorization header from stdout. index.ts recognises every
  // command line that would reach this command (root flags before it included) and runs the helper before Commander
  // parses anything (mcpHeadersHelperArgs, runMcpHeadersHelper). This registration keeps the name reserved and out
  // of help; its action is the same helper, for a program built some other way.
  auth
    .command("mcp-headers", { hidden: true })
    .description("The gateway MCP's Authorization header, for an MCP client's header helper")
    .allowUnknownOption()
    .allowExcessArguments()
    .action(async () => {
      await runMcpHeadersHelper(mcpHeadersWithCore);
    });

  auth
    .command("clear")
    .description("Clear the stored access token")
    .action(async () => {
      await withCore(globals(), async ({ core }) => {
        await core.auth.clear();
      });
    });

  registerTokenCommands(auth, globals);
}

/**
 * Show a freshly minted secret exactly once. The secret goes to stdout alone, so
 * `TOKEN=$(b6p auth token create ...)` captures it; everything else goes to stderr. Under `--json`
 * the caller emits it as the top-level `secret` field instead. Never logged.
 * @lastreviewed null
 */
function printSecret(ctx: CliContext, secret: string): void {
  if (!ctx.globalOpts.json) {
    writeStdout(ctx, `${secret}\n`);
  }
}

/**
 * Run a call that mints a secret (`create`, `rotate`). When core throws an error that CARRIES the new
 * secret (`GatewayTokenStoreError`, `GatewayOffContractTokenError`) the secret exists nowhere else,
 * so it is printed once (stdout, or the top-level JSON `secret` field) before the command fails with
 * the "how to fix" text. Any other gateway error is reported as usual.
 * @lastreviewed null
 */
async function runMinting(ctx: CliContext, body: () => Promise<void>): Promise<void> {
  await runGateway(ctx, async () => {
    try {
      await body();
    } catch (err) {
      // The same body shape for every failure that carries a secret: the documented `{error, errors}`
      // plus `operation`, `stored` and the top-level `secret`.
      const carried =
        err instanceof Err.GatewayTokenStoreError
          ? { operation: "rotate", stored: false, secret: err.replacement.token }
          : err instanceof Err.GatewayOffContractTokenError
            ? { operation: err.operation, stored: err.stored, secret: err.secret }
            : undefined;
      if (carried === undefined) {
        throw err;
      }
      const error = describeGatewayError(err) ?? "The gateway answer could not be used.";
      printSecret(ctx, carried.secret);
      ctx.emitJson({ error, errors: [error], ...carried });
      ctx.fail(error);
    }
  });
}

const STORE_NOW = "Store this token now: it is shown only this once and cannot be read back.";

/**
 * Mount the caller's own tokens at `b6p auth token <verb>`. Needs the `tokens:self` scope on the
 * stored token. Nothing here addresses another user's tokens.
 * @lastreviewed null
 */
function registerTokenCommands(auth: Command, globals: () => GlobalOpts): void {
  const token = auth
    .command("token")
    .description("Manage your own gateway access tokens (needs the tokens:self scope)");

  token
    .command("list")
    .description("List your tokens, expired ones included (the secret is never shown); * marks the one b6p is using")
    .action(async () => {
      await withCore(
        globals(),
        async (ctx) => {
          await runGateway(ctx, async () => {
            const tokens = await ctx.core.gateway.tokens.list();
            const human =
              tokens.length === 0
                ? "No tokens."
                : formatTable(
                    ["", "ALIAS", "ID", "SCOPES", "CREATED", "EXPIRES", "REFRESHABLE", "LAST USED (approx.)"],
                    tokens.map((t) => [
                      t.current ? "*" : "",
                      t.alias,
                      t.id,
                      t.scopes.join(","),
                      t.createdAt ?? "unknown",
                      t.expired ? `${t.expiresAt} (expired)` : (t.expiresAt ?? "never"),
                      t.refreshable ? "yes" : "no",
                      t.lastUsedAt ?? "-",
                    ])
                  );
            printResult(ctx, human, { tokens });
          });
        },
        "Listing tokens…"
      );
    });

  token
    .command("create")
    .description("Mint a token; the secret is printed once")
    .requiredOption("--alias <alias>", "A name for the token, unique among yours")
    .requiredOption(
      "--scopes <scopes>",
      "Comma-separated scopes (e.g. kb:read,kb:push,registry:read); at most your own"
    )
    .option(
      "--expires <when>",
      "90d (default, or until the token b6p uses expires if sooner), another number of days like 30d, an ISO date, or never"
    )
    .option(
      "--refreshable",
      "Make the token refreshable, so `rotate --days` can give it a new expiry (asks first; --yes goes ahead)"
    )
    .action(async (opts: { alias: string; scopes: string; expires?: string; refreshable?: boolean }) => {
      await withCore(
        globals(),
        async (ctx) => {
          const expires = parseExpires(opts.expires);
          if (expires.kind === "invalid") {
            ctx.fail(expires.message);
            return;
          }
          const scopes = opts.scopes
            .split(",")
            .map((x) => x.trim())
            .filter((x) => x !== "");
          if (expires.kind === "never" && !(await confirmNeverExpires(ctx.prompt, ctx.globalOpts.yes))) {
            ctx.fail("Cancelled: no token was created.");
            return;
          }
          if (opts.refreshable && !(await confirmRefreshable(ctx.prompt, opts.alias, ctx.globalOpts.yes))) {
            ctx.fail("Cancelled: no token was created.");
            return;
          }
          await runMinting(ctx, async () => {
            const minted = await ctx.core.gateway.tokens.create({
              alias: opts.alias,
              scopes,
              ...(expires.kind === "never"
                ? { expiresAt: null }
                : expires.kind === "at"
                  ? { expiresAt: expires.iso }
                  : {}),
              ...(opts.refreshable ? { refreshable: true } : {}),
            });
            printSecret(ctx, minted.token);
            ctx.prompt.info(
              `Created token "${minted.alias}" (id ${minted.id}) with scopes ${minted.scopes.join(", ")}, ` +
                (minted.neverExpires ? "never expiring." : `expiring ${minted.expiresAt}.`)
            );
            if (minted.expiryCapped !== null) {
              ctx.prompt.info(
                `Note: ${minted.expiryCapped.requested} would have outlived the token b6p is using, so this token expires with it, on ${minted.expiryCapped.cappedTo}. Pass an earlier --expires if you want a different date.`
              );
            }
            if (opts.refreshable && !minted.refreshable) {
              ctx.prompt.warn(
                `The gateway minted "${minted.alias}" but not as refreshable; it may predate refreshable tokens. Turn it on later with \`b6p auth token refreshable on --tokenid ${minted.alias}\`.`
              );
            }
            ctx.prompt.warn(STORE_NOW);
            ctx.emitJson({ ...minted, secret: minted.token });
          });
        },
        "Creating token…"
      );
    });

  token
    .command("revoke")
    .description("Revoke one of your tokens at once")
    .requiredOption("--tokenid <alias|id>", "The token's alias or id (see `b6p auth token list`)")
    .action(async (opts: { tokenid: string }) => {
      await withCore(
        globals(),
        async (ctx) => {
          await runGateway(ctx, async () => {
            // Revoking the token b6p is using locks b6p out, so that one case asks first. Only a single clear
            // match is checked; no match or several is left to core, which refuses both.
            const mine = (await ctx.core.gateway.tokens.list()).filter(
              (t) => t.id === opts.tokenid || t.alias === opts.tokenid
            );
            if (mine.length === 1 && mine[0].current && !(await confirmRevokeCurrent(ctx.prompt, mine[0].alias))) {
              ctx.fail("Cancelled: the token was not revoked.");
              return;
            }
            const r = await ctx.core.gateway.tokens.revoke(opts.tokenid);
            printResult(ctx, `Revoked token "${r.alias}" (id ${r.id}).`, r);
            if (r.revokedCurrent) {
              ctx.prompt.warn(
                "That was the token b6p is using, so b6p now holds a dead token. Store another with `b6p auth set`."
              );
            }
          });
        },
        "Revoking token…"
      );
    });

  token
    .command("rotate")
    .description(
      "Replace a token with a new secret (same alias, scopes and expiry); the old one is revoked at once. --days gives a refreshable token a new expiry"
    )
    .requiredOption("--tokenid <alias|id>", "The token's alias or id (see `b6p auth token list`)")
    .option(
      "--days <days>",
      "Refreshable tokens only: the new secret expires this many days from now (1 to 365, e.g. 30, 90 or 365). Without it the expiry is kept"
    )
    .action(async (opts: { tokenid: string; days?: string }) => {
      await withCore(
        globals(),
        async (ctx) => {
          const days = parseRefreshDays(opts.days);
          if (days.kind === "invalid") {
            ctx.fail(days.message);
            return;
          }
          await runMinting(ctx, async () => {
            const r = await ctx.core.gateway.tokens.rotate(
              opts.tokenid,
              days.kind === "days" ? { days: days.days } : {}
            );
            printSecret(ctx, r.token.token);
            const expiry = r.token.neverExpires ? "It never expires." : `It expires ${r.token.expiresAt}.`;
            ctx.prompt.info(
              `Rotated token "${r.replaced.alias}": the old secret (id ${r.replaced.id}) is revoked; the new id is ${r.token.id}. ${expiry}`
            );
            if (r.rotatedCurrent) {
              ctx.prompt.info("That was the token b6p is using; the new secret has been stored for b6p.");
            }
            ctx.prompt.warn(STORE_NOW);
            ctx.emitJson({ ...r, secret: r.token.token });
          });
        },
        "Rotating token…"
      );
    });

  token
    .command("refreshable <state>")
    .description(
      "Turn a token's refreshable flag on or off; a refreshable token's rotation may set a new expiry (`rotate --days`). Turning it on asks first; --yes goes ahead"
    )
    .requiredOption("--tokenid <alias|id>", "The token's alias or id (see `b6p auth token list`)")
    .action(async (state: string, opts: { tokenid: string }) => {
      await withCore(
        globals(),
        async (ctx) => {
          const wanted = state.trim().toLowerCase();
          if (wanted !== "on" && wanted !== "off") {
            ctx.fail("The state must be on or off.");
            return;
          }
          await runGateway(ctx, async () => {
            if (wanted === "on") {
              // Asked only when it would change something. Only a single clear match is checked; no match
              // or several is left to core, which refuses both.
              const mine = (await ctx.core.gateway.tokens.list()).filter(
                (t) => t.id === opts.tokenid || t.alias === opts.tokenid
              );
              const alias = mine.length === 1 ? mine[0].alias : undefined;
              if (
                alias !== undefined &&
                !mine[0].refreshable &&
                !(await confirmRefreshable(ctx.prompt, alias, ctx.globalOpts.yes))
              ) {
                ctx.fail("Cancelled: the token was not changed.");
                return;
              }
            }
            const r = await ctx.core.gateway.tokens.setRefreshable(opts.tokenid, wanted === "on");
            const now = r.refreshable ? "refreshable" : "not refreshable";
            // Checked before anything is printed, so --json carries the failure body, not a success one.
            if (r.refreshable !== (wanted === "on")) {
              ctx.fail(`The gateway answered that token "${r.alias}" is ${now}, not what was asked.`);
              return;
            }
            const human =
              r.was === r.refreshable
                ? `Token "${r.alias}" (id ${r.id}) was already ${now}.`
                : `Token "${r.alias}" (id ${r.id}) is now ${now}.`;
            printResult(ctx, human, r);
          });
        },
        "Updating token…"
      );
    });
}
