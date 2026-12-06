// Spec for `b6p kb read <ref> [page]`: the bundled CLI against core's FakeGateway, with real git clones for the
// fallback. Which route, which file, when the clone is read and that a 404 is final are core's
// (`core.gateway.kb.readPage`); this pins the wiring: stdout is the page untouched, one stderr line says where it
// came from, --json is core's result, failures exit 1 with reason fields, and the default clone folder.
//
// Synthetic tokens only; HOME is a throwaway folder (isolatedEnv).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import type * as http from "node:http";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { FakeGateway } from "@bluestep-systems/b6p-core";
import { defaultClone, readSourceLine } from "../src/commands/kb";
import { isolatedEnv } from "./isolatedEnv";

const CLI = path.resolve(__dirname, "../dist/cli.js");
const TOKEN = "b6pt_kb_read_test_0001";
const COMMIT = "0123456789abcdef0123456789abcdef01234567";

let gateway: FakeGateway;
let home: string;
let scratch: string;
let fleetClone: string;
let cloneHead: string;
/**
 * What the internal page route answers: the pages it serves, or a status for every request.
 * @lastreviewed null
 */
let pages: Record<string, string> = {};
let pageStatus: number | null = null;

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
      cwd: scratch,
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

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", args, { cwd, env: isolatedEnv(home), encoding: "utf8" });
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

/**
 * A local repository whose origin is `url`, with `files` committed.
 * @lastreviewed null
 */
function makeClone(dir: string, url: string, files: Record<string, string>): string {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  }
  git(dir, "add", "-A");
  git(dir, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "pages");
  git(dir, "remote", "add", "origin", url);
  return git(dir, "rev-parse", "HEAD");
}

function servePage(req: http.IncomingMessage, res: http.ServerResponse, base: string): void {
  if (pageStatus !== null) {
    res.writeHead(pageStatus).end();
    return;
  }
  const p = decodeURIComponent(new URL(req.url ?? "/", gateway.url).pathname.slice(base.length));
  if (pages[p] !== undefined) {
    res
      .writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "X-Knowledge-Base-Commit": COMMIT })
      .end(pages[p]);
  } else if (pages[p.replace(/\.md$/, "/README.md")] !== undefined) {
    res.writeHead(308, { Location: `${base}${encodeURI(p.replace(/\.md$/, "/README.md"))}` }).end();
  } else {
    res.writeHead(404, { "Content-Type": "text/plain" }).end("not found");
  }
}

before(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "b6p-cli-kbread-"));
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "b6p-cli-kbread-work-"));
  gateway = await FakeGateway.start();
  gateway.grantToken(TOKEN, ["kb:read"]);
  gateway.knowledgeBases = [
    {
      id: "7f1c2b9e-0000-4000-8000-0000000000f1",
      status: "ok",
      ref: "global/fleet",
      scope: "global",
      tenant: null,
      name: "fleet",
      title: "Internal docs",
      liveBranch: "main",
      canPush: false,
      gitUrl: gateway.gitUrl("knowledge-base", "kb-fleet"),
      access: { kind: "fleet-supers" },
    },
    {
      id: "7f1c2b9e-0000-4000-8000-0000000000f2",
      status: "ok",
      ref: "global/onboarding",
      scope: "global",
      tenant: null,
      name: "onboarding",
      title: "Onboarding",
      liveBranch: "main",
      canPush: false,
      gitUrl: gateway.gitUrl("knowledge-base", "kb-onboarding"),
      access: { kind: "private" },
    },
  ];
  gateway.route({
    method: "GET",
    prefix: "/console/docs/fleet/",
    scope: "kb:read",
    handler: (req, res) => servePage(req, res, "/console/docs/fleet/"),
  });
  // Docs is read signed out; the fake asks every route for a token, so it refuses and the clone answers.
  gateway.route({
    method: "GET",
    prefix: "/support/docs/",
    handler: (req, res) => servePage(req, res, "/support/docs/"),
  });
  fleetClone = path.join(scratch, "fleet-clone");
  cloneHead = makeClone(fleetClone, gateway.gitUrl("knowledge-base", "kb-fleet"), {
    "README.md": "# Fleet from the clone\n",
    "Deployment/README.md": "# Deployment from the clone\n",
  });
  assert.equal((await b6p(["config", "set", "gatewayUrl", gateway.url])).code, 0);
  assert.equal((await b6p(["auth", "set"], `${TOKEN}\n`)).code, 0);
});

after(async () => {
  await gateway.stop();
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(scratch, { recursive: true, force: true });
});

test("an internal page from the gateway: stdout is the page untouched, stderr says where it came from", async () => {
  pageStatus = null;
  pages = { "README.md": "# Fleet\nno trailing newline", "Deployment/README.md": "# Deployment\n" };
  const r = await b6p(["kb", "read", "fleet"]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, "# Fleet\nno trailing newline", "no newline added");
  assert.match(r.stderr, /global\/fleet: README\.md from the gateway \(commit 0123456\)/);

  const folder = await b6p(["kb", "read", "fleet", "Deployment"]);
  assert.equal(folder.code, 0, folder.stderr);
  assert.equal(folder.stdout, "# Deployment\n");
  assert.match(folder.stderr, /Deployment\/README\.md from the gateway/);
});

test("on a terminal, nothing erases the page's last line after it is printed", async (t) => {
  // `script` (util-linux) runs the CLI under a real pseudo-terminal, where stdout and stderr share a line.
  const probe = spawnSync("script", ["-qec", "true", "/dev/null"], { encoding: "utf8" });
  if (process.platform !== "linux" || probe.status !== 0) {
    t.skip("needs util-linux script");
    return;
  }
  pageStatus = null;
  pages = { "README.md": "first\nLAST LINE" };
  const quote = (a: string) => `'${a.replace(/'/g, `'\\''`)}'`;
  // Asynchronously: the fake gateway answers from this process's event loop.
  const r = await new Promise<{ status: number | null; stdout: string }>((resolve, reject) => {
    const child = spawn("script", ["-qec", `${quote(process.execPath)} ${quote(CLI)} kb read fleet`, "/dev/null"], {
      env: isolatedEnv(home),
      cwd: scratch,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    child.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout }));
  });
  assert.equal(r.status, 0, r.stdout);
  const at = r.stdout.lastIndexOf("LAST LINE");
  assert.ok(at >= 0, r.stdout);
  assert.doesNotMatch(r.stdout.slice(at), /\r|\x1b\[K/, JSON.stringify(r.stdout.slice(at)));
});

test("--json is core's result: ref, page, source, commit, text, clone and fallbackReason", async () => {
  pageStatus = null;
  pages = { "README.md": "# Fleet\n" };
  const r = await b6p(["--json", "kb", "read", "fleet", "README.md"]);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), {
    ref: "global/fleet",
    page: "README.md",
    source: "gateway",
    commit: COMMIT,
    text: "# Fleet\n",
    clone: null,
    fallbackReason: null,
  });
});

test("a 404 is final: the clone that has the page is not read, exit 1, and --json says not-found from the gateway", async () => {
  pageStatus = null;
  pages = {};
  const human = await b6p(["kb", "read", "fleet", "README.md", "--clone", fleetClone]);
  assert.equal(human.code, 1);
  assert.equal(human.stdout, "");
  assert.match(human.stderr, /a clone is not read after a not-found/);

  const json = await b6p(["--json", "kb", "read", "fleet", "README.md", "--clone", fleetClone]);
  assert.equal(json.code, 1);
  const body = JSON.parse(json.stdout);
  assert.equal(body.reason, "not-found");
  assert.equal(body.source, "gateway");
  assert.equal(body.gatewayReason, null);
  assert.equal(typeof body.error, "string");
});

test("the gateway unavailable: the clone answers, and stderr and --json say why", async () => {
  pageStatus = 503;
  const human = await b6p(["kb", "read", "fleet", "Deployment", "--clone", fleetClone]);
  assert.equal(human.code, 0, human.stderr);
  assert.equal(human.stdout, "# Deployment from the clone\n");
  assert.ok(
    human.stderr.includes(
      `global/fleet: Deployment/README.md from the clone ${fs.realpathSync(fleetClone)} at ${cloneHead.slice(0, 7)} (gateway: unavailable)`
    ) ||
      human.stderr.includes(
        `global/fleet: Deployment/README.md from the clone ${fleetClone} at ${cloneHead.slice(0, 7)} (gateway: unavailable)`
      ),
    human.stderr
  );

  const json = await b6p(["--json", "kb", "read", "fleet", "--clone", "fleet-clone"]);
  assert.equal(json.code, 0, json.stderr);
  const body = JSON.parse(json.stdout);
  assert.equal(body.source, "clone");
  assert.equal(body.fallbackReason, "unavailable");
  assert.equal(body.commit, cloneHead.slice(0, body.commit.length));
  assert.equal(body.text, "# Fleet from the clone\n");
});

test("--no-fallback, and no clone at all, fail with their reasons", async () => {
  pageStatus = 503;
  const noFallback = await b6p(["--json", "kb", "read", "fleet", "--clone", fleetClone, "--no-fallback"]);
  assert.equal(noFallback.code, 1);
  assert.equal(JSON.parse(noFallback.stdout).reason, "no-fallback");
  assert.equal(JSON.parse(noFallback.stdout).gatewayReason, "unavailable");

  const noClone = await b6p(["--json", "kb", "read", "fleet"]);
  assert.equal(noClone.code, 1);
  assert.equal(JSON.parse(noClone.stdout).reason, "no-clone");

  const human = await b6p(["kb", "read", "fleet"]);
  assert.equal(human.code, 1);
  assert.match(human.stderr, /--clone <dir>/);
});

test("~/.bluestep/<name> is the clone when --clone is not given and it exists", async () => {
  pageStatus = 503;
  const conventional = path.join(home, ".bluestep", "fleet");
  fs.mkdirSync(path.dirname(conventional), { recursive: true });
  fs.cpSync(fleetClone, conventional, { recursive: true });
  try {
    const r = await b6p(["--json", "kb", "read", "fleet"]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).source, "clone");
    assert.equal(fs.realpathSync(JSON.parse(r.stdout).clone), fs.realpathSync(conventional));
  } finally {
    fs.rmSync(conventional, { recursive: true, force: true });
  }
});

test("a knowledge base the gateway serves no pages for is read from a clone only; a clone of another is refused", async () => {
  pageStatus = null;
  const noRoute = await b6p(["--json", "kb", "read", "onboarding"]);
  assert.equal(noRoute.code, 1);
  const body = JSON.parse(noRoute.stdout);
  assert.equal(body.reason, "no-clone");
  assert.equal(body.gatewayReason, "no-route");

  const mismatch = await b6p(["--json", "kb", "read", "onboarding", "--clone", fleetClone]);
  assert.equal(mismatch.code, 1);
  assert.equal(JSON.parse(mismatch.stdout).reason, "clone-mismatch");
});

test("Docs is asked for with no token at all", async () => {
  pageStatus = null;
  const sent = gateway.requests.length;
  await b6p(["kb", "read", "docs"]);
  const docs = gateway.requests.slice(sent).filter((r) => r.path.startsWith("/support/docs/"));
  assert.ok(docs.length > 0, "the Docs route was asked");
  for (const r of docs) {
    assert.equal(r.authorization, undefined);
  }
});

test("a hidden knowledge base is not found, and a bad page address is refused, both exit 1", async () => {
  const missing = await b6p(["kb", "read", "nope", "--clone", fleetClone]);
  assert.equal(missing.code, 1);
  assert.equal(missing.stdout, "");
  const bad = await b6p(["--json", "kb", "read", "fleet", "../secret.md", "--clone", fleetClone]);
  assert.equal(bad.code, 1);
  assert.equal(JSON.parse(bad.stdout).reason, "bad-page");
});

test("defaultClone: ~/.bluestep/<name> for a global name when it exists, nothing for a tenant's", () => {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), "b6p-cli-home-"));
  try {
    assert.equal(defaultClone("fleet", h), undefined);
    fs.mkdirSync(path.join(h, ".bluestep", "fleet"), { recursive: true });
    assert.equal(defaultClone("fleet", h), path.join(h, ".bluestep", "fleet"));
    assert.equal(defaultClone("global/Fleet", h), path.join(h, ".bluestep", "fleet"));
    assert.equal(defaultClone("U142133/fleet", h), undefined);
    assert.equal(defaultClone("../fleet", h), undefined);
  } finally {
    fs.rmSync(h, { recursive: true, force: true });
  }
});

test("readSourceLine names the source, and for a clone the folder, commit and why", () => {
  const base = { ref: "global/fleet", page: "README.md", text: "", clone: null, fallbackReason: null };
  assert.equal(
    readSourceLine({ ...base, source: "gateway", commit: COMMIT }),
    "global/fleet: README.md from the gateway (commit 0123456)"
  );
  assert.equal(
    readSourceLine({ ...base, source: "gateway", commit: null }),
    "global/fleet: README.md from the gateway"
  );
  assert.equal(
    readSourceLine({ ...base, source: "clone", commit: COMMIT, clone: "/c", fallbackReason: "refused" }),
    "global/fleet: README.md from the clone /c at 0123456 (gateway: token refused)"
  );
});
