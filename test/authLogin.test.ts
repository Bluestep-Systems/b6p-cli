// End-to-end spec for `b6p auth login`, `logout`, `refresh`, `status` and the renewal before gateway commands: the
// bundled CLI (dist/cli.js) against core's FakeGateway, which serves the device sign-in routes. Every test gets a
// throwaway HOME, so the stored token, settings and renewal state never touch the real ~/.b6p. Tokens are synthetic.
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { FakeGateway } from "@bluestep-systems/b6p-core";
import { isolatedEnv } from "./isolatedEnv";

const CLI = path.resolve(__dirname, "../dist/cli.js");
const PKG_VERSION = (
  JSON.parse(fs.readFileSync(path.resolve(__dirname, "../package.json"), "utf8")) as { version: string }
).version;
const DAY = 24 * 60 * 60 * 1_000;

let gateway: FakeGateway;
let home: string;

interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
}

interface Started {
  child: ChildProcess;
  done: Promise<Run>;
  stderr(): string;
}

function start(args: string[], stdin = "", env: NodeJS.ProcessEnv = {}): Started {
  const child = spawn(process.execPath, [CLI, ...args], {
    // No display and no SSH: a browser could be opened, but stdin is a pipe, so b6p prints the address.
    env: isolatedEnv(home, { DISPLAY: "", WAYLAND_DISPLAY: "", SSH_CONNECTION: "", SSH_TTY: "", BROWSER: "", ...env }),
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout?.on("data", (d: Buffer) => (stdout += d.toString()));
  child.stderr?.on("data", (d: Buffer) => (stderr += d.toString()));
  const done = new Promise<Run>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
  child.stdin?.end(stdin);
  return { child, done, stderr: () => stderr };
}

function b6p(args: string[], stdin = ""): Promise<Run> {
  return start(args, stdin).done;
}

async function waitFor(what: string, cond: () => boolean, ms = 10_000): Promise<void> {
  const until = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > until) {
      throw new Error(`Timed out waiting for ${what}`);
    }
    await new Promise((r) => setTimeout(r, 25));
  }
}

/**
 * Run `b6p auth login` (plus `args`), wait for it to start a sign-in, then let `steer` allow, deny or expire it.
 */
async function login(steer: (g: FakeGateway) => void, args: string[] = [], on: FakeGateway = gateway): Promise<Run> {
  const before = on.deviceLogins.length;
  const run = start(["auth", "login", ...args]);
  await waitFor("the sign-in to start", () => on.deviceLogins.length > before || run.child.exitCode !== null);
  if (on.deviceLogins.length > before) {
    steer(on);
  }
  return run.done;
}

async function status(): Promise<Record<string, unknown> & { signIn: Record<string, unknown> }> {
  const r = await b6p(["--json", "auth", "status"]);
  assert.equal(r.code, 0, r.stderr);
  return JSON.parse(r.stdout);
}

async function storedToken(): Promise<string> {
  // The header helper is the one place b6p prints the stored token; stdout is a pipe here, so it answers.
  const r = await b6p(["auth", "mcp-headers"]);
  assert.equal(r.code, 0, r.stderr);
  return (JSON.parse(r.stdout) as { Authorization: string }).Authorization.replace(/^Bearer /, "");
}

beforeEach(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "b6p-cli-login-"));
  gateway = await FakeGateway.start();
  gateway.deviceLoginInterval = 1;
  assert.equal((await b6p(["config", "set", "gatewayUrl", gateway.url])).code, 0);
});

afterEach(async () => {
  await gateway.stop();
  fs.rmSync(home, { recursive: true, force: true });
});

test("login: code and address on stderr, approved in the browser, signed in and stored", async () => {
  const r = await login((g) => g.approveDeviceLogin());
  assert.equal(r.code, 0, r.stderr);
  const host = new URL(gateway.url).host;
  const userCode = gateway.deviceLogins[0].userCode;
  assert.match(r.stderr, new RegExp(`! First copy your one-time code: ${userCode}`));
  assert.match(r.stderr, /Open this URL in a browser on any device to continue:/);
  assert.ok(r.stderr.includes(`  ${gateway.url}/device`), "the plain /device address");
  assert.ok(
    !r.stderr.includes(`device?`) && !r.stderr.includes(`/device/${userCode}`),
    "the code is never in the address"
  );
  assert.doesNotMatch(r.stderr, /Press Enter/, "no Enter prompt without a terminal");
  assert.ok(r.stderr.includes(`✓ Signed in to ${host} as ada@example.test`), r.stderr);
  assert.match(r.stderr, /✓ Token "b6p on .+" stored\./);
  assert.match(r.stderr, /It expires \d{4}-\d{2}-\d{2} and renews itself while you use b6p\./);
  assert.equal(r.stdout, "", "nothing on stdout without --json, and never the token");
  assert.doesNotMatch(r.stderr, /b6p_g_[0-9a-f]/, "the token never reaches stderr");

  const request = gateway.deviceLogins[0].request;
  assert.equal(request.client, "b6p");
  assert.equal(request.clientVersion, PKG_VERSION, "the confirm page names this b6p's version");
  assert.equal(typeof request.host, "string");

  const s = await status();
  assert.equal(s.authenticated, true);
  assert.equal(s.method, "login");
  assert.deepEqual(s.account, { name: "Ada Lovelace", login: "ada@example.test" });
  assert.match(String(s.alias), /^b6p on /);
  const human = await b6p(["auth", "status"]);
  assert.match(human.stderr, /✓ Signed in as ada@example\.test \(browser sign-in\)/);
  assert.match(human.stderr, /Token: {3}b6p_g_\*{12} "b6p on /);
  assert.match(human.stderr, /Scopes: {2}mcp, kb:read, kb:push, registry:read, tokens:self/);
  assert.match(human.stderr, /Expires: \d{4}-\d{2}-\d{2}; renews itself while you use b6p/);
  assert.match(await storedToken(), /^b6p_g_[0-9a-f]{48}$/);
});

test("login --json: the code still reaches stderr, the result object goes to stdout", async () => {
  const r = await login((g) => g.approveDeviceLogin(), ["--json"]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stderr, /! First copy your one-time code: [A-Z]{4}-[A-Z]{4}/);
  const body = JSON.parse(r.stdout);
  assert.equal(body.signedIn, true);
  assert.equal(body.gateway, gateway.url);
  assert.equal(body.account.login, "ada@example.test");
  assert.equal(body.refreshable, true);
  assert.equal(body.replaced, null);
  assert.equal(body.gatewayChanged, null);
  assert.ok(!("secret" in body) && !("token" in body), "no secret in the result");
  assert.doesNotMatch(r.stdout, /b6p_g_[0-9a-f]/);
});

test("login --web and --no-browser are accepted (the code flow is the only flow)", async () => {
  const r = await login((g) => g.approveDeviceLogin(), ["--web", "--no-browser"]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stderr, /Open this URL in a browser on any device/);
});

test("login: denied in the browser exits 1 and stores nothing", async () => {
  const r = await login((g) => g.denyDeviceLogin());
  assert.equal(r.code, 1);
  assert.match(r.stderr, /denied in the browser/);
  assert.equal((await status()).authenticated, false);
});

test("login: an expired code exits 1 and says to run it again", async () => {
  const r = await login((g) => g.expireDeviceLogin(), ["--json"]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /The code expired before it was approved/);
  const body = JSON.parse(r.stdout);
  assert.equal(body.reason, "expired");
  assert.match(body.error, /b6p auth login/);
});

test("login: a gateway without device sign-in says to use `b6p auth set`", async () => {
  gateway.deviceLoginEnabled = false;
  const r = await b6p(["--json", "auth", "login"]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /This gateway doesn't offer device sign-in yet; use `b6p auth set`/);
  assert.equal(JSON.parse(r.stdout).reason, "unavailable");
});

test("login: rate-limited says how long to wait", async () => {
  gateway.failNext({
    status: 429,
    body: { error: "rate-limited", message: "Too many sign-ins." },
    headers: { "Retry-After": "300" },
  });
  const r = await b6p(["--json", "auth", "login"]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /Too many sign-ins were started from this network\. Wait 5 minutes/);
  const body = JSON.parse(r.stdout);
  assert.equal(body.reason, "rate-limited");
  assert.equal(body.retryAfterSeconds, 300);
});

test("login: Ctrl-C while waiting exits 130 and stores nothing", async (t) => {
  if (process.platform === "win32") {
    // child.kill("SIGINT") ends a Windows process outright; there is no graceful Ctrl-C to observe.
    t.skip("SIGINT is not delivered gracefully on Windows");
    return;
  }
  const run = start(["auth", "login"]);
  await waitFor("the sign-in to start", () => gateway.deviceLogins.length > 0);
  await waitFor("the code to be shown", () => run.stderr().includes("one-time code"));
  run.child.kill("SIGINT");
  const r = await run.done;
  assert.equal(r.code, 130, r.stderr);
  assert.match(r.stderr, /b6p was not signed in/);
  assert.equal((await status()).authenticated, false);
});

test("login again: the token the last sign-in made is revoked (no terminal, so no question)", async () => {
  assert.equal((await login((g) => g.approveDeviceLogin())).code, 0);
  const first = await storedToken();
  const r = await login((g) => g.approveDeviceLogin(), ["--json"]);
  assert.equal(r.code, 0, r.stderr);
  const body = JSON.parse(r.stdout);
  assert.equal(body.replaced.method, "login");
  assert.equal(body.replaced.revoked, true);
  const human = await login((g) => g.approveDeviceLogin());
  assert.match(human.stderr, /stored; the one it replaces was revoked\./);
  const second = await storedToken();
  assert.notEqual(first, second);
  // The first token is dead: the gateway no longer accepts it.
  assert.ok(!gateway.issuedTokens().some((t) => t.secret === first), "the replaced token was revoked");
});

test("login as someone else: says whose sign-in it replaces", async () => {
  assert.equal((await login((g) => g.approveDeviceLogin())).code, 0);
  const r = await login((g) =>
    g.approveDeviceLogin({ account: { name: "Grace Hopper", login: "grace@example.test" } })
  );
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stderr, /as grace@example\.test/);
  assert.match(
    r.stderr,
    /This replaces ada@example\.test on this computer; that account's token "b6p on .+" was revoked\./
  );
});

test("login over a pasted token: stored, and the pasted one is left live with a hint", async () => {
  gateway.grantToken("b6p_t_pasted_login_0001", ["kb:read", "tokens:self"], { alias: "ci-runner", expiresAt: null });
  assert.equal((await b6p(["auth", "set"], "b6p_t_pasted_login_0001\n")).code, 0);
  const r = await login((g) => g.approveDeviceLogin());
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stderr, /The pasted token it replaces was not revoked: revoke it on My Account/);
});

test("login --hostname: signs in there and makes it the configured gateway", async () => {
  const other = await FakeGateway.start();
  other.deviceLoginInterval = 1;
  try {
    const r = await login((g) => g.approveDeviceLogin(), ["--hostname", other.url], other);
    assert.equal(r.code, 0, r.stderr);
    assert.ok(r.stderr.includes(`✓ b6p now uses ${new URL(other.url).host} as its gateway`), r.stderr);
    assert.doesNotMatch(r.stderr, /Set gatewayUrl/, "the setting is reported once, in b6p's own words");
    assert.equal((await status()).signIn.gateway, other.url);
    assert.equal(gateway.deviceLogins.length, 0, "nothing was sent to the old gateway");
  } finally {
    await other.stop();
  }
});

test("login --hostname: a sign-in that fails puts the configured gateway back", async () => {
  const other = await FakeGateway.start();
  other.deviceLoginInterval = 1;
  try {
    const r = await login((g) => g.denyDeviceLogin(), ["--hostname", other.url], other);
    assert.equal(r.code, 1);
    assert.equal((await status()).signIn.gateway, gateway.url);
  } finally {
    await other.stop();
  }
});

test("login --hostname refuses something that is not a gateway address", async () => {
  const r = await b6p(["auth", "login", "--hostname", "https://gw.example/path?x=1"]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /is not a gateway address/);
  assert.equal(gateway.deviceLogins.length, 0);
});

test("login --with-token with --hostname is refused: a pasted token cannot switch gateways safely", async () => {
  const r = await b6p(["auth", "login", "--with-token", "--hostname", "gateway.other.test"], "b6p_g_x_0001\n");
  assert.equal(r.code, 1);
  assert.match(r.stderr, /--with-token cannot be combined with --hostname/);
  assert.equal((await status()).authenticated, false);
});

test("login --hostname: nothing changes while the sign-in waits", async () => {
  const other = await FakeGateway.start();
  other.deviceLoginInterval = 1;
  try {
    const run = start(["auth", "login", "--hostname", other.url]);
    await waitFor("the sign-in to start", () => other.deviceLogins.length > 0);
    // While it waits, the configured gateway is still the old one.
    assert.equal((await status()).signIn.gateway, gateway.url);
    other.approveDeviceLogin();
    const r = await run.done;
    assert.equal(r.code, 0, r.stderr);
    assert.equal((await status()).signIn.gateway, other.url);
  } finally {
    await other.stop();
  }
});

test("login --with-token stores a piped token, as `auth set` does", async () => {
  gateway.grantToken("b6p_g_with_token_0001", ["kb:read"], { alias: "piped", expiresAt: null });
  const r = await b6p(["auth", "login", "--with-token"], "b6p_g_with_token_0001\n");
  assert.equal(r.code, 0, r.stderr);
  assert.equal((await status()).method, "pasted");
  assert.equal(gateway.deviceLogins.length, 0);
});

test("logout: revokes the token the sign-in made and forgets it", async () => {
  assert.equal((await login((g) => g.approveDeviceLogin())).code, 0);
  const token = await storedToken();
  const r = await b6p(["auth", "logout"]);
  assert.equal(r.code, 0, r.stderr);
  assert.ok(r.stderr.includes(`✓ Signed out of ${new URL(gateway.url).host} (ada@example.test).`), r.stderr);
  assert.match(r.stderr, /Token "b6p on .+" revoked\./);
  assert.equal((await status()).authenticated, false);
  assert.ok(
    gateway.requests.some((q) => q.method === "DELETE" && q.authorization === `Bearer ${token}`),
    "revoked presenting the token itself"
  );
});

test("logout offline: forgets the token and says it stays live (exit 0)", async () => {
  assert.equal((await login((g) => g.approveDeviceLogin())).code, 0);
  for (let i = 0; i < 4; i++) {
    gateway.failNext({ status: 503 });
  }
  const r = await b6p(["auth", "logout"]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(
    r.stderr,
    /Couldn't reach .+ to revoke it: it stays live until it expires or you revoke it on My Account\./
  );
  assert.match(r.stderr, /✓ Signed out on this computer\./);
  assert.equal((await status()).authenticated, false);
});

test("logout of a pasted token forgets it only; --revoke revokes it too", async () => {
  gateway.grantToken("b6pt_pasted_logout_0001", ["kb:read", "tokens:self"], { alias: "pasted-a", expiresAt: null });
  assert.equal((await b6p(["auth", "set"], "b6pt_pasted_logout_0001\n")).code, 0);
  const kept = await b6p(["--json", "auth", "logout"]);
  assert.equal(kept.code, 0, kept.stderr);
  assert.equal(JSON.parse(kept.stdout).problem, "pasted");
  assert.match(kept.stderr, /The pasted token is still live; revoke it on My Account if nothing else uses it/);
  assert.ok(!gateway.requests.some((q) => q.method === "DELETE"), "a pasted token is never revoked unasked");

  gateway.grantToken("b6pt_pasted_logout_0002", ["kb:read", "tokens:self"], { alias: "pasted-b", expiresAt: null });
  assert.equal((await b6p(["auth", "set"], "b6pt_pasted_logout_0002\n")).code, 0);
  const revoked = await b6p(["auth", "logout", "--revoke"]);
  assert.equal(revoked.code, 0, revoked.stderr);
  assert.match(revoked.stderr, /The pasted token was revoked\./);
});

test("logout when signed out says so and exits 0", async () => {
  const r = await b6p(["auth", "logout"]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stderr, /Not signed in; there was nothing to sign out of\./);
});

test("renewal: a gateway command renews a token that is due, silently", async () => {
  const soon = new Date(Date.now() + 10 * DAY).toISOString();
  assert.equal((await login((g) => g.approveDeviceLogin({ expiresAt: soon }))).code, 0);
  const before = await storedToken();
  const r = await b6p(["kb", "list"]);
  assert.equal(r.code, 0, r.stderr);
  assert.doesNotMatch(r.stderr, /renew/i, "silent on success");
  const after = await storedToken();
  assert.notEqual(after, before, "rotated");
  const s = await status();
  assert.ok(Date.parse(String(s.expiresAt)) > Date.now() + 80 * DAY, "a fresh 90 days");
});

test("renewal: script work renews a due token too, before it starts", async () => {
  const soon = new Date(Date.now() + 10 * DAY).toISOString();
  assert.equal((await login((g) => g.approveDeviceLogin({ expiresAt: soon }))).code, 0);
  const before = await storedToken();
  // The script command itself fails (there is no script here); the renewal ran before it.
  await b6p(["script", "setup", "--file", path.join(home, "no-such-script", "a.ts")]);
  assert.notEqual(await storedToken(), before, "rotated before the script command");
  assert.ok(Date.parse(String((await status()).expiresAt)) > Date.now() + 80 * DAY);
});

test("renewal: a failure is one warning line and the command goes on", async () => {
  const soon = new Date(Date.now() + 10 * DAY).toISOString();
  assert.equal((await login((g) => g.approveDeviceLogin({ expiresAt: soon }))).code, 0);
  gateway.failNext({ status: 403, body: { error: "not-permitted", message: "No." }, method: "POST" });
  const r = await b6p(["kb", "list"]);
  assert.equal(r.code, 0, r.stderr);
  const warnings = r.stderr.split("\n").filter((l) => l.startsWith("WARNING:"));
  assert.equal(warnings.length, 1, r.stderr);
  assert.match(
    warnings[0],
    /Couldn't renew b6p's sign-in token \(it expires \d{4}-\d{2}-\d{2}\).*`b6p auth refresh` tries now\./
  );
  assert.doesNotMatch(r.stderr, /b6p_g_[0-9a-f]/);
});

test("renewal: never from the MCP header helper or git's credential helper", async () => {
  const soon = new Date(Date.now() + 10 * DAY).toISOString();
  assert.equal((await login((g) => g.approveDeviceLogin({ expiresAt: soon }))).code, 0);
  const before = await storedToken();
  const git = await b6p(
    ["auth", "git-credential", "get"],
    `protocol=${new URL(gateway.url).protocol.replace(":", "")}\nhost=${new URL(gateway.url).host}\n\n`
  );
  assert.equal(git.code, 0);
  assert.equal(await storedToken(), before, "neither helper rotated the token");
  assert.ok(!gateway.requests.some((q) => q.path.includes("/rotate")), "no rotation was asked for");
});

test("refresh: renews now; a pasted token is refused with the way out", async () => {
  assert.equal((await login((g) => g.approveDeviceLogin())).code, 0);
  const r = await b6p(["auth", "refresh"]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stderr, /✓ Renewed "b6p on .+"; expires \d{4}-\d{2}-\d{2}\./);

  gateway.grantToken("b6pt_pasted_refresh_0001", ["kb:read"], { alias: "pasted-r", expiresAt: null });
  assert.equal((await b6p(["auth", "set"], "b6pt_pasted_refresh_0001\n")).code, 0);
  const pasted = await b6p(["auth", "refresh"]);
  assert.equal(pasted.code, 1);
  assert.match(pasted.stderr, /pasted with `b6p auth set`, so b6p doesn't renew it/);
});

test("a refused login-made token says the sign-in has ended and to run `b6p auth login`", async () => {
  assert.equal((await login((g) => g.approveDeviceLogin())).code, 0);
  gateway.revokeToken(await storedToken());
  const r = await b6p(["kb", "list"]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /Your sign-in on .+ has ended .*Run `b6p auth login` to sign in again\./s);
});

test("auth set: the hint names every token prefix; b6p_g_ and b6p_t_ are taken, b6p_o_ is refused", async () => {
  const g = await b6p(["auth", "set"], "b6p_g_set_prefix_0001\n");
  assert.equal(g.code, 0, g.stderr);
  assert.match(g.stderr, /begin with `b6p_g_`, `b6p_t_` or `b6pt_`/);
  assert.equal(await storedToken(), "b6p_g_set_prefix_0001");

  assert.equal((await b6p(["auth", "clear"])).code, 0);
  const t = await b6p(["auth", "set"], "b6p_t_set_prefix_0001\n");
  assert.equal(t.code, 0, t.stderr);
  assert.equal(await storedToken(), "b6p_t_set_prefix_0001");

  assert.equal((await b6p(["auth", "clear"])).code, 0);
  const o = await b6p(["auth", "set"], "b6p_o_set_prefix_0001\n");
  assert.notEqual(o.code, 0, "an OAuth token is not a platform token");
  assert.ok(!o.stderr.includes("b6p_o_set_prefix_0001"), "the refused value is never quoted");
  assert.equal((await status()).authenticated, false);
});

test("status when signed out points at `b6p auth login`", async () => {
  const r = await b6p(["auth", "status"]);
  assert.equal(r.code, 0);
  assert.match(r.stderr, /X Not signed in\.\n {4}Run `b6p auth login`/);
  const s = await status();
  assert.equal(s.method, null);
  assert.equal(s.signIn.signedIn, false);
});
