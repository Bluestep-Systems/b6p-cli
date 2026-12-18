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
import type { Block, BlockLine } from "./terminalStyle";

// Terminal wording for core's git credential helper (`core.gitCredential`). Everything here is a
// pure function of what core returned: core decides what is set up and why, this only says it, and
// adds the "how to go on" lines core leaves to its consumers.

/** The command that sets git up, as the user types it. */
export const SETUP_GIT_COMMAND = "b6p auth setup-git";

/** The flag that makes `b6p auth login` and `b6p auth set` leave git alone, even at a terminal. */
export const SKIP_FLAG = "--no-setup-git";

/** The flag that makes `b6p auth login` and `b6p auth set` set git up without a terminal (piped, `--yes`, `--json`). */
export const SETUP_FLAG = "--setup-git";

/** The heading of every block about git, so a report reads the same from each command. */
const HEADING = "Git setup";

/** What is said, and `--json`'s `hint`, when git was left alone. */
export const OFFER_HINT = `To let plain git pull and git push use this token, run \`${SETUP_GIT_COMMAND}\`.`;

const FINISH_OR_UNDO = `Run \`${SETUP_GIT_COMMAND}\` to finish, or \`${SETUP_GIT_COMMAND} --remove\` to undo it.`;

const NOT_ON_PATH = [
  "git was not set up to use this token: git runs `b6p` by name, and there is no `b6p` on your PATH",
  "(a downloaded binary, or one run through npx or node).",
  `Put b6p on your PATH, then run \`${SETUP_GIT_COMMAND}\`.`,
];

/**
 * Said instead of setting git up when no `b6p` is on the `PATH`: git runs the helper by name, and setup also stops
 * the helpers git asked before for those hosts, so a setup git cannot run would leave it with no credentials. One
 * line, for `--json`'s `hint`; {@link notOnPathBlock} is the terminal's.
 * @lastreviewed null
 */
export const B6P_NOT_ON_PATH = NOT_ON_PATH.join(" ");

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

function list(items: readonly string[]): string {
  return items.join(", ");
}

function quoted(items: readonly string[]): string {
  return items.map((i) => `\`${i}\``).join(", ");
}

function plain(text: string): BlockLine {
  return { tone: "plain", text };
}

function ok(text: string): BlockLine {
  return { tone: "ok", text };
}

/**
 * A warning that is said under `--json` too, there as one line: its text and details, unless `alert` words it apart.
 * @lastreviewed null
 */
function warning(text: string, details: string[], alert = [text, ...details].join(" ")): BlockLine {
  return { tone: "warn", text, details, alert };
}

function entryText(entry: GitCredentialConfigEntry): string {
  const where = entry.file === null ? "on the command line" : `in ${entry.file}`;
  return `\`${entry.key} = ${entry.value}\` ${where}`;
}

/**
 * Why one host is not set up after setup: the other helpers git asks and the entries responsible.
 * Setup never moves or removes the user's own entries, so this says what to change.
 * @lastreviewed null
 */
function notSetUpLine(host: GitCredentialHostStatus): BlockLine {
  const reason =
    host.alsoAsked.length > 0
      ? `git also asks ${quoted(host.alsoAsked)}, which could see or keep the token`
      : "a later entry stops git from asking b6p";
  const it = host.others.length === 1 ? "it" : "them";
  return warning(`${host.host} is not fully set up: ${reason}.`, [
    ...(host.others.length > 0 ? [`Because of ${host.others.map(entryText).join("; ")}.`] : []),
    `b6p never moves or removes your own entries: move ${it} before b6p's [credential "https://${host.host}"] section, or remove ${it}.`,
  ]);
}

/**
 * A reset b6p wrote that was left behind, and why, in plain words.
 * @lastreviewed null
 */
export function keptResetLine(kept: GitCredentialKeptReset): BlockLine {
  const why =
    kept.reason === "shared-key"
      ? "That key has other empty values too, and git config cannot remove only b6p's."
      : "An earlier setup or removal was interrupted, so b6p cannot tell which empty value is its own.";
  return {
    tone: "plain",
    text: `Left an empty \`helper =\` that b6p wrote for ${kept.url} in ${kept.file}.`,
    details: [
      why,
      "It only stops earlier helpers answering for that host; remove it by hand if you no longer want it.",
    ],
  };
}

/**
 * What `b6p auth setup-git` and `b6p auth status` say when there is no host to set up.
 * @lastreviewed null
 */
export function noHostsBlock(): Block {
  return {
    heading: HEADING,
    lines: [
      plain("There is no host for b6p to answer git for yet."),
      plain("The gateway URL is not https, and no script pull has been recorded."),
    ],
  };
}

/**
 * Whether git asks b6p alone for `name`, as setup left it.
 * @lastreviewed null
 */
function isSetUp(result: GitCredentialSetupResult, name: string): boolean {
  return !result.hosts.some((h) => h.host === name && !h.configured);
}

/**
 * A warning per host still not set up, held-back rows apart ({@link leftAloneBlock} says those).
 * @lastreviewed null
 */
function notSetUpLines(result: GitCredentialSetupResult): BlockLine[] {
  const held = new Set(result.heldBack.map((h) => h.host));
  return result.hosts.filter((h) => !h.configured && !held.has(h.host)).map(notSetUpLine);
}

/**
 * The hosts this setup wrote that another helper still answers too: named, so a write is never left unsaid. Why they
 * are not in full effect is in their own warnings.
 * @lastreviewed null
 */
function writtenOnlyLines(result: GitCredentialSetupResult): BlockLine[] {
  const blocked = result.added.filter((h) => !isSetUp(result, h));
  return blocked.length === 0
    ? []
    : [
        plain("b6p's entries were written, but are not in full effect yet, for:"),
        ...blocked.map((h) => plain(`- ${h}`)),
      ];
}

/**
 * The "Git setup" block of `b6p auth setup-git`: one line per host git asks b6p alone for, the hosts written but not in
 * full effect, the file written, then what is still in the way and any reset left behind. `null` when there is nothing to say.
 * @param result What `core.gitCredential.setupGit` returned
 * @param file The git config file written, or `null` when nothing was written
 * @lastreviewed null
 */
export function setupBlock(result: GitCredentialSetupResult, file: string | null): Block | null {
  const added = result.added.filter((h) => isSetUp(result, h));
  const already = result.alreadyConfigured.filter((h) => isSetUp(result, h));
  const changed = result.added.length > 0;
  const lines: BlockLine[] = [];
  if (added.length + already.length > 0) {
    lines.push(plain(changed ? "git now uses b6p's token for:" : "Nothing changed. git already uses b6p's token for:"));
  }
  lines.push(...added.map(ok), ...already.map((h) => ok(changed ? `${h} (already set up)` : h)));
  lines.push(...writtenOnlyLines(result));
  if (changed && file !== null) {
    lines.push(plain(`Written to ${file}`));
  }
  lines.push(...notSetUpLines(result), ...result.keptResets.map(keptResetLine));
  return lines.length === 0 ? null : { heading: HEADING, lines };
}

/**
 * What `b6p auth setup-git` says after replacing the held-back helpers: only what the second setup changed, since the
 * first one's report is still on screen. A site that was held back and is now answered through the `*.bluestep.net`
 * entry changed too, though nothing was written for it by name.
 * @param again The second setup's result
 * @param first The first setup's, already reported
 * @param file The git config file written, or `null` when nothing was written; said only when the first report did not
 * @lastreviewed null
 */
export function replacedBlock(
  again: GitCredentialSetupResult,
  first: GitCredentialSetupResult,
  file: string | null
): Block {
  const said = new Set(
    [...notSetUpLines(first), ...first.keptResets.map(keptResetLine)].map((line) => JSON.stringify(line))
  );
  const wasHeld = new Set(first.heldBack.map((h) => h.host));
  const released = again.alreadyConfigured.filter((h) => wasHeld.has(h) && isSetUp(again, h));
  const changed = { ...again, added: [...again.added, ...released], alreadyConfigured: [] };
  const lines = (setupBlock(changed, first.added.length === 0 ? file : null)?.lines ?? []).filter(
    (line) => !said.has(JSON.stringify(line))
  );
  return { heading: HEADING, lines: lines.length > 0 ? lines : [plain("Nothing more had to be written.")] };
}

/**
 * The explanations `b6p auth setup-git` ends with, once, whatever was asked in between. `null` when git asks b6p
 * alone for no host.
 * @param result The setup that stands
 * @param replaced Whether it replaced the held-back helpers
 * @lastreviewed null
 */
export function setupNote(result: GitCredentialSetupResult, replaced: boolean): Block | null {
  if (!result.hosts.some((h) => h.configured)) {
    return null;
  }
  const lines = [
    plain("Plain git pull and git push now work in knowledge-base clones and script drafts."),
    plain("A git push to a draft does not build or publish it; that still takes `b6p script push`."),
    plain(`After a first script pull from another tenant, run \`${SETUP_GIT_COMMAND}\` again.`),
  ];
  if (result.otherHelpers.length > 0 && result.hosts.every((h) => h.configured)) {
    lines.push(
      plain(
        `Your other helpers (${quoted(result.otherHelpers)}) are left as they are; git does not ask them for these hosts.`
      )
    );
  }
  if (replaced) {
    lines.push(plain("A helper set in a repository's own git config can still run there; setup warns about those."));
  }
  return { heading: "Note", lines };
}

/**
 * What `b6p auth login` and `b6p auth set` say after setting git up by themselves: the hosts, the file, which of the
 * user's own helpers git no longer asks for them, and the way back; a warning per host that is still not set up; any
 * reset b6p had to leave; then the sites held back (another helper answers them; never replaced here) and how to
 * replace them with `b6p auth setup-git`. Nothing when nothing was written or held back.
 * @param result What `core.gitCredential.setupGit` returned
 * @param file The git config file written, or `null` when it is not known
 * @lastreviewed null
 */
export function autoSetupBlocks(result: GitCredentialSetupResult, file: string | null): Block[] {
  const lines: BlockLine[] = [];
  const cut = helpersCutFor(result);
  if (cut.length > 0) {
    lines.push(plain("git now uses this token for:"), ...cut.map(ok));
  }
  lines.push(...writtenOnlyLines(result));
  if (result.added.length > 0 && file !== null) {
    lines.push(plain(`Written to ${file}`));
  }
  if (cut.length > 0 && result.otherHelpers.length > 0) {
    lines.push(
      plain(`git no longer asks your other helpers (${quoted(result.otherHelpers)}) for these hosts.`),
      plain("They still answer for every other host.")
    );
  }
  if (result.added.length > 0) {
    lines.push(
      plain(`To undo it, run \`${SETUP_GIT_COMMAND} --remove\`.`),
      plain(`To skip it next time, pass ${SKIP_FLAG}.`)
    );
  }
  lines.push(...notSetUpLines(result), ...result.keptResets.map(keptResetLine));
  const held = leftAloneBlock(result, true);
  return [...(lines.length > 0 ? [{ heading: HEADING, lines }] : []), ...(held === null ? [] : [held])];
}

/**
 * The hosts this setup wrote that git now asks b6p alone for: there the user's generic helpers are cut off, by the
 * empty `helper =` setup writes before b6p's own (Git Credential Manager is on by default in Git for Windows). A host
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
 * One line, for `--json`'s `hint`, when an automatic setup stopped partway: some hosts already carry b6p's entries.
 * @param hosts The hosts now set up that were not before
 * @param why Core's message for the error that stopped it
 * @lastreviewed null
 */
export function partialSetupLine(hosts: readonly string[], why: string): string {
  return (
    `git is only partly set up: b6p's entries were written for ${list(hosts)}, then setup stopped: ${why} ` +
    FINISH_OR_UNDO
  );
}

/**
 * {@link partialSetupLine} for a terminal, one host per line.
 * @lastreviewed null
 */
export function partialSetupBlock(hosts: readonly string[], why: string): Block {
  const details = ["b6p's entries were written for:", ...hosts.map((h) => `  ${h}`), FINISH_OR_UNDO];
  return {
    heading: HEADING,
    lines: [warning(`git is only partly set up. Setup stopped: ${why}`, details, partialSetupLine(hosts, why))],
  };
}

/**
 * One line, for `--json`'s `hint`, when setup failed and git could not be read again, so nobody knows how much was
 * written.
 * @lastreviewed null
 */
export function partialUnknownLine(why: string): string {
  return `${partialUnknown(why)} ${FINISH_OR_UNDO}`;
}

/**
 * {@link partialUnknownLine} for a terminal.
 * @lastreviewed null
 */
export function partialUnknownBlock(why: string): Block {
  return { heading: HEADING, lines: [warning(partialUnknown(why), [FINISH_OR_UNDO])] };
}

function partialUnknown(why: string): string {
  return `git may be partly set up: setup stopped (${why}) and git could not be read again.`;
}

/**
 * The block when an automatic setup failed with nothing written: why, then how to set git up.
 * @lastreviewed null
 */
export function setupFailedBlock(why: string): Block {
  return {
    heading: HEADING,
    lines: [warning(`git was not set up to use this token: ${why}`, []), plain(OFFER_HINT)],
  };
}

/**
 * The block when git was left alone (no terminal, or `--no-setup-git`).
 * @lastreviewed null
 */
export function offerBlock(): Block {
  return { heading: HEADING, lines: [plain(OFFER_HINT)] };
}

/**
 * {@link B6P_NOT_ON_PATH} for a terminal.
 * @lastreviewed null
 */
export function notOnPathBlock(): Block {
  return { heading: HEADING, lines: [warning(NOT_ON_PATH[0], NOT_ON_PATH.slice(1))] };
}

/**
 * What `b6p auth setup-git --remove` says.
 * @lastreviewed null
 */
export function removalBlock(result: GitCredentialRemoveResult): Block {
  return {
    heading: HEADING,
    lines: [
      ...(result.removed.length > 0
        ? [plain("Removed b6p's git credential entries for:"), ...result.removed.map(ok)]
        : [plain("b6p had no git credential entries to remove.")]),
      ...result.keptResets.map(keptResetLine),
    ],
  };
}

/**
 * The git block of `b6p auth status`: one line per host.
 * @param status What `core.gitCredential.setupStatus` returned, or the message of the error it threw
 * @lastreviewed null
 */
export function gitStatusBlock(status: GitCredentialSetupStatus | { error: string }): Block {
  if ("error" in status) {
    return { heading: HEADING, lines: [{ tone: "warn", text: `Cannot check git: ${status.error}` }] };
  }
  if (status.hosts.length === 0) {
    return noHostsBlock();
  }
  const lines = status.hosts.map((h): BlockLine => {
    if (h.configured) {
      return ok(h.host);
    }
    const also = h.alsoAsked.length > 0 ? ` (git also asks ${quoted(h.alsoAsked)})` : "";
    return { tone: "warn", text: `${h.host}: not set up${also}` };
  });
  return {
    heading: HEADING,
    lines: status.configured ? lines : [...lines, plain(`To set it up, run \`${SETUP_GIT_COMMAND}\`.`)],
  };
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
 * What is said when the held-back helpers are kept, by choice or because nobody can be asked.
 * @lastreviewed null
 */
const KEPT_HELPERS = [
  "Those sites keep their helpers.",
  `To replace them later, run \`${SETUP_GIT_COMMAND}\` and answer yes.`,
];

/**
 * One held-back row: the helpers git asks for it now. A helper is named as is; a conditional include's key
 * (`includeif.<condition>.path`) is named as the include whose file may add one. Core names neither for a site that
 * only follows the `*.bluestep.net` decision, so that is the reason given. When git asks another helper as well
 * as b6p there, that it could see the token is said too, as a warning in every mode.
 * @lastreviewed null
 */
function heldBackLine(held: GitCredentialHeldBack, status: GitCredentialHostStatus | undefined): BlockLine {
  const includes = held.helpers.filter((h) => /^includeif\./i.test(h));
  const helpers = held.helpers.filter((h) => !/^includeif\./i.test(h));
  const details: string[] = [];
  if (includes.length > 0) {
    details.push(
      `${helpers.length > 0 ? "and" : "git asks"} whatever the file named by ${quoted(includes)} adds where its condition holds`,
      "(a conditional include in your git config)"
    );
  }
  if (held.helpers.length === 0) {
    details.push("Not changed: b6p replaces the helpers of all BlueStep sites together or not at all.");
  }
  const exposed = status !== undefined && !status.configured ? status.alsoAsked : [];
  if (exposed.length > 0) {
    details.push(`${quoted(exposed)} could see or keep the token wherever b6p answers.`);
  }
  return {
    tone: "warn",
    text: helpers.length > 0 ? `${held.host}: git asks ${quoted(helpers)}` : held.host,
    details,
    ...(exposed.length > 0
      ? {
          alert: `${held.host}: git also asks ${quoted(exposed)}, which could see or keep the token wherever b6p answers.`,
        }
      : {}),
  };
}

/**
 * The report of what setup held back: sites whose helper b6p would cut off by answering for them. `null` when nothing
 * was held back.
 * @param kept Whether to say how to replace them later: nobody is asked now
 * @lastreviewed null
 */
export function leftAloneBlock(result: GitCredentialSetupResult, kept: boolean): Block | null {
  if (result.heldBack.length === 0) {
    return null;
  }
  const statusOf = (name: string) => result.hosts.find((h) => h.host === name);
  return {
    heading: "Left alone",
    lines: [
      plain("Another git credential helper already answers for these BlueStep sites:"),
      ...result.heldBack.map((h) => heldBackLine(h, statusOf(h.host))),
      ...(kept ? KEPT_HELPERS.map(plain) : []),
    ],
  };
}

/**
 * The block before the question whether to replace the held-back helpers: what each answer does.
 * @lastreviewed null
 */
export const REPLACE_TURN: Block = {
  heading: "Let b6p answer for these sites instead?",
  turn: true,
  lines: [
    plain("Yes: git asks b6p for them, and no longer the helpers in your system and global git config."),
    plain("     A BlueStep site the gateway does not vouch for then gets no credential from them."),
    plain("No:  nothing changes."),
  ],
};

/**
 * The question after {@link REPLACE_TURN}.
 * @lastreviewed null
 */
export const REPLACE_QUESTION = "Replace them?";

/**
 * Its answers as shown: whole words, since those are what every b6p question takes (`y` is not an answer).
 * @lastreviewed null
 */
export const REPLACE_CHOICES = "[yes/No]";

/**
 * What is said after "no" to the replace question.
 * @lastreviewed null
 */
export function keptHelpersBlock(): Block {
  return { heading: null, lines: KEPT_HELPERS.map(plain) };
}
