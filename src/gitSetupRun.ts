import {
  Err,
  gitConfigRunner,
  type GitCredentialSetupResult,
  type GitCredentialSetupStatus,
} from "@bluestep-systems/b6p-core";
import * as fs from "node:fs";
import { withCore, type CliContext } from "./context";
import {
  B6P_NOT_ON_PATH,
  SETUP_GIT_COMMAND,
  b6pOnPath,
  cloneHint,
  describeAutoSetup,
  describeGitSetupError,
  describeNoHosts,
  describeRemoval,
  describeSetup,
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
        scope: status.scope,
        file: null,
      });
      return;
    }
    const result = await ctx.core.gitCredential.setupGit({ cwd });
    // The file setup wrote, as git itself reports it; core's result names the hosts but not the file.
    const file = result.added.length > 0 ? await gitConfigRunner().globalFile() : null;
    ctx.spinner.stop();
    say(ctx, describeSetup(result, file));
    ctx.emitJson({ ...result, file });
  });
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
 * What {@link autoGitSetup} needs, injectable for tests.
 * @lastreviewed null
 */
export interface GitSetupAuto {
  /** `--no-setup-git`: leave git alone and give the hint instead. */
  skip: boolean;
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
 * - `hint`: what to do, when git was left alone (`--no-setup-git`, no `b6p` on the `PATH`) or setup failed.
 * - `added`: the hosts this run wrote to the git config.
 * @lastreviewed null
 */
export interface GitSetupOutcome {
  configured: boolean | null;
  hint: string | null;
  added: string[];
}

/**
 * After `b6p auth login` or `b6p auth set` stores a token: when git is not set up for every host b6p answers for,
 * set it up and say so in one line (hosts, file, how to undo it). No question is asked, in a terminal or not:
 * setup writes only b6p's own hosts and `b6p auth setup-git --remove` takes it out. `--no-setup-git` gives the
 * one-line hint instead.
 *
 * Never fails the command: the token is stored by now, so a setup that fails (a git too old for it, a config file
 * that cannot be written) is a warning and the hint. With no `b6p` on the `PATH` nothing is written, and a warning
 * says why: git runs the helper by name, and setup stops the helpers git asked before. Nothing is said when git is
 * set up already, when there is no host yet, or when git cannot be checked at all (missing, or older than the
 * helper needs; that is `b6p auth status`'s and `b6p auth setup-git`'s to report).
 * @lastreviewed null
 */
export async function autoGitSetup(auto: GitSetupAuto): Promise<GitSetupOutcome> {
  let status: GitCredentialSetupStatus;
  try {
    status = await auto.status();
  } catch {
    // The token is stored; a git that cannot be checked must not turn that into a failure.
    return { configured: null, hint: null, added: [] };
  }
  if (status.hosts.length === 0 || status.configured) {
    return { configured: status.configured, hint: null, added: [] };
  }
  if (auto.skip) {
    auto.info(OFFER_HINT);
    return { configured: false, hint: OFFER_HINT, added: [] };
  }
  if (!auto.b6pOnPath()) {
    auto.warn(B6P_NOT_ON_PATH);
    return { configured: false, hint: B6P_NOT_ON_PATH, added: [] };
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
    return { configured: result.hosts.every((h) => h.configured), hint: null, added: [...result.added] };
  } catch (err) {
    // Core's words alone: describeGitSetupError's "run the command again" would mean signing in again here. The
    // hint that follows names the command to run.
    auto.warn(`git was not set up to use this token: ${err instanceof Error ? err.message : String(err)}`);
    auto.info(OFFER_HINT);
    return { configured: false, hint: OFFER_HINT, added: [] };
  }
}

/**
 * {@link autoGitSetup} wired to a command's context: core's status and setup where the command runs.
 * @param skip `--no-setup-git`
 * @lastreviewed null
 */
export function gitSetupAfterToken(ctx: CliContext, skip: boolean): Promise<GitSetupOutcome> {
  const cwd = process.cwd();
  return autoGitSetup({
    skip,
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
