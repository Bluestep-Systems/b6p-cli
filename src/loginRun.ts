import { Err, redactTokenShapes, type GatewaySignInCode } from "@bluestep-systems/b6p-core";
import { browserBlocker, openBrowser, type BrowserEnvironment } from "./browser";
import { getVersion, type CliContext } from "./context";
import { EXIT_SIGINT } from "./exit";
import { describeGatewayError, TOKEN_PREFIXES_TEXT } from "./gatewayErrors";
import { isUnstoredSecret, reportUnstoredSecret, runMinting, runGateway } from "./gatewayRun";
import { gitSetupAfterToken, gitSetupMode } from "./gitSetupRun";
import {
  alreadySignedIn,
  browserFailedLines,
  codeLines,
  hostnameToGatewayUrl,
  hostOf,
  loginLines,
  logoutLines,
  pressEnterLine,
  refreshOutcome,
  waitingLabel,
  type SignInLines,
} from "./signIn";

/**
 * Shown before `b6p auth set` reads a token. Core accepts any platform token (`b6p_g_`, `b6p_t_` or the legacy
 * `b6pt_`; never the reserved `b6p_o_`) and refuses the rest; naming the format is the terminal's job.
 * @lastreviewed null
 */
export const TOKEN_HINT = `Platform access tokens begin with ${TOKEN_PREFIXES_TEXT}. Paste the whole token, including that prefix.`;

/**
 * `b6p auth login`'s options.
 * @lastreviewed null
 */
export interface LoginOptions {
  hostname?: string;
  noBrowser?: boolean;
  withToken?: boolean;
  /** `--setup-git` (`true`), `--no-setup-git` (`false`), or neither (`undefined`: only at a terminal). */
  setupGit?: boolean;
}

/**
 * What `b6p auth login` needs from the machine, injectable for tests.
 * @lastreviewed null
 */
export interface LoginDeps {
  environment: BrowserEnvironment;
  openBrowser(url: string): Promise<void>;
}

/**
 * The real machine.
 * @lastreviewed null
 */
export function machineLoginDeps(): LoginDeps {
  const environment: BrowserEnvironment = {
    platform: process.platform,
    env: process.env,
    stdinIsTTY: process.stdin.isTTY === true,
  };
  return { environment, openBrowser: (url) => openBrowser(url, environment) };
}

function say(ctx: CliContext, out: SignInLines): void {
  for (const line of out.notice) {
    ctx.prompt.notice(line);
  }
  for (const line of out.info) {
    ctx.prompt.info(line);
  }
  for (const line of out.warn) {
    ctx.prompt.warn(line);
  }
}

/**
 * Whether b6p may ask the person something now: stdin is a terminal, and neither `--yes` nor `--json` was passed.
 * @lastreviewed null
 */
function interactive(ctx: CliContext, deps: LoginDeps): boolean {
  return deps.environment.stdinIsTTY && !ctx.globalOpts.yes && !ctx.globalOpts.json;
}

/**
 * `b6p auth set` (and `b6p auth login --with-token`): read a token (a prompt, or one piped line) and store it,
 * then set git up to use it: at a terminal, or with `--setup-git` (see `autoGitSetup`).
 * @lastreviewed null
 */
export async function runSetToken(ctx: CliContext, opts: { setupGit?: boolean } = {}): Promise<void> {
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
  // Set git's credential helper up once a token is stored (at a terminal, or with --setup-git), saying what changed.
  // Under --json what was done is the result's `git` field, since prompt.info says nothing there.
  ctx.spinner.stop();
  const interactive = process.stdin.isTTY === true && !ctx.globalOpts.yes && !ctx.globalOpts.json;
  const git = await gitSetupAfterToken(ctx, gitSetupMode(opts.setupGit), interactive);
  ctx.emitJson({ authenticated: true, git });
}

/**
 * `b6p auth login` (design §1.1–§1.4): sign b6p in through the browser with core's device sign-in
 * (`core.gateway.signIn.login`), store the token, revoke the one it replaces when a sign-in made it, then set git's
 * credential helper up as `auth set` does (no question: at a terminal, or with `--setup-git`).
 *
 * - The code is printed first, then (with a browser here and someone at the keyboard) "Press Enter to open … in
 *   your browser...", as gh does; over SSH, with no display, without a terminal or with `--no-browser`, the page's
 *   address instead. The code is never put in the address.
 * - Already signed in: asks first on a terminal (default no; yes for a pasted token); `--yes`, `--json` and no
 *   terminal go on, as gh does without one.
 * - `--hostname <gw>` signs in to that gateway (core's `login({ gateway })`): nothing is written to the
 *   configuration while it waits; once the token is stored, core makes that gateway the configured one, under its
 *   sign-in lock. A failed or stopped sign-in leaves the setting and the token as they were.
 * - Ctrl-C stops the wait and exits 130; the code expires on the gateway. When the approval had already arrived (its
 *   token is stored), it says b6p is signed in anyway and exits 0.
 * @lastreviewed null
 */
export async function runLogin(
  ctx: CliContext,
  opts: LoginOptions,
  deps: LoginDeps = machineLoginDeps()
): Promise<void> {
  let target: string | undefined;
  if (opts.hostname !== undefined) {
    const parsed = hostnameToGatewayUrl(opts.hostname);
    if (parsed === null) {
      ctx.fail(
        `"${redactTokenShapes(opts.hostname)}" is not a gateway address. Pass a host such as gateway.bluestep.net, or an https:// address with nothing after the host.`
      );
      return;
    }
    target = parsed;
  }
  if (opts.withToken) {
    if (target !== undefined) {
      // A pasted token has no record of its gateway, so the token and the setting cannot change together safely.
      ctx.fail(
        "--with-token cannot be combined with --hostname. Set the gateway first (`b6p config set gatewayUrl <address>`), then run `b6p auth login --with-token`."
      );
      return;
    }
    await runSetToken(ctx, { setupGit: opts.setupGit });
    return;
  }
  await signInWithBrowser(ctx, deps, opts.noBrowser === true, target, opts.setupGit);
}

/**
 * The browser sign-in itself. Returns whether b6p is now signed in.
 * @param noBrowser `--no-browser`: print the address, never offer to open it
 * @param gateway `--hostname`'s gateway, or `undefined` for the configured one
 * @param setupGit `--setup-git` (`true`), `--no-setup-git` (`false`), or neither
 * @lastreviewed null
 */
async function signInWithBrowser(
  ctx: CliContext,
  deps: LoginDeps,
  noBrowser: boolean,
  gateway: string | undefined,
  setupGit?: boolean
): Promise<boolean> {
  const { core, prompt, spinner } = ctx;
  const status = await core.gateway.signIn.status();
  const asked = alreadySignedIn(status);
  if (asked !== null && interactive(ctx, deps)) {
    spinner.stop();
    for (const line of asked.lines) {
      prompt.notice(line);
    }
    const options = asked.defaultYes ? ["Yes", "No"] : ["No", "Yes"];
    const answer = await prompt.confirm(asked.question, options);
    if (answer !== "Yes") {
      prompt.notice("Kept the current sign-in.");
      ctx.emitJson({ signedIn: false, kept: true });
      return false;
    }
  }

  const blocker = browserBlocker(deps.environment, noBrowser);
  const controller = new AbortController();
  const onSigint = (): void => controller.abort();
  process.on("SIGINT", onSigint);
  let interrupted = false;
  let signedIn = false;
  try {
    await runMinting(
      ctx,
      async () => {
        try {
          const result = await core.gateway.signIn.login({
            clientVersion: getVersion(),
            signal: controller.signal,
            ...(gateway === undefined ? {} : { gateway }),
            onCode: (code) => showCode(ctx, deps, code, blocker, controller.signal),
          });
          // Recorded before anything optional (the git setup) runs: the sign-in has happened.
          signedIn = true;
          spinner.stop();
          const out = loginLines(result);
          say(ctx, out);
          if (result.gatewayChanged !== null) {
            prompt.notice(`✓ b6p now uses ${hostOf(result.gatewayChanged.to)} as its gateway (gatewayUrl).`);
          }
          const git = await gitSetupAfterToken(ctx, gitSetupMode(setupGit), interactive(ctx, deps));
          ctx.emitJson({ signedIn: true, ...result, git });
        } catch (err) {
          if (err instanceof Err.GatewayDeviceLoginError && err.reason === "aborted" && err.signedIn) {
            // Stopped, but the approval had already arrived and its token is stored: b6p is signed in, so this is
            // not a failure (exit 0). Core's message names the token and says the one it replaced was not revoked.
            signedIn = true;
            spinner.stop();
            const text = describeGatewayError(err) ?? err.message;
            for (const line of text.split("\n")) {
              prompt.notice(line);
            }
            ctx.emitJson({ signedIn: true, aborted: true, reason: err.reason, message: text });
            return;
          }
          if (err instanceof Err.GatewayDeviceLoginError) {
            interrupted = err.reason === "aborted";
            spinner.stop();
            const text = describeGatewayError(err) ?? err.message;
            ctx.emitJson({
              error: text,
              errors: [text],
              reason: err.reason,
              retryAfterSeconds: err.retryAfterSeconds,
              signedIn: err.signedIn,
            });
          }
          throw err;
        }
      },
      { noRenew: true, storeOperation: "login" }
    );
  } finally {
    process.removeListener("SIGINT", onSigint);
  }
  if (interrupted) {
    process.exitCode = EXIT_SIGINT;
  }
  return signedIn;
}

/**
 * `onCode`: print the code, then either wait for Enter and open the browser, or print the page's address. Then hand
 * the terminal back (so Ctrl-C reaches the process) and show the waiting line.
 * @lastreviewed null
 */
async function showCode(
  ctx: CliContext,
  deps: LoginDeps,
  code: GatewaySignInCode,
  blocker: ReturnType<typeof browserBlocker>,
  signal: AbortSignal
): Promise<void> {
  const { prompt, spinner } = ctx;
  spinner.stop();
  // Under --json there is nobody at the keyboard to press Enter for: the address is printed instead.
  const effective = blocker === null && ctx.globalOpts.json ? "no-tty" : blocker;
  for (const line of codeLines(code.userCode, code.verificationUri, effective)) {
    prompt.notice(line);
  }
  if (effective === null) {
    // --yes answers the Enter prompt: the browser opens at once. Ctrl-C (the signal) cancels the prompt.
    if (!ctx.globalOpts.yes) {
      await prompt.waitForEnter(pressEnterLine(code.verificationUri), signal);
    }
    try {
      await deps.openBrowser(code.verificationUri);
    } catch (err) {
      for (const line of browserFailedLines(code.verificationUri, err)) {
        prompt.notice(line);
      }
    }
  }
  prompt.release();
  spinner.setLabel(waitingLabel(code.expiresAt));
  spinner.start();
}

/**
 * `b6p auth logout [--revoke]` (design §1.6): core revokes a token a sign-in made (a pasted one only with
 * `--revoke`) and forgets it. Exit 0 whenever it is forgotten, revoked or not (offline included), as gh.
 * @lastreviewed null
 */
export async function runLogout(ctx: CliContext, opts: { revoke?: boolean }): Promise<void> {
  await runGateway(
    ctx,
    async () => {
      const gateway = (await ctx.core.gateway.signIn.status()).gateway;
      const result = await ctx.core.gateway.signIn.logout({ revokePasted: opts.revoke === true });
      ctx.spinner.stop();
      say(ctx, logoutLines(result, gateway));
      ctx.emitJson(result);
    },
    { noRenew: true }
  );
}

/**
 * `b6p auth refresh` (design §1.8): renew the sign-in's token now (`renewIfDue({ force: true })`), whatever is
 * left. A replacement that was received but not stored is reported by where core kept it, never printed.
 * @lastreviewed null
 */
export async function runRefresh(ctx: CliContext): Promise<void> {
  const signIn = ctx.core.gateway.signIn;
  const status = await signIn.status();
  const result = await signIn.renewIfDue({ force: true });
  ctx.spinner.stop();
  if (result.reason === "failed" && isUnstoredSecret(result.error)) {
    reportUnstoredSecret(ctx, result.error, "renew");
    return;
  }
  if (result.reason === "failed" && result.error !== null) {
    const described = describeGatewayError(result.error);
    if (described !== undefined) {
      ctx.fail(described);
      return;
    }
  }
  const said = refreshOutcome(result, status);
  if (said.failure !== null) {
    ctx.fail(said.failure);
    return;
  }
  for (const line of said.info) {
    ctx.prompt.notice(line);
  }
  ctx.emitJson({ renewed: result.renewed, reason: result.reason, expiresAt: result.expiresAt });
}
