import * as fs from "node:fs";
import * as path from "node:path";
import type { Command } from "commander";
import { Err, type ComponentBuildStatus } from "@bluestep-systems/b6p-core";
import type { CliContext, GlobalOpts } from "../context";
import { withCoreRenewing } from "../gatewayRun";

/**
 * Find the component's git repo URL when the command gave none: walk up from
 * `cwd` to the nearest `.git` and read `origin`'s URL from its config.
 *
 * Deliberately a file read, not a `git` spawn: the CLI must answer the same with
 * or without git on PATH, and the one value needed is a single config line. Only
 * `origin` is consulted — a clone of a component repo has exactly the remote the
 * platform handed out.
 * @param cwd The directory to walk up from
 * @returns The origin URL, or null when no repo or no origin is found
 * @lastreviewed null
 */
export function originUrlFromClone(cwd: string): string | null {
  for (let dir = cwd; ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, ".git"))) {
      // The nearest repo answers, even with no readable config or no origin:
      // walking past it would hand back an ENCLOSING repo's origin, which is a
      // different project (a submodule would resolve to its parent's URL).
      const text = readCloneConfig(dir);
      return text === null ? null : parseOriginUrl(text);
    }
    if (path.dirname(dir) === dir) {
      return null;
    }
  }
}

/**
 * The git config text of the repo rooted at `dir`, or null. `.git` is a
 * directory in a primary clone, but a FILE (`gitdir: <path>`) in a linked
 * worktree or a submodule; a worktree's config then lives in the shared
 * directory its `commondir` file names.
 * @lastreviewed null
 */
function readCloneConfig(dir: string): string | null {
  const dotGit = path.join(dir, ".git");
  try {
    return fs.readFileSync(path.join(dotGit, "config"), "utf8");
  } catch {
    // Not a directory with a config; try the pointer-file form.
  }
  let pointer: string;
  try {
    pointer = fs.readFileSync(dotGit, "utf8");
  } catch {
    return null;
  }
  const match = /^gitdir:\s*(.+?)\s*$/m.exec(pointer);
  if (!match) {
    return null;
  }
  const gitDir = path.resolve(dir, match[1]);
  try {
    const common = fs.readFileSync(path.join(gitDir, "commondir"), "utf8").trim();
    return fs.readFileSync(path.join(path.resolve(gitDir, common), "config"), "utf8");
  } catch {
    // No commondir: a submodule's gitdir holds the config itself.
  }
  try {
    return fs.readFileSync(path.join(gitDir, "config"), "utf8");
  } catch {
    return null;
  }
}

/**
 * The `url` of `[remote "origin"]` in git-config text, or null. Minimal INI
 * walk: section headers reset the state, the first `url =` inside the origin
 * section answers.
 * @lastreviewed null
 */
export function parseOriginUrl(configText: string): string | null {
  let inOrigin = false;
  for (const raw of configText.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("[")) {
      inOrigin = /^\[\s*remote\s+"origin"\s*\]$/.test(line);
      continue;
    }
    if (inOrigin) {
      const match = /^url\s*=\s*(.+)$/i.exec(line);
      if (match) {
        // Unquote, and drop a trailing git-config comment (` # …` / ` ; …`).
        const value = match[1].trim().replace(/\s+[#;].*$/, "");
        return /^".*"$/.test(value) ? value.slice(1, -1) : value;
      }
    }
  }
  return null;
}

/**
 * Resolve the repo URL a component command acts on: the positional argument
 * when given, else the clone's `origin`.
 * @param given The positional argument, if any
 * @param cwd The directory to look for a clone from
 * @throws Error naming both ways to supply it when neither is available
 * @lastreviewed null
 */
export function resolveRepoUrl(given: string | undefined, cwd: string = process.cwd()): string {
  if (given) {
    return given;
  }
  const origin = originUrlFromClone(cwd);
  if (origin) {
    return origin;
  }
  throw new Error(
    "No component repo URL. Run this inside a clone of the component's repo, or pass the URL: " +
      "b6p component <verb> https://<host>/git/component/<name>.git"
  );
}

/**
 * The lines that describe one build for a human: the state line, each diagnostic with its source
 * position, the builder log when the platform kept one, and the artifact URL once servable.
 * @lastreviewed null
 */
export function buildReportLines(status: ComponentBuildStatus): { info: string[]; notices: string[] } {
  const info = [`Build ${status.buildId} (${status.ref}@${status.sha.slice(0, 12)}): ${status.state}`];
  const notices: string[] = [];
  for (const d of status.diagnostics) {
    const where = d.file
      ? ` ${d.file}${d.line !== null ? `:${d.line}${d.column !== null ? `:${d.column}` : ""}` : ""}`
      : "";
    notices.push(`  [${d.severity}]${where} ${d.message}`);
  }
  if (status.log) {
    notices.push(`Builder log:\n${status.log}`);
  }
  if (status.entryUrl) {
    info.push(`Artifact: ${status.entryUrl}`);
  }
  return { info, notices };
}

/**
 * Print one build's state: {@link buildReportLines} for a human, the raw
 * {@link ComponentBuildStatus} under `--json`.
 * @lastreviewed null
 */
function reportBuild(ctx: CliContext, status: ComponentBuildStatus): void {
  ctx.emitJson(status);
  const lines = buildReportLines(status);
  ctx.prompt.info(lines.info[0]);
  for (const notice of lines.notices) {
    ctx.prompt.notice(notice);
  }
  for (const line of lines.info.slice(1)) {
    ctx.prompt.info(line);
  }
}

/**
 * What to run when the platform refuses a publish. Core relays the platform's own reason; the "how to go
 * on" line is the CLI's. The platform refuses for more than one reason, so the line is conditional.
 * @param repoUrl The repo URL the publish was asked for
 * @lastreviewed null
 */
export function publishRefusedHint(repoUrl: string): string {
  return (
    "Nothing was published. A publish needs a finished (SUCCEEDED) build of the draft's current commit, " +
    `and it never builds. To build it: b6p component build ${repoUrl}`
  );
}

/**
 * Mount custom-component operations at `b6p component <verb>`: `build` submits
 * a build of a ref (platform default: the `draft` working branch) and waits for
 * a terminal state unless `--no-wait`; `status` reports the newest build (of an
 * exact `--sha` when given); `publish` publishes the current draft, which the
 * platform accepts only with a SUCCEEDED build of exactly that commit.
 *
 * Every verb takes the component's git repo URL
 * (`https://<host>/git/component/<name>.git`) as its optional positional —
 * inside a clone it is read from `origin`. They use the stored token at the
 * tenant, so they renew it first the way the script commands do.
 * @lastreviewed null
 */
export function registerComponentCommands(program: Command): void {
  const globals = () => program.opts<GlobalOpts>();
  const component = program.command("component").description("Build and publish BlueStep One custom components");

  component
    .command("build [repo-url]")
    .description("Build the component's source at a ref (default: the draft branch) and wait for the result")
    .option("--ref <ref>", "Branch to build (the platform defaults it to draft)")
    .option("--no-wait", "Return right after the build is queued instead of waiting for it to finish")
    .action(async (repoUrl: string | undefined, opts: { ref?: string; wait: boolean }) => {
      await withCoreRenewing(globals(), async (ctx) => {
        const status = await ctx.core.component.build({
          repoUrl: resolveRepoUrl(repoUrl),
          ref: opts.ref,
          wait: opts.wait,
        });
        reportBuild(ctx, status);
        if (status.state === "FAILED") {
          ctx.fail("The build failed. The lines above are the builder's own.");
        }
      });
    });

  component
    .command("status [repo-url]")
    .description("Report the component's newest build, or its newest build of an exact commit")
    .option("--sha <sha>", "Report the newest build of exactly this commit")
    .action(async (repoUrl: string | undefined, opts: { sha?: string }) => {
      await withCoreRenewing(globals(), async (ctx) => {
        const status = await ctx.core.component.status({ repoUrl: resolveRepoUrl(repoUrl), sha: opts.sha });
        if (status === null) {
          // An answer, not a failure: the component exists and was never built.
          ctx.emitJson(null);
          ctx.prompt.info(opts.sha ? `No build of ${opts.sha}.` : "Never built.");
          return;
        }
        reportBuild(ctx, status);
      });
    });

  component
    .command("publish [repo-url]")
    .description("Publish the component's current draft (needs a SUCCEEDED build of exactly that commit)")
    .action(async (repoUrl: string | undefined) => {
      await withCoreRenewing(globals(), async (ctx) => {
        const url = resolveRepoUrl(repoUrl);
        let status: ComponentBuildStatus;
        try {
          status = await ctx.core.component.publish({ repoUrl: url });
        } catch (e) {
          if (!(e instanceof Err.ComponentOperationError)) {
            throw e;
          }
          // The platform's refusal, in its own words, then how to go on.
          ctx.fail(e.message);
          ctx.prompt.notice(publishRefusedHint(url));
          return;
        }
        reportBuild(ctx, status);
        ctx.prompt.info("Published.");
      });
    });
}
