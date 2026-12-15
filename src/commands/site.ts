import type { Command } from "commander";
import {
  Err,
  GitSiteService,
  type B6PCore,
  type GitSiteDeployStatus,
  type GitSiteRepoRef,
} from "@bluestep-systems/b6p-core";
import type { GlobalOpts } from "../context";
import { withCoreRenewing } from "../gatewayRun";
import { detectShellDialect, shellQuote, type ShellDialect } from "../pushOutcome";
import { originUrlFromClone, printable, withoutCredentials } from "./component";

/**
 * One GitSite's deploy, as the platform reports it (core's `GitSiteDeployStatus`).
 * @lastreviewed null
 */
export type SiteDeployStatus = GitSiteDeployStatus;

/**
 * The tenant and general repo a `https://<host>/git/general/<name>.git` URL names.
 * @lastreviewed null
 */
export type GeneralRepo = GitSiteRepoRef;

/**
 * What the site actions need from core's `GitSiteService`: a seam so the actions can be tested without a platform.
 * @lastreviewed null
 */
export interface SiteOps {
  /** Queue a deploy of one site @lastreviewed null */
  deploy(origin: string, siteId: string): Promise<SiteDeployStatus>;
  /** Queue a deploy of every site the general repo feeds (empty when none) @lastreviewed null */
  deployFromRepo(origin: string, repoName: string): Promise<SiteDeployStatus[]>;
  /** Read one site's deploy status @lastreviewed null */
  status(origin: string, siteId: string): Promise<SiteDeployStatus>;
  /**
   * Poll until every site is `DEPLOYED` or `FAILED` or the deadline passes, then return the last status of each, in
   * the order given. A wait that runs out returns the statuses it has; it does not throw.
   * @lastreviewed null
   */
  wait(origin: string, sites: readonly SiteDeployStatus[]): Promise<SiteDeployStatus[]>;
  /** Split a general-repo git URL; throws core's URL error when it is not one @lastreviewed null */
  parseRepoUrl(url: string): GeneralRepo;
}

/**
 * What a site action needs from the session to talk back (see `ComponentIo`).
 * @lastreviewed null
 */
export interface SiteIo {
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
 * The platform a command acts on: where to send the request, and the repo it came from when there is one.
 * @lastreviewed null
 */
export interface SiteHost {
  /** The tenant's origin, `https://<host>` @lastreviewed null */
  origin: string;
  /** True when the origin was read from the clone's `origin` remote, not typed @lastreviewed null */
  fromClone: boolean;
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
 * Work out which tenant a command talks to: `--host` when given (an empty one is refused, not skipped), else the
 * origin of a BlueStep Git general repo URL (typed or the clone's `origin`), else an error naming each way to supply
 * it. Any other repo URL is refused rather than trusted as a tenant.
 * @param host The `--host` value, if any
 * @param repoUrl The positional repo URL, if any
 * @param cwd The directory to look for a clone from
 * @param stopAt The walk does not go above this directory (for tests)
 * @throws Error when no tenant can be found, or a given one is not an https URL
 * @lastreviewed null
 */
export function resolveHost(
  host: string | undefined,
  repoUrl: string | undefined,
  cwd: string = process.cwd(),
  stopAt?: string
): SiteHost {
  if (host !== undefined) {
    if (host.trim() === "") {
      throw new Error("--host is empty. Pass the tenant's https address, for example --host https://<host>");
    }
    const origin = originOf(host);
    if (origin === null) {
      throw new Error("--host must be the tenant's https address, for example https://<host>");
    }
    return { origin, fromClone: false };
  }
  // A tenant is inferred only from a BlueStep Git general repo URL: any other origin (a GitHub clone, say) would
  // be sent the stored token.
  const notGeneral =
    "That is not a BlueStep Git general repo URL (https://<host>/git/general/<name>.git), so it does not name a tenant. " +
    "Pass --host https://<host>.";
  if (repoUrl) {
    try {
      return { origin: GitSiteService.parseRepoUrl(repoUrl).origin, fromClone: false };
    } catch (e) {
      if (e instanceof Err.GitSiteUrlError) {
        throw new Error(notGeneral);
      }
      throw e;
    }
  }
  const clone = originUrlFromClone(cwd, stopAt);
  if (clone !== null) {
    try {
      return { origin: GitSiteService.parseRepoUrl(clone).origin, fromClone: true };
    } catch (e) {
      if (!(e instanceof Err.GitSiteUrlError)) {
        throw e;
      }
    }
  }
  throw new Error(
    "No tenant to talk to. Pass --host https://<host>, or run this inside a clone of a BlueStep Git general repo."
  );
}

/**
 * The general repo a deploy-by-repo acts on: the positional URL, else the clone's `origin`. Credentials are
 * dropped from either.
 * @param given The positional repo URL, if any
 * @param cwd The directory to look for a clone from
 * @param stopAt The walk does not go above this directory (for tests)
 * @returns The URL and whether it came from the clone
 * @throws Error naming both ways to supply it when neither is available
 * @lastreviewed null
 */
export function resolveGeneralRepoUrl(
  given: string | undefined,
  cwd: string = process.cwd(),
  stopAt?: string
): { url: string; fromClone: boolean } {
  if (given) {
    return { url: withoutCredentials(given), fromClone: false };
  }
  const origin = originUrlFromClone(cwd, stopAt);
  if (origin) {
    return { url: withoutCredentials(origin), fromClone: true };
  }
  throw new Error(
    "No repo URL. Run this inside a clone of the general repo, or pass the URL: " +
      "b6p site deploy https://<host>/git/general/<name>.git (or deploy one site with --site <id> --host https://<host>)"
  );
}

/**
 * A `b6p site` command to print, quoted for the user's shell.
 * @param verb `deploy` or `status`
 * @param siteId The site, for a command about one site
 * @param host The tenant; left out when it came from the clone, where the same command finds it again
 * @param dialect The shell the command is printed for
 * @lastreviewed null
 */
export function siteCommand(verb: "deploy" | "status", siteId: string, host: SiteHost, dialect: ShellDialect): string {
  const args = ["--site", siteId, ...(host.fromClone ? [] : ["--host", host.origin])];
  return printable(["b6p", "site", verb, ...args.map((a) => shellQuote(a, dialect))].join(" "));
}

/**
 * The lines that describe one site's deploy for a human: the state line, the served commit, and the failure.
 * @param status The deploy as the platform reports it
 * @lastreviewed null
 */
export function deployReportLines(status: SiteDeployStatus): { info: string[]; notices: string[] } {
  const info = [printable(`Site ${status.siteId} (${status.source}@${status.ref}): ${status.state}`)];
  if (status.deployedCommit) {
    info.push(printable(`Serving commit ${status.deployedCommit.slice(0, 12)}`));
  }
  const notices = status.error ? [printable(`  Error: ${status.error}`)] : [];
  return { info, notices };
}

/**
 * Print one site's deploy.
 * @lastreviewed null
 */
function reportSite(io: SiteIo, status: SiteDeployStatus): void {
  const lines = deployReportLines(status);
  for (const line of lines.info) {
    io.info(line);
  }
  for (const notice of lines.notices) {
    io.notice(notice);
  }
}

/**
 * Fail the command for the sites that did not come out `DEPLOYED`, and say how to read the ones still running.
 * @param io Where to report
 * @param finished The sites' last known state
 * @param statusHint The command that reads one site's state, per site id
 * @lastreviewed null
 */
function judge(io: SiteIo, finished: readonly SiteDeployStatus[], statusHint: (siteId: string) => string): void {
  const failed = finished.filter((s) => s.state === "FAILED");
  const open = finished.filter((s) => s.state !== "FAILED" && s.state !== "DEPLOYED");
  if (failed.length > 0) {
    io.fail(
      finished.length === 1
        ? "The deploy failed. The previously deployed commit, if any, is still served."
        : `${failed.length} of ${finished.length} deploys failed. The previously deployed commits, if any, are still served.`
    );
  }
  if (open.length > 0) {
    io.fail(
      finished.length === 1
        ? "The deploy had not finished when the wait ran out. It is not cancelled."
        : `${open.length} of ${finished.length} deploys had not finished when the wait ran out. They are not cancelled.`
    );
    for (const s of open) {
      io.notice(`To read its state later: ${statusHint(s.siteId)}`);
    }
  }
}

/**
 * `b6p site deploy --site <id>`: queue one site's deploy, wait unless told not to, print what the platform reports.
 * `FAILED` and a wait that ran out are failures; a queued deploy with `--no-wait` is a success.
 * @lastreviewed null
 */
export async function runDeploySite(
  ops: SiteOps,
  io: SiteIo,
  host: SiteHost,
  siteId: string,
  opts: { wait: boolean },
  dialect: ShellDialect = detectShellDialect()
): Promise<void> {
  const queued = await ops.deploy(host.origin, siteId);
  const finished = opts.wait ? (await ops.wait(host.origin, [queued]))[0] : queued;
  io.emitJson(finished);
  reportSite(io, finished);
  const hint = (id: string): string => siteCommand("status", id, host, dialect);
  if (opts.wait) {
    judge(io, [finished], hint);
  } else {
    io.notice(`To read its state: ${hint(finished.siteId)}`);
  }
}

/**
 * `b6p site deploy [repo-url]`: queue a deploy of every GitSite the general repo feeds, wait unless told not to. No
 * site fed by the repo is a failure: a pipeline that expected a deploy must not go green on nothing.
 * @lastreviewed null
 */
export async function runDeployFromRepo(
  ops: SiteOps,
  io: SiteIo,
  repoUrl: string,
  opts: { wait: boolean },
  dialect: ShellDialect = detectShellDialect(),
  fromClone = false
): Promise<void> {
  let repo: GeneralRepo;
  try {
    repo = ops.parseRepoUrl(repoUrl);
  } catch (e) {
    if (!(e instanceof Err.GitSiteUrlError)) {
      throw e;
    }
    io.fail(e.message);
    if (fromClone) {
      io.notice(
        "That URL is this clone's origin, so this folder is not a clone of a BlueStep Git general repo. " +
          "Pass the repo's URL: b6p site deploy https://<host>/git/general/<name>.git"
      );
    }
    return;
  }
  const host: SiteHost = { origin: repo.origin, fromClone: false };
  const queued = await ops.deployFromRepo(repo.origin, repo.repoName);
  if (queued.length === 0) {
    io.emitJson([]);
    io.fail(printable(`No GitSite you may edit deploys from ${repo.repoName}.`));
    return;
  }
  const finished = opts.wait ? await ops.wait(repo.origin, queued) : queued;
  io.emitJson(finished);
  for (const status of finished) {
    reportSite(io, status);
  }
  const hint = (id: string): string => siteCommand("status", id, host, dialect);
  if (opts.wait) {
    judge(io, finished, hint);
  } else {
    for (const s of finished) {
      io.notice(`To read its state: ${hint(s.siteId)}`);
    }
  }
}

/**
 * `b6p site status --site <id>`: print one site's deploy. A `FAILED` deploy is reported, not failed: the command
 * read the state.
 * @lastreviewed null
 */
export async function runSiteStatus(ops: SiteOps, io: SiteIo, host: SiteHost, siteId: string): Promise<void> {
  const status = await ops.status(host.origin, siteId);
  io.emitJson(status);
  reportSite(io, status);
}

/**
 * Mount GitSite operations at `b6p site <verb>`: `deploy` queues the deploy of every GitSite fed by a BlueStep Git
 * general repo (`[repo-url]`, read from the clone's `origin` when left out) or of one site (`--site <id>`), and
 * waits for `DEPLOYED` or `FAILED` unless `--no-wait`; `status` reports one site's deploy.
 *
 * The URL and host are resolved before the session starts, so a missing one costs no request. The verbs use the
 * stored token at the tenant, so they renew it first the way the script commands do.
 * @lastreviewed null
 */
export function registerSiteCommands(program: Command): void {
  const globals = () => program.opts<GlobalOpts>();
  const site = program.command("site").description("Deploy BlueStep GitSites and read their deploy status");
  const ioOf = (ctx: {
    emitJson(payload: unknown): void;
    fail(message: string): void;
    prompt: { info(message: string): void; notice(message: string): void };
  }): SiteIo => ({
    emitJson: (payload) => ctx.emitJson(payload),
    fail: (message) => ctx.fail(message),
    info: (message) => ctx.prompt.info(message),
    notice: (message) => ctx.prompt.notice(message),
  });

  site
    .command("deploy [repo-url]")
    .description(
      "Deploy every GitSite fed by a BlueStep Git general repo (repo-url, or the clone's origin), or one with --site, and wait for the result"
    )
    .option("--site <id>", "Deploy only this GitSite (its topId) instead of every site the repo feeds")
    .option("--host <origin>", "The tenant's https address, when no repo URL or clone gives it (with --site)")
    .option("--no-wait", "Return right after the deploy is queued instead of waiting for it to finish")
    .action(async (repoUrl: string | undefined, opts: { site?: string; host?: string; wait: boolean }) => {
      if (opts.site !== undefined) {
        const host = resolveHost(opts.host, repoUrl);
        await withCoreRenewing(globals(), (ctx) =>
          runDeploySite(siteOps(ctx.core), ioOf(ctx), host, opts.site as string, opts)
        );
        return;
      }
      if (opts.host !== undefined) {
        throw new Error("--host goes with --site; a repo URL already names the tenant.");
      }
      const target = resolveGeneralRepoUrl(repoUrl);
      await withCoreRenewing(globals(), (ctx) =>
        runDeployFromRepo(siteOps(ctx.core), ioOf(ctx), target.url, opts, undefined, target.fromClone)
      );
    });

  site
    .command("status [repo-url]")
    .description("Show one GitSite's deploy status")
    .requiredOption("--site <id>", "The GitSite's topId")
    .option("--host <origin>", "The tenant's https address, when no repo URL or clone gives it")
    .action(async (repoUrl: string | undefined, opts: { site: string; host?: string }) => {
      const host = resolveHost(opts.host, repoUrl);
      await withCoreRenewing(globals(), (ctx) => runSiteStatus(siteOps(ctx.core), ioOf(ctx), host, opts.site));
    });
}

/**
 * Adapt core's `GitSiteService` to {@link SiteOps}: its calls as they are, the wait as one shared deadline for every
 * site, and its URL parser.
 * @param core The composition root
 * @lastreviewed null
 */
export function siteOps(core: Pick<B6PCore, "gitSite">): SiteOps {
  const service = core.gitSite;
  return {
    deploy: (origin, siteId) => service.deploy(origin, siteId),
    deployFromRepo: (origin, repoName) => service.deployFromRepo(origin, repoName),
    status: (origin, siteId) => service.status(origin, siteId),
    wait: (origin, sites) => service.waitForDeploys(origin, sites),
    parseRepoUrl: (url) => GitSiteService.parseRepoUrl(url),
  };
}
