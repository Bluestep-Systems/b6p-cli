// End-to-end spec for `b6p marketplace push-status` (with --wait and --timeout) and `retry`: the bundled CLI
// (dist/cli.js) against core's FakeGateway. HOME is a scratch folder.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  FakeGateway,
  type GatewayRollout,
  type GatewayRolloutConsumer,
  type GatewayRolloutConsumerStatus,
  type GatewayRolloutStage,
} from "@bluestep-systems/b6p-core";
import { isolatedEnv } from "./isolatedEnv";

const CLI = path.resolve(__dirname, "../dist/cli.js");
const SUPER = "b6pt_e2e_rollout_0001";
const READER = "b6pt_e2e_rollout_0002";
const NEWEST = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const OLDER = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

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

function consumer(
  tenant: string,
  status: GatewayRolloutConsumerStatus,
  code: string | null = null,
  reason: string | null = null
): GatewayRolloutConsumer {
  return { tenant, sets: ["s1"], status, code, reason, attempts: 1 };
}

function rollout(
  id: string,
  stage: GatewayRolloutStage,
  consumers: GatewayRolloutConsumer[],
  extra: Partial<GatewayRollout> = {}
): GatewayRollout {
  const counts = {
    WAITING: 0,
    PASSED: 0,
    UNAVAILABLE_RETRYING: 0,
    STALE_RETRYING: 0,
    REFUSED: 0,
    APPLIED: 0,
    BEHIND: 0,
    total: consumers.length,
  };
  for (const c of consumers) {
    counts[c.status]++;
  }
  return {
    id,
    repo: "pkg",
    pusher: { kind: "global-user", classid: 100, seqnum: 7 },
    pushedAt: "2026-12-14T10:00:00Z",
    commit: "a".repeat(40),
    tags: [],
    stage,
    code: null,
    reason: null,
    retriedBy: null,
    updatedAt: "2026-12-14T10:01:00Z",
    counts,
    consumers,
    ...extra,
  };
}

function writes(): string[] {
  return gateway.requests
    .filter((r) => r.method !== "GET" && r.path.startsWith("/api/v1/registry"))
    .map((r) => `${r.method} ${r.path}`);
}

async function useToken(token: string): Promise<void> {
  assert.equal((await b6p(["auth", "set"], `${token}\n`)).code, 0);
}

before(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "b6p-cli-rollout-"));
  gateway = await FakeGateway.start();
  gateway.grantToken(SUPER, ["registry:read", "registry:push"], { alias: "super", expiresAt: null });
  gateway.grantToken(READER, ["registry:read"], { alias: "reader", expiresAt: null });
  assert.equal((await b6p(["config", "set", "gatewayUrl", gateway.url])).code, 0);
  await useToken(SUPER);
});

after(async () => {
  await gateway.stop();
  fs.rmSync(home, { recursive: true, force: true });
});

beforeEach(() => {
  gateway.trueSuper = true;
  gateway.rollouts = [
    rollout(NEWEST, "BEHIND", [
      consumer("U900001", "APPLIED"),
      consumer("U900002", "BEHIND", "ATTEMPTS_EXHAUSTED", "tried too often"),
    ]),
    rollout(OLDER, "APPLIED", [consumer("U900001", "APPLIED"), consumer("U900002", "APPLIED")]),
  ];
  gateway.requests.length = 0;
});

test("push-status: shows the newest rollout, the organizations behind, and lists the older ones", async () => {
  const r = await b6p(["marketplace", "push-status", "pkg"]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, new RegExp(`Rollout ${NEWEST} of pkg`));
  assert.match(r.stdout, /stage:\s+BEHIND/);
  assert.match(r.stdout, /U900002\s+s1\s+BEHIND\s+ATTEMPTS_EXHAUSTED\s+tried too often/);
  assert.match(r.stdout, /Earlier rollouts:/);
  assert.ok(r.stdout.includes(OLDER), r.stdout);
});

test("push-status <id>: shows that rollout alone", async () => {
  const r = await b6p(["marketplace", "push-status", "pkg", OLDER]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, new RegExp(`Rollout ${OLDER} of pkg`));
  assert.doesNotMatch(r.stdout, /Earlier rollouts/);
});

test("push-status --json: the rollout and the others, typed", async () => {
  const j = JSON.parse((await b6p(["--json", "marketplace", "push-status", "pkg"])).stdout);
  assert.equal(j.rollout.id, NEWEST);
  assert.equal(j.rollout.stage, "BEHIND");
  assert.equal(j.rollout.counts.BEHIND, 1);
  assert.equal(j.others.length, 1);
  assert.equal(j.others[0].id, OLDER);
});

test("push-status of a rollout the gateway recovered after a restart: prints it, and --json passes the shape through", async () => {
  gateway.rollouts = [
    {
      ...rollout(NEWEST, "APPLIED", [consumer("U900001", "APPLIED")]),
      pusherKind: "crash-recovery",
      pusher: null,
    } as unknown as GatewayRollout,
  ];
  const r = await b6p(["marketplace", "push-status", "pkg"]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /by the gateway \(recovered after a restart\)/);
  const j = JSON.parse((await b6p(["--json", "marketplace", "push-status", "pkg"])).stdout);
  assert.deepEqual(j.rollout.pusher, { kind: "crash-recovery" });
});

test("push-status with no rollout on record says so, and is not a failure", async () => {
  gateway.rollouts = [];
  const r = await b6p(["marketplace", "push-status", "pkg"]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /No rollout of pkg/);
});

test("push-status of an unknown id: a not-found with the way on, exit 1", async () => {
  const r = await b6p(["marketplace", "push-status", "pkg", "c".repeat(32)]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /holds no record of that rollout/);
});

test("push-status with a malformed id sends nothing", async () => {
  const r = await b6p(["marketplace", "push-status", "pkg", "nope"]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /32 lowercase hex digits/);
  assert.equal(gateway.requests.filter((q) => q.path.includes("/rollouts")).length, 0);
});

test("push-status by a caller who is not a true-super: refused, and says who may", async () => {
  gateway.trueSuper = false;
  const r = await b6p(["marketplace", "push-status", "pkg"]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /Only true-super users may read marketplace rollouts/);
});

test("push-status with a token lacking registry:push names the scope", async () => {
  await useToken(READER);
  try {
    const r = await b6p(["marketplace", "push-status", "pkg"]);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /registry:push/);
  } finally {
    await useToken(SUPER);
  }
});

test("--timeout without --wait is refused before anything is sent", async () => {
  const r = await b6p(["marketplace", "push-status", "pkg", "--timeout", "5"]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /--timeout only means something with --wait/);
  assert.equal(gateway.requests.filter((q) => q.path.includes("/rollouts")).length, 0);
});

test("--timeout must be a whole number of seconds", async () => {
  const r = await b6p(["marketplace", "push-status", "pkg", "--wait", "--timeout", "soon"]);
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /whole number of seconds/);
});

test("--wait on a rollout applied everywhere exits 0", async () => {
  const r = await b6p(["marketplace", "push-status", "pkg", OLDER, "--wait"]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /stage:\s+APPLIED/);
  assert.match(r.stderr, /APPLIED: tested 2\/2, applied 2\/2/);
});

test("--wait follows a rollout in progress to its end, printing progress, and exits 0", async () => {
  gateway.rollouts = [rollout(NEWEST, "TESTING", [consumer("U900001", "WAITING"), consumer("U900002", "WAITING")])];
  setTimeout(() => {
    const r = gateway.rollouts[0];
    r.stage = "APPLYING";
    r.consumers.forEach((c) => (c.status = "PASSED"));
    r.counts = { ...r.counts, WAITING: 0, PASSED: 2 };
  }, 300);
  setTimeout(() => {
    const r = gateway.rollouts[0];
    r.stage = "APPLIED";
    r.consumers.forEach((c) => (c.status = "APPLIED"));
    r.counts = { ...r.counts, PASSED: 0, APPLIED: 2 };
  }, 1_300);
  const run = await b6p(["marketplace", "push-status", "pkg", "--wait"]);
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stderr, /TESTING: tested 0\/2, applied 0\/2/);
  assert.match(run.stderr, /APPLYING: tested 2\/2, applied 0\/2/);
  assert.match(run.stderr, /APPLIED: tested 2\/2, applied 2\/2/);
  assert.match(run.stdout, /Applied in every organization/);
});

test("--wait on a BEHIND rollout exits 1 and names the organizations, ATTEMPTS_EXHAUSTED included", async () => {
  const r = await b6p(["marketplace", "push-status", "pkg", "--wait"]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /1 of 2 organizations stayed behind\. Organizations: U900002 \(BEHIND ATTEMPTS_EXHAUSTED\)/);
  assert.match(r.stdout, /U900002\s+s1\s+BEHIND\s+ATTEMPTS_EXHAUSTED/);
});

test("--wait on a REFUSED, EXPIRED and STALE_BASE rollout exits 1", async () => {
  for (const stage of ["REFUSED", "EXPIRED", "STALE_BASE"] as const) {
    gateway.rollouts = [
      rollout(NEWEST, stage, [
        consumer("U900001", stage === "REFUSED" ? "REFUSED" : "PASSED", "DRIFTED", "would change more"),
      ]),
    ];
    const r = await b6p(["marketplace", "push-status", "pkg", "--wait"]);
    assert.equal(r.code, 1, stage);
    assert.match(r.stdout, new RegExp(`stage:\\s+${stage}`));
  }
});

test("--wait --json: one document with applied and timedOut, progress kept off stdout", async () => {
  const r = await b6p(["--json", "marketplace", "push-status", "pkg", OLDER, "--wait"]);
  assert.equal(r.code, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.applied, true);
  assert.equal(j.timedOut, false);
  assert.equal(j.rollout.stage, "APPLIED");
  const failed = JSON.parse((await b6p(["--json", "marketplace", "push-status", "pkg", "--wait"])).stdout);
  assert.equal(failed.applied, false);
});

test("--wait --timeout: a rollout still in progress when the time runs out exits 1 and says how to follow on", async () => {
  gateway.rollouts = [rollout(NEWEST, "TESTING", [consumer("U900001", "WAITING")])];
  const started = Date.now();
  const r = await b6p(["marketplace", "push-status", "pkg", "--wait", "--timeout", "1"]);
  assert.equal(r.code, 1);
  assert.ok(Date.now() - started < 10_000);
  assert.match(r.stderr, /wait ran out/);
  assert.match(r.stderr, new RegExp(`b6p marketplace push-status pkg ${NEWEST} --wait`));
  assert.match(r.stdout, /stage:\s+TESTING/);
});

test("--wait with no rollout to wait for exits 1", async () => {
  gateway.rollouts = [];
  const r = await b6p(["marketplace", "push-status", "pkg", "--wait"]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /no rollout of pkg to wait for/);
});

test("retry: with no terminal and no --yes it refuses and sends no POST", async () => {
  const r = await b6p(["marketplace", "retry", "pkg", NEWEST]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /nothing was retried/);
  assert.match(r.stderr, /Pass --yes/);
  assert.deepEqual(writes(), []);
});

test("retry --yes: re-drives the rollout and prints the way to follow it", async () => {
  const r = await b6p(["--yes", "marketplace", "retry", "pkg", NEWEST]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stderr, /applies rollout .* again in 1 organization left behind/);
  assert.match(r.stdout, /Retrying rollout aaaaaaaa.* of pkg: APPLYING/);
  assert.match(r.stdout, new RegExp(`b6p marketplace push-status pkg ${NEWEST} --wait`));
  assert.deepEqual(writes(), [`POST /api/v1/registry/repos/pkg/rollouts/${NEWEST}/retry`]);
  assert.ok(gateway.rollouts[0].retriedBy !== null);
});

test("retry: typing the repository name goes ahead; anything else cancels", async () => {
  const no = await b6p(["marketplace", "retry", "pkg", NEWEST], "wrong\n");
  assert.equal(no.code, 1);
  assert.match(no.stderr, /Cancelled: nothing was retried/);
  assert.deepEqual(writes(), []);
  const yes = await b6p(["marketplace", "retry", "pkg", NEWEST], "pkg\n");
  assert.equal(yes.code, 0, yes.stderr);
  assert.equal(writes().length, 1);
});

test("retry of a rollout that is not BEHIND is refused without a POST", async () => {
  const r = await b6p(["--yes", "marketplace", "retry", "pkg", OLDER]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /is APPLIED, not BEHIND/);
  assert.deepEqual(writes(), []);
});

test("retry --yes --json: the rollout as it now stands", async () => {
  const j = JSON.parse((await b6p(["--yes", "--json", "marketplace", "retry", "pkg", NEWEST])).stdout);
  assert.equal(j.rollout.stage, "APPLYING");
  assert.ok(j.rollout.retriedBy !== null);
});

test("retry of an unknown rollout: not-found, exit 1", async () => {
  const r = await b6p(["--yes", "marketplace", "retry", "pkg", "c".repeat(32)]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /holds no record of that rollout/);
});

test("--wait --quiet prints no progress lines", async () => {
  const r = await b6p(["--quiet", "marketplace", "push-status", "pkg", OLDER, "--wait"]);
  assert.equal(r.code, 0, r.stderr);
  assert.doesNotMatch(r.stderr, /tested \d+\/\d+/);
  assert.match(r.stdout, /stage:\s+APPLIED/);
});

test("--timeout counts the first lookup: a slow lookup that uses it up ends the wait with no further poll", async () => {
  gateway.rollouts = [rollout(NEWEST, "TESTING", [consumer("U900001", "WAITING")])];
  gateway.delayMs = 1_500;
  try {
    const r = await b6p(["marketplace", "push-status", "pkg", "--wait", "--timeout", "1"]);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /wait ran out/);
    assert.equal(gateway.requests.filter((q) => q.path.endsWith(`/rollouts/${NEWEST}`)).length, 0);
  } finally {
    gateway.delayMs = 0;
  }
});

test("push-status names the organization still waiting, and so does a wait that ran out", async () => {
  gateway.rollouts = [rollout(NEWEST, "APPLYING", [consumer("U900001", "APPLIED"), consumer("U900002", "WAITING")])];
  const plain = await b6p(["marketplace", "push-status", "pkg"]);
  assert.equal(plain.code, 0, plain.stderr);
  assert.match(plain.stdout, /need attention or are pending \(1 of 2\)/);
  assert.match(plain.stdout, /U900002\s+s1\s+WAITING/);
  const waited = await b6p(["marketplace", "push-status", "pkg", "--wait", "--timeout", "1"]);
  assert.equal(waited.code, 1);
  assert.match(waited.stderr, /wait ran out/);
  assert.match(waited.stdout, /U900002\s+s1\s+WAITING/);
});

test("retry --wait follows the retried rollout to its end and exits 0", async () => {
  setTimeout(() => {
    const r = gateway.rollouts[0];
    r.stage = "APPLIED";
    r.consumers.forEach((c) => (c.status = "APPLIED"));
    r.counts = { ...r.counts, WAITING: 0, BEHIND: 0, APPLIED: r.consumers.length };
  }, 1_300);
  const r = await b6p(["--yes", "marketplace", "retry", "pkg", NEWEST, "--wait"]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stderr, /APPLYING: tested 2\/2, applied 1\/2/);
  assert.match(r.stderr, /APPLIED: tested 2\/2, applied 2\/2/);
  assert.match(r.stdout, /Applied in every organization/);
  assert.doesNotMatch(r.stdout, /Follow it with/);
  assert.deepEqual(writes(), [`POST /api/v1/registry/repos/pkg/rollouts/${NEWEST}/retry`]);
});

test("retry --wait --timeout: a retry still going when the time runs out exits 1, naming who is outstanding", async () => {
  const r = await b6p(["--yes", "marketplace", "retry", "pkg", NEWEST, "--wait", "--timeout", "1"]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /wait ran out/);
  assert.match(r.stdout, /U900002\s+s1\s+WAITING/);
  assert.equal(writes().length, 1);
});

test("retry --wait --quiet prints no progress; --json is one document", async () => {
  setTimeout(() => {
    const r = gateway.rollouts[0];
    r.stage = "APPLIED";
    r.consumers.forEach((c) => (c.status = "APPLIED"));
    r.counts = { ...r.counts, WAITING: 0, BEHIND: 0, APPLIED: r.consumers.length };
  }, 300);
  const q = await b6p(["--yes", "--quiet", "marketplace", "retry", "pkg", NEWEST, "--wait"]);
  assert.equal(q.code, 0, q.stderr);
  assert.doesNotMatch(q.stderr, /tested \d+\/\d+/);
  gateway.rollouts[0].stage = "BEHIND";
  gateway.rollouts[0].consumers[1].status = "BEHIND";
  gateway.rollouts[0].counts = { ...gateway.rollouts[0].counts, BEHIND: 1, APPLIED: 1 };
  setTimeout(() => {
    gateway.rollouts[0].stage = "APPLIED";
    gateway.rollouts[0].consumers.forEach((c) => (c.status = "APPLIED"));
  }, 300);
  const j = JSON.parse((await b6p(["--yes", "--json", "marketplace", "retry", "pkg", NEWEST, "--wait"])).stdout);
  assert.equal(j.applied, true);
  assert.equal(j.rollout.stage, "APPLIED");
});

test("retry --timeout without --wait is refused before anything is sent", async () => {
  const r = await b6p(["--yes", "marketplace", "retry", "pkg", NEWEST, "--timeout", "5"]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /--timeout only means something with --wait/);
  assert.equal(gateway.requests.length, 0);
});
