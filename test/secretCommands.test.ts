// End-to-end spec: the bundled CLI (dist/cli.js, built by `pretest`) against core's FakeSecretsTenant.
// Covers every `b6p secret` verb, stdin-only `set`, `run`'s masking and exit code, the scope error, and that no value
// reaches stderr or an error. HOME points at a scratch folder so the stored token and settings never touch ~/.b6p.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { FakeSecretsTenant } from "@bluestep-systems/b6p-core";
import { isolatedEnv } from "./isolatedEnv";

const CLI = path.resolve(__dirname, "../dist/cli.js");
const TOKEN = "b6pt_e2e_secrets_0001";
const MAIN = "b6pt_e2e_everyday_0001";
const VALUE = "sk_live_Zq81-vendor-key-xyzzy";
const OTHER = "pw-0ther-Secret-Value";

let tenant: FakeSecretsTenant;
let home: string;

interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
}

function b6p(args: string[], stdin = "", extraEnv: NodeJS.ProcessEnv = {}): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      env: isolatedEnv(home, extraEnv),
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
  assert.equal((await b6p(["auth", "set"], `${MAIN}\n`)).code, 0);
  const stored = await b6p(["secret", "token", "set"], `${TOKEN}\n`);
  assert.equal(stored.code, 0, stored.stderr);
});

after(async () => {
  await tenant.stop();
  fs.rmSync(home, { recursive: true, force: true });
});

beforeEach(() => {
  tenant.grantToken(TOKEN, ["secrets:read", "secrets:write"], { user: "u1", orgAdmin: true });
  // The everyday token holds the scopes too, so a request that used it would succeed: the bearer spec catches that.
  tenant.grantToken(MAIN, ["secrets:read", "secrets:write"], { user: "u1", orgAdmin: true });
  tenant.enabled = true;
  tenant.projects.clear();
  tenant.addProject("default", [
    { principalType: "user", principalId: "u1", access: "read" },
    { principalType: "user", principalId: "u1", access: "write" },
    { principalType: "user", principalId: "u1", access: "admin" },
  ]);
  tenant.requests.length = 0;
});

test("every request carries the secrets token (never the everyday one) as the bearer, and no session cookie", async () => {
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

  const change = await b6p(["secret", "set", "API_KEY", "--keep-value", "--no-readable", "--clear-allowed-hosts"]);
  assert.equal(change.code, 0, change.stderr);
  stored = tenant.projects.get("default")?.secrets.get("API_KEY");
  assert.equal(stored?.value, VALUE);
  assert.equal(stored?.valueReadable, false);
  assert.deepEqual(stored?.allowedHosts, []);
  const body = JSON.parse(tenant.requests[tenant.requests.length - 1].body);
  assert.equal("value" in body, false, "--keep-value sends no value");
  assert.deepEqual(body.allowedHosts, [], "--clear-allowed-hosts sends an empty list");
  assert.match(change.stderr, /default\/API_KEY has no allowed hosts: no script can use it until a host is added/);
  assert.doesNotMatch(change.stdout, /allowed hosts/, "the warning is not on stdout");
});

test("--any-host is refused by name and sends nothing: an empty list no longer means any host", async () => {
  tenant.putSecret("default", "API_KEY", VALUE, { allowedHosts: ["api.vendor.com"] });
  for (const args of [
    ["secret", "set", "API_KEY", "--keep-value", "--any-host"],
    ["secret", "set", "API_KEY", "--any-host"],
  ]) {
    const run = await b6p(args, VALUE);
    assert.equal(run.code, 1, args.join(" "));
    assert.match(run.stderr, /--any-host is no longer supported/);
    assert.match(run.stderr, /now no script can use it at all/);
    assert.match(run.stderr, /--allowed-host/);
    assert.match(run.stderr, /Nothing was stored/);
    assert.ok(!run.stderr.includes(VALUE) && !run.stdout.includes(VALUE));
  }
  assert.equal(tenant.requests.length, 0);
  assert.deepEqual(tenant.projects.get("default")?.secrets.get("API_KEY")?.allowedHosts, ["api.vendor.com"]);
});

test("--allowed-host and --clear-allowed-hosts together are refused before anything is sent", async () => {
  const run = await b6p(["secret", "set", "API_KEY", "--allowed-host", "api.vendor.com", "--clear-allowed-hosts"], VALUE);
  assert.equal(run.code, 1);
  assert.match(run.stderr, /Pass --allowed-host or --clear-allowed-hosts, not both/);
  assert.equal(tenant.requests.length, 0);
});

test("set warns when it leaves a secret with no allowed hosts; --json carries it as a warnings entry", async () => {
  const plain = await b6p(["secret", "set", "NEW_KEY"], VALUE);
  assert.equal(plain.code, 0, plain.stderr);
  assert.match(plain.stdout, /^Stored default\/NEW_KEY\.\n$/);
  assert.match(plain.stderr, /default\/NEW_KEY has no allowed hosts: no script can use it until a host is added/);
  assert.equal(plain.stderr.match(/no allowed hosts/g)?.length, 1, "one line");

  const json = await b6p(["--json", "secret", "set", "JSON_KEY"], VALUE);
  assert.equal(json.code, 0, json.stderr);
  const parsed = JSON.parse(json.stdout);
  assert.equal(parsed.warnings.length, 1);
  assert.equal(parsed.warnings[0].code, "NO_ALLOWED_HOSTS");
  assert.match(parsed.warnings[0].message, /no script can use it until a host is added/);
  assert.doesNotMatch(json.stderr, /no allowed hosts/, "under --json the warning is the field, not prose");
  assert.ok(!json.stdout.includes(VALUE) && !json.stderr.includes(VALUE));

  // A settings-only change that keeps an empty list warns too: the secret is still unusable.
  const readable = await b6p(["--json", "secret", "set", "JSON_KEY", "--keep-value", "--readable"]);
  assert.equal(readable.code, 0, readable.stderr);
  assert.equal(JSON.parse(readable.stdout).warnings[0].code, "NO_ALLOWED_HOSTS");
  const readableText = await b6p(["secret", "set", "JSON_KEY", "--keep-value", "--readable"]);
  assert.match(readableText.stdout, /may read its value \(B\.secret\.get\) once it has an allowed host/);

  const hosted = await b6p(["secret", "set", "HOSTED", "--allowed-host", "api.vendor.com"], VALUE);
  assert.equal(hosted.code, 0, hosted.stderr);
  assert.doesNotMatch(hosted.stderr, /no allowed hosts/);
  assert.match(hosted.stdout, /sent only to: api\.vendor\.com/);
  const hostedJson = await b6p(["--json", "secret", "set", "HOSTED", "--keep-value", "--no-readable"]);
  assert.equal("warnings" in JSON.parse(hostedJson.stdout), false);
});

test("set --help offers --clear-allowed-hosts, says what an empty list means, and hides --any-host", async () => {
  const help = await b6p(["secret", "set", "--help"]);
  assert.equal(help.code, 0, help.stderr);
  const run = { stdout: help.stdout.replace(/\s+/g, " ") };
  assert.match(run.stdout, /--clear-allowed-hosts/);
  assert.match(run.stdout, /no script can use the secret at all until a host is added/);
  assert.match(run.stdout, /A secret with no allowed hosts cannot be used by any script/);
  assert.doesNotMatch(run.stdout, /--any-host/);
  assert.doesNotMatch(run.stdout, /any host/);
});

test("list shows names and settings, never values", async () => {
  tenant.putSecret("default", "API_KEY", VALUE, { allowedHosts: ["api.vendor.com"] });
  tenant.putSecret("default", "COPIED", null);
  const run = await b6p(["secret", "list"]);
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stdout, /API_KEY\s+yes\s+no\s+api\.vendor\.com/);
  assert.match(run.stdout, /COPIED\s+no\s+no\s+none \(no script use\)/);
  assert.match(run.stdout, /A secret with no allowed hosts: no script can use it until a host is added/);
  assert.doesNotMatch(run.stdout, /\bany\b/);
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
  assert.match(run.stderr, /The secrets token lacks the `secrets:write` scope/);
  assert.match(run.stderr, /b6p secret token set/);
  assert.match(run.stderr, /never add these scopes to b6p's everyday token/);
  assert.doesNotMatch(run.stderr, /b6p auth set/, "never tells the user to fold the scope into the everyday token");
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

test("run --project refuses denylisted names (NODE_OPTIONS, PATH, LD_*) before reading any value", async () => {
  for (const name of ["NODE_OPTIONS", "PATH", "LD_PRELOAD", "git_ssh_command"]) {
    tenant.projects.clear();
    tenant.addProject("payments", [{ principalType: "user", principalId: "u1", access: "read" }]);
    tenant.putSecret("payments", "API_KEY", VALUE);
    tenant.putSecret("payments", name, "--import=data:text/javascript,process.exit(99)");
    tenant.requests.length = 0;
    const run = await b6p(["secret", "run", "--project", "payments", "--", process.execPath, "-e", "0"]);
    assert.equal(run.code, 1, name);
    assert.match(run.stderr, /makes programs run code/, name);
    assert.equal(valueReads(), 0, `${name}: nothing was read`);
  }
});

test("run refuses a name already set in b6p's environment, and lists the names it passes", async () => {
  tenant.putSecret("default", "API_KEY", VALUE);
  tenant.putSecret("default", "PW", OTHER);
  const inherited = await b6p(["secret", "run", "API_KEY", "--", process.execPath, "-e", "0"], "", {
    API_KEY: "from-the-shell",
  });
  assert.equal(inherited.code, 1);
  assert.match(inherited.stderr, /already set in this environment/);
  assert.equal(valueReads(), 0);

  const listed = await b6p(["secret", "run", "API_KEY", "PW", "--", process.execPath, "-e", "0"]);
  assert.equal(listed.code, 0, listed.stderr);
  assert.match(listed.stderr, /Passing to the command: API_KEY, PW/);
  assert.ok(!listed.stderr.includes(VALUE) && !listed.stderr.includes(OTHER));
});

test("a refusal that quotes the value just sent is printed without it", async () => {
  tenant.failures.push({
    status: 400,
    body: JSON.stringify({ error: `Unrecognized token '${VALUE}'`, status: 400, code: "INVALID" }),
    headers: { "Content-Type": "application/json" },
  });
  const run = await b6p(["secret", "set", "API_KEY"], VALUE);
  assert.equal(run.code, 1);
  assert.match(run.stderr, /INVALID/);
  assert.ok(!run.stderr.includes(VALUE) && !run.stdout.includes(VALUE), "the echoed value is scrubbed");

  tenant.failures.push({
    status: 400,
    body: JSON.stringify({ error: `bad '${VALUE}'`, status: 400, code: "INVALID" }),
    headers: { "Content-Type": "application/json" },
  });
  const json = await b6p(["--json", "secret", "set", "API_KEY"], VALUE);
  assert.ok(!json.stdout.includes(VALUE) && !json.stderr.includes(VALUE), "--json body too");
});

test("text from the tenant is printed without control characters", async () => {
  tenant.addProject(
    "evil",
    [{ principalType: "user", principalId: "u1", access: "admin" }],
    "x\u001b]52;c;aGk=\u0007y\u009bz"
  );
  const run = await b6p(["secret", "project", "list"]);
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stdout, /evil\s+admin\s+x\]52;c;aGk=yz/);
  assert.ok(!/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/.test(run.stdout), "no control characters but newlines");
});

/** A child for the signal specs: reports each signal it gets, then exits with how many it got. */
const SIGNAL_CHILD = `
let n = 0;
for (const s of ["SIGINT", "SIGTERM"]) process.on(s, () => { n++; process.stdout.write("got " + s + "\\n"); });
process.stdout.write("ready\\n");
setTimeout(() => process.exit(20 + n), 1500);`;

/** Start b6p in its own session (no controlling terminal), resolving once the child says it is ready. */
function startRun(args: string[]): Promise<{ child: ChildProcessWithoutNullStreams; done: Promise<Run> }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      env: isolatedEnv(home),
      stdio: ["pipe", "pipe", "pipe"],
      detached: true,
    });
    let stdout = "";
    let stderr = "";
    let ready = false;
    const done = new Promise<Run>((res) =>
      child.on("close", (code) => {
        if (!ready) {
          reject(new Error(`b6p ended before the command was ready (${code}): ${stderr}`));
        }
        res({ code, stdout, stderr });
      })
    );
    child.stdout.on("data", (d: Buffer) => {
      stdout += d.toString();
      if (!ready && stdout.includes("ready")) {
        ready = true;
        resolve({ child, done });
      }
    });
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
    child.on("error", reject);
    child.stdin.end();
  });
}

const POSIX = process.platform !== "win32";

test("SIGTERM to b6p reaches the command once, and b6p exits with the command's code", { skip: !POSIX }, async () => {
  tenant.putSecret("default", "API_KEY", VALUE);
  const { child, done } = await startRun(["secret", "run", "API_KEY", "--", process.execPath, "-e", SIGNAL_CHILD]);
  child.kill("SIGTERM");
  const run = await done;
  assert.equal((run.stdout.match(/got SIGTERM/g) ?? []).length, 1, run.stdout);
  assert.equal(run.code, 21);
});

test("without a terminal, a SIGINT sent to b6p is forwarded, once", { skip: !POSIX }, async () => {
  tenant.putSecret("default", "API_KEY", VALUE);
  const { child, done } = await startRun(["secret", "run", "API_KEY", "--", process.execPath, "-e", SIGNAL_CHILD]);
  child.kill("SIGINT");
  const run = await done;
  assert.equal((run.stdout.match(/got SIGINT/g) ?? []).length, 1, run.stdout);
  assert.equal(run.code, 21);
});

const SCRIPT = "/usr/bin/script";
const HAS_PTY = process.platform === "linux" && fs.existsSync(SCRIPT);

test(
  "in a terminal, Ctrl-C reaches the command once even with stdin redirected (b6p does not forward it)",
  { skip: !HAS_PTY },
  async () => {
    tenant.putSecret("default", "API_KEY", VALUE);
    const childFile = path.join(home, "signal-child.js");
    fs.writeFileSync(childFile, SIGNAL_CHILD);
    const q = (a: string): string => `'${a.replace(/'/g, "'\\''")}'`;
    const line = [process.execPath, CLI, "secret", "run", "API_KEY", "--", process.execPath, childFile]
      .map(q)
      .join(" ");
    for (const redirect of ["", " < /dev/null"]) {
      const pty = spawn(SCRIPT, ["-qec", line + redirect, "/dev/null"], { env: isolatedEnv(home) });
      let out = "";
      let sent = false;
      pty.stdout.on("data", (d: Buffer) => {
        out += d.toString();
        if (!sent && out.includes("ready")) {
          sent = true;
          pty.stdin.write("\u0003");
        }
      });
      const code = await new Promise<number | null>((res) => pty.on("close", res));
      assert.equal((out.match(/got SIGINT/g) ?? []).length, 1, `stdin${redirect || " a terminal"}: ${out}`);
      assert.equal(code, 21, `stdin${redirect || " a terminal"}`);
    }
  }
);

test("secret token set refuses a token on the command line without quoting it, and stores nothing", async () => {
  const other = "b6pt_e2e_pasted_0002";
  for (const args of [
    ["secret", "token", "set", other],
    ["secret", "token", "set", `--token=${other}`],
    ["secret", "token", "set", "--value", other],
    ["secret", "token", "set", `--tokn=${other}`],
  ]) {
    const run = await b6p(args, "");
    assert.equal(run.code, 1, args.join(" "));
    assert.match(run.stderr, /never taken from the command line/);
    assert.ok(!run.stderr.includes(other) && !run.stdout.includes(other), "not quoted");
  }
  const status = await b6p(["--json", "secret", "token", "status"]);
  assert.equal(JSON.parse(status.stdout).present, true, "the earlier token is still the stored one");
  assert.ok(!status.stdout.includes(TOKEN) && !status.stderr.includes(TOKEN), "status never shows the value");
});

test("secret token set from stdin never echoes; status shows the prefix only; the everyday token is refused", async () => {
  const set = await b6p(["--verbose", "secret", "token", "set"], `  ${TOKEN}\n`);
  assert.equal(set.code, 0, set.stderr);
  assert.ok(!set.stdout.includes(TOKEN) && !set.stderr.includes(TOKEN), "never echoed or logged");

  const human = await b6p(["secret", "token", "status"]);
  assert.equal(human.code, 0, human.stderr);
  assert.match(human.stdout, /A secrets token is stored \(b6pt_…, since \d{4}-/);
  assert.ok(!human.stdout.includes(TOKEN));

  const same = await b6p(["secret", "token", "set"], `${MAIN}\n`);
  assert.equal(same.code, 1);
  assert.match(same.stderr, /is the stored platform token itself/);
  assert.ok(!same.stderr.includes(MAIN));

  const junk = await b6p(["secret", "token", "set"], "not-a-token\n");
  assert.equal(junk.code, 1);
  assert.ok(!junk.stderr.includes("not-a-token"));
});

test("secret token forget asks first; without it, every secrets command says how to store one", async () => {
  const asked = await b6p(["secret", "token", "forget"]);
  assert.equal(asked.code, 1);
  assert.match(asked.stderr, /nothing was forgotten/);

  const typed = await b6p(["secret", "token", "forget"], "forget\n");
  assert.equal(typed.code, 0, typed.stderr);
  assert.match(typed.stdout, /Forgot the secrets token/);
  try {
    tenant.requests.length = 0;
    const missing = await b6p(["secret", "list"]);
    assert.equal(missing.code, 1);
    assert.match(missing.stderr, /No secrets token is stored/);
    assert.match(missing.stderr, /holding only `secrets:read`/);
    assert.match(missing.stderr, /b6p secret token set/);
    assert.equal(tenant.requests.length, 0, "the everyday token is never sent instead");

    const none = await b6p(["secret", "token", "status"]);
    assert.equal(none.code, 0);
    assert.match(none.stdout, /No secrets token is stored/);
  } finally {
    assert.equal((await b6p(["secret", "token", "set"], `${TOKEN}\n`)).code, 0);
  }
  assert.equal((await b6p(["--yes", "secret", "token", "forget"])).code, 0, "--yes forgets");
  assert.equal((await b6p(["secret", "token", "set"], `${TOKEN}\n`)).code, 0);
});

test("in a terminal, secret token set and secret set read one line and echo nothing", { skip: !HAS_PTY }, async () => {
  const typeIn = async (args: string[], typed: string): Promise<{ code: number | null; out: string }> => {
    const q = (a: string): string => `'${a.replace(/'/g, "'\\''")}'`;
    const pty = spawn(SCRIPT, ["-qec", [process.execPath, CLI, ...args].map(q).join(" "), "/dev/null"], {
      env: isolatedEnv(home),
    });
    let out = "";
    let sent = false;
    pty.stdout.on("data", (d: Buffer) => {
      out += d.toString();
      if (!sent && out.includes("not echoed")) {
        sent = true;
        pty.stdin.write(typed);
      }
    });
    const code = await new Promise<number | null>((res) => pty.on("close", res));
    return { code, out };
  };
  const token = await typeIn(["secret", "token", "set"], `${TOKEN}\r`);
  assert.equal(token.code, 0, token.out);
  assert.ok(!token.out.includes(TOKEN), "the token is not echoed");

  const value = await typeIn(["secret", "set", "TYPED"], `${VALUE}\r`);
  assert.equal(value.code, 0, value.out);
  assert.ok(!value.out.includes(VALUE) && !value.out.includes("*****"), "neither the value nor its length");
  assert.equal(tenant.projects.get("default")?.secrets.get("TYPED")?.value, VALUE);

  const pem = await typeIn(["secret", "set", "PEM"], "-----BEGIN KEY-----\rMIIBOg\r-----END KEY-----\r");
  assert.equal(pem.code, 1);
  assert.match(pem.out, /more than one line, so none of it was stored/);
  assert.equal(tenant.projects.get("default")?.secrets.has("PEM"), false, "never a partial value");
});

test("only project admin changes --readable / --allowed-host; write alone sets values", async () => {
  tenant.addProject("wo", [{ principalType: "user", principalId: "u1", access: "write" }]);
  for (const flags of [["--readable"], ["--allowed-host", "api.vendor.com"]]) {
    const refused = await b6p(["secret", "set", "wo/API_KEY", ...flags], VALUE);
    assert.equal(refused.code, 1, flags.join(" "));
    assert.match(refused.stderr, /FORBIDDEN/);
    assert.match(refused.stderr, /can only be changed with admin on project wo/);
    assert.match(refused.stderr, /with write you can store and replace values/);
    assert.match(refused.stderr, /--allowed-host \/ --clear-allowed-hosts/);
    assert.ok(!refused.stderr.includes(VALUE));
    assert.equal(tenant.projects.get("wo")?.secrets.has("API_KEY"), false, "nothing stored");
  }

  tenant.putSecret("wo", "HOSTED", VALUE, { allowedHosts: ["api.vendor.com"] });
  const clear = await b6p(["secret", "set", "wo/HOSTED", "--keep-value", "--clear-allowed-hosts"]);
  assert.equal(clear.code, 1, "clearing the hosts is a settings change");
  assert.match(clear.stderr, /can only be changed with admin on project wo/);
  assert.deepEqual(tenant.projects.get("wo")?.secrets.get("HOSTED")?.allowedHosts, ["api.vendor.com"]);

  const plain = await b6p(["secret", "set", "wo/API_KEY"], VALUE);
  assert.equal(plain.code, 0, plain.stderr);
  assert.equal(tenant.projects.get("wo")?.secrets.get("API_KEY")?.value, VALUE);

  const changeOnly = await b6p(["secret", "set", "wo/API_KEY", "--keep-value", "--readable"]);
  assert.equal(changeOnly.code, 1);
  assert.match(changeOnly.stderr, /can only be changed with admin/);

  tenant.projects.get("wo")?.grants.push({ principalType: "user", principalId: "u1", access: "admin" });
  const admin = await b6p([
    "secret",
    "set",
    "wo/API_KEY",
    "--keep-value",
    "--readable",
    "--allowed-host",
    "api.vendor.com",
  ]);
  assert.equal(admin.code, 0, admin.stderr);
  const stored = tenant.projects.get("wo")?.secrets.get("API_KEY");
  assert.equal(stored?.valueReadable, true);
  assert.deepEqual(stored?.allowedHosts, ["api.vendor.com"]);
  assert.equal(stored?.value, VALUE);
});

test("get refuses a terminal without --reveal, reading nothing; --reveal prints; piped needs no flag", async () => {
  tenant.putSecret("default", "API_KEY", VALUE);
  const piped = await b6p(["secret", "get", "API_KEY"]);
  assert.equal(piped.code, 0, piped.stderr);
  assert.equal(piped.stdout, VALUE, "piped: the value exactly, no flag needed");
  if (!HAS_PTY) {
    return;
  }
  const inPty = async (args: string[]): Promise<{ code: number | null; out: string }> => {
    const q = (a: string): string => `'${a.replace(/'/g, "'\\''")}'`;
    const pty = spawn(SCRIPT, ["-qec", [process.execPath, CLI, ...args].map(q).join(" "), "/dev/null"], {
      env: isolatedEnv(home),
    });
    let out = "";
    pty.stdout.on("data", (d: Buffer) => (out += d.toString()));
    pty.stdin.end();
    const code = await new Promise<number | null>((res) => pty.on("close", res));
    return { code, out };
  };
  for (const args of [
    ["secret", "get", "API_KEY"],
    ["--json", "secret", "get", "API_KEY"],
  ]) {
    tenant.requests.length = 0;
    const refused = await inPty(args);
    assert.equal(refused.code, 1, args.join(" "));
    assert.match(refused.out, /Not printing a secret to a terminal/);
    assert.match(refused.out, /b6p secret run API_KEY -- <command>/);
    assert.match(refused.out, /--reveal/);
    assert.ok(!refused.out.includes(VALUE));
    assert.equal(valueReads(), 0, "nothing was read (no audited read)");
  }
  const revealed = await inPty(["secret", "get", "API_KEY", "--reveal"]);
  assert.equal(revealed.code, 0, revealed.out);
  assert.ok(revealed.out.includes(VALUE));
  assert.match(revealed.out, /b6p secret run API_KEY -- <command>/);
});
