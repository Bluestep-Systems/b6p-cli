// Specs for `b6p site`: finding the tenant (--host, the repo URL, or a clone's origin), and what each verb prints,
// emits and exits with for every outcome core can hand it.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Err } from "@bluestep-systems/b6p-core";
import {
  deployReportLines,
  resolveGeneralRepoUrl,
  resolveHost,
  runDeployFromRepo,
  runDeploySite,
  runSiteStatus,
  siteCommand,
  type SiteDeployStatus,
  type SiteIo,
  type SiteOps,
} from "../src/commands/site";
import { originOf } from "../src/commands/component";

const ORIGIN = "https://config.example.net";
const URL_ = `${ORIGIN}/git/general/marketing-site.git`;
const CONFIG = `[remote "origin"]\n\turl = ${URL_}\n`;

function inTemp(body: (root: string) => void): void {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "b6p-site-"));
  try {
    body(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function cloneIn(root: string, config: string): void {
  fs.mkdirSync(path.join(root, ".git"), { recursive: true });
  fs.writeFileSync(path.join(root, ".git", "config"), config);
}

const status = (over: Partial<SiteDeployStatus> = {}): SiteDeployStatus => ({
  siteId: "1234",
  state: "DEPLOYED",
  source: "forge:marketing-site",
  ref: "master",
  deployedCommit: "0123456789abcdef0123456789abcdef01234567",
  error: null,
  ...over,
});

// ── tenant and repo resolution ───────────────────────────────────────

test("originOf keeps scheme, host and port only, and refuses anything but https", () => {
  assert.equal(
    originOf("https://alice:FAKEsecret123@config.example.net:8443/git/general/a.git?x=1#y"),
    "https://config.example.net:8443"
  );
  assert.equal(originOf(ORIGIN), ORIGIN);
  assert.equal(originOf("http://config.example.net"), null);
  assert.equal(originOf("git@config.example.net:org/repo.git"), null);
  assert.equal(originOf("not a url"), null);
});

test("resolveHost: --host wins, then the repo URL, then the clone's origin, else an error naming the ways", () => {
  inTemp((root) => {
    assert.throws(() => resolveHost(undefined, undefined, root, root), /--host.*clone/);
    cloneIn(root, CONFIG);
    assert.deepEqual(resolveHost(undefined, undefined, root, root), { origin: ORIGIN, fromClone: true });
    assert.deepEqual(resolveHost(undefined, "https://other.example.net/git/general/b.git", root, root), {
      origin: "https://other.example.net",
      fromClone: false,
    });
    assert.deepEqual(resolveHost("https://third.example.net/", "https://other.example.net/x.git", root, root), {
      origin: "https://third.example.net",
      fromClone: false,
    });
    assert.throws(() => resolveHost("http://third.example.net", undefined, root, root), /https address/);
    assert.throws(() => resolveHost(undefined, "ssh://other.example.net/x.git", root, root), /general repo URL/);
  });
});

test("resolveHost infers a tenant only from a BlueStep general repo URL: a github.com origin is never one", () => {
  inTemp((root) => {
    cloneIn(root, '[remote "origin"]\n\turl = https://github.com/org/repo.git\n');
    assert.throws(() => resolveHost(undefined, undefined, root, root), /--host/);
    assert.throws(
      () => resolveHost(undefined, "https://github.com/org/repo.git", root, root),
      /not a BlueStep Git general repo URL.*--host/
    );
    assert.deepEqual(resolveHost("https://tenant.example.net", undefined, root, root), {
      origin: "https://tenant.example.net",
      fromClone: false,
    });
    cloneIn(root, '[remote "origin"]\n\turl = https://config.example.net/git/component/a.git\n');
    assert.throws(
      () => resolveHost(undefined, undefined, root, root),
      /--host/,
      "a component repo is not a general repo"
    );
  });
});

test("resolveHost refuses an empty or blank --host instead of falling back to the repo or clone", () => {
  inTemp((root) => {
    cloneIn(root, CONFIG);
    for (const blank of ["", "   "]) {
      assert.throws(() => resolveHost(blank, URL_, root, root), /--host is empty/);
      assert.throws(() => resolveHost(blank, undefined, root, root), /--host is empty/);
    }
  });
});

test("resolveGeneralRepoUrl: the positional wins, then the clone's origin; credentials are dropped from both", () => {
  inTemp((root) => {
    assert.throws(() => resolveGeneralRepoUrl(undefined, root, root), /inside a clone.*or pass the URL/);
    cloneIn(
      root,
      `[remote "origin"]\n\turl = https://alice:FAKEsecret123@config.example.net/git/general/marketing-site.git\n`
    );
    assert.deepEqual(resolveGeneralRepoUrl(undefined, root, root), { url: URL_, fromClone: true });
    assert.deepEqual(
      resolveGeneralRepoUrl("https://bob:FAKEsecret456@other.example.net/git/general/b.git", root, root),
      {
        url: "https://other.example.net/git/general/b.git",
        fromClone: false,
      }
    );
  });
});

test("siteCommand quotes for the shell and leaves --host out when the clone supplies it", () => {
  assert.equal(
    siteCommand("status", "1234", { origin: ORIGIN, fromClone: false }, "posix"),
    `b6p site status --site 1234 --host ${ORIGIN}`
  );
  assert.equal(
    siteCommand("status", "1234", { origin: ORIGIN, fromClone: true }, "posix"),
    "b6p site status --site 1234"
  );
  assert.equal(
    siteCommand("deploy", "a b", { origin: ORIGIN, fromClone: true }, "powershell"),
    "b6p site deploy --site 'a b'"
  );
});

// ── report lines ─────────────────────────────────────────────────────

test("deployReportLines: state line, short served commit, and the failure with control characters dropped", () => {
  assert.deepEqual(deployReportLines(status()), {
    info: ["Site 1234 (forge:marketing-site@master): DEPLOYED", "Serving commit 0123456789ab"],
    notices: [],
  });
  assert.deepEqual(
    deployReportLines(status({ state: "FAILED", deployedCommit: null, error: "\u001b[2Jcheckout failed" })),
    {
      info: ["Site 1234 (forge:marketing-site@master): FAILED"],
      notices: ["  Error: [2Jcheckout failed"],
    }
  );
});

// ── the actions ──────────────────────────────────────────────────────

interface Recorded {
  json: unknown[];
  failed: string[];
  info: string[];
  notices: string[];
  io: SiteIo;
}

function recorder(): Recorded {
  const r: Recorded = {
    json: [],
    failed: [],
    info: [],
    notices: [],
    io: {
      emitJson: (payload) => r.json.push(payload),
      fail: (message) => r.failed.push(message),
      info: (message) => r.info.push(message),
      notice: (message) => r.notices.push(message),
    },
  };
  return r;
}

/** Fake ops: `queued` is what a deploy answers, `final` what the wait settles on (default: the queued ones). */
function ops(opts: {
  queued?: SiteDeployStatus[];
  final?: SiteDeployStatus[];
  status?: SiteDeployStatus;
  error?: Error;
}): { ops: SiteOps; calls: Array<{ verb: string; args: unknown[] }> } {
  const calls: Array<{ verb: string; args: unknown[] }> = [];
  const record = (verb: string, ...args: unknown[]): void => {
    calls.push({ verb, args });
    if (opts.error) {
      throw opts.error;
    }
  };
  return {
    calls,
    ops: {
      deploy: async (origin, siteId) => (record("deploy", origin, siteId), (opts.queued ?? [])[0]),
      deployFromRepo: async (origin, name) => (record("deployFromRepo", origin, name), opts.queued ?? []),
      status: async (origin, siteId) => (record("status", origin, siteId), opts.status as SiteDeployStatus),
      wait: async (origin, sites) => (
        record(
          "wait",
          origin,
          sites.map((s) => s.siteId)
        ),
        opts.final ?? [...sites]
      ),
      parseRepoUrl: (url) => {
        const m = /^(https:\/\/[^/]+)\/git\/general\/(.+?)(?:\.git)?$/.exec(url);
        if (!m) {
          throw new Error(`Not a general repo URL: ${url}`);
        }
        return { origin: m[1], repoName: m[2] };
      },
    },
  };
}

const HOST = { origin: ORIGIN, fromClone: false };
const pending = (id = "1234"): SiteDeployStatus => status({ siteId: id, state: "PENDING", deployedCommit: null });

test("deploy --site: queued, waited, DEPLOYED is one JSON body and no failure", async () => {
  const done = status();
  const fake = ops({ queued: [pending()], final: [done] });
  const r = recorder();
  await runDeploySite(fake.ops, r.io, HOST, "1234", { wait: true }, "posix");
  assert.deepEqual(
    fake.calls.map((c) => c.verb),
    ["deploy", "wait"]
  );
  assert.deepEqual(fake.calls[0].args, [ORIGIN, "1234"]);
  assert.deepEqual(r.json, [done]);
  assert.deepEqual(r.failed, []);
  assert.deepEqual(r.notices, []);
});

test("deploy --site: FAILED fails, shows the error, and says the old commit is still served", async () => {
  const failed = status({ state: "FAILED", error: "ref not found" });
  const r = recorder();
  await runDeploySite(ops({ queued: [pending()], final: [failed] }).ops, r.io, HOST, "1234", { wait: true }, "posix");
  assert.deepEqual(r.json, [failed]);
  assert.equal(r.failed.length, 1);
  assert.match(r.failed[0], /The deploy failed.*still served/);
  assert.deepEqual(r.notices, ["  Error: ref not found"]);
});

test("deploy --site: a wait that ran out fails and prints the status command", async () => {
  const r = recorder();
  await runDeploySite(
    ops({ queued: [pending()], final: [pending()] }).ops,
    r.io,
    HOST,
    "1234",
    { wait: true },
    "posix"
  );
  assert.equal(r.failed.length, 1);
  assert.match(r.failed[0], /had not finished when the wait ran out/);
  assert.deepEqual(r.notices, [`To read its state later: b6p site status --site 1234 --host ${ORIGIN}`]);
});

test("deploy --site --no-wait: queued is a success, never waits, and names the status command", async () => {
  const fake = ops({ queued: [pending()] });
  const r = recorder();
  await runDeploySite(fake.ops, r.io, { origin: ORIGIN, fromClone: true }, "1234", { wait: false }, "posix");
  assert.deepEqual(
    fake.calls.map((c) => c.verb),
    ["deploy"]
  );
  assert.deepEqual(r.failed, []);
  assert.deepEqual(r.json, [pending()]);
  assert.deepEqual(r.notices, ["To read its state: b6p site status --site 1234"]);
});

test("deploy by repo: parses the URL, queues, waits for every site, emits an array", async () => {
  const queued = [pending("1"), pending("2")];
  const done = [status({ siteId: "1" }), status({ siteId: "2" })];
  const fake = ops({ queued, final: done });
  const r = recorder();
  await runDeployFromRepo(fake.ops, r.io, URL_, { wait: true }, "posix");
  assert.deepEqual(fake.calls[0], { verb: "deployFromRepo", args: [ORIGIN, "marketing-site"] });
  assert.deepEqual(fake.calls[1], { verb: "wait", args: [ORIGIN, ["1", "2"]] });
  assert.deepEqual(r.json, [done]);
  assert.deepEqual(r.failed, []);
  assert.equal(r.info.filter((l) => l.endsWith("DEPLOYED")).length, 2);
});

test("deploy by repo: one FAILED site among several fails the command and counts them", async () => {
  const r = recorder();
  await runDeployFromRepo(
    ops({
      queued: [pending("1"), pending("2")],
      final: [status({ siteId: "1" }), status({ siteId: "2", state: "FAILED", error: "boom" })],
    }).ops,
    r.io,
    URL_,
    { wait: true },
    "posix"
  );
  assert.equal(r.failed.length, 1);
  assert.match(r.failed[0], /^1 of 2 deploys failed/);
});

test("deploy by repo: no site fed by the repo is a failure with that message and an empty JSON array", async () => {
  const r = recorder();
  await runDeployFromRepo(ops({ queued: [] }).ops, r.io, URL_, { wait: true }, "posix");
  assert.deepEqual(r.failed, ["No GitSite you may edit deploys from marketing-site."]);
  assert.deepEqual(r.json, [[]]);
});

test("deploy by repo --no-wait: queued sites are a success; each gets its status command", async () => {
  const fake = ops({ queued: [pending("1"), pending("2")] });
  const r = recorder();
  await runDeployFromRepo(fake.ops, r.io, URL_, { wait: false }, "posix");
  assert.deepEqual(r.failed, []);
  assert.equal(fake.calls.length, 1);
  assert.deepEqual(r.notices, [
    `To read its state: b6p site status --site 1 --host ${ORIGIN}`,
    `To read its state: b6p site status --site 2 --host ${ORIGIN}`,
  ]);
});

test("deploy by repo: a URL core refuses fails before any request; from a clone, the user is told where it came from", async () => {
  const refused = new Err.GitSiteUrlError("Not a general repo URL: https://github.com/org/repo.git (expected …)");
  const fake = ops({});
  fake.ops.parseRepoUrl = () => {
    throw refused;
  };
  const typed = recorder();
  await runDeployFromRepo(fake.ops, typed.io, "https://github.com/org/repo.git", { wait: true }, "posix", false);
  assert.deepEqual(typed.failed, [refused.message]);
  assert.deepEqual(typed.notices, []);
  const clone = recorder();
  await runDeployFromRepo(fake.ops, clone.io, "https://github.com/org/repo.git", { wait: true }, "posix", true);
  assert.deepEqual(clone.failed, [refused.message]);
  assert.match(clone.notices[0], /this clone's origin.*b6p site deploy https:\/\/<host>\/git\/general\/<name>\.git/);
  assert.deepEqual(fake.calls, []);
});

test("deploy by repo: an error that is not a URL refusal is thrown on", async () => {
  const fake = ops({});
  fake.ops.parseRepoUrl = () => {
    throw new Error("odd");
  };
  await assert.rejects(runDeployFromRepo(fake.ops, recorder().io, URL_, { wait: true }, "posix"), /odd/);
});

test("status: any state is reported, none fails: the command read the state", async () => {
  for (const state of ["NOT_DEPLOYED", "PENDING", "DEPLOYED", "FAILED"] as const) {
    const s = status({ state, error: state === "FAILED" ? "x" : null });
    const fake = ops({ status: s });
    const r = recorder();
    await runSiteStatus(fake.ops, r.io, HOST, "1234");
    assert.deepEqual(fake.calls[0], { verb: "status", args: [ORIGIN, "1234"] });
    assert.deepEqual(r.json, [s], state);
    assert.deepEqual(r.failed, [], state);
  }
});

test("every verb: a refusal or error from core is thrown on, for the top level to report", async () => {
  const refusal = new Error("refused");
  await assert.rejects(
    runDeploySite(ops({ error: refusal }).ops, recorder().io, HOST, "1", { wait: true }, "posix"),
    (e) => e === refusal
  );
  await assert.rejects(
    runDeployFromRepo(ops({ error: refusal }).ops, recorder().io, URL_, { wait: true }, "posix"),
    (e) => e === refusal
  );
  await assert.rejects(runSiteStatus(ops({ error: refusal }).ops, recorder().io, HOST, "1"), (e) => e === refusal);
});

test("every human-readable line drops terminal control characters from server-supplied text", () => {
  const evil = status({
    ref: "main\u001b[2J",
    source: "forge:x\u0007",
    siteId: "12\u001b[0m34",
    deployedCommit: "ab\u009bcd",
    error: "e\u001b[1m",
  });
  const lines = deployReportLines(evil);
  for (const line of [...lines.info, ...lines.notices]) {
    assert.doesNotMatch(line, /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/);
  }
  assert.match(lines.info[0], /main\[2J/);
  assert.doesNotMatch(siteCommand("status", "12\u001b[0m34", HOST, "posix"), /\u001b/);
});
