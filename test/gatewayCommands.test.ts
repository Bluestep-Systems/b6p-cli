// End-to-end spec: the bundled CLI (dist/cli.js, built by `pretest`) against core's FakeGateway.
// Covers kb list, token create / list / rotate / revoke, and the failure exit codes. HOME points at a
// scratch folder so the stored token and settings never touch the real ~/.b6p.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { FakeGateway } from "@bluestep-systems/b6p-core";
import { isolatedEnv } from "./isolatedEnv";

const CLI = path.resolve(__dirname, "../dist/cli.js");
const TOKEN = "b6pt_e2e_token_0001";

let gateway: FakeGateway;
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

before(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "b6p-cli-gw-"));
  gateway = await FakeGateway.start();
  gateway.grantToken(TOKEN, ["kb:read", "kb:push", "registry:read", "tokens:self"], {
    alias: "laptop",
    expiresAt: null,
  });
  gateway.knowledgeBases = [
    {
      id: "7f1c2b9e-0000-4000-8000-000000000001",
      status: "ok",
      ref: "global/onboarding",
      scope: "global",
      tenant: null,
      name: "onboarding",
      title: "Onboarding",
      liveBranch: "master",
      canPush: true,
      gitUrl: gateway.gitUrl("knowledge-base", "kb-onboarding"),
    },
  ];
  assert.equal((await b6p(["config", "set", "gatewayUrl", gateway.url])).code, 0);
  assert.equal((await b6p(["auth", "set"], `${TOKEN}\n`)).code, 0);
});

after(async () => {
  await gateway.stop();
  fs.rmSync(home, { recursive: true, force: true });
});

test("kb list prints a table, and --json the listing", async () => {
  const human = await b6p(["kb", "list"]);
  assert.equal(human.code, 0, human.stderr);
  assert.match(human.stdout, /global\/onboarding\s+Onboarding\s+master\s+yes\s+ok/);
  assert.match(human.stdout, /REF\s+TITLE\s+BRANCH\s+PUSH\s+STATUS/);
  assert.doesNotMatch(human.stdout, /pass --tenant|no repository yet/, "no note when every row is ok");

  const json = await b6p(["--json", "kb", "list"]);
  assert.equal(json.code, 0, json.stderr);
  assert.equal(JSON.parse(json.stdout).knowledgeBases[0].ref, "global/onboarding");
  assert.equal(JSON.parse(json.stdout).knowledgeBases[0].status, "ok");
  assert.equal(JSON.parse(json.stdout).knowledgeBases[0].id, "7f1c2b9e-0000-4000-8000-000000000001");
});

test("kb list: a STATUS column, one note per non-ok status present, --json carries id, status and rawStatus", async () => {
  const saved = gateway.knowledgeBases;
  const row = (name: string, status: string, tenant: string | null = "U1") => ({
    id: status === "ok" ? "7f1c2b9e-0000-4000-8000-000000000002" : null,
    status,
    ref: tenant === null ? `global/${name}` : `tenant/${tenant}/${name}`,
    scope: tenant === null ? "global" : "tenant",
    tenant,
    name,
    title: name,
    liveBranch: "master",
    canPush: false,
    gitUrl: gateway.gitUrl("U1-system", `kb-${name}`),
  });
  gateway.knowledgeBases = [
    ...saved,
    row("a", "undescribed"),
    row("b", "undescribed"),
    row("c", "unconfirmed"),
    row("d", "row-only"),
    row("e", "repo-only"),
    row("f", "branch-mismatch"),
    row("g", "quarantined"),
  ] as typeof saved;
  try {
    const human = await b6p(["kb", "list"]);
    assert.equal(human.code, 0, human.stderr);
    assert.match(human.stdout, /tenant\/U1\/d\s+d\s+master\s+no\s+row-only/);
    assert.match(human.stdout, /tenant\/U1\/g\s+g\s+master\s+no\s+quarantined/);
    const out = human.stdout;
    assert.equal(
      out.split("pass --tenant <U…> for titles and status from the tenant").length - 1,
      1,
      "once, not per row"
    );
    assert.match(out, /the tenant's server did not answer; details may be stale, retry later/);
    assert.match(out, /no repository yet; it cannot be pulled until it is created/);
    assert.match(out, /no matching knowledge base record in the tenant/);
    assert.match(out, /the live branch shown is the forge's default branch, which differs from the tenant's setting/);
    assert.match(out, /quarantined: a status this version does not know/);

    const json = await b6p(["--json", "kb", "list"]);
    const rows = JSON.parse(json.stdout).knowledgeBases;
    const g = rows.find((k: { name: string }) => k.name === "g");
    assert.equal(g.status, "unknown");
    assert.equal(g.rawStatus, "quarantined");
    assert.equal(rows[0].id, "7f1c2b9e-0000-4000-8000-000000000001");
    assert.equal(rows.find((k: { name: string }) => k.name === "d").id, null);
  } finally {
    gateway.knowledgeBases = saved;
  }
});

test("kb pull of a row-only knowledge base says there is no repository yet, not a bare not-found", async () => {
  const saved = gateway.knowledgeBases;
  gateway.knowledgeBases = [
    ...saved,
    {
      id: "7f1c2b9e-0000-4000-8000-000000000003",
      status: "row-only",
      ref: "global/unborn",
      scope: "global",
      tenant: null,
      name: "unborn",
      title: "Unborn",
      liveBranch: "master",
      canPush: false,
      gitUrl: gateway.gitUrl("knowledge-base", "kb-unborn"),
    },
  ];
  try {
    const r = await b6p(["kb", "pull", "unborn", "unborn-dir"]);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /no repository yet/);
    assert.doesNotMatch(r.stderr, /does not exist or you cannot see it/);
  } finally {
    gateway.knowledgeBases = saved;
  }
});

test("kb list rejects a bad --scope with a non-zero exit", async () => {
  const r = await b6p(["kb", "list", "--scope", "everything"]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /--scope everything is not understood/);
});

test("a missing scope fails with the scope to mint", async () => {
  const other = "b6pt_e2e_noscope_01";
  gateway.grantToken(other, ["registry:read"], { alias: "weak" });
  const saved = await b6p(["auth", "set"], `${other}\n`);
  assert.equal(saved.code, 0, saved.stderr);
  try {
    const r = await b6p(["kb", "list"]);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /kb:read/);
  } finally {
    await b6p(["auth", "set"], `${TOKEN}\n`);
  }
});

test("auth token create prints the secret once on stdout, and --json carries it", async () => {
  const r = await b6p(["auth", "token", "create", "--alias", "ci", "--scopes", "kb:read"]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout.trim(), /^b6pt_\S+$/);
  assert.match(r.stderr, /Store this token now/);
  assert.ok(!r.stderr.includes(r.stdout.trim()), "the secret must not be echoed to stderr");

  const j = await b6p([
    "--json",
    "auth",
    "token",
    "create",
    "--alias",
    "ci2",
    "--scopes",
    "kb:read",
    "--expires",
    "30d",
  ]);
  assert.equal(j.code, 0, j.stderr);
  const body = JSON.parse(j.stdout);
  assert.match(body.token, /^b6pt_/);
  assert.equal(body.neverExpires, false);
  assert.equal(body.secret, body.token, "the secret is always the top-level `secret` field");
});

test("auth token create: --expires never goes ahead under --yes only because it was explicit", async () => {
  const noYes = await b6p(
    ["auth", "token", "create", "--alias", "forever-no", "--scopes", "kb:read", "--expires", "never"],
    "\n"
  );
  assert.equal(noYes.code, 1, "an empty answer declines");
  assert.match(noYes.stderr, /never expires/);

  const yes = await b6p([
    "--yes",
    "--json",
    "auth",
    "token",
    "create",
    "--alias",
    "forever",
    "--scopes",
    "kb:read",
    "--expires",
    "never",
  ]);
  assert.equal(yes.code, 0, yes.stderr);
  assert.equal(JSON.parse(yes.stdout).neverExpires, true);
});

test("auth token create: --expires takes a date or a full date-time, and refuses the rest locally", async () => {
  const before = gateway.requests.length;
  for (const bad of ["2099-01-01T00:00", "2099-01-01T00:00:00", "2099-02-31"]) {
    const r = await b6p(["auth", "token", "create", "--alias", "d", "--scopes", "kb:read", "--expires", bad]);
    assert.equal(r.code, 1, bad);
    assert.match(r.stderr, /not understood/);
  }
  assert.equal(gateway.requests.length, before, "a refused --expires sends nothing");

  const date = await b6p([
    "--json",
    "auth",
    "token",
    "create",
    "--alias",
    "d1",
    "--scopes",
    "kb:read",
    "--expires",
    "2099-01-01",
  ]);
  assert.equal(date.code, 0, date.stderr);
  assert.equal(new Date(JSON.parse(date.stdout).expiresAt).toISOString(), "2099-01-01T00:00:00.000Z");
  const stamp = await b6p([
    "--json",
    "auth",
    "token",
    "create",
    "--alias",
    "d2",
    "--scopes",
    "kb:read",
    "--expires",
    "2099-01-01T12:00:00+02:00",
  ]);
  assert.equal(stamp.code, 0, stamp.stderr);
  assert.equal(new Date(JSON.parse(stamp.stdout).expiresAt).toISOString(), "2099-01-01T10:00:00.000Z");
});

test("kb push and pull, and marketplace pull, hand core the user's cwd: a relative folder is not refused", async () => {
  // No git server is mounted, so each fails later than argument checking. What this pins is that the
  // failure is not core's "needs an absolute path / cwd" refusal (GatewayInvalidArgumentError).
  gateway.repos = [
    {
      name: "core",
      description: "",
      defaultBranch: "master",
      tags: [],
      gitUrl: gateway.gitUrl("marketplace", "core"),
      website: "",
      topics: [],
      archived: false,
    },
  ];
  const runs = [
    await b6p(["kb", "push", "some-relative-dir"]),
    await b6p(["kb", "pull", "onboarding", "rel-kb-dir"]),
    await b6p(["marketplace", "pull", "core", "rel-mp-dir", "--ref", "refs/tags/v1.0.0"]),
  ];
  for (const r of runs) {
    assert.equal(r.code, 1);
    assert.doesNotMatch(r.stderr, /absolute/i, r.stderr);
  }
});

test("auth token create: alias clash and bad --expires fail non-zero", async () => {
  const clash = await b6p(["auth", "token", "create", "--alias", "ci", "--scopes", "kb:read"]);
  assert.equal(clash.code, 1);
  assert.match(clash.stderr, /another --alias/);
  assert.doesNotMatch(clash.stderr, /rotate/);

  const bad = await b6p(["auth", "token", "create", "--alias", "x", "--scopes", "kb:read", "--expires", "tomorrow"]);
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /not understood/);
});

test("auth token list marks the current token; rotate of it re-stores the new secret", async () => {
  const list = await b6p(["--json", "auth", "token", "list"]);
  assert.equal(list.code, 0, list.stderr);
  const current = JSON.parse(list.stdout).tokens.find((t: { current: boolean }) => t.current);
  assert.equal(current.alias, "laptop");

  const rotated = await b6p(["--json", "auth", "token", "rotate", "--tokenid", "laptop"]);
  assert.equal(rotated.code, 0, rotated.stderr);
  const body = JSON.parse(rotated.stdout);
  assert.equal(body.rotatedCurrent, true);
  assert.notEqual(body.token.token, TOKEN);
  assert.equal(body.secret, body.token.token, "the secret is always the top-level `secret` field");

  // The stored token is now the new one, so the next call still works.
  const after = await b6p(["kb", "list"]);
  assert.equal(after.code, 0, after.stderr);
});

test("a kb:rewrite refusal on create and on rotate is explained, and --json carries reason and scope", async () => {
  const refusal = { error: "not-permitted", reason: "rewrite-not-permitted", scope: "kb:rewrite", message: "no" };
  gateway.failNext({ method: "POST", status: 403, body: refusal });
  const human = await b6p(["auth", "token", "create", "--alias", "rw-h", "--scopes", "kb:read"]);
  assert.equal(human.code, 1);
  assert.match(human.stderr, /administrator/);
  assert.match(human.stderr, /without `kb:rewrite`/);

  gateway.failNext({ method: "POST", status: 403, body: refusal });
  const json = await b6p(["--json", "auth", "token", "create", "--alias", "rw-j", "--scopes", "kb:read"]);
  assert.equal(json.code, 1);
  const body = JSON.parse(json.stdout);
  assert.equal(body.reason, "rewrite-not-permitted");
  assert.equal(body.scope, "kb:rewrite");
  assert.equal(body.code, "not-permitted");
  assert.match(body.error, /administrator/);
  assert.equal(
    json.stdout
      .trim()
      .split("\n")
      .filter((l) => l === "{").length,
    1,
    "one JSON document"
  );

  const made = await b6p(["auth", "token", "create", "--alias", "rw-r", "--scopes", "kb:read"]);
  assert.equal(made.code, 0, made.stderr);
  gateway.failNext({ method: "POST", status: 403, body: refusal });
  const rotated = await b6p(["auth", "token", "rotate", "--tokenid", "rw-r"]);
  assert.equal(rotated.code, 1);
  assert.match(rotated.stderr, /administrator/);
});

test("a 409 live-branch-unprotected is explained, and --json carries its code (any gateway call reaches runGateway)", async () => {
  const refusal = { error: "live-branch-unprotected", message: "protection rule missing" };
  gateway.failNext({ method: "POST", status: 409, body: refusal });
  const human = await b6p(["auth", "token", "create", "--alias", "unp-h", "--scopes", "kb:read"]);
  assert.equal(human.code, 1);
  assert.match(human.stderr, /Nothing was pushed/);
  assert.match(human.stderr, /Bluestep administrator/);

  gateway.failNext({ method: "POST", status: 409, body: refusal });
  const json = await b6p(["--json", "auth", "token", "create", "--alias", "unp-j", "--scopes", "kb:read"]);
  assert.equal(json.code, 1);
  const body = JSON.parse(json.stdout);
  assert.equal(body.code, "live-branch-unprotected");
  assert.match(body.error, /administrator/);
});

test("revoking another token, and rotating any token, ask nothing", async () => {
  const made = await b6p(["--json", "auth", "token", "create", "--alias", "tmp", "--scopes", "kb:read"]);
  assert.equal(made.code, 0, made.stderr);
  // No stdin and no --yes: a prompt would fail on end of input, so success proves none was asked.
  const revoked = await b6p(["auth", "token", "revoke", "--tokenid", "tmp"]);
  assert.equal(revoked.code, 0, revoked.stderr);
  assert.doesNotMatch(revoked.stderr, /locks b6p out/);
});

test("revoking the stored token asks first: --yes alone and no input decline and send no DELETE", async () => {
  const deletes = () => gateway.requests.filter((r) => r.method === "DELETE").length;
  const before = deletes();

  const yes = await b6p(["--yes", "auth", "token", "revoke", "--tokenid", "laptop"]);
  assert.equal(yes.code, 1);
  assert.match(yes.stderr, /locks b6p out/);
  assert.match(yes.stderr, /Cancelled/);

  const empty = await b6p(["auth", "token", "revoke", "--tokenid", "laptop"], "\n");
  assert.equal(empty.code, 1, "an empty answer is Cancel");

  const json = await b6p(["--json", "auth", "token", "revoke", "--tokenid", "laptop"]);
  assert.equal(json.code, 1, "no input under --json fails");
  const body = JSON.parse(json.stdout);
  assert.equal(typeof body.error, "string");
  assert.deepEqual(body.errors, [body.error]);

  assert.equal(deletes(), before, "nothing was revoked");
  const still = await b6p(["kb", "list"]);
  assert.equal(still.code, 0, "the stored token still works");
});

test("confirming revokes the stored token, warns, and later calls fail with advice", async () => {
  const r = await b6p(["auth", "token", "revoke", "--tokenid", "laptop"], "Revoke\n");
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stderr, /dead token/);

  const dead = await b6p(["kb", "list"]);
  assert.equal(dead.code, 1);
  assert.match(dead.stderr, /b6p auth set/);

  const gone = await b6p(["auth", "token", "revoke", "--tokenid", "nope"]);
  assert.equal(gone.code, 1);
});

/** Grant `secret` as a token of its own, store it for the CLI, and return its secret. */
async function useToken(
  secret: string,
  alias: string,
  expiresAt: string | null,
  scopes = ["kb:read", "registry:read", "tokens:self"]
): Promise<void> {
  gateway.grantToken(secret, scopes, { alias, expiresAt });
  const saved = await b6p(["auth", "set"], `${secret}\n`);
  assert.equal(saved.code, 0, saved.stderr);
}

const inDays = (n: number): string => new Date(Date.now() + n * 86_400_000).toISOString();

test("auth token create with no --expires is capped at the stored token's expiry, and says so", async () => {
  const expiry = inDays(10);
  await useToken("b6pt_e2e_short_0003", "short", expiry);
  const human = await b6p(["auth", "token", "create", "--alias", "capped", "--scopes", "kb:read"]);
  assert.equal(human.code, 0, human.stderr);
  assert.match(human.stdout.trim(), /^b6pt_\S+$/, "the secret is still alone on stdout");
  assert.match(human.stderr, /would have outlived the token b6p is using/);
  assert.ok(human.stderr.includes(`on ${expiry}`), human.stderr);
  assert.ok(!human.stderr.includes(human.stdout.trim()));

  const json = await b6p(["--json", "auth", "token", "create", "--alias", "capped2", "--scopes", "kb:read"]);
  assert.equal(json.code, 0, json.stderr);
  const body = JSON.parse(json.stdout);
  assert.equal(body.expiresAt, expiry);
  assert.deepEqual(body.expiryCapped, { cappedTo: expiry, requested: "90d" });

  // A token that expires sooner than the stored one is sent as asked and is not "capped".
  const early = await b6p([
    "--json",
    "auth",
    "token",
    "create",
    "--alias",
    "early",
    "--scopes",
    "kb:read",
    "--expires",
    "3d",
  ]);
  assert.equal(early.code, 0, early.stderr);
  assert.equal(JSON.parse(early.stdout).expiryCapped, null);
});

test("auth token create: an --expires that outlives the stored token is refused and explained", async () => {
  const expiry = inDays(10);
  await useToken("b6pt_e2e_short_0004", "short2", expiry);
  const later = await b6p(["auth", "token", "create", "--alias", "long", "--scopes", "kb:read", "--expires", "40d"]);
  assert.equal(later.code, 1);
  assert.equal(later.stdout, "", "no secret was minted");
  assert.match(later.stderr, /cannot outlive the one that creates it/);
  assert.ok(later.stderr.includes(`expires ${expiry}`), later.stderr);
  assert.match(later.stderr, /--expires before/);

  // Ruling 26 keeps its confirmation; the refusal comes after it.
  const never = await b6p([
    "--yes",
    "--json",
    "auth",
    "token",
    "create",
    "--alias",
    "forever-capped",
    "--scopes",
    "kb:read",
    "--expires",
    "never",
  ]);
  assert.equal(never.code, 1);
  const body = JSON.parse(never.stdout);
  assert.match(body.error, /never expires/);
  assert.match(body.error, /cannot outlive/);
  assert.deepEqual(body.errors, [body.error]);
});

test("auth token create at the 50-token limit explains how to free one, and works after a revoke", async () => {
  // Its own owner, so the other tests' tokens do not count toward the limit.
  const scopes = ["kb:read", "tokens:self"];
  gateway.grantToken("b6pt_e2e_full_0005", scopes, { alias: "full", expiresAt: null, owner: "limit-user" });
  assert.equal((await b6p(["auth", "set"], "b6pt_e2e_full_0005\n")).code, 0);
  for (let n = 0; n < 49; n++) {
    gateway.grantToken(`b6pt_e2e_filler_${n}`, ["kb:read"], {
      alias: `filler-${n}`,
      expiresAt: null,
      owner: "limit-user",
    });
  }
  const full = await b6p(["auth", "token", "create", "--alias", "one-too-many", "--scopes", "kb:read"]);
  assert.equal(full.code, 1);
  assert.equal(full.stdout, "");
  assert.match(full.stderr, /maximum of 50 live tokens/);
  assert.match(full.stderr, /b6p auth token revoke --tokenid <alias>/);

  const freed = await b6p(["auth", "token", "revoke", "--tokenid", "filler-0"]);
  assert.equal(freed.code, 0, freed.stderr);
  const again = await b6p(["auth", "token", "create", "--alias", "one-too-many", "--scopes", "kb:read"]);
  assert.equal(again.code, 0, again.stderr);
});

test("auth token list marks expired tokens and an unknown createdAt, in both forms", async () => {
  gateway.grantToken("b6pt_e2e_expired_01", ["kb:read"], {
    alias: "gone",
    id: "tok_gone",
    owner: "limit-user",
    createdAt: null,
    expiresAt: new Date(Date.now() - 86_400_000).toISOString(),
  });
  const human = await b6p(["auth", "token", "list"]);
  assert.equal(human.code, 0, human.stderr);
  const row = human.stdout.split("\n").find((l) => /\bgone\b/.test(l));
  assert.ok(row !== undefined, human.stdout);
  assert.match(row, /unknown/);
  assert.match(row, /\(expired\)/);
  assert.match(human.stdout, /CREATED/);
  assert.match(human.stdout, /LAST USED \(approx\.\)/);

  const json = await b6p(["--json", "auth", "token", "list"]);
  const gone = JSON.parse(json.stdout).tokens.find((t: { alias: string }) => t.alias === "gone");
  assert.equal(gone.createdAt, null);
  assert.equal(gone.expired, true);
  const current = JSON.parse(json.stdout).tokens.find((t: { current: boolean }) => t.current);
  assert.equal(current.expired, false);
});

test("a 400 invalid-request, a bare 403 on a mint and a 503 registry-unavailable are each explained", async () => {
  await useToken("b6pt_e2e_reg_0006", "reg", null);
  gateway.failNext({ method: "POST", status: 400, body: { error: "invalid-request", message: "bad alias" } });
  const bad = await b6p(["auth", "token", "create", "--alias", "badreq", "--scopes", "kb:read"]);
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /rejected what was sent/);

  gateway.restrictedMintsDisabled = true;
  const refused = await b6p(["auth", "token", "create", "--alias", "r", "--scopes", "kb:read", "--expires", "1d"]);
  gateway.restrictedMintsDisabled = false;
  assert.equal(refused.code, 1);
  assert.equal(refused.stdout, "");
  assert.match(refused.stderr, /not enabled yet/);
  assert.match(refused.stderr, /mcp/);
  assert.doesNotMatch(refused.stderr, /cannot outlive/);

  gateway.failNext({
    method: "POST",
    status: 403,
    body: { error: "not-permitted", reason: "something-new", message: "m" },
  });
  const unknown = await b6p(["auth", "token", "create", "--alias", "r2", "--scopes", "kb:read", "--expires", "1d"]);
  assert.equal(unknown.code, 1);
  assert.match(unknown.stderr, /not allowed/);
  assert.doesNotMatch(unknown.stderr, /not enabled yet|rolled out/);

  gateway.failNext({ status: 503, body: { error: "registry-unavailable", message: "m" } });
  const registry = await b6p(["marketplace", "list"]);
  assert.equal(registry.code, 1);
  assert.match(registry.stderr, /web-global/);
  const asJson = await b6p(["--json", "marketplace", "list"]);
  assert.equal(asJson.code, 0, "the next call works again");
});

test("refreshable: list shows the flag, refreshable on/off toggles it, and rotate --days sets a new expiry", async () => {
  gateway.grantToken("b6pt_e2e_refresh_01", ["kb:read"], { alias: "refresh-me", id: "tok_refresh" });
  const list = await b6p(["auth", "token", "list"]);
  assert.equal(list.code, 0, list.stderr);
  assert.match(list.stdout, /REFRESHABLE/);
  assert.match(list.stdout.split("\n").find((l) => /refresh-me/.test(l)) ?? "", /\bno\b/);

  const refused = await b6p(["auth", "token", "rotate", "--tokenid", "refresh-me", "--days", "90"]);
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /refreshable --tokenid <alias> on/);

  const before0 = gateway.requests.filter((r) => r.method === "PATCH").length;
  const declined = await b6p(["auth", "token", "refreshable", "on", "--tokenid", "refresh-me"], "\n");
  assert.equal(declined.code, 1, "an empty answer declines");
  assert.match(declined.stderr, /could stay valid indefinitely/);
  assert.equal(gateway.requests.filter((r) => r.method === "PATCH").length, before0, "nothing was changed");

  const on = await b6p(["auth", "token", "refreshable", "on", "--tokenid", "refresh-me"], "Make it refreshable\n");
  assert.equal(on.code, 0, on.stderr);
  assert.match(on.stdout, /is now refreshable/);
  // Already on: nothing at risk, so no question (stdin is empty, which would fail a prompt).
  const again = await b6p(["--json", "auth", "token", "refreshable", "on", "--tokenid", "refresh-me"]);
  assert.equal(again.code, 0, again.stderr);
  assert.doesNotMatch(again.stderr, /indefinitely/);
  assert.deepEqual((({ refreshable, was }) => ({ refreshable, was }))(JSON.parse(again.stdout)), {
    refreshable: true,
    was: true,
  });

  const before = Date.now();
  const rotated = await b6p(["--json", "auth", "token", "rotate", "--tokenid", "refresh-me", "--days", "365"]);
  assert.equal(rotated.code, 0, rotated.stderr);
  const body = JSON.parse(rotated.stdout);
  const expiry = Date.parse(body.token.expiresAt);
  assert.ok(Math.abs(expiry - (before + 365 * 86_400_000)) < 60_000, body.token.expiresAt);
  assert.equal(body.secret, body.token.token);

  const off = await b6p(["auth", "token", "refreshable", "off", "--tokenid", "refresh-me"]);
  assert.equal(off.code, 0, off.stderr);
  assert.match(off.stdout, /is now not refreshable/);
  assert.doesNotMatch(off.stderr, /indefinitely/, "turning it off never asks");

  const yes = await b6p(["--yes", "auth", "token", "refreshable", "on", "--tokenid", "refresh-me"]);
  assert.equal(yes.code, 0, yes.stderr);
  assert.match(yes.stdout, /is now refreshable/);
  assert.match(yes.stderr, /because --yes was passed/);

  const badDays = await b6p(["auth", "token", "rotate", "--tokenid", "refresh-me", "--days", "400"]);
  assert.equal(badDays.code, 1);
  assert.match(badDays.stderr, /from 1 to 365/);
  const badState = await b6p(["auth", "token", "refreshable", "maybe", "--tokenid", "refresh-me"]);
  assert.equal(badState.code, 1);
  assert.match(badState.stderr, /on or off/);
});

test("refreshable: turning it on for a token with scopes b6p's token lacks is explained; off still works", async () => {
  gateway.grantToken("b6pt_e2e_wide_0001", ["kb:manage"], { alias: "wide", id: "tok_wide" });
  const on = await b6p(["--yes", "auth", "token", "refreshable", "on", "--tokenid", "wide"]);
  assert.equal(on.code, 1);
  assert.match(on.stderr, /every scope/);
  assert.match(on.stderr, /it lacks `kb:manage`/);
  const off = await b6p(["auth", "token", "refreshable", "off", "--tokenid", "wide"]);
  assert.equal(off.code, 0, off.stderr);
});

test("refreshable: a gateway without refreshable tokens refuses --days and refreshable on before sending", async () => {
  gateway.refreshableServed = false;
  try {
    const before = gateway.requests.filter((r) => r.method !== "GET").length;
    const days = await b6p(["auth", "token", "rotate", "--tokenid", "wide", "--days", "30"]);
    assert.equal(days.code, 1);
    assert.match(days.stderr, /newer gateway/);
    const on = await b6p(["--yes", "auth", "token", "refreshable", "on", "--tokenid", "wide"]);
    assert.equal(on.code, 1);
    assert.match(on.stderr, /newer gateway/);
    assert.equal(gateway.requests.filter((r) => r.method !== "GET").length, before, "nothing but reads was sent");
  } finally {
    gateway.refreshableServed = true;
  }
});

test("refreshable: create --refreshable asks first, --yes goes ahead, and the token is minted refreshable", async () => {
  const posts = () => gateway.requests.filter((r) => r.method === "POST" && r.path === "/api/v1/tokens").length;
  const before = posts();
  const declined = await b6p(
    ["auth", "token", "create", "--alias", "refresh-new", "--scopes", "kb:read", "--refreshable"],
    "\n"
  );
  assert.equal(declined.code, 1);
  assert.match(declined.stderr, /Cancelled: no token was created/);
  assert.equal(posts(), before, "nothing was minted");

  const yes = await b6p([
    "--yes",
    "--json",
    "auth",
    "token",
    "create",
    "--alias",
    "refresh-new",
    "--scopes",
    "kb:read",
    "--refreshable",
  ]);
  assert.equal(yes.code, 0, yes.stderr);
  const body = JSON.parse(yes.stdout);
  assert.equal(body.refreshable, true);
  assert.equal(JSON.parse(gateway.requests.filter((r) => r.method === "POST").at(-1)?.body ?? "{}").refreshable, true);

  const plain = await b6p(["--json", "auth", "token", "create", "--alias", "plain-new", "--scopes", "kb:read"]);
  assert.equal(plain.code, 0, plain.stderr);
  assert.equal(JSON.parse(plain.stdout).refreshable, false);
  assert.equal(
    JSON.parse(gateway.requests.filter((r) => r.method === "POST").at(-1)?.body ?? "{}").refreshable,
    undefined
  );
});

test("refreshable: a gateway answering the opposite state fails, and --json carries the failure body", async () => {
  gateway.grantToken("b6pt_e2e_flip_0001", ["kb:read"], { alias: "flip", id: "tok_flip" });
  gateway.route({
    method: "PATCH",
    prefix: "/api/v1/tokens/tok_flip",
    scope: "tokens:self",
    handler: (_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "tok_flip", refreshable: false }));
    },
  });
  const r = await b6p(["--yes", "--json", "auth", "token", "refreshable", "on", "--tokenid", "flip"]);
  assert.equal(r.code, 1);
  const body = JSON.parse(r.stdout);
  assert.match(JSON.stringify(body.error), /not what was asked/);
  assert.equal(body.refreshable, undefined, "no success body");
});

test("an off-contract create never prints the minted secret: it names the 0600 recovery file, then fails", async () => {
  const fresh = "b6pt_e2e_fresh_0002";
  gateway.grantToken(fresh, ["kb:read", "tokens:self"], { alias: "fresh" });
  assert.equal((await b6p(["auth", "set"], `${fresh}\n`)).code, 0);
  gateway.route({
    method: "POST",
    prefix: "/api/v1/tokens",
    scope: "tokens:self",
    handler: (_req, res) => {
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify({ token: "b6pt_recovered_secret_9", alias: 42 }));
    },
  });
  const r = await b6p(["auth", "token", "create", "--alias", "weird", "--scopes", "kb:read"]);
  assert.equal(r.code, 1);
  assert.equal(r.stdout, "", "never on stdout (not a terminal here)");
  assert.ok(!r.stderr.includes("b6pt_recovered_secret_9"), "never on stderr");
  const kept = /b6p kept it in (\S+) \(readable only by you\)/.exec(r.stderr);
  assert.ok(kept !== null, r.stderr);
  assert.ok(kept[1].startsWith(path.join(home, ".b6p", "recovered-token-")), kept[1]);
  assert.equal(fs.readFileSync(kept[1], "utf8"), "b6pt_recovered_secret_9\n");
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(kept[1]).mode & 0o777, 0o600);
  }
  assert.match(r.stderr, /b6p auth set </);

  const j = await b6p(["--json", "auth", "token", "create", "--alias", "weird2", "--scopes", "kb:read"]);
  assert.equal(j.code, 1);
  const body = JSON.parse(j.stdout);
  assert.equal(body.secret, undefined, "no secret in the failure body");
  assert.ok(!j.stdout.includes("b6pt_recovered_secret_9"));
  assert.match(body.recoveryFile, /recovered-token-/);
  assert.equal(body.operation, "create");
  assert.equal(body.stored, false);
  assert.deepEqual(body.errors, [body.error], "the documented failure body is kept");
});
