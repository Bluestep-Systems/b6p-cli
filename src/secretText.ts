import { redactTokenShapes } from "@bluestep-systems/b6p-core";

/**
 * Text that came from the tenant or the user (a project or secret name, a description, a host, a principal id, who
 * changed a secret) as `b6p secret` may print it: redacted of token shapes, since a value pasted where a name belongs
 * must not reach a terminal or a log, and stripped of every control character (C0, DEL and C1, escape included), so
 * a project description cannot set the clipboard (OSC 52), move the cursor or hide lines.
 * @lastreviewed null
 */
export function shown(text: string): string {
  return redactTokenShapes(text).replace(/[\u0000-\u001f\u007f-\u009f]/g, "");
}
