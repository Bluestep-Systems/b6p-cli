// End-to-end spec: the bundled CLI (dist/cli.js, built by `pretest`) against core's FakeSecretsTenant.
// Covers every `b6p secret` verb, stdin-only `set`, `run`'s masking and exit code, the scope error, and that no value
// reaches stderr or an error. HOME points at a scratch folder so the stored token and settings never touch ~/.b6p.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { FakeSecretsTenant } from "@bluestep-systems/b6p-core";
import { isolatedEnv } from "./isolatedEnv";

const CLI = path.resolve(__dirname, "../dist/cli.js");
const TOKEN = "b6pt_e2e_secrets_0001";
const VALUE = "sk_live_Zq81-vendor-key-xyzzy";
const OTHER = "pw-0ther-Secret-Value";

let tenant: FakeSecretsTenant;
let home: string;

interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
}

function b6p(args: string[], stdin = ""): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      env: isolatedEnv(home),
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(stdin);
  });
}

function valueReads(): number {
  return tenant.requests.filter((r) => r.path.endsWith("/value")).length;
}

before(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "b6p-cli-secrets-"));
  tenant = await FakeSecretsTenant.start();
  assert.equal((await b6p(["config", "set", "secretsHost", tenant.url])).code, 0);
  assert.equal((await b6p(["auth", "set"], `${TOKEN}\n`)).code, 0);
});

after(async () => {
  await tenant.stop();
  fs.rmSync(home, { recursive: true, force: true });
});

beforeEach(() => {
  tenant.grantToken(TOKEN, ["secrets:read", "secrets:write"], { user: "u1", orgAdmin: true });
  tenant.enabled = true;
  tenant.projects.clear();
  tenant.addProject("default", [
    { principalType: "user", principalId: "u1", access: "read" },
    { principalType: "user", principalId: "u1", access: "write" },
    { principalType: "user", principalId: "u1", access: "admin" },
  ]);
  tenant.requests.length = 0;
});

test("every request carries the stored token as the bearer and no session cookie", async () => {
  tenant.putSecret("default", "API_KEY", VALUE);
  const run = await b6p(["secret", "list"]);
  assert.equal(run.code, 0, run.stderr);
  assert.ok(tenant.requests.length > 0);
  for (const r of tenant.requests) {
    assert.equal(r.authorization, `Bearer ${TOKEN}`);
    assert.equal(r.cookie, undefined);
  }
});

test("project list, create and rm", async () => {
  const created = await b6p(["secret", "project", "create", "payments", "--description", "Card vendor"]);
  assert.equal(created.code, 0, created.stderr);
  assert.match(created.stdout, /Created project payments; you have admin on it/);

  const listed = await b6p(["secret", "project", "list"]);
  assert.equal(listed.code, 0, listed.stderr);
  assert.match(listed.stdout, /NAME\s+ACCESS\s+DESCRIPTION/);
  assert.match(listed.stdout, /payments\s+admin\s+Card vendor/);

  const json = await b6p(["--json", "secret", "project", "list"]);
  const names = JSON.parse(json.stdout).projects.map((p: { name: string }) => p.name);
  assert.deepEqual(names.sort(), ["default", "payments"]);

  tenant.putSecret("payments", "K", "v");
  const refused = await b6p(["secret", "project", "rm", "payments"]);
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /CONFLICT/);
  assert.match(refused.stderr, /b6p secret rm payments\/<name>/);

  tenant.projects.get("payments")?.secrets.clear();
  const removed = await b6p(["secret", "project", "rm", "payments"]);
  assert.equal(removed.code, 0, removed.stderr);
  assert.equal(tenant.projects.has("payments"), false);
});

test("set reads the value from stdin only, strips one newline, and never echoes it", async () => {
  const run = await b6p(["--verbose", "secret", "set", "API_KEY"], `${VALUE}\n`);
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stdout, /Stored default\/API_KEY/);
  assert.equal(tenant.projects.get("default")?.secrets.get("API_KEY")?.value, VALUE);
  assert.ok(!run.stdout.includes(VALUE) && !run.stderr.includes(VALUE), "the value is never printed or logged");

  const kept = await b6p(["secret", "set", "--keep-newline", "NL"], "line\n");
  assert.equal(kept.code, 0, kept.stderr);
  assert.equal(tenant.projects.get("default")?.secrets.get("NL")?.value, "line\n");
});

test("set refuses a value on the command line without quoting it, and sends nothing", async () => {
  for (const args of [
    ["secret", "set", "API_KEY", VALUE],
    ["secret", "set", "API_KEY", `--value=${VALUE}`],
    ["secret", "set", "API_KEY", "--value", VALUE],
    ["secret", "set", "API_KEY", `--valeu=${VALUE}`],
  ]) {
    const run = await b6p(args, `${OTHER}\n`);
    assert.equal(run.code, 1, args.join(" "));
    assert.match(run.stderr, /never taken from the command line/);
    assert.ok(!run.stderr.includes(VALUE) && !run.stdout.includes(VALUE), `${args.length}: the value is not quoted`);
  }
  assert.equal(tenant.requests.length, 0);
});

test("set with nothing on stdin stores nothing", async () => {
  const run = await b6p(["secret", "set", "EMPTY"], "");
  assert.equal(run.code, 1);
  assert.match(run.stderr, /no value on stdin/);
  assert.equal(tenant.requests.length, 0);
});

test("set --readable / --allowed-host, and --keep-value changes only those", async () => {
  const first = await b6p(["secret", "set", "API_KEY", "--allowed-host", "api.vendor.com", "--readable"], VALUE);
  assert.equal(first.code, 0, first.stderr);
  let stored = tenant.projects.get("default")?.secrets.get("API_KEY");
  assert.equal(stored?.valueReadable, true);
  assert.deepEqual(stored?.allowedHosts, ["api.vendor.com"]);

  const change = await b6p(["secret", "set", "API_KEY", "--keep-value", "--no-readable", "--any-host"]);
  assert.equal(change.code, 0, change.stderr);
  stored = tenant.projects.get("default")?.secrets.get("API_KEY");
  assert.equal(stored?.value, VALUE);
  assert.equal(stored?.valueReadable, false);
  assert.deepEqual(stored?.allowedHosts, []);
  const body = JSON.parse(tenant.requests[tenant.requests.length - 1].body);
  assert.equal("value" in body, false, "--keep-value sends no value");
});

test("list shows names and settings, never values", async () => {
  tenant.putSecret("default", "API_KEY", VALUE, { allowedHosts: ["api.vendor.com"] });
  tenant.putSecret("default", "COPIED", null);
  const run = await b6p(["secret", "list"]);
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stdout, /API_KEY\s+yes\s+no\s+api\.vendor\.com/);
  assert.match(run.stdout, /COPIED\s+no\s+no\s+any/);
  assert.ok(!run.stdout.includes(VALUE));

  const json = await b6p(["--json", "secret", "list"]);
  const parsed = JSON.parse(json.stdout);
  assert.equal(parsed.project, "default");
  assert.equal(parsed.secrets.length, 2);
  assert.ok(!json.stdout.includes(VALUE));
});

test("get prints the value alone to stdout (no newline when piped), and --json as a field", async () => {
  tenant.putSecret("default", "API_KEY", VALUE);
  const run = await b6p(["secret", "get", "API_KEY"]);
  assert.equal(run.code, 0, run.stderr);
  assert.equal(run.stdout, VALUE);
  assert.ok(!run.stderr.includes(VALUE));

  const json = await b6p(["--json", "secret", "get", "default/API_KEY"]);
  assert.deepEqual(JSON.parse(json.stdout), { project: "default", name: "API_KEY", value: VALUE });
});

test("get of a secret with no value says how to set it", async () => {
  tenant.putSecret("default", "COPIED", null);
  const run = await b6p(["secret", "get", "COPIED"]);
  assert.equal(run.code, 1);
  assert.match(run.stderr, /NOT_SET/);
  assert.match(run.stderr, /b6p secret set default\/COPIED/);
});

test("a token without the scope: the error names it and how to get it", async () => {
  tenant.grantToken(TOKEN, ["secrets:read"], { user: "u1" });
  const run = await b6p(["secret", "set", "API_KEY"], VALUE);
  assert.equal(run.code, 1);
  assert.match(run.stderr, /lacks the `secrets:write` scope/);
  assert.match(run.stderr, /b6p auth set/);
  assert.ok(!run.stderr.includes(VALUE), "the value is not in the error");

  const json = await b6p(["--json", "secret", "set", "API_KEY"], VALUE);
  const body = JSON.parse(json.stdout);
  assert.equal(body.code, "SCOPE_MISSING");
  assert.equal(body.scope, "secrets:write");
});

test("a tenant without secrets switched on", async () => {
  tenant.enabled = false;
  const run = await b6p(["secret", "list"]);
  assert.equal(run.code, 1);
  assert.match(run.stderr, /true super user/);
});

test("--host overrides the setting, and an empty --host is refused", async () => {
  const wrong = await b6p(["secret", "list", "--host", "http://example.com"]);
  assert.equal(wrong.code, 1);
  assert.match(wrong.stderr, /https is required/);
  assert.equal(tenant.requests.length, 0);

  const empty = await b6p(["secret", "list", "--host", " "]);
  assert.equal(empty.code, 1);
  assert.match(empty.stderr, /--host is empty/);

  const right = await b6p(["secret", "list", "--host", tenant.url]);
  assert.equal(right.code, 0, right.stderr);
});

test("rm asks first: without a terminal or the flag nothing is deleted; --yes alone never deletes", async () => {
  tenant.putSecret("default", "API_KEY", VALUE);
  const asked = await b6p(["secret", "rm", "API_KEY"]);
  assert.equal(asked.code, 1);
  assert.match(asked.stderr, /nothing was deleted/);
  const yes = await b6p(["--yes", "secret", "rm", "API_KEY"]);
  assert.equal(yes.code, 1);
  assert.ok(tenant.projects.get("default")?.secrets.has("API_KEY"));

  const typed = await b6p(["secret", "rm", "API_KEY"], "API_KEY\n");
  assert.equal(typed.code, 0, typed.stderr);
  assert.equal(tenant.projects.get("default")?.secrets.has("API_KEY"), false);

  tenant.putSecret("default", "OTHER", OTHER);
  const flagged = await b6p(["secret", "rm", "OTHER", "--confirm-delete"]);
  assert.equal(flagged.code, 0, flagged.stderr);
  assert.match(flagged.stdout, /Deleted default\/OTHER/);
});

test("grant: give levels, list them, revoke them", async () => {
  const given = await b6p(["secret", "grant", "default", "--script", "530021___7", "--read", "--write"]);
  assert.equal(given.code, 0, given.stderr);
  assert.match(given.stdout, /Granted script 530021___7 read, write on project default/);
  assert.match(given.stdout, /every library it imports/);

  const listed = await b6p(["secret", "grant", "default"]);
  assert.equal(listed.code, 0, listed.stderr);
  assert.match(listed.stdout, /script\s+530021___7\s+read,write/);
  assert.match(listed.stdout, /user\s+u1\s+read,write,admin/);

  const json = await b6p(["--json", "secret", "grant", "default"]);
  assert.equal(JSON.parse(json.stdout).grants.length, 5);

  const both = await b6p(["secret", "grant", "default", "--script", "530021___7", "--revoke", "--read"]);
  assert.equal(both.code, 1);
  assert.match(both.stderr, /takes no --read/);

  const revoked = await b6p(["secret", "grant", "default", "--script", "530021___7", "--revoke"]);
  assert.equal(revoked.code, 0, revoked.stderr);
  assert.equal(tenant.projects.get("default")?.grants.length, 3);
});

/**
 * A child program for `run`: prints the named variables' values in pieces (the value split across separate writes,
 * with pauses, so the masking has to join chunks), on stdout and stderr, then exits with `code`.
 */
function childScript(names: string[], code: number): string[] {
  const src = `
const names = ${JSON.stringify(names)};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  for (const n of names) {
    const v = process.env[n] ?? "<unset>";
    process.stdout.write("out " + n + "=" + v.slice(0, 5));
    await sleep(40);
    process.stdout.write(v.slice(5) + "\\n");
    process.stderr.write("err " + n + "=" + v + "\\n");
  }
  process.exit(${code});
})();`;
  return [process.execPath, "-e", src];
}

test("run passes named secrets to the child's environment, masks them across chunks, and keeps its exit code", async () => {
  tenant.putSecret("default", "API_KEY", VALUE);
  tenant.addProject("payments", [{ principalType: "user", principalId: "u1", access: "read" }]);
  tenant.putSecret("payments", "PW", OTHER);
  const run = await b6p(["secret", "run", "API_KEY", "payments/PW", "--", ...childScript(["API_KEY", "PW"], 7)]);
  assert.equal(run.code, 7, run.stderr);
  assert.match(run.stdout, /out API_KEY=\*\*\*\n/);
  assert.match(run.stdout, /out PW=\*\*\*\n/);
  assert.match(run.stderr, /err API_KEY=\*\*\*\n/);
  assert.match(run.stderr, /err PW=\*\*\*\n/);
  for (const v of [VALUE, OTHER]) {
    assert.ok(!run.stdout.includes(v) && !run.stderr.includes(v), "no value in the output");
  }
});

test("run --project passes every secret with a value", async () => {
  tenant.putSecret("default", "API_KEY", VALUE);
  tenant.putSecret("default", "PW", OTHER);
  tenant.putSecret("default", "COPIED", null);
  const run = await b6p([
    "secret",
    "run",
    "--project",
    "default",
    "--",
    ...childScript(["API_KEY", "PW", "COPIED"], 0),
  ]);
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stdout, /out API_KEY=\*\*\*/);
  assert.match(run.stdout, /out PW=\*\*\*/);
  assert.match(run.stdout, /out COPIED=<unse/);
  assert.match(run.stderr, /default\/COPIED has no value in this tenant; it is not passed/);
});

test("run refuses a name that is not an environment variable name, before reading any value", async () => {
  tenant.putSecret("default", "api-key", VALUE);
  const run = await b6p(["secret", "run", "api-key", "--", process.execPath, "-e", "0"]);
  assert.equal(run.code, 1);
  assert.match(run.stderr, /cannot be passed: an environment variable name/);
  assert.equal(valueReads(), 0);
});

test("run refuses two secrets with one name, a missing --, and a program that does not exist", async () => {
  tenant.addProject("payments", [{ principalType: "user", principalId: "u1", access: "read" }]);
  const clash = await b6p(["secret", "run", "KEY", "payments/KEY", "--", process.execPath, "-e", "0"]);
  assert.equal(clash.code, 1);
  assert.match(clash.stderr, /would both be KEY/);

  const noDashes = await b6p(["secret", "run", "KEY"]);
  assert.equal(noDashes.code, 1);
  assert.match(noDashes.stderr, /Put the command after --/);
  assert.equal(valueReads(), 0);

  tenant.putSecret("default", "API_KEY", VALUE);
  const missing = await b6p(["secret", "run", "API_KEY", "--", "b6p-no-such-program-xyz"]);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /Could not start b6p-no-such-program-xyz: ENOENT/);
  assert.ok(!missing.stderr.includes(VALUE));
});

test("run without read access fails before the command starts", async () => {
  tenant.addProject("locked", [{ principalType: "user", principalId: "u1", access: "write" }]);
  tenant.putSecret("locked", "K", VALUE);
  const marker = path.join(home, "ran");
  const run = await b6p([
    "secret",
    "run",
    "locked/K",
    "--",
    process.execPath,
    "-e",
    `require("fs").writeFileSync(${JSON.stringify(marker)}, "x")`,
  ]);
  assert.equal(run.code, 1);
  assert.match(run.stderr, /FORBIDDEN/);
  assert.match(run.stderr, /--read/);
  assert.equal(fs.existsSync(marker), false);
});
