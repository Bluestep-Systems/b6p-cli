// Core's errors from finding a script, as CLI messages that say what to check.

import { Err } from "@bluestep-systems/b6p-core";

/**
 * Text for stderr when `e` is one of core's failures to find a script or its site, or `undefined` for any other error.
 * Core says what happened; what to check is added here.
 * @param e Anything a script command threw
 * @lastreviewed null
 */
export function describeScriptError(e: unknown): string | undefined {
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
  return undefined;
}
