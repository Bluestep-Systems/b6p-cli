// The git-mode errors core throws from push and pull, as CLI messages that say what to do next.

import {
  bsjsGit,
  GitLineEndingsError,
  GitServiceMissingError,
  GitStagedChangesError,
  GitSwitchDeclinedError,
  GitSymlinkError,
  GitWrongBranchError,
} from "@bluestep-systems/b6p-core";
import { blockedHowTo } from "./pushOutcome";

/**
 * Text for stderr when `e` is one of core's git-mode refusals, or `undefined` for any other error.
 * Every one of them means nothing was changed; the caller exits `1`.
 * @param e Anything thrown by a push or pull
 * @returns The message with the fix spelled out, or `undefined`
 * @lastreviewed null
 */
export function describeGitError(e: unknown): string | undefined {
  if (!(e instanceof Error)) {
    return undefined;
  }
  if (e instanceof GitSwitchDeclinedError) {
    return (
      `${e.message}. Nothing was changed.\n` +
      "Switching is one-way: afterwards the script's draft and snapshot refuse WebDAV writes. " +
      "To switch it, run the same command with --enable-git. --yes never switches, because its answer " +
      "to the question is Cancel."
    );
  }
  if (e instanceof GitServiceMissingError) {
    return (
      `${e.message}.\n` +
      "b6p works with scripts only through git, so --enable-git cannot help here: no b6p command can pull or publish " +
      "this script until its site has a git service. Ask BlueStep to turn git on for the site. Until then, edit and " +
      "publish the script in the platform's own script editor."
    );
  }
  if (e instanceof GitWrongBranchError) {
    return (
      `${e.message}.\n` +
      'Switch the draft folder back with: git -C <script>/draft checkout draft  (or "git switch draft"), ' +
      "then push again. Commits on the other branch are not lost; merge them into draft if you want them pushed."
    );
  }
  if (e instanceof GitStagedChangesError) {
    return (
      `${e.message}\n` +
      "Commit them (git -C <script>/draft commit), or unstage them (git -C <script>/draft restore --staged .) " +
      "after saving what you need, then pull again."
    );
  }
  if (e instanceof bsjsGit.GitBuildFastForwardBlockedError) {
    return `${e.message}. Nothing was changed.\nTo go on: ${blockedHowTo(e.paths)}`;
  }
  if (e instanceof bsjsGit.GitAutocrlfError) {
    return (
      `${e.message} Nothing was changed.\n` +
      "b6p keeps the draft's files exactly as they are, so it does not work in a draft folder that converts line " +
      "endings. Run: git -C <script>/draft config --local --unset-all core.autocrlf  then push or pull again. " +
      "Your global git settings do not matter here."
    );
  }
  if (e instanceof GitLineEndingsError) {
    return (
      `${e.message}\n` +
      "If an editor did it, save those files with LF line endings again. If git did (core.autocrlf, on by default in Git " +
      "for Windows), clone it again without the conversion, outside this folder: " +
      "git clone -c core.autocrlf=false -b draft <the clone's URL> <new folder>  (or b6p script pull <the clone's URL> " +
      "--workspace <another folder>).\n" +
      "To take your edits along, do not copy the files: they have the converted line endings. Run " +
      "git diff HEAD --binary --output=<full path>/edits.patch  here, and  git apply <full path>/edits.patch  in the " +
      "new clone. Save files git does not know yet with LF line endings before you copy them."
    );
  }
  if (e instanceof GitSymlinkError) {
    return (
      "Pull refused: incoming files would be written through a symbolic link that leaves the draft folder " +
      `(nothing was changed)\n\n${e.paths.join("\n")}\n` +
      "Remove or replace those symbolic links with real folders inside the draft folder, then pull again."
    );
  }
  return undefined;
}
