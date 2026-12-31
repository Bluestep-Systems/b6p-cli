// Deploy's pre-flight and exit code (CU-86bd2nrvf): core swallows per-target failures, so the CLI checks the author
// first and counts what core reported.
import { describe, it } from "node:test";
import assert from "node:assert";
import { bsjsGit, Err, type DeployTargetResult } from "@bluestep-systems/b6p-core";
import {
  deployConfigKeyProblem,
  deployFailsOnTypeErrors,
  deploySnapshots,
  describeDeploy,
  planDeploy,
  removeTempDir,
} from "../src/deployRun";

const CONFIG = JSON.stringify({ sourceRootPath: "/no/such/script", targets: [{ url: "u", snapshot: true }] });
const missing = (): Promise<unknown> =>
  Promise.reject(Object.assign(new Error("No commit author found"), { code: "IDENTITY_REQUIRED" }));
const found = (): Promise<unknown> => Promise.resolve({ name: "A", email: "a@example.com" });

describe("planDeploy", () => {
  it("fails before deploying when no author resolves anywhere, with the fixes spelled out", async () => {
    const plan = await planDeploy(CONFIG, undefined, undefined, missing);
    assert.strictEqual(plan.ok, false);
    assert.match(plan.ok ? "" : plan.message, /--author/);
    assert.match(plan.ok ? "" : plan.message, /b6p config set author/);
  });

  it("goes on when git config or the environment gives an author", async () => {
    assert.deepStrictEqual(await planDeploy(CONFIG, undefined, undefined, found), { ok: true, configText: null });
  });

  it("does not ask core to resolve when the flag, the file or the setting gave one", async () => {
    let asked = 0;
    const spy = (): Promise<unknown> => {
      asked += 1;
      return missing();
    };
    assert.strictEqual((await planDeploy(CONFIG, "Jane Doe <jane@example.com>", undefined, spy)).ok, true);
    assert.strictEqual((await planDeploy(CONFIG, undefined, "Jane Doe <jane@example.com>", spy)).ok, true);
    const withFile = JSON.stringify({ ...JSON.parse(CONFIG), author: { name: "J", email: "j@example.com" } });
    assert.strictEqual((await planDeploy(withFile, undefined, undefined, spy)).ok, true);
    assert.strictEqual(asked, 0);
  });

  it("reports a malformed winning author and a bad lower one never blocks", async () => {
    const bad = await planDeploy(CONFIG, "nobody", undefined, found);
    assert.strictEqual(bad.ok, false);
    const fine = await planDeploy(CONFIG, "Jane Doe <jane@example.com>", "garbage", found);
    assert.strictEqual(fine.ok, true);
  });

  it("leaves an unreadable config to core", async () => {
    assert.deepStrictEqual(await planDeploy(null, undefined, undefined, missing), { ok: true, configText: null });
  });

  it("lets other resolver failures through", async () => {
    await assert.rejects(
      planDeploy(CONFIG, undefined, undefined, () => Promise.reject(new Error("boom"))),
      /boom/
    );
  });
});

const OK: DeployTargetResult = {
  target: "https://a/",
  pushed: true,
  commitSha: "c".repeat(40),
  publishedSha: "d".repeat(40),
  publishError: null,
  publishRefusal: null,
  switchedToGit: false,
  buildCommitSha: "e".repeat(40),
  buildVouched: true,
  buildError: null,
  buildErrorKind: null,
  buildIncomplete: null,
  buildFastForward: { state: "fast-forwarded", blockedPaths: [], error: null },
  snapshotRefused: null,
  typeCheckDiagnostics: 0,
  typeCheckErrors: [],
};

describe("describeDeploy", () => {
  it("is 0 when every target pushed and published, and lists the SHAs", () => {
    const out = describeDeploy([OK, { ...OK, target: "https://b/" }]);
    assert.strictEqual(out.exitCode, 0);
    assert.match(out.info[0], /https:\/\/a\/: pushed c+, built e+, published d+/);
    assert.deepStrictEqual(out.errors, []);
  });

  it("is 1 when any target has an error, and says which", () => {
    const out = describeDeploy([OK, { ...OK, target: "https://b/", pushed: false, error: new Error("no author") }]);
    assert.strictEqual(out.exitCode, 1);
    assert.match(out.errors[0], /https:\/\/b\/: failed: no author/);
  });

  it("a target's git refusal gets the same what-to-do text as script push", () => {
    const error = new bsjsGit.GitAutocrlfError("/w/s/draft", "input");
    const out = describeDeploy([OK, { ...OK, target: "https://b/", pushed: false, error }]);
    assert.strictEqual(out.exitCode, 1);
    assert.match(out.errors[0], /^https:\/\/b\/: .*core\.autocrlf to input/);
    assert.match(out.errors[0], /--unset-all core\.autocrlf/);
  });

  it("a target the account may not see gets the same what-to-check text as script push", () => {
    const error = new Err.ScriptNotVisibleError("script 654015___1");
    const out = describeDeploy([OK, { ...OK, target: "https://b/", pushed: false, error }]);
    assert.strictEqual(out.exitCode, 1);
    assert.match(out.errors[0], /^https:\/\/b\/: .*654015___1.*b6p auth status --check/s);
  });

  it("is 1 when a target's publish failed, though its draft was pushed", () => {
    const out = describeDeploy([{ ...OK, publishedSha: null, publishError: "refused" }], false, [true]);
    assert.strictEqual(out.exitCode, 1);
    assert.match(out.errors[0], /did not publish it: refused/);
  });

  it("is 1 when a target was not pushed", () => {
    const out = describeDeploy([{ ...OK, pushed: false, commitSha: null, publishedSha: null }]);
    assert.strictEqual(out.exitCode, 1);
    assert.match(out.errors[0], /Nothing was pushed/);
  });

  it("is 1 for a snapshot target that published nothing, and for each build failure, with how to go on", () => {
    assert.strictEqual(describeDeploy([{ ...OK, publishedSha: null }], false, [true]).exitCode, 1);
    const blocked = describeDeploy([
      { ...OK, buildFastForward: { state: "blocked", blockedPaths: ["dist/app.js"], error: null } },
    ]);
    assert.strictEqual(blocked.exitCode, 1);
    assert.match(blocked.notices[0], /^https:\/\/a\/: To go on: .*dist\/app\.js/s);
    const incomplete = describeDeploy([
      { ...OK, buildIncomplete: { status: "BUSY", rawStatus: "BUSY", description: "busy" } },
    ]);
    assert.strictEqual(incomplete.exitCode, 1);
    const refused = describeDeploy(
      [{ ...OK, publishedSha: null, snapshotRefused: { reason: "too-old", serverVersion: "1", required: "2" } }],
      false,
      [true]
    );
    assert.match(refused.errors[0], /cannot snapshot, only push saves/);
    assert.strictEqual(describeDeploy([{ ...OK, buildError: "x", buildErrorKind: "request-failed" }]).exitCode, 1);
  });

  it("is 1 when core returned no results (bad config, already reported)", () => {
    assert.strictEqual(describeDeploy(null).exitCode, 1);
  });

  it("reports a switch to git per target, as a notice", () => {
    const out = describeDeploy([OK, { ...OK, target: "https://b/", switchedToGit: true }]);
    assert.strictEqual(out.notices.length, 1);
    assert.match(out.notices[0], /^https:\/\/b\/: .*one-way/);
    assert.strictEqual(out.exitCode, 0);
  });

  it("a plain-push target (no published sha, no error) is fine", () => {
    assert.strictEqual(describeDeploy([{ ...OK, publishedSha: null }]).exitCode, 0);
  });
});

describe("removeTempDir", () => {
  it("warns, and does not throw, when the cleanup fails", async () => {
    const warnings: string[] = [];
    await removeTempDir(
      "/tmp/x",
      () => Promise.reject(new Error("EBUSY")),
      (m) => warnings.push(m)
    );
    assert.strictEqual(warnings.length, 1);
    assert.match(warnings[0], /\/tmp\/x.*EBUSY/);
  });

  it("is silent when it works", async () => {
    const warnings: string[] = [];
    await removeTempDir(
      "/tmp/x",
      () => Promise.resolve(),
      (m) => warnings.push(m)
    );
    assert.deepStrictEqual(warnings, []);
  });
});

describe("type errors in a deploy", () => {
  const withTypeErrors: DeployTargetResult = {
    ...OK,
    typeCheckDiagnostics: 2,
    typeCheckErrors: [
      { file: "scripts/app.ts", line: 3, column: 5, code: 2345, message: "bad", severity: "WARNING" },
      { file: "scripts/x.ts", line: 1, column: 1, code: 2304, message: "no name", severity: "WARNING" },
    ],
  };

  it("are warnings by default: exit 0", () => {
    assert.strictEqual(describeDeploy([withTypeErrors]).exitCode, 0);
    assert.strictEqual(describeDeploy([withTypeErrors], false).exitCode, 0);
  });

  it("fail the deploy with failOnTypeErrors, naming the target", () => {
    const out = describeDeploy([OK, { ...withTypeErrors, target: "https://b/" }], true);
    assert.strictEqual(out.exitCode, 1);
    assert.match(out.errors[0], /https:\/\/b\/: .*2 diagnostic/);
  });

  it("a clean target is fine under failOnTypeErrors", () => {
    assert.strictEqual(describeDeploy([OK], true).exitCode, 0);
  });
});

describe("deployFailsOnTypeErrors", () => {
  it("is the flag, else the config's failOnTypeErrors: true", () => {
    assert.strictEqual(deployFailsOnTypeErrors(true, null), true);
    assert.strictEqual(deployFailsOnTypeErrors(undefined, '{"failOnTypeErrors":true}'), true);
    assert.strictEqual(deployFailsOnTypeErrors(undefined, '{"failOnTypeErrors":false}'), false);
    assert.strictEqual(deployFailsOnTypeErrors(undefined, '{"failOnTypeErrors":"yes"}'), false);
    assert.strictEqual(deployFailsOnTypeErrors(undefined, "{not json"), false);
    assert.strictEqual(deployFailsOnTypeErrors(undefined, null), false);
  });
});

describe("deploy config keys", () => {
  const base = { sourceRootPath: "./s", targets: [{ url: "https://a/", snapshot: true }] };

  it("accepts every known key", () => {
    const full = { ...base, author: "Jane <j@x>", message: "m", enableGit: true, failOnTypeErrors: false };
    assert.strictEqual(deployConfigKeyProblem(JSON.stringify(full)), null);
  });

  it("refuses externallyBuilt by name, saying it was removed and why", () => {
    const msg = deployConfigKeyProblem(JSON.stringify({ ...base, externallyBuilt: false })) ?? "";
    assert.match(msg, /"externallyBuilt"/);
    assert.match(msg, /removed in 1\.0\.0/);
    assert.match(msg, /Nothing was pushed/);
  });

  it("refuses any other unknown key, at the top level and in a target, the same way", () => {
    const msg =
      deployConfigKeyProblem(JSON.stringify({ ...base, snapshot: true, targets: [{ url: "u", snapshoot: true }] })) ??
      "";
    assert.match(msg, /"snapshot", "targets\[0\]\.snapshoot"/);
    assert.doesNotMatch(msg, /externallyBuilt/);
  });

  it("leaves JSON that is not an object to core", () => {
    assert.strictEqual(deployConfigKeyProblem("{not json"), null);
    assert.strictEqual(deployConfigKeyProblem("[]"), null);
  });

  it("planDeploy fails before anything else on an unknown key", async () => {
    const plan = await planDeploy(JSON.stringify({ ...base, externallyBuilt: true }), undefined, undefined, () =>
      Promise.reject(new Error("must not be asked"))
    );
    assert.strictEqual(plan.ok, false);
  });

  it("deploySnapshots reads each target's snapshot flag", () => {
    assert.deepStrictEqual(deploySnapshots(JSON.stringify({ targets: [{ snapshot: true }, {}] })), [true, false]);
    assert.deepStrictEqual(deploySnapshots(null), []);
  });
});
