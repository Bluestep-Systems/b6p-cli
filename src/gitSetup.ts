import type {
  GitCredentialConfigEntry,
  GitCredentialHeldBack,
  GitCredentialHostStatus,
  GitCredentialKeptReset,
  GitCredentialRemoveResult,
  GitCredentialSetupResult,
  GitCredentialSetupStatus,
} from "@bluestep-systems/b6p-core";
import * as path from "node:path";

// Terminal wording for core's git credential helper (`core.gitCredential`). Everything here is a
// pure function of what core returned: core decides what is set up and why, this only says it, and
// adds the "how to go on" lines core leaves to its consumers.

/** The command that sets git up, as the user types it. */
export const SETUP_GIT_COMMAND = "b6p auth setup-git";

/** The flag that makes `b6p auth login` and `b6p auth set` leave git alone, even at a terminal. */
export const SKIP_FLAG = "--no-setup-git";

/** The flag that makes `b6p auth login` and `b6p auth set` set git up without a terminal (piped, `--yes`, `--json`). */
export const SETUP_FLAG = "--setup-git";

/**
 * Said instead of setting git up when no `b6p` is on the `PATH`: git runs the helper by name, and setup also stops
 * the helpers git asked before for those hosts, so a setup git cannot run would leave it with no credentials.
 * @lastreviewed null
 */
export const B6P_NOT_ON_PATH =
  "git was not set up to use this token: git runs `b6p` by name, and there is no `b6p` on your PATH " +
  `(a downloaded binary, or one run through npx or node). Put b6p on your PATH, then run \`${SETUP_GIT_COMMAND}\`.`;

/**
 * Whether a `b6p` that git could run by name is on the `PATH`: a file named `b6p` (on Windows also `b6p.exe`,
 * `b6p.cmd` or `b6p.bat`) in one of its folders. Nothing is run.
 * @param pathValue The `PATH` variable's value
 * @param platform `process.platform`
 * @param isFile Whether a path is an existing file
 * @lastreviewed null
 */
export function b6pOnPath(
  pathValue: string | undefined,
  platform: NodeJS.Platform,
  isFile: (file: string) => boolean
): boolean {
  const windows = platform === "win32";
  const names = windows ? ["b6p.exe", "b6p.cmd", "b6p.bat", "b6p"] : ["b6p"];
  const join = windows ? path.win32.join : path.posix.join;
  return (pathValue ?? "")
    .split(windows ? ";" : ":")
    .map((dir) => dir.trim().replace(/^"(.*)"$/, "$1"))
    .filter((dir) => dir !== "")
    .some((dir) => names.some((name) => isFile(join(dir, name))));
}

/**
 * Lines for the user, split by channel: `info` for plain reports, `warn` for something the user
 * should act on.
 * @lastreviewed null
 */
export interface GitSetupLines {
  info: string[];
  warn: string[];
}

function list(items: readonly string[]): string {
  return items.join(", ");
}

function quoted(items: readonly string[]): string {
  return items.map((i) => `\`${i}\``).join(", ");
}

function entryText(entry: GitCredentialConfigEntry): string {
  const where = entry.file === null ? "on the command line" : `in ${entry.file}`;
  return `\`${entry.key} = ${entry.value}\` ${where}`;
}

const NO_HOSTS =
  "There is no host for b6p to answer git for yet: the gateway URL is not https, and no script pull has been recorded.";

/**
 * Why one host is not set up after setup: the other helpers git asks and the entries responsible.
 * Setup never moves or removes the user's own entries, so this says what to change.
 * @lastreviewed null
 */
function notSetUpLine(host: GitCredentialHostStatus): string {
  const reason =
    host.alsoAsked.length > 0
      ? `git also asks ${quoted(host.alsoAsked)}, which could see or keep the token`
      : "a later entry stops git from asking b6p";
  const entries = host.others.length > 0 ? ` Because of ${host.others.map(entryText).join("; ")}.` : "";
  return (
    `${host.host} is not fully set up: ${reason}.${entries} b6p never moves or removes your own entries: ` +
    `move ${host.others.length === 1 ? "it" : "them"} before b6p's [credential "https://${host.host}"] section, or remove ${host.others.length === 1 ? "it" : "them"}.`
  );
}

/**
 * Why a reset b6p wrote was left behind, in plain words.
 * @lastreviewed null
 */
export function keptResetLine(kept: GitCredentialKeptReset): string {
  const why =
    kept.reason === "shared-key"
      ? "that key has other empty values too, and git config cannot remove only b6p's"
      : "an earlier setup or removal was interrupted, so b6p cannot tell which empty value is its own";
  return (
    `Left an empty \`helper =\` that b6p wrote for ${kept.url} in ${kept.file}: ${why}. ` +
    "It only stops earlier helpers answering for that host; remove it by hand if you no longer want it."
  );
}

/**
 * What `b6p auth setup-git` says when there is nothing to set up.
 * @lastreviewed null
 */
export function describeNoHosts(): GitSetupLines {
  return { info: [NO_HOSTS], warn: [] };
}

/**
 * What `b6p auth setup-git` says about a finished setup.
 * @param result What `core.gitCredential.setupGit` returned
 * @param file The git config file written, or `null` when nothing was written
 * @lastreviewed null
 */
export function describeSetup(result: GitCredentialSetupResult, file: string | null): GitSetupLines {
  const info: string[] = [];
  const warn: string[] = [];
  if (result.hosts.length === 0) {
    return describeNoHosts();
  }
  if (result.added.length > 0) {
    info.push(`Set git to use b6p's token for ${list(result.added)}${file === null ? "" : `, in ${file}`}.`);
  }
  if (result.alreadyConfigured.length > 0) {
    info.push(
      result.added.length === 0
        ? `git already uses b6p's token for ${list(result.alreadyConfigured)}; nothing changed.`
        : `Already set up: ${list(result.alreadyConfigured)}.`
    );
  }
  warn.push(...notSetUpLines(result));
  for (const kept of result.keptResets) {
    info.push(keptResetLine(kept));
  }
  info.push(...describeHeldBack(result.heldBack));
  const allSet = result.hosts.every((h) => h.configured);
  if (allSet && result.otherHelpers.length > 0) {
    info.push(
      `Your other credential helpers (${quoted(result.otherHelpers)}) are left as they are; for these hosts b6p's ` +
        "empty `helper =` comes first, so git does not ask them."
    );
  }
  if (result.hosts.some((h) => h.configured)) {
    info.push(
      "Plain git pull and git push now work in knowledge-base clones and script drafts. A git push to a draft " +
        "does not build or publish it; that still takes `b6p script push`."
    );
    info.push(`After a first script pull from another tenant, run \`${SETUP_GIT_COMMAND}\` again.`);
  }
  return { info, warn };
}

/**
 * A warning per host still not set up after a setup. A held-back row gets no "move your entries" advice (the way on is
 * `b6p auth setup-git`'s replace question), but the exposure stays said, since b6p's row may already be installed with
 * that helper added after it.
 * @param result What `core.gitCredential.setupGit` returned
 * @lastreviewed null
 */
function notSetUpLines(result: GitCredentialSetupResult): string[] {
  const heldHosts = new Set(result.heldBack.map((h) => h.host));
  const warn: string[] = [];
  for (const host of result.hosts) {
    if (!host.configured && !heldHosts.has(host.host)) {
      warn.push(notSetUpLine(host));
    } else if (!host.configured && host.alsoAsked.length > 0) {
      warn.push(
        `${host.host}: git also asks ${quoted(host.alsoAsked)}, which could see or keep the token wherever b6p answers.`
      );
    }
  }
  return warn;
}

/**
 * What `b6p auth login` and `b6p auth set` say after setting git up by themselves: one line naming the hosts, the
 * file and the way back; when hosts were written, which of the user's own helpers git no longer asks for them; any
 * reset b6p had to leave; the sites held back (another helper answers them; never replaced here) and how to replace
 * them with `b6p auth setup-git`; then a warning per host that is still not set up. Nothing when nothing was written
 * or held back.
 * @param result What `core.gitCredential.setupGit` returned
 * @param file The git config file written, or `null` when it is not known
 * @lastreviewed null
 */
export function describeAutoSetup(result: GitCredentialSetupResult, file: string | null): GitSetupLines {
  const info: string[] = [];
  if (result.added.length > 0) {
    info.push(
      `Set git to use this token for ${list(result.added)}${file === null ? "" : `, in ${file}`}. ` +
        `Undo it with \`${SETUP_GIT_COMMAND} --remove\`; skip it next time with ${SKIP_FLAG}.`
    );
    const cut = helpersCutFor(result);
    if (cut.length > 0 && result.otherHelpers.length > 0) {
      info.push(bypassedHelpersLine(result.otherHelpers, cut));
    }
  }
  for (const kept of result.keptResets) {
    info.push(keptResetLine(kept));
  }
  info.push(...describeHeldBack(result.heldBack), ...keptHelpersLines(result.heldBack));
  return { info, warn: notSetUpLines(result) };
}

/**
 * The hosts this setup wrote that git now asks b6p alone for: there the user's generic helpers are cut off. A host
 * written but still `configured: false` has a helper of the user's applying after b6p's, so it is not one of them
 * (its own warning says which).
 * @param result What `core.gitCredential.setupGit` returned
 * @lastreviewed null
 */
export function helpersCutFor(result: GitCredentialSetupResult): string[] {
  const added = new Set(result.added);
  return result.hosts.filter((h) => h.configured && added.has(h.host)).map((h) => h.host);
}

/**
 * The line that says which of the user's own credential helpers git no longer asks for b6p's hosts: setup writes an
 * empty `helper =` before b6p's own, which stops the generic ones for those hosts (Git Credential Manager is on by
 * default in Git for Windows).
 * @param helpers The generic helpers in the user's config, as core reports them (`otherHelpers`)
 * @param hosts The hosts they are no longer asked for ({@link helpersCutFor})
 * @lastreviewed null
 */
export function bypassedHelpersLine(helpers: readonly string[], hosts: readonly string[]): string {
  return (
    `For ${list(hosts)}, git no longer asks your other credential helpers (${quoted(helpers)}): b6p's empty ` +
    "`helper =` comes first. They still answer for every other host."
  );
}

/**
 * The warning when an automatic setup stopped partway: some hosts already carry b6p's entries.
 * @param hosts The hosts now set up that were not before
 * @param why Core's message for the error that stopped it
 * @lastreviewed null
 */
export function partialSetupLine(hosts: readonly string[], why: string): string {
  return (
    `git is only partly set up: b6p's entries were written for ${list(hosts)}, then setup stopped: ${why} ` +
    `Run \`${SETUP_GIT_COMMAND}\` to finish, or \`${SETUP_GIT_COMMAND} --remove\` to undo it.`
  );
}

/**
 * What `b6p auth setup-git --remove` says.
 * @lastreviewed null
 */
export function describeRemoval(result: GitCredentialRemoveResult): GitSetupLines {
  const info: string[] = [
    result.removed.length > 0
      ? `Removed b6p's git credential entries for ${list(result.removed)}.`
      : "b6p had no git credential entries to remove.",
  ];
  for (const kept of result.keptResets) {
    info.push(keptResetLine(kept));
  }
  return { info, warn: [] };
}

/**
 * The `git:` line of `b6p auth status`.
 * @param status What `core.gitCredential.setupStatus` returned, or the message of the error it threw
 * @lastreviewed null
 */
export function gitStatusLine(status: GitCredentialSetupStatus | { error: string }): string {
  if ("error" in status) {
    return `git: cannot check (${status.error})`;
  }
  if (status.hosts.length === 0) {
    return "git: no host for b6p to answer yet (the gateway URL is not https, and no script pull has been recorded).";
  }
  if (status.configured) {
    return `git: set up for ${list(status.hosts.map((h) => h.host))}.`;
  }
  const missing = status.hosts.filter((h) => !h.configured);
  const asked = [...new Set(missing.flatMap((h) => h.alsoAsked))];
  const also = asked.length > 0 ? ` (git also asks ${quoted(asked)})` : "";
  return `git: not set up for ${list(missing.map((h) => h.host))}${also}; run \`${SETUP_GIT_COMMAND}\`.`;
}

/**
 * The one-line hint after a pull, or `null` when git there already asks b6p alone (or the clone's
 * host is not one b6p answers for).
 * @param status What `core.gitCredential.cloneStatus` returned for the clone
 * @lastreviewed null
 */
export function cloneHint(status: GitCredentialHostStatus | null): string | null {
  if (status === null || status.configured) {
    return null;
  }
  return status.alsoAsked.length > 0
    ? `git here also asks ${quoted(status.alsoAsked)} for ${status.host}; run \`${SETUP_GIT_COMMAND}\` to see why.`
    : `To let plain git pull and git push here use your b6p token, run \`${SETUP_GIT_COMMAND}\`.`;
}

/**
 * The one-line hint after a script pull, read from the status where the workspace is, or `null`
 * when every host b6p answers for is set up. Core's script pull does not report the draft's
 * folder, so the hint covers every host rather than the one clone.
 * @lastreviewed null
 */
export function statusHint(status: GitCredentialSetupStatus): string | null {
  const missing = status.hosts.filter((h) => !h.configured);
  if (missing.length === 0) {
    return null;
  }
  return `To let plain git pull and git push use your b6p token for ${list(missing.map((h) => h.host))}, run \`${SETUP_GIT_COMMAND}\`.`;
}

/**
 * What to say for a `GitCredentialSetupError`: core's message, plus what to do when the fix is
 * clear from it.
 * @lastreviewed null
 */
export function describeGitSetupError(message: string): string {
  if (/ is older than /.test(message)) {
    return `${message} Update git, then run the command again.`;
  }
  if (/could not be run/.test(message)) {
    return `${message} Install git, then run the command again.`;
  }
  return message;
}

/**
 * What git asks for one held-back row now, in plain words. A helper is named as is; a conditional include's key
 * (`includeif.<condition>.path`) is named as the include whose file may add one.
 * @lastreviewed null
 */
function askedNow(held: GitCredentialHeldBack): string {
  const includes = held.helpers.filter((h) => /^includeif\./i.test(h));
  const helpers = held.helpers.filter((h) => !/^includeif\./i.test(h));
  const parts: string[] = [];
  if (helpers.length > 0) {
    parts.push(quoted(helpers));
  }
  if (includes.length > 0) {
    parts.push(
      `whatever the file named by ${quoted(includes)} adds where its condition holds (a conditional include in your git config)`
    );
  }
  return `git currently asks these for ${held.host}: ${parts.join(", and ")}.`;
}

/** The command that replaces those helpers, which is the same setup command answered yes. */
const REPLACE_HINT = `To replace them later, run \`${SETUP_GIT_COMMAND}\` and answer yes.`;

/**
 * The report of what setup held back: sites whose helper b6p would cut off by answering for them. Empty when nothing
 * was held back.
 * @lastreviewed null
 */
export function describeHeldBack(heldBack: readonly GitCredentialHeldBack[]): string[] {
  if (heldBack.length === 0) {
    return [];
  }
  return [
    "Left alone, because another git credential helper already answers for these BlueStep sites:",
    ...heldBack.map((h) => `  ${askedNow(h)}`),
  ];
}

/**
 * The question to ask before replacing the held-back helpers: what replacing does, then the question.
 * @lastreviewed null
 */
export const REPLACE_QUESTION =
  "Let b6p answer for these sites instead? Git then asks b6p, and not the helpers listed in your system and global " +
  "git config, for them; a BlueStep site b6p does not answer for (one the gateway does not vouch for) gets no " +
  "credential from those helpers any more. A helper set in a repository's own git config can still run there; " +
  "setup warns about those separately.";

/** What is said when the held-back helpers are kept, by choice or because nobody can be asked. */
export function keptHelpersLines(heldBack: readonly GitCredentialHeldBack[]): string[] {
  return heldBack.length === 0 ? [] : ["Those sites keep their helpers.", REPLACE_HINT];
}
