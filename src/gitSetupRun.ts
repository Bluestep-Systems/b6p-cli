import {
  Err,
  gitConfigRunner,
  type GitCredentialHeldBack,
  type GitCredentialKeptReset,
  type GitCredentialSetupResult,
  type GitCredentialSetupStatus,
} from "@bluestep-systems/b6p-core";
import * as fs from "node:fs";
import { withCore, type CliContext } from "./context";
import {
  B6P_NOT_ON_PATH,
  REPLACE_QUESTION,
  SETUP_GIT_COMMAND,
  b6pOnPath,
  cloneHint,
  describeAutoSetup,
  helpersCutFor,
  partialSetupLine,
  describeGitSetupError,
  describeNoHosts,
  describeRemoval,
  describeSetup,
  keptHelpersLines,
  statusHint,
  type GitSetupLines,
} from "./gitSetup";

function say(ctx: CliContext, lines: GitSetupLines): void {
  for (const line of lines.info) {
    ctx.prompt.info(line);
  }
  for (const line of lines.warn) {
    ctx.prompt.warn(line);
  }
}

/**
 * Run `body`, turning core's `GitCredentialSetupError` (git missing or too old, a config file that
 * cannot be read, locked or written) into a reported failure, so the command exits 1.
 * @lastreviewed null
 */
async function runGitSetup(ctx: CliContext, body: () => Promise<void>): Promise<void> {
  try {
    await body();
  } catch (err) {
    if (err instanceof Err.GitCredentialSetupError) {
      ctx.fail(describeGitSetupError(err.message));
      return;
    }
    throw err;
  }
}

/**
 * `b6p auth setup-git`: check, then make b6p the helper git asks for every host it answers for, in
 * the user's global git config, and say what was written and what is still in the way.
 * @lastreviewed null
 */
export async function runSetupGit(ctx: CliContext): Promise<void> {
  await runGitSetup(ctx, async () => {
    const cwd = process.cwd();
    const status = await ctx.core.gitCredential.setupStatus({ cwd });
    if (status.hosts.length === 0) {
      say(ctx, describeNoHosts());
      ctx.emitJson({
        added: [],
        alreadyConfigured: [],
        hosts: [],
        otherHelpers: status.otherHelpers,
        keptResets: [],
        heldBack: [],
        scope: status.scope,
        file: null,
      });
      return;
    }
    const first = await ctx.core.gitCredential.setupGit({ cwd });
    // The file setup wrote, as git itself reports it; core's result names the hosts but not the file.
    const fileOf = async (r: GitCredentialSetupResult): Promise<string | null> =>
      r.added.length > 0 ? await gitConfigRunner().globalFile() : null;
    ctx.spinner.stop();
    say(ctx, describeSetup(first, await fileOf(first)));
    const result = await settleHeldBack({
      first,
      interactive: process.stdin.isTTY === true && !ctx.globalOpts.yes && !ctx.globalOpts.json,
      confirm: (message, options) => ctx.prompt.confirm(message, options),
      info: (message) => ctx.prompt.info(message),
      replace: async () => {
        const again = await ctx.core.gitCredential.setupGit({ cwd, replaceSiteHelpers: true });
        say(ctx, describeSetup(again, await fileOf(again)));
        return again;
      },
    });
    ctx.emitJson({ ...result, file: await fileOf(result) });
  });
}

/**
 * What {@link settleHeldBack} needs, injectable for tests.
 * @lastreviewed null
 */
export interface HeldBackSettle {
  /** The result of the first setup, whose `heldBack` was already reported. */
  first: GitCredentialSetupResult;
  /** Whether a person can answer a question: stdin is a TTY, and neither `--yes` nor `--json` was given. */
  interactive: boolean;
  confirm(message: string, options: string[]): Promise<string | undefined>;
  info(message: string): void;
  /** Set up again with `replaceSiteHelpers: true`, and say its result. */
  replace(): Promise<GitCredentialSetupResult>;
}

/**
 * When setup held back a BlueStep site's row (another helper answers for it), ask whether b6p should take it over.
 * Yes sets up again, replacing; no, `--yes`, `--json` and a terminal nobody is at all keep the other helpers and say
 * how to replace them later. `--yes` never replaces. Returns the result that stands.
 * @lastreviewed null
 */
export async function settleHeldBack(settle: HeldBackSettle): Promise<GitCredentialSetupResult> {
  const held: readonly GitCredentialHeldBack[] = settle.first.heldBack;
  if (held.length === 0) {
    return settle.first;
  }
  // The default is the first option: leaving helpers alone is the safe answer.
  if (settle.interactive && (await settle.confirm(REPLACE_QUESTION, ["No", "Yes"])) === "Yes") {
    return settle.replace();
  }
  for (const line of keptHelpersLines(held)) {
    settle.info(line);
  }
  return settle.first;
}

/**
 * `b6p auth setup-git --remove`: take b6p's entries out of the user's global git config.
 * @lastreviewed null
 */
export async function runRemoveGit(ctx: CliContext): Promise<void> {
  await runGitSetup(ctx, async () => {
    const result = await ctx.core.gitCredential.removeGit();
    ctx.spinner.stop();
    say(ctx, describeRemoval(result));
    ctx.emitJson(result);
  });
}

/**
 * When `b6p auth login` and `b6p auth set` set git up: `auto` (no flag) only when a person is at a terminal,
 * `always` for `--setup-git`, `never` for `--no-setup-git`.
 * @lastreviewed null
 */
export type GitSetupMode = "auto" | "always" | "never";

/**
 * The mode from Commander's `setupGit` (both `--setup-git` and `--no-setup-git` are defined, so it is `undefined`
 * when neither was typed).
 * @lastreviewed null
 */
export function gitSetupMode(setupGit: boolean | undefined): GitSetupMode {
  return setupGit === true ? "always" : setupGit === false ? "never" : "auto";
}

/**
 * What {@link autoGitSetup} needs, injectable for tests.
 * @lastreviewed null
 */
export interface GitSetupAuto {
  /** `--setup-git`, `--no-setup-git`, or neither. */
  mode: GitSetupMode;
  /** Whether a person is at a terminal: stdin is a TTY, and neither `--yes` nor `--json` was given. */
  interactive: boolean;
  status(): Promise<GitCredentialSetupStatus>;
  /** Whether git could run `b6p` by name (see `b6pOnPath`). */
  b6pOnPath(): boolean;
  /** Run core's setup and name the file it wrote (`null` when nothing was written or git does not say). */
  setup(): Promise<{ result: GitCredentialSetupResult; file: string | null }>;
  info(message: string): void;
  warn(message: string): void;
}

export const OFFER_HINT = `To let plain git pull and git push use this token, run \`${SETUP_GIT_COMMAND}\`.`;

/**
 * What {@link autoGitSetup} found or did, for the `git` field of `b6p auth set --json` and `b6p auth login --json`.
 *
 * - `configured`: whether git uses the token for every host b6p answers for; `false` when there is
 *   no host yet, `null` when git could not be checked.
 * - `hint`: what to do, when git was left alone (no terminal, `--no-setup-git`, no `b6p` on the `PATH`) or setup
 *   failed.
 * - `added`: the hosts this run wrote to the git config (on a partial failure, those set up before it stopped).
 * - `otherHelpers`: when hosts were written and git now asks b6p alone for them, the user's generic helpers it no
 *   longer asks there.
 * - `keptResets`: resets of b6p's this run had to leave in place.
 * - `heldBack`: the BlueStep sites left alone because another helper answers them now, and what git asks for each;
 *   never replaced here (that is `b6p auth setup-git`'s question). `[]` when none, or when setup did not run.
 * @lastreviewed null
 */
export interface GitSetupOutcome {
  configured: boolean | null;
  hint: string | null;
  added: string[];
  otherHelpers: string[];
  keptResets: GitCredentialKeptReset[];
  heldBack: GitCredentialHeldBack[];
}

function outcome(configured: boolean | null, hint: string | null, added: string[] = []): GitSetupOutcome {
  return { configured, hint, added, otherHelpers: [], keptResets: [], heldBack: [] };
}

/**
 * After `b6p auth login` or `b6p auth set` stores a token: when git is not set up for every host b6p answers for,
 * set it up and say what changed: the hosts, the file and how to undo it, the user's own helpers git no longer asks
 * for those hosts, and any reset left behind. That happens without a question when a person is at a terminal, and
 * with `--setup-git` anywhere. Piped, `--yes` and `--json` runs (CI, agents) only get the one-line hint, since setup
 * stops the helpers git asked before for those hosts; so does `--no-setup-git`.
 *
 * A BlueStep site another helper already answers is never replaced here, `--setup-git` included: it is reported,
 * with what git asks for it now and how `b6p auth setup-git` replaces it, and carried in `heldBack`.
 *
 * Never fails the command: the token is stored by now, so a setup that fails is a warning and the hint. A setup that
 * stopped partway is said to be partial, naming the hosts already written (read again from git) and both ways on.
 * With no `b6p` on the `PATH` nothing is written, and a warning says why: git runs the helper by name. Nothing is
 * said when git is set up already, when there is no host yet, or when git cannot be checked at all (missing, or
 * older than the helper needs; that is `b6p auth status`'s and `b6p auth setup-git`'s to report).
 * @lastreviewed null
 */
export async function autoGitSetup(auto: GitSetupAuto): Promise<GitSetupOutcome> {
  let status: GitCredentialSetupStatus;
  try {
    status = await auto.status();
  } catch {
    // The token is stored; a git that cannot be checked must not turn that into a failure.
    return outcome(null, null);
  }
  if (status.hosts.length === 0 || status.configured) {
    return outcome(status.configured, null);
  }
  if (auto.mode === "never" || (auto.mode === "auto" && !auto.interactive)) {
    auto.info(OFFER_HINT);
    return outcome(false, OFFER_HINT);
  }
  if (!auto.b6pOnPath()) {
    auto.warn(B6P_NOT_ON_PATH);
    return outcome(false, B6P_NOT_ON_PATH);
  }
  try {
    const { result, file } = await auto.setup();
    const lines = describeAutoSetup(result, file);
    for (const line of lines.info) {
      auto.info(line);
    }
    for (const line of lines.warn) {
      auto.warn(line);
    }
    return {
      configured: result.hosts.every((h) => h.configured),
      hint: null,
      added: [...result.added],
      otherHelpers: helpersCutFor(result).length > 0 ? [...result.otherHelpers] : [],
      keptResets: [...result.keptResets],
      heldBack: [...result.heldBack],
    };
  } catch (err) {
    // Core's words alone: describeGitSetupError's "run the command again" would mean signing in again here.
    const why = err instanceof Error ? err.message : String(err);
    // Core writes one host at a time, so a failure can come after some are written: read git again and say so.
    const before = new Set(status.hosts.filter((h) => h.configured).map((h) => h.host));
    let after: GitCredentialSetupStatus | null = null;
    try {
      after = await auto.status();
    } catch {
      after = null;
    }
    if (after === null) {
      const line = partialUnknownLine(why);
      auto.warn(line);
      return outcome(null, line);
    }
    const written = after.hosts.filter((h) => h.configured && !before.has(h.host)).map((h) => h.host);
    if (written.length > 0) {
      const line = partialSetupLine(written, why);
      auto.warn(line);
      return outcome(after.configured, line, written);
    }
    auto.warn(`git was not set up to use this token: ${why}`);
    auto.info(OFFER_HINT);
    return outcome(after.configured, OFFER_HINT);
  }
}

/**
 * The warning when setup failed and git could not be read again, so nobody knows how much was written.
 * @lastreviewed null
 */
function partialUnknownLine(why: string): string {
  return (
    `git may be partly set up: setup stopped (${why}) and git could not be read again. Run ` +
    `\`${SETUP_GIT_COMMAND}\` to finish, or \`${SETUP_GIT_COMMAND} --remove\` to undo it.`
  );
}

/**
 * {@link autoGitSetup} wired to a command's context: core's status and setup where the command runs.
 * @param mode `--setup-git`, `--no-setup-git`, or neither
 * @param interactive Whether a person is at a terminal (stdin a TTY, no `--yes`, no `--json`)
 * @lastreviewed null
 */
export function gitSetupAfterToken(
  ctx: CliContext,
  mode: GitSetupMode,
  interactive: boolean
): Promise<GitSetupOutcome> {
  const cwd = process.cwd();
  return autoGitSetup({
    mode,
    interactive,
    status: () => ctx.core.gitCredential.setupStatus({ cwd }),
    b6pOnPath: () =>
      b6pOnPath(process.env.PATH, process.platform, (file) => {
        try {
          return fs.statSync(file).isFile();
        } catch {
          return false;
        }
      }),
    setup: async () => {
      // Never `replaceSiteHelpers`, whatever the mode: a held-back site is reported, and replacing it is
      // `b6p auth setup-git`'s question.
      const result = await ctx.core.gitCredential.setupGit({ cwd });
      // The file setup wrote, as git itself reports it; core's result names the hosts but not the file. Setup is
      // done by now: a git that will not name the file only shortens the line.
      let file: string | null = null;
      if (result.added.length > 0) {
        try {
          file = await gitConfigRunner().globalFile();
        } catch {
          file = null;
        }
      }
      return { result, file };
    },
    info: (message) => ctx.prompt.info(message),
    warn: (message) => ctx.prompt.warn(message),
  });
}

/**
 * The hint after a pull. Never fails the pull: any error is a debug line.
 * @lastreviewed null
 */
export async function hintAfterPull(
  report: { info(message: string): void; debug(message: string): void },
  check: () => Promise<string | null>
): Promise<void> {
  try {
    const hint = await check();
    if (hint !== null) {
      report.info(hint);
    }
  } catch (err) {
    report.debug(`git credential check after the pull skipped: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function pullReport(ctx: CliContext): { info(message: string): void; debug(message: string): void } {
  return { info: (m) => ctx.prompt.info(m), debug: (m) => ctx.logger.debug(m) };
}

/**
 * The hint for a knowledge-base clone, from `cloneStatus` on it.
 * @lastreviewed null
 */
export function kbPullHint(ctx: CliContext, dir: string): Promise<void> {
  return hintAfterPull(pullReport(ctx), async () => cloneHint(await ctx.core.gitCredential.cloneStatus(dir)));
}

/**
 * The hint after a script pull, from the status where the workspace is (core's pull result does
 * not name the draft's folder).
 * @lastreviewed null
 */
export function scriptPullHint(ctx: CliContext, workspace: string): Promise<void> {
  return hintAfterPull(pullReport(ctx), async () =>
    statusHint(await ctx.core.gitCredential.setupStatus({ cwd: workspace }))
  );
}

/**
 * `core.gitCredential.answer` in a core session of its own, for the credential helper: `quiet`, so
 * no spinner, and no root flags, so no prompt and no JSON body.
 * @lastreviewed null
 */
export function answerWithCore(action: string, request: string): Promise<string> {
  return withCore({ quiet: true }, (ctx) => ctx.core.gitCredential.answer(action, request));
}
