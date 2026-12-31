import * as fs from "node:fs";
import * as path from "node:path";
import type { Command } from "commander";
import {
  ComponentService,
  Err,
  type ComponentBuildStatus,
  type ComponentCatalogFields,
  type ComponentCreateOptions,
  type ComponentRecord,
} from "@bluestep-systems/b6p-core";
import type { GlobalOpts } from "../context";
import { withCoreRenewing } from "../gatewayRun";
import { detectShellDialect, shellQuote, type ShellDialect } from "../pushOutcome";

/**
 * Find the component's git repo URL when the command gave none: walk up from
 * `cwd` to the nearest git repo and read `origin`'s URL from its config.
 *
 * Deliberately a file read, not a `git` spawn: the CLI must work with or
 * without git on PATH, and the one value needed is a single config line. It
 * reads the clone the platform handed out, not everything git would: only the
 * repo's own config file and only `origin`'s `url`. `insteadOf` rewrites,
 * `include` files, `config.worktree`, `GIT_DIR` and `GIT_WORK_TREE` are not
 * applied; a clone that needs one of them passes the URL instead.
 *
 * The nearest repo answers, even with no origin: walking past it would hand
 * back an ENCLOSING repo's origin, which is a different project. A repo is a
 * folder holding `.git` (a folder, or the file a worktree or submodule leaves),
 * or a folder that is itself a git directory (a bare repo, or inside `.git`).
 * @param cwd The directory to walk up from
 * @param stopAt The walk does not go above this directory (for tests)
 * @returns The origin URL, or null when no repo or no origin is found
 * @lastreviewed null
 */
export function originUrlFromClone(cwd: string, stopAt?: string): string | null {
  const ceiling = stopAt === undefined ? undefined : path.resolve(stopAt);
  for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, ".git"))) {
      const text = readCloneConfig(dir);
      return text === null ? null : parseOriginUrl(text);
    }
    if (isGitDir(dir)) {
      const text = readText(path.join(dir, "config"));
      return text === null ? null : parseOriginUrl(text);
    }
    if (dir === ceiling || path.dirname(dir) === dir) {
      return null;
    }
  }
}

/**
 * Whether `dir` is itself a git directory: a bare repo, or the `.git` folder of a clone.
 * @param dir An absolute folder
 * @lastreviewed null
 */
function isGitDir(dir: string): boolean {
  return (
    fs.existsSync(path.join(dir, "HEAD")) &&
    fs.existsSync(path.join(dir, "config")) &&
    fs.existsSync(path.join(dir, "objects"))
  );
}

/**
 * A file's text, or null when it cannot be read.
 * @param file An absolute path
 * @lastreviewed null
 */
function readText(file: string): string | null {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

/**
 * The git config text of the repo rooted at `dir`, or null. `.git` is a
 * directory in a primary clone, but a FILE (`gitdir: <path>`) in a linked
 * worktree or a submodule; a worktree's config then lives in the shared
 * directory its `commondir` file names.
 * @param dir The folder that holds `.git`
 * @returns The config text, or null when none can be read
 * @lastreviewed null
 */
function readCloneConfig(dir: string): string | null {
  const dotGit = path.join(dir, ".git");
  const direct = readText(path.join(dotGit, "config"));
  if (direct !== null) {
    return direct;
  }
  // Not a directory with a config; try the pointer-file form.
  const pointer = readText(dotGit);
  if (pointer === null) {
    return null;
  }
  const match = /^gitdir:\s*(.+?)\s*$/m.exec(pointer);
  if (!match) {
    return null;
  }
  const gitDir = path.resolve(dir, match[1]);
  const common = readText(path.join(gitDir, "commondir"));
  if (common !== null) {
    const shared = readText(path.join(path.resolve(gitDir, common.trim()), "config"));
    if (shared !== null) {
      return shared;
    }
  }
  // No commondir: a submodule's gitdir holds the config itself.
  return readText(path.join(gitDir, "config"));
}

/**
 * The header of the origin remote's section at the start of a config line: `[remote "origin"]` (the section name in
 * any case, as git reads it; the remote's name exactly) or the old dotted `[remote.origin]` (any case).
 * @lastreviewed null
 */
const ORIGIN_SECTION =
  /^\[\s*(?:[Rr][Ee][Mm][Oo][Tt][Ee]\s+"origin"|[Rr][Ee][Mm][Oo][Tt][Ee]\.[Oo][Rr][Ii][Gg][Ii][Nn])\s*\]/;

/**
 * The value of a git-config `key = value` right-hand side, read the way git does: a `#` or `;` outside quotes starts
 * a comment, quotes are dropped, `\"` and `\\` inside quotes are unescaped, and trailing blanks outside quotes go.
 * @param raw The text after the `=`
 * @lastreviewed null
 */
function configValue(raw: string): string {
  let out = "";
  let inQuotes = false;
  let keep = 0;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === "\\" && i + 1 < raw.length) {
      out += raw[++i];
      keep = out.length;
    } else if (ch === '"') {
      inQuotes = !inQuotes;
      keep = out.length;
    } else if (!inQuotes && (ch === "#" || ch === ";")) {
      break;
    } else {
      out += ch;
      if (inQuotes || !/\s/.test(ch)) {
        keep = out.length;
      }
    }
  }
  return out.slice(0, keep).trimStart();
}

/**
 * The `url` of the origin remote in git-config text, or null. A small walk, not git's whole reader: section headers
 * switch the state (a comment or a key may follow one on the same line), and the first `url =` inside the origin
 * section answers.
 * @param configText The text of a git config file
 * @lastreviewed null
 */
export function parseOriginUrl(configText: string): string | null {
  let inOrigin = false;
  for (const raw of configText.split("\n")) {
    let line = raw.trim();
    if (line.startsWith("[")) {
      inOrigin = ORIGIN_SECTION.test(line);
      const close = line.indexOf("]");
      line = close === -1 ? "" : line.slice(close + 1).trim();
      if (line === "") {
        continue;
      }
    }
    if (inOrigin) {
      const match = /^url\s*=(.*)$/i.exec(line);
      if (match) {
        const value = configValue(match[1]);
        return value === "" ? null : value;
      }
    }
  }
  return null;
}

/**
 * The URL with any user name and password removed. A clone's `origin` often carries a token
 * (`https://user:token@host/…`); core signs in with the stored token, so the URL's own are never needed, and
 * dropping them here keeps them out of every message and printed command. A value that is not a URL is returned as
 * it is.
 * @param url A repo URL as typed or as read from a clone
 * @lastreviewed null
 */
export function withoutCredentials(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return url;
  }
  if (parsed.username === "" && parsed.password === "") {
    return url;
  }
  parsed.username = "";
  parsed.password = "";
  return parsed.toString();
}

/**
 * The component a command acts on, and where its URL came from.
 * @lastreviewed null
 */
export interface RepoTarget {
  /** The repo URL, with no user name or password @lastreviewed null */
  url: string;
  /** True when the URL was read from the clone's `origin`, not typed @lastreviewed null */
  fromClone: boolean;
}

/**
 * Resolve the repo a component command acts on: the positional argument when
 * given, else the clone's `origin`. Credentials in either are dropped.
 * @param given The positional argument, if any
 * @param cwd The directory to look for a clone from
 * @param stopAt The walk does not go above this directory (for tests)
 * @throws Error naming both ways to supply it when neither is available
 * @lastreviewed null
 */
export function resolveRepoUrl(given: string | undefined, cwd: string = process.cwd(), stopAt?: string): RepoTarget {
  if (given) {
    return { url: withoutCredentials(given), fromClone: false };
  }
  const origin = originUrlFromClone(cwd, stopAt);
  if (origin) {
    return { url: withoutCredentials(origin), fromClone: true };
  }
  throw new Error(
    "No component repo URL. Run this inside a clone of the component's repo, or pass the URL: " +
      "b6p component <verb> https://<host>/git/component/<name>.git"
  );
}

/**
 * The tenant origin a `--host` value or a repo URL names: `https://<host>[:port]`, nothing else. Credentials, path,
 * query and fragment are dropped; only `https` is accepted.
 * @param value An origin or a URL
 * @returns The origin, or null when the value is not an https URL
 * @lastreviewed null
 */
export function originOf(value: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(value.trim());
  } catch {
    return null;
  }
  return parsed.protocol === "https:" && parsed.hostname !== "" ? parsed.origin : null;
}

/**
 * The origin a `--host` value names.
 * @param host The value as typed
 * @throws Error when it is empty or not an https address
 * @lastreviewed null
 */
export function hostOrigin(host: string): string {
  const origin = originOf(host);
  if (origin === null) {
    throw new Error("--host must be the organization's https address, for example --host https://<host>");
  }
  return origin;
}

/**
 * The organization whose catalog `list` reads: `--host` when given, else the host of the clone's `origin`. Only a
 * component repo URL names one: any other origin (a GitHub clone, say) would be sent the stored token.
 * @param host The `--host` value, if any
 * @param cwd The directory to look for a clone from
 * @param stopAt The walk does not go above this directory (for tests)
 * @throws Error naming both ways to supply it when neither is available
 * @lastreviewed null
 */
export function resolveCatalogOrigin(host: string | undefined, cwd: string = process.cwd(), stopAt?: string): string {
  if (host !== undefined) {
    return hostOrigin(host);
  }
  const clone = originUrlFromClone(cwd, stopAt);
  if (clone !== null) {
    try {
      return ComponentService.parseRepoUrl(clone).origin;
    } catch (e) {
      if (!(e instanceof Err.ComponentUrlError)) {
        throw e;
      }
    }
  }
  throw new Error(
    "No organization to ask. Pass --host https://<host>, or run this inside a clone of a component's repo."
  );
}

/**
 * A `b6p component` command to print, quoted for the user's shell. The URL is left out when it came from the clone:
 * the same command run in the same folder finds it again.
 * @param verb `build`, `status` or `publish`
 * @param target The repo the command acts on
 * @param extra More arguments, each quoted
 * @param dialect The shell the command is printed for
 * @lastreviewed null
 */
export function componentCommand(
  verb: "build" | "status" | "publish",
  target: RepoTarget,
  extra: readonly string[],
  dialect: ShellDialect
): string {
  const args = [...(target.fromClone ? [] : [target.url]), ...extra];
  return ["b6p", "component", verb, ...args.map((a) => shellQuote(a, dialect))].join(" ");
}

/**
 * Text from the platform made safe to print: control characters other than newline and tab are dropped, so a
 * builder's output cannot move the cursor or recolour the terminal.
 * @param text A diagnostic message or a builder log
 * @lastreviewed null
 */
export function printable(text: string): string {
  return text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");
}

/**
 * The lines that describe one build for a human: the state line, each diagnostic with its source
 * position, the builder log when the platform kept one, and the artifact URL once servable.
 * @param status The build as the platform reports it
 * @lastreviewed null
 */
export function buildReportLines(status: ComponentBuildStatus): { info: string[]; notices: string[] } {
  const sha = typeof status.sha === "string" ? status.sha.slice(0, 12) : "unknown";
  const info = [`Build ${status.buildId} (${status.ref}@${sha}): ${status.state}`];
  const notices: string[] = [];
  for (const d of status.diagnostics ?? []) {
    const where = d.file
      ? ` ${d.file}${d.line !== null ? `:${d.line}${d.column !== null ? `:${d.column}` : ""}` : ""}`
      : "";
    notices.push(printable(`  [${d.severity}]${where} ${d.message}`));
  }
  if (status.log) {
    notices.push(printable(`Builder log:\n${status.log}`));
  }
  if (status.entryUrl) {
    info.push(`Artifact: ${status.entryUrl}`);
  }
  return { info, notices };
}

/**
 * What a component action needs from the session to talk back: a subset of `CliContext`, so the actions can be
 * tested without a terminal.
 * @lastreviewed null
 */
export interface ComponentIo {
  /** Write the `--json` body (a no-op in human mode) @lastreviewed null */
  emitJson(payload: unknown): void;
  /** Report a failure: prints it and makes the command exit non-zero @lastreviewed null */
  fail(message: string): void;
  /** A result line @lastreviewed null */
  info(message: string): void;
  /** A line that is shown under `--json` too (stderr) @lastreviewed null */
  notice(message: string): void;
}

/**
 * The three operations of core's `ComponentService` the actions call.
 * @lastreviewed null
 */
export type ComponentOps = Pick<ComponentService, "build" | "status" | "publish">;

/**
 * Print one build's state: the lines for a human first, then the raw {@link ComponentBuildStatus} under `--json`,
 * so a status the lines cannot be built from never leaves a success body behind a crash.
 * @returns How many diagnostic and log lines were printed
 * @lastreviewed null
 */
function reportBuild(io: ComponentIo, status: ComponentBuildStatus): number {
  const lines = buildReportLines(status);
  io.emitJson(status);
  io.info(lines.info[0]);
  for (const notice of lines.notices) {
    io.notice(notice);
  }
  for (const line of lines.info.slice(1)) {
    io.info(line);
  }
  return lines.notices.length;
}

/**
 * Report a URL core refused. When the URL came from the clone's `origin` the user never typed it, so say where it
 * came from and how to name the component instead.
 * @returns True when the error was a URL refusal and has been reported
 * @lastreviewed null
 */
function reportUrlRefusal(io: ComponentIo, e: unknown, verb: string, target: RepoTarget): boolean {
  if (!(e instanceof Err.ComponentUrlError)) {
    return false;
  }
  io.fail(e.message);
  if (target.fromClone) {
    io.notice(
      "That URL is this clone's origin, so this folder is not a clone of a component's repo. " +
        `Pass the component's URL: b6p component ${verb} https://<host>/git/component/<name>.git`
    );
  }
  return true;
}

/**
 * `b6p component build`: queue a build, wait unless told not to, print what the platform reports. A `FAILED` build
 * and a wait that ran out are failures; a queued build with `--no-wait` is a success.
 * @lastreviewed null
 */
export async function runBuild(
  ops: ComponentOps,
  io: ComponentIo,
  target: RepoTarget,
  opts: { ref?: string; wait: boolean },
  dialect: ShellDialect = detectShellDialect()
): Promise<void> {
  let status: ComponentBuildStatus;
  try {
    status = await ops.build({ repoUrl: target.url, ref: opts.ref, wait: opts.wait });
  } catch (e) {
    if (reportUrlRefusal(io, e, "build", target)) {
      return;
    }
    if (e instanceof Err.ComponentBuildTimeoutError) {
      io.fail(e.message);
      io.notice(`To read its state later: ${componentCommand("status", target, ["--sha", e.sha], dialect)}`);
      return;
    }
    throw e;
  }
  const printed = reportBuild(io, status);
  if (status.state === "FAILED") {
    io.fail(printed > 0 ? "The build failed. The lines above are the builder's own." : "The build failed.");
  } else if (status.state !== "SUCCEEDED") {
    io.notice(`To read its state: ${componentCommand("status", target, ["--sha", status.sha], dialect)}`);
  }
}

/**
 * `b6p component status`: print the newest build, or the newest build of one commit. "Never built" is an answer,
 * not a failure, and so is a `FAILED` build: the command read the state.
 * @lastreviewed null
 */
export async function runStatus(
  ops: ComponentOps,
  io: ComponentIo,
  target: RepoTarget,
  opts: { sha?: string }
): Promise<void> {
  let status: ComponentBuildStatus | null;
  try {
    status = await ops.status({ repoUrl: target.url, sha: opts.sha });
  } catch (e) {
    if (reportUrlRefusal(io, e, "status", target)) {
      return;
    }
    throw e;
  }
  if (status === null) {
    io.emitJson(null);
    io.info(opts.sha ? `No build of ${opts.sha}.` : "Never built.");
    return;
  }
  reportBuild(io, status);
}

/**
 * What to say after a publish that did not come back as published. Core gives the platform's reason; how to go on
 * is the CLI's, and it depends on what is known:
 *
 * - the platform refused for lack of permission: nothing was published, and building will not help;
 * - the platform refused for another reason: nothing was published; the usual reason is the build, so the build
 *   command is offered for that case;
 * - the answer was not the platform's (a malformed body, an HTTP failure): it is not known whether the draft was
 *   published, so the command that reads the state is offered.
 * @param e The error the publish threw
 * @param target The repo the publish was asked for
 * @param dialect The shell the command is printed for
 * @lastreviewed null
 */
export function publishFailureHint(
  e: Err.ComponentOperationError | Err.ComponentHttpError,
  target: RepoTarget,
  dialect: ShellDialect
): string {
  if (!(e instanceof Err.ComponentOperationError) || !e.fromPlatform) {
    return (
      "The platform's answer could not be read, so it is not known whether the draft was published. " +
      `To check: ${componentCommand("status", target, [], dialect)}`
    );
  }
  if (e.codes.includes("FORBIDDEN")) {
    return "Nothing was published. Publishing needs edit permission on the component.";
  }
  return (
    "Nothing was published. If the refusal is about the build: a publish needs a finished (SUCCEEDED) build of " +
    `the draft's current commit and never builds one. To build it: ${componentCommand("build", target, [], dialect)}`
  );
}

/**
 * `b6p component publish`: publish the current draft and print the published build. A refusal, and an answer that
 * could not be read, are failures, each followed by {@link publishFailureHint}.
 * @lastreviewed null
 */
export async function runPublish(
  ops: ComponentOps,
  io: ComponentIo,
  target: RepoTarget,
  dialect: ShellDialect = detectShellDialect()
): Promise<void> {
  let status: ComponentBuildStatus;
  try {
    status = await ops.publish({ repoUrl: target.url });
  } catch (e) {
    if (reportUrlRefusal(io, e, "publish", target)) {
      return;
    }
    if (e instanceof Err.ComponentOperationError || e instanceof Err.ComponentHttpError) {
      // The reason first (the platform's own words when it refused), then how to go on.
      io.fail(e.message);
      io.notice(publishFailureHint(e, target, dialect));
      return;
    }
    throw e;
  }
  reportBuild(io, status);
  io.info("Published.");
}

/**
 * The catalog operations of core's `ComponentService` the actions call.
 * @lastreviewed null
 */
export type ComponentCatalogOps = Pick<ComponentService, "create" | "list" | "update">;

/**
 * The command that looks a component up in its organization's catalog, to print after a write whose outcome is not
 * known, or a taken name.
 * @param name The repo name
 * @param origin The organization's origin
 * @param dialect The shell the command is printed for
 * @lastreviewed null
 */
export function lookupCommand(name: string, origin: string, dialect: ShellDialect): string {
  return ["b6p", "component", "list", name, "--host", origin].map((a) => shellQuote(a, dialect)).join(" ");
}

/**
 * The lines that describe one catalog row for a human: names and id, then the repo URL and the summary.
 * @lastreviewed null
 */
export function recordLines(record: ComponentRecord): string[] {
  const name = record.displayName ?? record.repoName ?? "(no name)";
  const lines = [`${name} (${record.id})`, `  Repo: ${record.repoUrl ?? "none yet"}`];
  if (record.summary) {
    lines.push(`  ${record.summary}`);
  }
  return lines.map(printable);
}

/**
 * The catalog texts a command was given, refused when one is blank: the platform would store an empty text, and the
 * catalog and the Build assistant would have nothing to show for it.
 * @param fields The values of the options; one that was not passed is undefined
 * @throws Error naming the option
 * @lastreviewed null
 */
export function requireTexts(fields: Partial<ComponentCatalogFields>): void {
  const given: Array<[string, string | undefined]> = [
    ["--display-name", fields.displayName],
    ["--summary", fields.summary],
    ["--description", fields.description],
    ...(fields.useCases ?? []).map((u): [string, string] => ["--use-case", u]),
  ];
  for (const [option, value] of given) {
    if (value !== undefined && value.trim() === "") {
      throw new Error(`${option} is empty.`);
    }
  }
}

/**
 * Report a create or an update that did not come back with the row, when the reason is one core words: an unknown
 * outcome (never said to be a refusal), or a refusal, which wrote nothing.
 * @param done What the platform did not do, e.g. `created`
 * @param permission What `FORBIDDEN` means for this write
 * @returns True when the error has been reported
 * @lastreviewed null
 */
function reportWriteFailure(
  io: ComponentIo,
  e: unknown,
  done: "created" | "changed",
  permission: string,
  lookup: string
): boolean {
  if (e instanceof Err.ComponentOutcomeUnknownError) {
    io.fail(printable(e.message));
    io.notice(`It was sent once and is not sent again. Before you repeat it, look the component up: ${lookup}`);
    return true;
  }
  if (e instanceof Err.ComponentNameTakenError) {
    io.fail(printable(e.message));
    io.notice(`Nothing was created. To look for the component that has it: ${lookup}`);
    return true;
  }
  if (e instanceof Err.ComponentOperationError && e.nothingWritten) {
    io.fail(printable(e.message));
    io.notice(`Nothing was ${done}.${e.codes.includes("FORBIDDEN") ? ` ${permission}` : ""}`);
    return true;
  }
  return false;
}

/**
 * `b6p component create`: create a component with its repo and print its id and repo URL. A taken name fails and no
 * other is tried; an answer that does not tell fails with the command that looks the component up.
 * @lastreviewed null
 */
export async function runCreate(
  ops: ComponentCatalogOps,
  io: ComponentIo,
  opts: ComponentCreateOptions,
  dialect: ShellDialect = detectShellDialect()
): Promise<void> {
  let record: ComponentRecord;
  try {
    record = await ops.create(opts);
  } catch (e) {
    const lookup = lookupCommand(opts.repoName, opts.origin, dialect);
    if (
      reportWriteFailure(io, e, "created", "Creating a component takes an administrator of the organization.", lookup)
    ) {
      return;
    }
    throw e;
  }
  io.emitJson(record);
  io.info(printable(`Created ${record.displayName ?? opts.displayName} (${record.id})`));
  if (record.repoUrl === null) {
    io.fail("The component was created, but the platform gave no repo URL for it.");
    return;
  }
  io.info(printable(`Repo: ${record.repoUrl}`));
}

/**
 * `b6p component list`: print the organization's components, or those a name matches. No match is an answer, not a
 * failure.
 * @lastreviewed null
 */
export async function runList(
  ops: ComponentCatalogOps,
  io: ComponentIo,
  opts: { origin: string; name?: string }
): Promise<void> {
  const records = await ops.list(opts);
  io.emitJson(records);
  if (records.length === 0) {
    io.info(
      opts.name === undefined
        ? `No components at ${opts.origin}.`
        : `No component matches "${opts.name}" at ${opts.origin}.`
    );
    return;
  }
  for (const record of records) {
    for (const line of recordLines(record)) {
      io.info(line);
    }
  }
}

/**
 * `b6p component update`: change the catalog fields that were given and print the row as the platform now has it.
 * @lastreviewed null
 */
export async function runUpdate(
  ops: ComponentCatalogOps,
  io: ComponentIo,
  target: RepoTarget,
  fields: Partial<ComponentCatalogFields>,
  dialect: ShellDialect = detectShellDialect()
): Promise<void> {
  let record: ComponentRecord;
  try {
    record = await ops.update({ repoUrl: target.url, ...fields });
  } catch (e) {
    if (reportUrlRefusal(io, e, "update", target)) {
      return;
    }
    const { origin, repoName } = ComponentService.parseRepoUrl(target.url);
    const lookup = lookupCommand(repoName, origin, dialect);
    if (reportWriteFailure(io, e, "changed", "Changing it needs edit permission on the component.", lookup)) {
      return;
    }
    throw e;
  }
  io.emitJson(record);
  io.info(printable(`Updated ${record.displayName ?? record.repoName ?? "the component"} (${record.id})`));
}

/** Gather a repeated option's values. @lastreviewed null */
function collect(value: string, previous: string[] | undefined): string[] {
  return [...(previous ?? []), value];
}

/**
 * Mount custom-component operations at `b6p component <verb>`: `create` makes a
 * component with its repo, in the organization `--host` names (always typed: a
 * create must not guess where); `list` reads the organization's catalog;
 * `update` changes the catalog fields a publish does not copy; `build` submits
 * a build of a ref (platform default: the `draft` working branch) and waits for
 * a terminal state unless `--no-wait`; `status` reports the newest build (of an
 * exact `--sha` when given); `publish` publishes the current draft, which the
 * platform accepts only with a SUCCEEDED build of exactly that commit.
 *
 * Every verb on an existing component takes its git repo URL
 * (`https://<host>/git/component/<name>.git`) as its optional positional —
 * inside a clone it is read from `origin`. The URL is resolved before the
 * session starts, so a missing one costs no request. The verbs use the stored
 * token at the tenant, so they renew it first the way the script commands do.
 * @lastreviewed null
 */
export function registerComponentCommands(program: Command): void {
  const globals = () => program.opts<GlobalOpts>();
  const component = program
    .command("component")
    .description("Create, build and publish BlueStep One custom components");
  const ioOf = (ctx: {
    emitJson(payload: unknown): void;
    fail(message: string): void;
    prompt: { info(message: string): void; notice(message: string): void };
  }): ComponentIo => ({
    emitJson: (payload) => ctx.emitJson(payload),
    fail: (message) => ctx.fail(message),
    info: (message) => ctx.prompt.info(message),
    notice: (message) => ctx.prompt.notice(message),
  });

  component
    .command("create <repo-name>")
    .description("Create a component with its git repo. The repo name cannot be changed later")
    .requiredOption("--host <url>", "The organization to create it in, https://<host>")
    .requiredOption("--display-name <name>", "The name people see")
    .requiredOption("--summary <text>", "One line about the component")
    .requiredOption("--description <text>", "What the component does, in full")
    .requiredOption("--use-case <text>", "When to use it (repeat the option for several)", collect)
    .action(
      async (
        repoName: string,
        opts: { host: string; displayName: string; summary: string; description: string; useCase: string[] }
      ) => {
        const { displayName, summary, description, useCase: useCases } = opts;
        const create = { origin: hostOrigin(opts.host), repoName, displayName, summary, description, useCases };
        requireTexts(create);
        await withCoreRenewing(globals(), (ctx) => runCreate(ctx.core.component, ioOf(ctx), create));
      }
    );

  component
    .command("list [name]")
    .description("List the organization's components, or those whose repo or display name contains a name")
    .option("--host <url>", "The organization, https://<host> (default: the one this clone came from)")
    .action(async (name: string | undefined, opts: { host?: string }) => {
      const origin = resolveCatalogOrigin(opts.host);
      await withCoreRenewing(globals(), (ctx) => runList(ctx.core.component, ioOf(ctx), { origin, name }));
    });

  component
    .command("update [repo-url]")
    .description("Change what the catalog says about a component (a publish does not copy it from the repo)")
    .option("--display-name <name>", "The name people see")
    .option("--summary <text>", "One line about the component")
    .option("--description <text>", "What the component does, in full")
    .option("--use-case <text>", "When to use it (repeat the option for several); replaces the whole list", collect)
    .action(
      async (
        repoUrl: string | undefined,
        opts: { displayName?: string; summary?: string; description?: string; useCase?: string[] }
      ) => {
        const { displayName, summary, description, useCase: useCases } = opts;
        const fields = { displayName, summary, description, useCases };
        if (Object.values(fields).every((v) => v === undefined)) {
          throw new Error("Nothing to change. Pass --display-name, --summary, --description or --use-case.");
        }
        requireTexts(fields);
        const target = resolveRepoUrl(repoUrl);
        await withCoreRenewing(globals(), (ctx) => runUpdate(ctx.core.component, ioOf(ctx), target, fields));
      }
    );

  component
    .command("build [repo-url]")
    .description("Build the component's source at a ref (default: the draft branch) and wait for the result")
    .option("--ref <ref>", "Branch to build (the platform defaults it to draft)")
    .option("--no-wait", "Return right after the build is queued instead of waiting for it to finish")
    .action(async (repoUrl: string | undefined, opts: { ref?: string; wait: boolean }) => {
      const target = resolveRepoUrl(repoUrl);
      await withCoreRenewing(globals(), (ctx) => runBuild(ctx.core.component, ioOf(ctx), target, opts));
    });

  component
    .command("status [repo-url]")
    .description("Report the component's newest build, or its newest build of an exact commit")
    .option("--sha <sha>", "Report the newest build of exactly this commit")
    .action(async (repoUrl: string | undefined, opts: { sha?: string }) => {
      const target = resolveRepoUrl(repoUrl);
      await withCoreRenewing(globals(), (ctx) => runStatus(ctx.core.component, ioOf(ctx), target, opts));
    });

  component
    .command("publish [repo-url]")
    .description("Publish the component's current draft (needs a SUCCEEDED build of exactly that commit)")
    .action(async (repoUrl: string | undefined) => {
      const target = resolveRepoUrl(repoUrl);
      await withCoreRenewing(globals(), (ctx) => runPublish(ctx.core.component, ioOf(ctx), target));
    });
}
