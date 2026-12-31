import { Err } from "@bluestep-systems/b6p-core";
import { AuthorFormatError, isMissingAuthorError, missingAuthorMessage } from "./author";
import { describeGitError } from "./gitErrors";
import { describeScriptError } from "./scriptErrors";
import { describePublishRefusal, publishRefusalOfError } from "./publishRefusal";
import { declinedPushJson, overwriteCommand, type PushJson, type ShellDialect } from "./pushOutcome";

/**
 * A push that stopped before anything was committed or uploaded, as the CLI reports it: always exit `1`.
 * @lastreviewed null
 */
export interface PushFailure {
  /**
   * The `ERROR:` line.
   * @lastreviewed null
   */
  message: string;
  /**
   * A follow-up with the command or step that goes on, when there is one.
   * @lastreviewed null
   */
  notice?: string;
  /**
   * Whether the push had switched the script to git before it stopped (also in `json.switchedToGit`).
   * @lastreviewed null
   */
  switchedToGit?: boolean;
  /**
   * The `--json` body: a push that did not run.
   * @lastreviewed null
   */
  json: PushJson;
}

/**
 * Turns what a push threw into a {@link PushFailure}, or `undefined` for an error the CLI has no special words for.
 * Covers: no author (or a malformed one), core's git refusals (a declined switch to git, a wrong branch checked out),
 * a script or site that could not be found, and a declined overwrite. Each call stands alone: a retry after a failure is a new push and is reported as one.
 * @param e Anything thrown by a push
 * @param args The push's arguments as given (`process.argv.slice(2)`), to print the retry command
 * @param dialect The shell the printed commands are written for
 * @lastreviewed null
 */
export function pushFailureOf(e: unknown, args: string[], dialect: ShellDialect): PushFailure | undefined {
  // Core marks an error thrown after it switched the script to git (the switch stands though nothing was pushed).
  const switched = (e as { switchedToGit?: unknown } | null)?.switchedToGit === true;
  if (isMissingAuthorError(e)) {
    const message = missingAuthorMessage(e.message);
    return {
      message,
      json: declinedPushJson({ kind: "NO_AUTHOR", message: e.message, howTo: message }, [], switched),
      switchedToGit: switched,
    };
  }
  if (e instanceof AuthorFormatError) {
    return {
      message: e.message,
      json: declinedPushJson({ kind: "AUTHOR_INVALID", message: e.message, howTo: null }, [], switched),
      switchedToGit: switched,
    };
  }
  const refusal = publishRefusalOfError(e);
  if (refusal) {
    return {
      message: describePublishRefusal(refusal),
      json: {
        ...declinedPushJson(
          {
            kind: "PUBLISH_REFUSED",
            message: e instanceof Error ? e.message : String(e),
            howTo: describePublishRefusal(refusal),
          },
          [],
          switched
        ),
        publishRefusal: refusal,
      },
      switchedToGit: switched,
    };
  }
  const gitMessage = describeGitError(e);
  if (gitMessage !== undefined) {
    return {
      message: gitMessage,
      json: declinedPushJson(
        { kind: "GIT_REFUSED", message: e instanceof Error ? e.message : String(e), howTo: gitMessage },
        [],
        switched
      ),
      switchedToGit: switched,
    };
  }
  const notFound = describeScriptError(e);
  if (notFound !== undefined) {
    return {
      message: notFound,
      json: declinedPushJson(
        { kind: "SCRIPT_NOT_FOUND", message: e instanceof Error ? e.message : String(e), howTo: notFound },
        [],
        switched
      ),
      switchedToGit: switched,
    };
  }
  if (e instanceof Err.OverwriteDeclinedError) {
    const one = e.paths.length === 1;
    const notice =
      `After checking ${one ? "it" : "them"}, overwrite ${one ? "it" : "them"} ` +
      `with your local ${one ? "file" : "files"} with:\n  ${overwriteCommand(args, e.paths, dialect)}`;
    return {
      message: e.message,
      notice,
      json: declinedPushJson({ kind: "OVERWRITE_DECLINED", message: e.message, howTo: notice }, e.paths, switched),
      switchedToGit: switched,
    };
  }
  return undefined;
}
