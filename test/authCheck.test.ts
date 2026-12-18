// Spec for `b6p auth status --check`: whether the gateway takes the stored token for BlueStep's tools (live, the
// `mcp` and `kb:read` scopes), its expiry and whether it is refreshable. The verdict is core's
// (`core.gateway.mcpCheck`); this pins the composition, the exit code (1 when the check fails), the human lines
// and the `check` field of --json. Without --check the command stays offline.
//
// Synthetic tokens only; HOME is a throwaway folder (isolatedEnv).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Err, FakeGateway, type GatewayMcpCheck } from "@bluestep-systems/b6p-core";
import { describeAuthCheck, liveToken, runAuthCheck, type AuthCheck } from "../src/authCheck";
import { renderBlock } from "../src/terminalStyle";
import { isolatedEnv } from "./isolatedEnv";

const CLI = path.resolve(__dirname, "../dist/cli.js");
const FULL = "b6pt_check_full_0001";
const NO_MCP = "b6pt_check_no_mcp_0001";
const NO_KB = "b6pt_check_no_kb_0001";
const NO_SELF = "b6pt_check_no_self_0001";
const REVOKED = "b6pt_check_revoked_0001";

let gateway: FakeGateway;
let home: string;

function b6p(args: string[], stdin = ""): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], { env: isolatedEnv(home), stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(stdin);
  });
}

async function use(token: string): Promise<void> {
  assert.equal((await b6p(["auth", "set"], `${token}\n`)).code, 0);
}

async function check(): Promise<{
  code: number | null;
  body: { authenticated: boolean; check: AuthCheck };
  stderr: string;
}> {
  const r = await b6p(["--json", "auth", "status", "--check"]);
  return { code: r.code, body: JSON.parse(r.stdout), stderr: r.stderr };
}

before(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "b6p-cli-check-"));
  gateway = await FakeGateway.start();
  gateway.grantToken(FULL, ["mcp", "kb:read", "tokens:self"], {
    alias: "laptop",
    expiresAt: "2099-01-01T00:00:00Z",
    refreshable: true,
  });
  gateway.grantToken(NO_MCP, ["kb:read", "tokens:self"], { alias: "no-mcp" });
  gateway.grantToken(NO_KB, ["mcp", "tokens:self"], { alias: "no-kb" });
  gateway.grantToken(NO_SELF, ["mcp", "kb:read"], { alias: "no-self" });
  gateway.grantToken(REVOKED, ["mcp", "kb:read", "tokens:self"], { alias: "revoked" });
  gateway.route({
    method: "POST",
    prefix: "/mcp",
    scope: "mcp",
    handler: (_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" }).end('{"jsonrpc":"2.0","id":1,"result":{}}');
    },
  });
  assert.equal((await b6p(["config", "set", "gatewayUrl", gateway.url])).code, 0);
});

after(async () => {
  await gateway.stop();
  fs.rmSync(home, { recursive: true, force: true });
});

test("signed out: --check fails with token-missing and sends nothing; plain status stays exit 0 and offline", async () => {
  const sent = gateway.requests.length;
  const plain = await b6p(["--json", "auth", "status"]);
  assert.equal(plain.code, 0);
  assert.equal(JSON.parse(plain.stdout).check, undefined);

  const r = await check();
  assert.equal(r.code, 1);
  assert.equal(r.body.authenticated, false);
  assert.equal(r.body.check.ok, false);
  assert.equal(r.body.check.reason, "token-missing");
  assert.equal(gateway.requests.length, sent);
});

test("a live token with mcp, kb:read and tokens:self passes, with its expiry and refreshable", async () => {
  await use(FULL);
  const r = await check();
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(r.body.check, {
    ok: true,
    reason: null,
    missingScope: null,
    scopes: { mcp: true, "kb:read": true },
    token: { alias: "laptop", expiresAt: r.body.check.token?.expiresAt ?? null, refreshable: true },
    status: 200,
    error: null,
  });
  assert.match(r.body.check.token?.expiresAt ?? "", /^2099-01-01/);

  const human = await b6p(["auth", "status", "--check"]);
  assert.equal(human.code, 0, human.stderr);
  assert.match(
    human.stderr,
    /\n\nGateway check\n {2}✓ The gateway accepts the token .+\n {2}✓ mcp scope\n {2}✓ kb:read scope\n\n/
  );
  assert.match(human.stderr, /Expires: 2099-01-01; refreshable\n/);
  assert.match(human.stderr, /`b6p auth token rotate --tokenid laptop --days 90`/);
  assert.equal(human.stderr.match(/"laptop"/g)?.length, 1, "the token is described once");
  assert.equal(human.stderr.match(/2099-01-01/g)?.length, 1);
  // The status lines show the prefix, masked (`b6pt_************`), never any of the token after it.
  assert.doesNotMatch(human.stdout + human.stderr, /b6pt_[A-Za-z0-9]/);
  assert.match(human.stderr, /Token: {3}b6pt_\*{12} "laptop"/);
});

test("a token without mcp fails: scope-missing names mcp", async () => {
  await use(NO_MCP);
  const r = await check();
  assert.equal(r.code, 1);
  assert.equal(r.body.check.reason, "scope-missing");
  assert.equal(r.body.check.missingScope, "mcp");
  assert.equal(r.body.check.scopes.mcp, false);
  assert.equal(r.body.check.scopes["kb:read"], true);
  assert.match(r.stderr, /lacks the `mcp` scope/);
});

test("a token without kb:read fails: scope-missing names kb:read, from the token's row", async () => {
  await use(NO_KB);
  const r = await check();
  assert.equal(r.code, 1);
  assert.equal(r.body.check.reason, "scope-missing");
  assert.equal(r.body.check.missingScope, "kb:read");
  assert.deepEqual(r.body.check.scopes, { mcp: true, "kb:read": false });
});

test("without tokens:self: kb:read comes from core's listing, the expiry is unknown, and it passes", async () => {
  await use(NO_SELF);
  const r = await check();
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.body.check.ok, true);
  assert.equal(r.body.check.token, null);
  assert.deepEqual(r.body.check.scopes, { mcp: true, "kb:read": true });
  const human = await b6p(["auth", "status", "--check"]);
  assert.match(human.stderr, /Expires: unknown \(reading it needs the tokens:self scope\)/);
});

test("a revoked token fails with token-invalid", async () => {
  await use(REVOKED);
  gateway.revokeToken(REVOKED);
  const r = await check();
  assert.equal(r.code, 1);
  assert.equal(r.body.check.reason, "token-invalid");
  assert.match(r.stderr, /expired or was revoked/);
});

test("a gateway that cannot answer fails with unreachable and says what to do", async () => {
  await use(FULL);
  gateway.failNext({ status: 503 });
  const r = await check();
  assert.equal(r.code, 1);
  assert.equal(r.body.check.reason, "unreachable");
  assert.equal(typeof r.body.check.error, "string");
  assert.deepEqual(r.body.check.scopes, { mcp: null, "kb:read": null });
});

// ── Unit ──

function mcp(over: Partial<GatewayMcpCheck>): GatewayMcpCheck {
  return {
    accepted: true,
    problem: null,
    scope: null,
    status: 200,
    token: null,
    scopes: { mcp: true, "kb:read": true },
    ...over,
  };
}

test("runAuthCheck: the verdict and both scopes are core's mcpCheck alone; a gateway failure is unreachable", async () => {
  let calls = 0;
  const ok = await runAuthCheck({
    mcpCheck: async () => {
      calls++;
      return mcp({});
    },
  });
  assert.equal(calls, 1, "one call, so one read of the stored token");
  assert.deepEqual([ok.ok, ok.scopes], [true, { mcp: true, "kb:read": true }]);

  const noKb = await runAuthCheck({ mcpCheck: async () => mcp({ scopes: { mcp: true, "kb:read": false } }) });
  assert.deepEqual([noKb.ok, noKb.reason, noKb.missingScope], [false, "scope-missing", "kb:read"]);

  const noMcp = await runAuthCheck({
    mcpCheck: async () =>
      mcp({
        accepted: false,
        problem: "scope-missing",
        scope: "mcp",
        status: 403,
        scopes: { mcp: false, "kb:read": true },
      }),
  });
  assert.deepEqual(
    [noMcp.reason, noMcp.missingScope, noMcp.scopes],
    ["scope-missing", "mcp", { mcp: false, "kb:read": true }]
  );

  const down = await runAuthCheck({
    mcpCheck: async () => {
      throw new Err.GatewayUnavailableError("down", 503, null);
    },
  });
  assert.equal(down.reason, "unreachable");
  assert.deepEqual(down.scopes, { mcp: null, "kb:read": null });

  await assert.rejects(
    runAuthCheck({
      mcpCheck: async () => {
        throw new TypeError("bug");
      },
    }),
    TypeError
  );
});

test("describeAuthCheck: every failing reason has a way out, none quotes a token", () => {
  const base: AuthCheck = {
    ok: false,
    reason: null,
    missingScope: null,
    scopes: { mcp: null, "kb:read": null },
    token: null,
    status: null,
    error: null,
  };
  for (const reason of [
    "token-missing",
    "token-malformed",
    "token-invalid",
    "scope-missing",
    "not-permitted",
  ] as const) {
    const said = describeAuthCheck({ ...base, reason });
    assert.ok(said.failure !== null && said.failure.length > 0, reason);
    assert.doesNotMatch(said.failure, /b6pt_[A-Za-z0-9]/);
  }
  const down = describeAuthCheck({ ...base, reason: "unreachable", error: "down" });
  assert.deepEqual(down, { block: null, failure: "down" }, "nothing was found: no heading with nothing under it");
  assert.equal(describeAuthCheck({ ...base, ok: true, scopes: { mcp: true, "kb:read": true } }).failure, null);
});

test("describeAuthCheck: a scope that is missing is an error line, one that could not be told says so", () => {
  const check: AuthCheck = {
    ok: false,
    reason: "scope-missing",
    missingScope: "mcp",
    scopes: { mcp: false, "kb:read": null },
    token: null,
    status: 403,
    error: null,
  };
  assert.equal(
    renderBlock(describeAuthCheck(check).block ?? { heading: null, lines: [] }, false),
    "\nGateway check\n  X mcp scope: missing\n  - kb:read scope: unknown\n"
  );
  assert.equal(liveToken(check), undefined, "core gives no row with a refusal, so tokens:self is not blamed");
  assert.equal(liveToken({ ...check, reason: "not-permitted", scopes: { mcp: null, "kb:read": true } }), undefined);
  assert.equal(liveToken({ ...check, missingScope: "kb:read", scopes: { mcp: true, "kb:read": false } }), null);
  assert.equal(liveToken({ ...check, reason: "unreachable" }), undefined);
  assert.equal(liveToken({ ...check, reason: "token-invalid" }), undefined, "not a missing tokens:self scope");
});
