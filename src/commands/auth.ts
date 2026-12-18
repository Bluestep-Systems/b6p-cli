import type { Command } from "commander";
import type { GitCredentialSetupStatus } from "@bluestep-systems/b6p-core";
import { withCore, type GlobalOpts } from "../context";
import { formatTable, printResult, printSecret, runGateway, runMinting } from "../gatewayRun";
import {
  confirmNeverExpires,
  confirmRefreshable,
  confirmRevokeCurrent,
  parseExpires,
  parseRefreshDays,
} from "../tokenExpiry";
import { runGitCredentialHelper } from "../gitCredentialHelper";
import { SETUP_FLAG, SKIP_FLAG, gitStatusBlock } from "../gitSetup";
import { answerWithCore, runRemoveGit, runSetupGit } from "../gitSetupRun";
import { mcpHeadersWithCore, runMcpHeadersHelper } from "../mcpHeadersHelper";
import { describeAuthCheck, liveToken, runAuthCheck } from "../authCheck";
import { runLogin, runLogout, runRefresh, runSetToken } from "../loginRun";
import { statusBlock } from "../signIn";

const NO_SETUP_GIT_HELP = "Do not set git up to use the token, even at a terminal";
const SETUP_GIT_HELP =
  "Set git up to use the token without a terminal too (piped, --yes, --json); at a terminal it is set up by default. `b6p auth setup-git --remove` undoes it";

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
    .option(SETUP_FLAG, SETUP_GIT_HELP)
    .option(SKIP_FLAG, NO_SETUP_GIT_HELP)
    .action(async (opts: { setupGit?: boolean }) => {
      await withCore(globals(), (ctx) => runSetToken(ctx, { setupGit: opts.setupGit }));
    });

  auth
    .command("login")
    .description(
      "Sign b6p in through your browser: prints a one-time code and opens the gateway's sign-in page (gh auth login's flow)"
    )
    .option("--web", "Sign in through the browser (the only way; accepted for gh muscle memory)")
    .option(
      "--hostname <host>",
      "The gateway to sign in to (default: the configured gatewayUrl). Nothing changes while it waits; it becomes the configured one, together with its token, only when the sign-in succeeds"
    )
    .option("--no-browser", "Print the sign-in page's address instead of offering to open it")
    .option("--with-token", "Read a token from stdin and store it instead, as `b6p auth set` does")
    .option(SETUP_FLAG, SETUP_GIT_HELP)
    .option(SKIP_FLAG, NO_SETUP_GIT_HELP)
    .action(async (opts: { hostname?: string; browser?: boolean; withToken?: boolean; setupGit?: boolean }) => {
      await withCore(
        globals(),
        (ctx) =>
          runLogin(ctx, {
            hostname: opts.hostname,
            noBrowser: opts.browser === false,
            withToken: opts.withToken,
            setupGit: opts.setupGit,
          }),
        "Starting the sign-in…"
      );
    });

  auth
    .command("logout")
    .description(
      "Sign b6p out: revoke the token `b6p auth login` made and forget it (a pasted token is only forgotten unless --revoke)"
    )
    .option("--revoke", "Revoke a token pasted with `b6p auth set` too (it may be in use elsewhere)")
    .action(async (opts: { revoke?: boolean }) => {
      await withCore(globals(), (ctx) => runLogout(ctx, opts), "Signing out…");
    });

  auth
    .command("refresh")
    .description(
      "Renew the token `b6p auth login` made now, to a fresh 90 days (it also renews itself while you use b6p)"
    )
    .action(async () => {
      await withCore(globals(), runRefresh, "Renewing…");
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
          // How b6p is signed in (browser sign-in or pasted), from what it stored: offline, never the secret.
          const signIn = await core.gateway.signIn.status();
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
          const signInJson = {
            method: signIn.method,
            account: signIn.account,
            alias: signIn.alias,
            expiresAt: signIn.expiresAt,
            signIn,
          };
          emitJson(
            check === undefined
              ? { authenticated, ...signInJson, git: gitJson }
              : { authenticated, ...signInJson, git: gitJson, check }
          );
          ctx.spinner.stop();
          prompt.block(statusBlock(signIn, check === undefined ? undefined : liveToken(check)));
          const said = check === undefined ? null : describeAuthCheck(check);
          if (said !== null && said.block !== null) {
            prompt.block(said.block);
          }
          prompt.block(gitStatusBlock(git));
          if (said !== null && said.failure !== null) {
            // --check is a check: a token the gateway will not take for BlueStep's tools is a failure, exit 1. Said
            // last, so it is what is left on screen.
            ctx.fail(said.failure);
          }
        },
        opts.check ? "Checking the token with the gateway…" : undefined
      );
    });

  auth
    .command("setup-git")
    .description(
      "Set git to use b6p's token for git pull and git push to the gateway and the tenants you pull scripts from. " +
        "Where another helper already answers BlueStep sites, it asks before replacing it (--yes never does)"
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
