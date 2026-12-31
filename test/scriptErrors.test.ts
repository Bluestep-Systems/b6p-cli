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

  it("ScriptSiteUnreachableError: how to give the clone its site's new address", () => {
    const e = new Err.ScriptSiteUnreachableError("/w/draft", "https://old.example.test/git/654015___1", "no answer");
    assert.match(
      describeScriptError(e) ?? "",
      /git -C "\/w\/draft" remote set-url origin https:\/\/<the new site>\/git\/654015___1$/
    );
  });

  it("ScriptMismatchError: names both scripts and how to go on with either", () => {
    const text =
      describeScriptError(
        new Err.ScriptMismatchError("/w/draft", "https://a.example.test/git/654015___1", "script 654015___2 of U100001")
      ) ?? "";
    assert.match(
      text,
      /clone in \/w\/draft is of https:\/\/a\.example\.test\/git\/654015___1, but the folder is for script 654015___2/
    );
    assert.match(text, /move its folder out.*pull that script by its URL/s);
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
