// Core's errors from finding a script, as CLI messages that say what to check.

import { Err } from "@bluestep-systems/b6p-core";

/**
 * `--host` given where nothing would read it: the script is the one the local path belongs to, on its own site. Going on
 * would work on another site than the one the user named.
 * @lastreviewed null
 */
export class HostWithoutScriptError extends Error {
  constructor() {
    super("--host says which site a script's id is on, and no id was given");
    this.name = "HostWithoutScriptError";
  }
}

/**
 * Text for stderr when `e` is one of core's failures to find a script or its site, or `undefined` for any other error.
 * Core says what happened; what to check is added here.
 * @param e Anything a script command threw
 * @lastreviewed null
 */
export function describeScriptError(e: unknown): string | undefined {
  if (e instanceof HostWithoutScriptError) {
    return (
      `${e.message}. Nothing was done.\n` +
      "Give the script's id with it, or leave --host out to work on the script the local folder belongs to, on that " +
      "script's own site."
    );
  }
  if (e instanceof Err.ScriptNotVisibleError) {
    return (
      `${e.message}\n` +
      "Check the account first: b6p auth status --check asks whether the stored token is live, and " +
      "b6p auth login (or b6p auth set) changes it. Then check that the address is the script's own, on its own site, and that the script's " +
      "permissions let the account view it."
    );
  }
  if (e instanceof Err.BlueHqHelperEndpointError) {
    return (
      `${e.message}\n` +
      "Pull the script once by its full URL, into the folder that holds the organization's U###### folder: " +
      "b6p script pull https://<site>/files/<id>/ --workspace <folder>. b6p keeps the site that URL names, so run " +
      "this command again afterwards. An organization BlueHQ does not know has to be registered there by BlueStep."
    );
  }
  if (e instanceof Err.ScriptSiteMissingError) {
    return (
      `${e.message}.\n` +
      "Add --host https://<site>, or give the script's git clone URL instead (https://<site>/git/<id>, the " +
      "gitCloneUrl the platform shows)."
    );
  }
  if (e instanceof Err.ScriptFolderNotFoundError) {
    return (
      `${e.message}.\n` +
      "Give a path inside the script's folder with --file or --root, or name the script: b6p script pull <its URL> " +
      "gets it, and b6p script push <its URL> --root <folder> pushes a folder with a draft/ in it."
    );
  }
  if (e instanceof Err.ScriptSiteUnreachableError) {
    return (
      `${e.message}\n` +
      "If the site is only down, try again later. If its address changed, tell the clone the new one: " +
      `git -C "${e.path}" remote set-url origin https://<the new site>${new URL(e.cloned).pathname}`
    );
  }
  if (e instanceof Err.ScriptMismatchError) {
    return (
      `${e.message}.\n` +
      "Nothing was sent. To work on the script the clone is of, move its folder out of the U###### folder. To get back " +
      "the script the folder is for, move this one away and pull that script by its URL: " +
      "b6p script pull <its URL> --workspace <folder that holds the U###### folder>."
    );
  }
  return undefined;
}
