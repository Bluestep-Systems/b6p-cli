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
  OFFER_HINT,
  REPLACE_CHOICES,
  REPLACE_QUESTION,
  REPLACE_TURN,
  autoSetupBlocks,
  b6pOnPath,
  cloneHint,
  describeGitSetupError,
  helpersCutFor,
  keptHelpersBlock,
  leftAloneBlock,
  noHostsBlock,
  notOnPathBlock,
  offerBlock,
  partialSetupBlock,
  partialSetupLine,
  partialUnknownBlock,
  partialUnknownLine,
  removalBlock,
  replacedBlock,
  setupBlock,
  setupFailedBlock,
  setupNote,
  statusHint,
} from "./gitSetup";
import type { Block } from "./terminalStyle";

function say(ctx: CliContext, ...blocks: (Block | null)[]): void {
  for (const block of blocks) {
    if (block !== null) {
      ctx.prompt.block(block);
    }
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
      say(ctx, noHostsBlock());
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
    const interactive = process.stdin.isTTY === true && !ctx.globalOpts.yes && !ctx.globalOpts.json;
    say(ctx, setupBlock(first, await fileOf(first)), leftAloneBlock(first, !interactive));
    const result = await settleHeldBack({
      first,
      interactive,
      confirm: (message, options) => ctx.prompt.confirm(message, options, { inlineChoices: REPLACE_CHOICES }),
      block: (block) => ctx.prompt.block(block),
      replace: async () => {
        const again = await ctx.core.gitCredential.setupGit({ cwd, replaceSiteHelpers: true });
        say(ctx, replacedBlock(again, first, await fileOf(again)), leftAloneBlock(again, true));
        return again;
      },
    }).catch((err: unknown) => {
      // Ctrl-C at the question, or a second setup that failed: the first one stands, so its notes are still due.
      say(ctx, setupNote(first, false));
      throw err;
    });
    say(ctx, setupNote(result, result !== first));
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
  block(block: Block): void;
  /** Set up again with `replaceSiteHelpers: true`, and say its result. */
  replace(): Promise<GitCredentialSetupResult>;
}

/**
 * When setup held back a BlueStep site's row (another helper answers for it), ask whether b6p should take it over.
 * Yes sets up again, replacing; no, `--yes`, `--json` and a terminal nobody is at all keep the other helpers. How to
 * replace them later is said here after a no, and by the first report when nobody is asked. `--yes` never replaces.
 * Returns the result that stands.
 * @lastreviewed null
 */
export async function settleHeldBack(settle: HeldBackSettle): Promise<GitCredentialSetupResult> {
  if (settle.first.heldBack.length === 0 || !settle.interactive) {
    return settle.first;
  }
  settle.block(REPLACE_TURN);
  // The default is the first option: leaving helpers alone is the safe answer.
  if ((await settle.confirm(REPLACE_QUESTION, ["No", "Yes"])) === "Yes") {
    return settle.replace();
  }
  settle.block(keptHelpersBlock());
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
    say(ctx, removalBlock(result));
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
  block(block: Block): void;
}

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
    auto.block(offerBlock());
    return outcome(false, OFFER_HINT);
  }
  if (!auto.b6pOnPath()) {
    auto.block(notOnPathBlock());
    return outcome(false, B6P_NOT_ON_PATH);
  }
  try {
    const { result, file } = await auto.setup();
    for (const block of autoSetupBlocks(result, file)) {
      auto.block(block);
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
      auto.block(partialUnknownBlock(why));
      return outcome(null, partialUnknownLine(why));
    }
    const written = after.hosts.filter((h) => h.configured && !before.has(h.host)).map((h) => h.host);
    if (written.length > 0) {
      auto.block(partialSetupBlock(written, why));
      return outcome(after.configured, partialSetupLine(written, why), written);
    }
    auto.block(setupFailedBlock(why));
    return outcome(after.configured, OFFER_HINT);
  }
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
    block: (block) => ctx.prompt.block(block),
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
