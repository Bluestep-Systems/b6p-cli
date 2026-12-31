// Core's failures to find a script or its site say what to check, on stderr and under --json.
import { describe, it } from "node:test";
import assert from "node:assert";
import { Err } from "@bluestep-systems/b6p-core";
import { describeScriptError } from "../src/scriptErrors";
import { reportFatal } from "../src/fatal";

describe("describeScriptError", () => {
  it("ScriptNotVisibleError: keeps core's message and names the token, the address and the permissions", () => {
    const text = describeScriptError(new Err.ScriptNotVisibleError("script 654015___1")) ?? "";
    assert.match(text, /654015___1/);
    assert.match(text, /may not have permission/);
    assert.match(text, /b6p auth status --check/);
    assert.match(text, /b6p auth set/);
  });

  it("BlueHqHelperEndpointError: keeps BlueHQ's words and says how to pull once by URL so the site is known", () => {
    const text =
      describeScriptError(new Err.BlueHqHelperEndpointError("BlueHQ answered 406: returned 0 matches")) ?? "";
    assert.match(text, /returned 0 matches/);
    assert.match(text, /b6p script pull https:\/\/<site>\/files\/<id>\/ --workspace/);
  });

  it("ScriptMismatchError: names both scripts and how to go on with either", () => {
    const text = describeScriptError(new Err.ScriptMismatchError("/w/draft", "654015___1", "654015___2")) ?? "";
    assert.match(text, /clone in \/w\/draft is of script 654015___1, but script 654015___2/);
    assert.match(text, /Move it out.*654015___1.*pull 654015___2 again/s);
  });

  it("ignores every other error, core's other lookup errors included", () => {
    assert.strictEqual(describeScriptError(new Err.ScriptUrlParserError("boom")), undefined);
    assert.strictEqual(describeScriptError("ScriptNotVisibleError"), undefined);
  });

  it("reaches the user from any script command: the top-level report prints it", () => {
    let stderr = "";
    const code = reportFatal(new Err.ScriptNotVisibleError("script 654015___1"), {
      json: false,
      verbose: false,
      stderr: { write: (s: string) => (stderr += s) },
    });
    assert.strictEqual(code, 1);
    assert.match(stderr, /b6p auth status/);
  });
});
