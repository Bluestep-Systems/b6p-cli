import { Err, type GatewaySignInStatus } from "@bluestep-systems/b6p-core";
import { withCore, type CliContext, type GlobalOpts } from "./context";
import { describeGatewayError, type GatewayErrorContext } from "./gatewayErrors";
import { renewFailureLine } from "./signIn";

/**
 * Options for {@link runGateway}: what the error text may mention, and whether to renew first.
 * @lastreviewed null
 */
export type RunGatewayOptions = Pick<GatewayErrorContext, "operation" | "repo" | "access"> & {
  /**
   * Skip the renewal before the body ({@link renewBeforeGatewayWork}). Only for the sign-in commands themselves.
   * @lastreviewed null
   */
  noRenew?: boolean;
};

/**
 * Run a gateway call inside a command action. First renews a browser sign-in's token when it is due
 * ({@link renewBeforeGatewayWork}). A gateway error is reported with its "how to fix" text
 * through `ctx.fail`, so the command exits non-zero (and `--json` gets `{ error }`); anything else is
 * rethrown for the top-level handler. Never logs the error object itself.
 * @lastreviewed null
 */
export async function runGateway(
  ctx: CliContext,
  body: () => Promise<void>,
  options: RunGatewayOptions = {}
): Promise<void> {
  const { noRenew, ...context } = options;
  if (noRenew !== true && !(await renewBeforeGatewayWork(ctx))) {
    return;
  }
  try {
    await body();
  } catch (err) {
    // The configured address is only worth a read when the error is about it, and the sign-in only when a token
    // was refused (its wording depends on how b6p was signed in).
    const gatewayUrl = err instanceof Err.GatewayConfigError ? await configuredGatewayUrl(ctx) : undefined;
    const signIn =
      err instanceof Err.GatewayAuthError && err.reason === "token-invalid" ? await signInStatus(ctx) : undefined;
    const text = describeGatewayError(err, { ...context, gatewayUrl, signIn });
    if (text === undefined) {
      throw err;
    }
    if (err instanceof Err.GatewayNotPermittedError) {
      // Under --json, say why in fields as well as prose; a script should not parse the sentence.
      ctx.emitJson({ error: text, errors: [text], code: err.code, reason: err.reason, scope: err.scope });
    }
    if (err instanceof Err.GatewayKbPageError) {
      ctx.emitJson({
        error: text,
        errors: [text],
        reason: err.reason,
        gatewayReason: err.gatewayReason,
        source: err.source,
      });
    }
    if (err instanceof Err.GatewayLiveBranchUnprotectedError) {
      ctx.emitJson({ error: text, errors: [text], code: err.code });
    }
    ctx.fail(text);
  }
}

/**
 * Renew a browser sign-in's token when it is due (`core.gateway.signIn.renewIfDue`: 30 days or fewer left, at most
 * one attempt a day, never for a pasted token), before a command's gateway work. Silent when it renews or has
 * nothing to do; one warning line when the renewal fails, and the command goes on with the token it has.
 *
 * The one failure that stops the command: the token WAS rotated (the old one is revoked) but its replacement could
 * not be stored (`GatewayTokenStoreError`). The replacement exists nowhere else, so it is printed once, alone, to
 * stdout (the top-level `secret` under `--json`) and the command fails, as `auth token rotate` does.
 *
 * Never for `b6p auth mcp-headers` or `b6p auth git-credential`: a rotation revokes the old secret at once, which
 * would cut the connection or the git operation that asked.
 * @returns `false` when the command must stop
 * @lastreviewed null
 */
export async function renewBeforeGatewayWork(ctx: CliContext): Promise<boolean> {
  const result = await ctx.core.gateway.signIn.renewIfDue();
  if (result.reason !== "failed") {
    return true;
  }
  if (isUnstoredSecret(result.error)) {
    reportUnstoredSecret(ctx, result.error, "renew");
    return false;
  }
  const line = renewFailureLine(result);
  if (line !== null) {
    ctx.prompt.warn(line);
  }
  return true;
}

/**
 * `withCore` for a command that uses the stored token outside the gateway (`script push`, `pull`, `audit`, `deploy`,
 * `setup` talk to tenants with it): renews a browser sign-in's token first ({@link renewBeforeGatewayWork}), with
 * the same silence, warning line and store-failure handling as the gateway commands, then runs `body`. A
 * renewed-but-unstored token stops the command before `body`.
 * @lastreviewed null
 */
export async function withCoreRenewing(
  globalOpts: GlobalOpts,
  body: (ctx: CliContext) => Promise<void>,
  initialSpinnerLabel?: string
): Promise<void> {
  await withCore(
    globalOpts,
    async (ctx) => {
      if (await renewBeforeGatewayWork(ctx)) {
        await body(ctx);
      }
    },
    initialSpinnerLabel
  );
}

/**
 * Show a freshly minted secret exactly once. The secret goes to stdout alone, so
 * `TOKEN=$(b6p auth token create ...)` captures it; everything else goes to stderr. Under `--json`
 * the caller emits it as the top-level `secret` field instead. Never logged.
 * @lastreviewed null
 */
export function printSecret(ctx: CliContext, secret: string): void {
  if (!ctx.globalOpts.json) {
    writeStdout(ctx, `${secret}\n`);
  }
}

/**
 * Run a call that mints a secret (`create`, `rotate`, `login`). When core throws an error carrying a new secret it
 * did not store (`GatewayTokenStoreError`, or `GatewayOffContractTokenError` with `stored: false`), the command fails
 * through {@link reportUnstoredSecret}: it names core's recovery file, never the secret. Any other gateway error is
 * reported as usual.
 * @lastreviewed null
 */
export async function runMinting(
  ctx: CliContext,
  body: () => Promise<void>,
  options: RunGatewayOptions & { storeOperation?: "rotate" | "login" } = {}
): Promise<void> {
  const { storeOperation, ...rest } = options;
  await runGateway(
    ctx,
    async () => {
      try {
        await body();
      } catch (err) {
        if (!isUnstoredSecret(err)) {
          // Anything else, an off-contract answer whose secret WAS stored included, is reported as usual.
          throw err;
        }
        reportUnstoredSecret(
          ctx,
          err,
          err instanceof Err.GatewayOffContractTokenError ? err.operation : (storeOperation ?? "rotate")
        );
      }
    },
    rest
  );
}

/**
 * An error carrying a minted secret that core did not store: `GatewayTokenStoreError`, or
 * `GatewayOffContractTokenError` with `stored: false`.
 * @lastreviewed null
 */
export function isUnstoredSecret(err: unknown): err is Err.GatewayTokenStoreError | Err.GatewayOffContractTokenError {
  return err instanceof Err.GatewayTokenStoreError || (err instanceof Err.GatewayOffContractTokenError && !err.stored);
}

/**
 * Fail the command over a secret core received but did not store, saying where core kept it (`recoveryFile`, a
 * `0600` file in `~/.b6p`) and how to store it. The secret itself is never written to stdout, stderr or `--json`;
 * the body carries `operation`, `stored: false` and `recoveryFile` instead.
 *
 * Only when core could not write that file, and stdout is a terminal (a person, not a file or a log) and `--json` is
 * off, is the secret printed there, once and alone, as the last way not to lose it. Otherwise the text says it is
 * lost and to revoke it on My Account.
 * @lastreviewed null
 */
export function reportUnstoredSecret(
  ctx: CliContext,
  err: Err.GatewayTokenStoreError | Err.GatewayOffContractTokenError,
  operation: string
): void {
  const secret = err instanceof Err.GatewayTokenStoreError ? err.replacement.token : err.secret;
  const onTerminal = err.recoveryFile === null && process.stdout.isTTY === true && !ctx.globalOpts.json;
  const error = describeGatewayError(err, { secretOnTerminal: onTerminal }) ?? "The gateway answer could not be used.";
  if (onTerminal) {
    printSecret(ctx, secret);
  }
  ctx.emitJson({ error, errors: [error], operation, stored: false, recoveryFile: err.recoveryFile });
  ctx.fail(error);
}

/**
 * The stored sign-in, offline; `undefined` when it cannot be read.
 * @lastreviewed null
 */
async function signInStatus(ctx: CliContext): Promise<GatewaySignInStatus | undefined> {
  try {
    return await ctx.core.gateway.signIn.status();
  } catch {
    return undefined;
  }
}

/**
 * The `gatewayUrl` setting, or `undefined` when the default is in use (or it cannot be read).
 * @lastreviewed null
 */
async function configuredGatewayUrl(ctx: CliContext): Promise<string | undefined> {
  try {
    return await ctx.core.getConfig<string>("gatewayUrl");
  } catch {
    return undefined;
  }
}

/**
 * Write to stdout with the stderr spinner out of the way first. The spinner redraws its line on
 * stderr; without the pause, a terminal shows a frame and its label in front of whatever is written,
 * so a token secret would land on a line that starts with "⠋ Creating token…". `pause()` clears
 * the line and does nothing when the spinner is off (pipes, `--json`, `--quiet`).
 * @lastreviewed null
 */
export function writeStdout(ctx: Pick<CliContext, "spinner">, text: string): void {
  ctx.spinner.pause();
  process.stdout.write(text);
}

/**
 * Write a result to stdout: `human` text normally, `json` under `--json`.
 * @lastreviewed null
 */
export function printResult(ctx: CliContext, human: string, json: unknown): void {
  if (ctx.globalOpts.json) {
    ctx.emitJson(json);
  } else {
    writeStdout(ctx, human.endsWith("\n") ? human : human + "\n");
  }
}

/**
 * Left-aligned columns, two spaces apart. No trailing spaces.
 * @lastreviewed null
 */
export function formatTable(header: string[], rows: string[][]): string {
  const all = [header, ...rows];
  const widths = header.map((_, i) => Math.max(...all.map((r) => (r[i] ?? "").length)));
  return all
    .map((r) =>
      r
        .map((c, i) => c.padEnd(widths[i]))
        .join("  ")
        .trimEnd()
    )
    .join("\n");
}
