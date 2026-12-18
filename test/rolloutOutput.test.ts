// Spec for the words of `b6p marketplace push-status`: the progress line, the description of a rollout, and the
// verdict that decides `--wait`'s exit code.
import { test } from "node:test";
import assert from "node:assert/strict";
import type {
  GatewayRollout,
  GatewayRolloutConsumer,
  GatewayRolloutConsumerStatus,
  GatewayRolloutStage,
} from "@bluestep-systems/b6p-core";
import {
  describeOthers,
  describeRollout,
  fullyApplied,
  pendingConsumers,
  progressLine,
  troubledConsumers,
  waitFailure,
} from "../src/rolloutOutput";

const ID = "0123456789abcdef0123456789abcdef";

function consumer(
  tenant: string,
  status: GatewayRolloutConsumerStatus,
  code: string | null = null,
  reason: string | null = null
): GatewayRolloutConsumer {
  return { tenant, sets: ["s1"], status, code, reason, attempts: 1 };
}

function rollout(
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
    id: ID,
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

test("progress while testing: tested counts the organizations that passed or refused", () => {
  const r = rollout("TESTING", [
    consumer("t1", "PASSED"),
    consumer("t2", "PASSED"),
    consumer("t3", "UNAVAILABLE_RETRYING", "UNAVAILABLE", "web did not answer"),
    consumer("t4", "WAITING"),
  ]);
  assert.equal(progressLine(r), "TESTING: tested 2/4, applied 0/4, 1 being asked again");
});

test("progress while applying: every organization is tested, applied counts the applied", () => {
  const r = rollout("APPLYING", [consumer("t1", "APPLIED"), consumer("t2", "WAITING"), consumer("t3", "WAITING")]);
  assert.equal(progressLine(r), "APPLYING: tested 3/3, applied 1/3");
});

test("progress names the refused and the left behind", () => {
  assert.match(progressLine(rollout("REFUSED", [consumer("t1", "REFUSED", "DRIFTED", "x")])), /1 refused/);
  assert.match(
    progressLine(rollout("BEHIND", [consumer("t1", "BEHIND", "STALE", "x")])),
    /tested 1\/1, applied 0\/1, 1 behind/
  );
});

test("only an APPLIED rollout with nothing behind or refused is fully applied", () => {
  assert.equal(fullyApplied(rollout("APPLIED", [consumer("t1", "APPLIED")])), true);
  assert.equal(fullyApplied(rollout("APPLIED", [])), true, "no organization runs the package");
  assert.equal(fullyApplied(rollout("APPLIED", [consumer("t1", "BEHIND", "STALE", "x")])), false);
  for (const stage of [
    "BEHIND",
    "REFUSED",
    "STALE_BASE",
    "EXPIRED",
    "NEEDS_A_PERSON",
    "TESTING",
    "APPLYING",
  ] as const) {
    assert.equal(fullyApplied(rollout(stage, [consumer("t1", "APPLIED")])), false, stage);
  }
});

test("describing a BEHIND rollout lists the organizations as the gateway names them, with the retry command", () => {
  const r = rollout(
    "BEHIND",
    [
      consumer("U900001", "APPLIED"),
      consumer("U900002", "BEHIND", "ATTEMPTS_EXHAUSTED", "tried too often"),
      consumer("U900003", "BEHIND", "VERSION_CONFLICT", "two versions"),
    ],
    { retriedBy: { classid: 100, seqnum: 9, at: "2026-12-14T11:00:00Z" } }
  );
  const text = describeRollout(r);
  assert.match(text, /Rollout 0123456789abcdef0123456789abcdef of pkg/);
  assert.match(text, /stage:\s+BEHIND/);
  assert.match(text, /retried:\s+2026-12-14T11:00:00Z by user 100\/9/);
  assert.match(text, /b6p marketplace retry pkg 0123456789abcdef0123456789abcdef/);
  assert.match(text, /Organizations that need attention \(2 of 3\)/);
  assert.match(text, /U900002\s+s1\s+BEHIND\s+ATTEMPTS_EXHAUSTED\s+tried too often/);
  assert.match(text, /U900003\s+s1\s+BEHIND\s+VERSION_CONFLICT/);
  assert.doesNotMatch(text, /U900001/);
});

test("describing a rollout the gateway recovered after a restart names the gateway, not a user", () => {
  const r = rollout("APPLIED", [consumer("U1", "APPLIED")], { pusher: { kind: "crash-recovery" } });
  const text = describeRollout(r);
  assert.match(text, /pushed:\s+2026-12-14T10:00:00Z by the gateway \(recovered after a restart\)/);
  assert.doesNotMatch(text, /by user/);
  assert.match(describeRollout(rollout("APPLIED", [])), /pushed:\s+2026-12-14T10:00:00Z by user 100\/7/);
});

test("describing a refused rollout says nothing changed and why", () => {
  const r = rollout("REFUSED", [consumer("U1", "REFUSED", "DRIFTED", "would change more")], {
    code: "DRIFTED",
    reason: "an organization refused the push",
  });
  const text = describeRollout(r);
  assert.match(text, /why:\s+DRIFTED: an organization refused the push/);
  assert.match(text, /discarded and nothing changed/);
  assert.match(text, /U1\s+s1\s+REFUSED\s+DRIFTED\s+would change more/);
});

test("every stage has advice, and none of it leaks a command that does not exist", () => {
  for (const stage of [
    "CHECKING",
    "TESTING",
    "MOVING",
    "APPLYING",
    "APPLIED",
    "BEHIND",
    "REFUSED",
    "STALE_BASE",
    "EXPIRED",
    "NEEDS_A_PERSON",
  ] as const) {
    const text = describeRollout(rollout(stage, []));
    assert.ok(text.includes(`stage:     ${stage}`), stage);
    for (const [command] of text.matchAll(/b6p marketplace \w[\w-]*/g)) {
      assert.ok(["b6p marketplace retry", "b6p marketplace push-status"].includes(command), command);
    }
  }
});

test("a rollout with no commit recorded says so; tags are listed with short commits", () => {
  const text = describeRollout(rollout("TESTING", [], { commit: null, tags: [{ tag: "v2", commit: "b".repeat(40) }] }));
  assert.match(text, /commit:\s+\(not recorded\)/);
  assert.match(text, /tags:\s+v2 \(bbbbbbb\)/);
});

test("troubled organizations: refused, behind, or carrying a code while not applied", () => {
  const r = rollout("TESTING", [
    consumer("a", "PASSED"),
    consumer("b", "STALE_RETRYING", "STALE", "moved"),
    consumer("c", "REFUSED", "DRIFTED", "x"),
    consumer("d", "APPLIED", "UNAVAILABLE", "once"),
  ]);
  assert.deepEqual(
    troubledConsumers(r).map((c) => c.tenant),
    ["b", "c"]
  );
});

test("the earlier rollouts are listed briefly, at most five", () => {
  assert.equal(describeOthers([]), "");
  const many = Array.from({ length: 7 }, (_, i) => ({
    ...rollout("APPLIED", [consumer("t", "APPLIED")]),
    id: String(i).repeat(32),
  }));
  const text = describeOthers(many);
  assert.match(text, /Earlier rollouts:/);
  assert.match(text, /APPLIED\s+2026-12-14T10:00:00Z\s+1\/1/);
  assert.match(text, /\(2 more; pass an id to see one\)/);
  assert.equal(text.split("\n").filter((l) => l.includes("1/1")).length, 5);
});

test("wait failures: a timeout tells how to follow on; the others name the organizations", () => {
  const running = rollout("TESTING", [consumer("t", "WAITING")]);
  assert.match(waitFailure(running, true), /wait ran out/);
  assert.match(waitFailure(running, true), /b6p marketplace push-status pkg 0123456789abcdef0123456789abcdef --wait/);
  const behind = rollout("BEHIND", [consumer("U2", "BEHIND", "ATTEMPTS_EXHAUSTED", "x")]);
  assert.match(
    waitFailure(behind, false),
    /1 of 1 organizations stayed behind\. Organizations: U2 \(BEHIND ATTEMPTS_EXHAUSTED\)/
  );
  assert.match(waitFailure(rollout("STALE_BASE", []), false), /Rebase and push again/);
  assert.match(waitFailure(rollout("EXPIRED", []), false), /expired/);
  assert.match(waitFailure(rollout("NEEDS_A_PERSON", []), false), /person must settle/);
  assert.match(
    waitFailure(rollout("REFUSED", [consumer("U3", "REFUSED", "DRIFTED", "x")]), false),
    /refused and discarded\. Organizations: U3 \(REFUSED DRIFTED\)/
  );
});

test("describing an APPLYING rollout lists the waiting organization after the troubled ones", () => {
  const r = rollout("APPLYING", [
    consumer("U900001", "APPLIED"),
    consumer("U900002", "WAITING"),
    consumer("U900003", "BEHIND", "STALE", "moved"),
  ]);
  const text = describeRollout(r);
  assert.match(text, /Organizations that need attention or are pending \(2 of 3\)/);
  assert.match(text, /U900002\s+s1\s+WAITING/);
  assert.doesNotMatch(text, /U900001/);
  assert.ok(text.indexOf("U900003") < text.indexOf("U900002"), "troubled first, pending after");
  assert.deepEqual(
    pendingConsumers(r).map((c) => c.tenant),
    ["U900002"]
  );
});
