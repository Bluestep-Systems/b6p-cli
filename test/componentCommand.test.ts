// Specs for `b6p component`: finding the repo URL (the positional, or a clone's origin read
// straight from the git config with no git spawn), keeping credentials out of everything printed,
// and what each verb prints, emits and exits with for every outcome core can hand it.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Err, type ComponentBuildStatus, type ComponentRecord } from "@bluestep-systems/b6p-core";
import {
  buildReportLines,
  componentCommand,
  hostOrigin,
  originUrlFromClone,
  parseOriginUrl,
  printable,
  publishFailureHint,
  requireTexts,
  resolveCatalogOrigin,
  resolveRepoUrl,
  runBuild,
  runCreate,
  runList,
  runPublish,
  runStatus,
  runUpdate,
  withoutCredentials,
  type ComponentCatalogOps,
  type ComponentIo,
  type ComponentOps,
  type RepoTarget,
} from "../src/commands/component";

const URL_ = "https://config.example.net/git/component/revenue-tile.git";

const CONFIG = `[core]
\trepositoryformatversion = 0
\tbare = false
[remote "origin"]
\turl = ${URL_}
\tfetch = +refs/heads/*:refs/remotes/origin/*
[branch "draft"]
\tremote = origin
`;

/** A temp folder, removed after `body`. The walk in each test stops at it, whatever lies above the temp dir. */
function inTemp(body: (root: string) => void): void {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "b6p-component-"));
  try {
    body(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

// ── parseOriginUrl ───────────────────────────────────────────────────

test("parseOriginUrl reads the url of the origin section only", () => {
  assert.equal(parseOriginUrl(CONFIG), URL_);
  const other = CONFIG.replace('"origin"', '"upstream"');
  assert.equal(parseOriginUrl(other), null, "a non-origin remote must not answer");
  assert.equal(parseOriginUrl("[core]\n\tbare = false\n"), null);
});

test("parseOriginUrl is not fooled by a url line in another section", () => {
  const tricky = `[remote "upstream"]\n\turl = https://wrong.example.net/x.git\n[remote "origin"]\n\turl = https://right.example.net/git/component/a.git\n`;
  assert.equal(parseOriginUrl(tricky), "https://right.example.net/git/component/a.git");
});

test("parseOriginUrl reads the forms git accepts for the section header", () => {
  const url = "https://h.example.net/git/component/a.git";
  for (const header of [
    '[Remote "origin"]',
    '[REMOTE "origin"]',
    '[ remote "origin" ]',
    '[remote "origin"] # the platform remote',
    "[remote.origin]",
    "[Remote.Origin]",
  ]) {
    assert.equal(parseOriginUrl(`${header}\n\turl = ${url}\n`), url, header);
  }
  assert.equal(parseOriginUrl(`[remote "origin"] url = ${url}\n`), url, "a key on the header's line");
  assert.equal(parseOriginUrl(`[remote "Origin"]\n\turl = ${url}\n`), null, "the remote's name is case-sensitive");
});

test("parseOriginUrl reads the value the way git does: comments, quotes, escapes, CRLF", () => {
  const url = "https://h.example.net/git/component/a.git";
  const of = (value: string): string | null => parseOriginUrl(`[remote "origin"]\n\turl =${value}\n`);
  assert.equal(of(` "${url}"`), url);
  assert.equal(of(` ${url} ; platform remote`), url);
  assert.equal(of(` ${url} # platform remote`), url);
  assert.equal(of(` ${url}#frag`), url, "an unquoted # starts a comment even with no blank before it");
  assert.equal(of(' "https://h.example.net/x #y.git"'), "https://h.example.net/x #y.git", "a # inside quotes stays");
  assert.equal(of(' "a\\"b\\\\c"'), 'a"b\\c');
  assert.equal(of(`${url}`), url, "no blank after the =");
  assert.equal(of(` ${url}\r`), url, "a CRLF file");
  assert.equal(of(""), null, "an empty value is no URL");
  assert.equal(parseOriginUrl(`[remote "origin"]\n\tpushurl = https://push.example.net/x.git\n\tURL = ${url}\n`), url);
});

// ── originUrlFromClone ───────────────────────────────────────────────

test("originUrlFromClone walks up to the nearest .git/config", () => {
  inTemp((root) => {
    fs.mkdirSync(path.join(root, ".git"), { recursive: true });
    fs.writeFileSync(path.join(root, ".git", "config"), CONFIG);
    const nested = path.join(root, "src", "deep");
    fs.mkdirSync(nested, { recursive: true });
    assert.equal(originUrlFromClone(nested, root), URL_);
  });
});

test("originUrlFromClone follows a .git FILE to the linked worktree's shared config", () => {
  // In a linked worktree (and a submodule) `.git` is a file: `gitdir: <path>`.
  // The worktree's config lives in the directory its `commondir` file names.
  inTemp((root) => {
    const mainGit = path.join(root, "main", ".git");
    const wtGitDir = path.join(mainGit, "worktrees", "wt");
    fs.mkdirSync(wtGitDir, { recursive: true });
    fs.writeFileSync(path.join(mainGit, "config"), CONFIG);
    fs.writeFileSync(path.join(wtGitDir, "commondir"), "../..\n");
    const worktree = path.join(root, "wt");
    fs.mkdirSync(worktree, { recursive: true });
    fs.writeFileSync(path.join(worktree, ".git"), `gitdir: ${wtGitDir}\n`);
    assert.equal(originUrlFromClone(worktree, root), URL_);
  });
});

test("originUrlFromClone follows a relative gitdir, and a submodule's gitdir that holds the config itself", () => {
  inTemp((root) => {
    const modules = path.join(root, "super", ".git", "modules", "sub");
    fs.mkdirSync(modules, { recursive: true });
    fs.writeFileSync(path.join(modules, "config"), CONFIG);
    const sub = path.join(root, "super", "sub");
    fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(path.join(sub, ".git"), "gitdir: ../.git/modules/sub\n");
    assert.equal(originUrlFromClone(sub, root), URL_);
  });
});

test("originUrlFromClone stops at the nearest repo instead of answering an enclosing one", () => {
  // A repo with no origin must answer null, not walk up to a PARENT repo's
  // origin — that is a different project's URL.
  inTemp((root) => {
    fs.mkdirSync(path.join(root, ".git"), { recursive: true });
    fs.writeFileSync(path.join(root, ".git", "config"), CONFIG);
    const inner = path.join(root, "sub");
    fs.mkdirSync(path.join(inner, ".git"), { recursive: true });
    fs.writeFileSync(path.join(inner, ".git", "config"), "[core]\n\tbare = false\n");
    assert.equal(originUrlFromClone(inner, root), null);
  });
});

test("originUrlFromClone inside a bare repo answers that repo, not the one around it", () => {
  inTemp((root) => {
    fs.mkdirSync(path.join(root, ".git"), { recursive: true });
    fs.writeFileSync(path.join(root, ".git", "config"), CONFIG);
    const bare = path.join(root, "bare.git");
    fs.mkdirSync(path.join(bare, "objects"), { recursive: true });
    fs.writeFileSync(path.join(bare, "HEAD"), "ref: refs/heads/draft\n");
    const bareUrl = "https://config.example.net/git/component/other.git";
    fs.writeFileSync(path.join(bare, "config"), `[core]\n\tbare = true\n[remote "origin"]\n\turl = ${bareUrl}\n`);
    assert.equal(originUrlFromClone(bare, root), bareUrl);
    assert.equal(originUrlFromClone(path.join(bare, "objects"), root), bareUrl);
    fs.writeFileSync(path.join(bare, "config"), "[core]\n\tbare = true\n");
    assert.equal(originUrlFromClone(bare, root), null, "a bare repo with no origin answers null");
  });
});

test("originUrlFromClone answers null outside any repo", () => {
  inTemp((root) => {
    assert.equal(originUrlFromClone(root, root), null);
  });
});

// ── credentials and the printed command ──────────────────────────────

test("withoutCredentials drops a user name and password and leaves everything else as it was", () => {
  assert.equal(
    withoutCredentials("https://alice:FAKEsecret123@h.example.net/git/component/a.git"),
    "https://h.example.net/git/component/a.git"
  );
  assert.equal(withoutCredentials("https://token@h.example.net/git/component/a.git"), "https://h.example.net/git/component/a.git");
  assert.equal(withoutCredentials(URL_), URL_);
  assert.equal(withoutCredentials("git@h.example.net:org/repo.git"), "git@h.example.net:org/repo.git", "not a URL");
});

test("resolveRepoUrl: the positional wins, then the clone's origin, else an error naming both ways", () => {
  inTemp((root) => {
    assert.throws(() => resolveRepoUrl(undefined, root, root), /inside a clone.*or pass the URL/);
    fs.mkdirSync(path.join(root, ".git"), { recursive: true });
    fs.writeFileSync(path.join(root, ".git", "config"), CONFIG);
    assert.deepEqual(resolveRepoUrl(undefined, root, root), { url: URL_, fromClone: true });
    assert.deepEqual(resolveRepoUrl("https://other.example.net/git/component/b.git", root, root), {
      url: "https://other.example.net/git/component/b.git",
      fromClone: false,
    });
  });
});

test("resolveRepoUrl never hands on the credentials of a typed URL or of the clone's origin", () => {
  inTemp((root) => {
    fs.mkdirSync(path.join(root, ".git"), { recursive: true });
    fs.writeFileSync(
      path.join(root, ".git", "config"),
      '[remote "origin"]\n\turl = https://alice:FAKEsecret123@config.example.net/git/component/revenue-tile.git\n'
    );
    assert.deepEqual(resolveRepoUrl(undefined, root, root), { url: URL_, fromClone: true });
    const typed = resolveRepoUrl("https://alice:FAKEsecret123@config.example.net/git/component/revenue-tile.git", root, root);
    assert.deepEqual(typed, { url: URL_, fromClone: false });
  });
});

test("componentCommand quotes for the shell, and leaves the URL out when it came from the clone", () => {
  const typed: RepoTarget = { url: "https://h.example.net/git/component/a.git?x=$(id)&y=1", fromClone: false };
  assert.equal(
    componentCommand("build", typed, [], "posix"),
    "b6p component build 'https://h.example.net/git/component/a.git?x=$(id)&y=1'"
  );
  assert.equal(
    componentCommand("status", { url: URL_, fromClone: false }, ["--sha", "abc123"], "powershell"),
    `b6p component status ${URL_} --sha abc123`
  );
  assert.equal(componentCommand("status", { url: URL_, fromClone: true }, ["--sha", "abc123"], "posix"), "b6p component status --sha abc123");
});

// ── buildReportLines ─────────────────────────────────────────────────

const BUILD: ComponentBuildStatus = {
  buildId: "b-1",
  ref: "draft",
  sha: "0123456789abcdef0123456789abcdef01234567",
  state: "FAILED",
  diagnostics: [
    { severity: "ERROR", file: "src/App.tsx", line: 12, column: 5, message: "Type error" },
    { severity: "WARNING", file: "component.json", line: null, column: null, message: "No summary" },
    { severity: "INFO", file: null, line: null, column: null, message: "Built in 40s" },
  ],
  log: null,
  entryUrl: null,
  queuedAt: null,
  finishedAt: null,
  componentRowVersion: null,
};

const build = (over: Partial<ComponentBuildStatus>): ComponentBuildStatus => ({ ...BUILD, diagnostics: [], ...over });

test("buildReportLines: state line with a short sha, one line per diagnostic with its position", () => {
  const lines = buildReportLines(BUILD);
  assert.deepEqual(lines.info, ["Build b-1 (draft@0123456789ab): FAILED"]);
  assert.deepEqual(lines.notices, [
    "  [ERROR] src/App.tsx:12:5 Type error",
    "  [WARNING] component.json No summary",
    "  [INFO] Built in 40s",
  ]);
});

test("buildReportLines: the builder log and the artifact URL appear only when the platform sent them", () => {
  const lines = buildReportLines(build({ state: "SUCCEEDED", log: "pod output", entryUrl: "/component/revenue-tile/0123/remoteEntry.js" }));
  assert.deepEqual(lines.notices, ["Builder log:\npod output"]);
  assert.deepEqual(lines.info[1], "Artifact: /component/revenue-tile/0123/remoteEntry.js");
});

test("buildReportLines drops terminal control characters from the builder's text, keeping newlines and tabs", () => {
  assert.equal(printable("a\u001b[31mred\u001b[0m\tb\nc\u0007\u009b"), "a[31mred[0m\tb\nc");
  const lines = buildReportLines(
    build({ diagnostics: [{ severity: "ERROR", file: null, line: null, column: null, message: "\u001b[2Jwiped" }], log: "\u001b]0;title\u0007log" })
  );
  assert.deepEqual(lines.notices, ["  [ERROR] [2Jwiped", "Builder log:\n]0;titlelog"]);
});

test("buildReportLines survives a status with no diagnostics list", () => {
  const odd = { ...BUILD, diagnostics: null } as unknown as ComponentBuildStatus;
  assert.deepEqual(buildReportLines(odd).notices, []);
});

// ── the actions ──────────────────────────────────────────────────────

interface Recorded {
  json: unknown[];
  failed: string[];
  info: string[];
  notices: string[];
  io: ComponentIo;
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

type Answer<T> = T | Error;
const answer = async <T>(value: Answer<T>): Promise<T> => {
  if (value instanceof Error) {
    throw value;
  }
  return value;
};

function ops(answers: {
  build?: Answer<ComponentBuildStatus>;
  status?: Answer<ComponentBuildStatus | null>;
  publish?: Answer<ComponentBuildStatus>;
}): { ops: ComponentOps; calls: Array<{ verb: string; args: unknown }> } {
  const calls: Array<{ verb: string; args: unknown }> = [];
  const never = new Error("not expected in this test");
  return {
    calls,
    ops: {
      build: (args) => (calls.push({ verb: "build", args }), answer(answers.build ?? never)),
      status: (args) => (calls.push({ verb: "status", args }), answer(answers.status === undefined ? never : answers.status)),
      publish: (args) => (calls.push({ verb: "publish", args }), answer(answers.publish ?? never)),
    },
  };
}

const TYPED: RepoTarget = { url: URL_, fromClone: false };
const CLONE: RepoTarget = { url: URL_, fromClone: true };

test("build: a SUCCEEDED build is one JSON body, the state line and the artifact; no failure, no hint", async () => {
  const done = build({ state: "SUCCEEDED", entryUrl: "/component/revenue-tile/0123/remoteEntry.js" });
  const fake = ops({ build: done });
  const r = recorder();
  await runBuild(fake.ops, r.io, TYPED, { ref: "draft", wait: true }, "posix");
  assert.deepEqual(fake.calls, [{ verb: "build", args: { repoUrl: URL_, ref: "draft", wait: true } }]);
  assert.deepEqual(r.json, [done]);
  assert.deepEqual(r.failed, []);
  assert.deepEqual(r.notices, []);
  assert.equal(r.info.length, 2);
});

test("build: a FAILED build fails after one JSON body; the closing line points at lines only when there are some", async () => {
  const withLines = recorder();
  await runBuild(ops({ build: BUILD }).ops, withLines.io, TYPED, { wait: true }, "posix");
  assert.deepEqual(withLines.json, [BUILD]);
  assert.deepEqual(withLines.failed, ["The build failed. The lines above are the builder's own."]);
  assert.equal(withLines.notices.length, 3);

  const bare = recorder();
  await runBuild(ops({ build: build({ state: "FAILED" }) }).ops, bare.io, TYPED, { wait: true }, "posix");
  assert.deepEqual(bare.failed, ["The build failed."]);
});

test("build --no-wait: a queued build is a success and names the command that reads it later", async () => {
  const queued = build({ state: "QUEUED" });
  const fake = ops({ build: queued });
  const r = recorder();
  await runBuild(fake.ops, r.io, TYPED, { wait: false }, "posix");
  assert.deepEqual(fake.calls[0].args, { repoUrl: URL_, ref: undefined, wait: false });
  assert.deepEqual(r.failed, []);
  assert.deepEqual(r.json, [queued]);
  assert.deepEqual(r.notices, [`To read its state: b6p component status ${URL_} --sha ${queued.sha}`]);
});

test("build: a wait that ran out fails with core's message and the status command for that commit", async () => {
  const timeout = new Err.ComponentBuildTimeoutError("revenue-tile", "abc123", "b-1", "RUNNING", 900_000);
  const r = recorder();
  await runBuild(ops({ build: timeout }).ops, r.io, CLONE, { wait: true }, "posix");
  assert.deepEqual(r.failed, [timeout.message]);
  assert.deepEqual(r.notices, ["To read its state later: b6p component status --sha abc123"]);
  assert.deepEqual(r.json, [], "the failure body is withCore's");
});

test("status: never built and no build of a commit are answers, with a null body and no failure", async () => {
  const never = recorder();
  await runStatus(ops({ status: null }).ops, never.io, TYPED, {});
  assert.deepEqual(never.json, [null]);
  assert.deepEqual(never.info, ["Never built."]);
  assert.deepEqual(never.failed, []);

  const fake = ops({ status: null });
  const ofSha = recorder();
  await runStatus(fake.ops, ofSha.io, TYPED, { sha: "abc123" });
  assert.deepEqual(fake.calls[0].args, { repoUrl: URL_, sha: "abc123" });
  assert.deepEqual(ofSha.info, ["No build of abc123."]);
});

test("status: a FAILED newest build is reported, not failed: the command read the state", async () => {
  const r = recorder();
  await runStatus(ops({ status: BUILD }).ops, r.io, TYPED, {});
  assert.deepEqual(r.json, [BUILD]);
  assert.deepEqual(r.failed, []);
});

test("publish: the published build, then Published.", async () => {
  const published = build({ state: "SUCCEEDED", componentRowVersion: 7 });
  const r = recorder();
  await runPublish(ops({ publish: published }).ops, r.io, TYPED, "posix");
  assert.deepEqual(r.json, [published]);
  assert.deepEqual(r.failed, []);
  assert.equal(r.info.at(-1), "Published.");
});

test("publish: a refusal fails with the platform's words, then offers the build command only as the usual reason", async () => {
  const refusal = new Err.ComponentOperationError(["No successful build of the draft branch's current commit"], {
    fromPlatform: true,
    codes: ["PRECONDITION"],
  });
  const r = recorder();
  await runPublish(ops({ publish: refusal }).ops, r.io, TYPED, "posix");
  assert.deepEqual(r.failed, ["No successful build of the draft branch's current commit"]);
  assert.equal(r.notices.length, 1);
  assert.match(r.notices[0], /^Nothing was published\. If the refusal is about the build:/);
  assert.ok(r.notices[0].endsWith(`To build it: b6p component build ${URL_}`));
  assert.deepEqual(r.json, [], "no success body; withCore writes the error body");
});

test("publish: a permission refusal does not send the user to build", async () => {
  const forbidden = new Err.ComponentOperationError(["You may not edit this component."], {
    fromPlatform: true,
    codes: ["FORBIDDEN"],
  });
  const r = recorder();
  await runPublish(ops({ publish: forbidden }).ops, r.io, TYPED, "posix");
  assert.deepEqual(r.failed, ["You may not edit this component."]);
  assert.deepEqual(r.notices, ["Nothing was published. Publishing needs edit permission on the component."]);
});

test("publish: an answer that could not be read never claims nothing was published; it offers status", async () => {
  for (const e of [
    new Err.ComponentOperationError(["The platform answered 200 with a body that is not JSON"]),
    new Err.ComponentHttpError(502, "bad gateway"),
  ]) {
    const r = recorder();
    await runPublish(ops({ publish: e }).ops, r.io, CLONE, "posix");
    assert.deepEqual(r.failed, [e.message]);
    assert.equal(r.notices.length, 1);
    assert.doesNotMatch(r.notices[0], /Nothing was published/);
    assert.match(r.notices[0], /not known whether the draft was published/);
    assert.ok(r.notices[0].endsWith("To check: b6p component status"));
  }
});

test("publishFailureHint quotes the URL for the shell it is printed for", () => {
  const refusal = new Err.ComponentOperationError(["refused"], { fromPlatform: true });
  const odd: RepoTarget = { url: "https://h.example.net/git/component/it's.git", fromClone: false };
  assert.ok(publishFailureHint(refusal, odd, "posix").endsWith(`b6p component build 'https://h.example.net/git/component/it'\\''s.git'`));
  assert.ok(publishFailureHint(refusal, odd, "powershell").endsWith(`b6p component build 'https://h.example.net/git/component/it''s.git'`));
});

test("every verb: a URL core refuses fails; when it was the clone's origin, the user is told where it came from", async () => {
  const refused = new Err.ComponentUrlError("Not a component repo URL: https://github.com/org/repo.git (expected …)");
  const runs: Array<[string, (io: ComponentIo, target: RepoTarget) => Promise<void>]> = [
    ["build", (io, t) => runBuild(ops({ build: refused }).ops, io, t, { wait: true }, "posix")],
    ["status", (io, t) => runStatus(ops({ status: refused }).ops, io, t, {})],
    ["publish", (io, t) => runPublish(ops({ publish: refused }).ops, io, t, "posix")],
  ];
  for (const [verb, run] of runs) {
    const fromClone = recorder();
    await run(fromClone.io, CLONE);
    assert.deepEqual(fromClone.failed, [refused.message], verb);
    assert.equal(fromClone.notices.length, 1, verb);
    assert.match(fromClone.notices[0], new RegExp(`this clone's origin.*b6p component ${verb} https://<host>/git/component/<name>\\.git`));

    const typed = recorder();
    await run(typed.io, TYPED);
    assert.deepEqual(typed.failed, [refused.message], verb);
    assert.deepEqual(typed.notices, [], `${verb}: the user typed it, nothing to add`);
  }
});

test("every verb: an error the action does not word is thrown on, for the top level to report", async () => {
  const notFound = new Err.ComponentNotFoundError("revenue-tile", ["other"]);
  await assert.rejects(runBuild(ops({ build: notFound }).ops, recorder().io, TYPED, { wait: true }, "posix"), (e) => e === notFound);
  await assert.rejects(runStatus(ops({ status: notFound }).ops, recorder().io, TYPED, {}), (e) => e === notFound);
  await assert.rejects(runPublish(ops({ publish: notFound }).ops, recorder().io, TYPED, "posix"), (e) => e === notFound);
});

// ── create, list, update ─────────────────────────────────────────────

const ORIGIN = "https://config.example.net";
const RECORD: ComponentRecord = {
  id: "120190___7",
  displayName: "Task Board",
  repoName: "task-board",
  repoUrl: `${ORIGIN}/git/component/task-board.git`,
  summary: "Tasks by state",
  description: "A board of tasks.",
  useCases: ["Show open tasks"],
};
const NEW = {
  origin: ORIGIN,
  repoName: "task-board",
  displayName: "Task Board",
  summary: "Tasks by state",
  description: "A board of tasks.",
  useCases: ["Show open tasks"],
};
const LOOKUP = `b6p component list task-board --host ${ORIGIN}`;
const BOARD: RepoTarget = { url: `${ORIGIN}/git/component/task-board.git`, fromClone: false };

function catalogOps(answers: {
  create?: Answer<ComponentRecord>;
  list?: Answer<ComponentRecord[]>;
  update?: Answer<ComponentRecord>;
}): { ops: ComponentCatalogOps; calls: Array<{ verb: string; args: unknown }> } {
  const calls: Array<{ verb: string; args: unknown }> = [];
  const never = new Error("not expected in this test");
  return {
    calls,
    ops: {
      create: (args) => (calls.push({ verb: "create", args }), answer(answers.create ?? never)),
      list: (args) => (calls.push({ verb: "list", args }), answer(answers.list ?? never)),
      update: (args) => (calls.push({ verb: "update", args }), answer(answers.update ?? never)),
    },
  };
}

test("hostOrigin and resolveCatalogOrigin: --host wins, then a component clone's origin; no other repo names an organization", () => {
  assert.equal(hostOrigin(`${ORIGIN}/some/page`), ORIGIN);
  for (const bad of ["", "config.example.net", "http://config.example.net"]) {
    assert.throws(() => hostOrigin(bad), /--host must be the organization's https address/);
  }
  inTemp((root) => {
    assert.throws(() => resolveCatalogOrigin(undefined, root, root), /Pass --host/);
    fs.mkdirSync(path.join(root, ".git"), { recursive: true });
    fs.writeFileSync(path.join(root, ".git", "config"), CONFIG);
    assert.equal(resolveCatalogOrigin(undefined, root, root), ORIGIN);
    assert.equal(resolveCatalogOrigin("https://other.example.net", root, root), "https://other.example.net");
    fs.writeFileSync(path.join(root, ".git", "config"), CONFIG.replace(URL_, "https://github.com/org/repo.git"));
    assert.throws(() => resolveCatalogOrigin(undefined, root, root), /Pass --host/);
  });
});

test("requireTexts refuses a blank text by its option's name, and passes what was not given", () => {
  requireTexts({});
  requireTexts(NEW);
  assert.throws(() => requireTexts({ ...NEW, summary: " " }), /^Error: --summary is empty/);
  assert.throws(() => requireTexts({ ...NEW, displayName: "" }), /--display-name is empty/);
  assert.throws(() => requireTexts({ useCases: ["one", ""] }), /--use-case is empty/);
});

test("create: one JSON body with the id and the repo URL, and both for people", async () => {
  const fake = catalogOps({ create: RECORD });
  const r = recorder();
  await runCreate(fake.ops, r.io, NEW, "posix");
  assert.deepEqual(fake.calls, [{ verb: "create", args: NEW }]);
  assert.deepEqual(r.json, [RECORD]);
  assert.deepEqual(r.info, ["Created Task Board (120190___7)", `Repo: ${RECORD.repoUrl}`]);
  assert.deepEqual([r.failed, r.notices], [[], []]);
});

test("create: a taken name fails, says so, and tries no other name", async () => {
  const taken = new Err.ComponentNameTakenError("task-board", ["The repoName given is already used by another component."]);
  const fake = catalogOps({ create: taken });
  const r = recorder();
  await runCreate(fake.ops, r.io, NEW, "posix");
  assert.equal(fake.calls.length, 1);
  assert.equal(r.failed.length, 1);
  assert.match(r.failed[0], /^The name "task-board" is taken:/);
  assert.deepEqual(r.notices, [`Nothing was created. To look for the component that has it: ${LOOKUP}`]);
  assert.deepEqual(r.json, []);
});

test("create: a refusal says nothing was created; FORBIDDEN also says who may create", async () => {
  for (const [code, notice] of [
    ["PRECONDITION", "Nothing was created."],
    ["FORBIDDEN", "Nothing was created. Creating a component takes an administrator of the organization."],
  ]) {
    const refused = new Err.ComponentOperationError(["no"], { fromPlatform: true, codes: [code], nothingWritten: true });
    const r = recorder();
    await runCreate(catalogOps({ create: refused }).ops, r.io, NEW, "posix");
    assert.deepEqual(r.failed, ["no"]);
    assert.deepEqual(r.notices, [notice]);
  }
});

test("create: an answer that does not tell never claims nothing was created; it offers the lookup", async () => {
  const unknown = new Err.ComponentOutcomeUnknownError("create", "task-board", "HTTP 502", new Error("x"));
  const fake = catalogOps({ create: unknown });
  const r = recorder();
  await runCreate(fake.ops, r.io, NEW, "posix");
  assert.equal(fake.calls.length, 1);
  assert.deepEqual(r.failed, [unknown.message]);
  assert.match(r.failed[0], /not known whether the create/);
  assert.equal(r.notices.length, 1);
  assert.doesNotMatch(r.notices[0], /Nothing was created/);
  assert.ok(r.notices[0].endsWith(LOOKUP));
});

test("create: a component whose repo URL is missing is reported and fails", async () => {
  const r = recorder();
  await runCreate(catalogOps({ create: { ...RECORD, repoUrl: null } }).ops, r.io, NEW, "posix");
  assert.equal(r.json.length, 1);
  assert.equal(r.failed.length, 1);
  assert.match(r.info[0], /120190___7/);
});

test("list: the rows for people and as JSON, without terminal control characters; no match is an answer", async () => {
  const fake = catalogOps({ list: [RECORD, { ...RECORD, displayName: "Odd\u001b[31m", repoUrl: null, summary: null }] });
  const r = recorder();
  await runList(fake.ops, r.io, { origin: ORIGIN, name: "board" });
  assert.deepEqual(fake.calls, [{ verb: "list", args: { origin: ORIGIN, name: "board" } }]);
  assert.deepEqual(r.info, [
    "Task Board (120190___7)",
    `  Repo: ${RECORD.repoUrl}`,
    "  Tasks by state",
    "Odd[31m (120190___7)",
    "  Repo: none yet",
  ]);
  const none = recorder();
  await runList(catalogOps({ list: [] }).ops, none.io, { origin: ORIGIN, name: "board" });
  assert.deepEqual(none.json, [[]]);
  assert.deepEqual(none.info, [`No component matches "board" at ${ORIGIN}.`]);
  assert.deepEqual(none.failed, []);
});

test("update: sends the given fields and prints the new row", async () => {
  const fake = catalogOps({ update: RECORD });
  const r = recorder();
  await runUpdate(fake.ops, r.io, BOARD, { summary: "Tasks by state" }, "posix");
  assert.deepEqual(fake.calls, [{ verb: "update", args: { repoUrl: BOARD.url, summary: "Tasks by state" } }]);
  assert.deepEqual(r.json, [RECORD]);
  assert.deepEqual(r.info, ["Updated Task Board (120190___7)"]);
});

test("update: a refusal says nothing was changed, an unknown outcome offers the lookup, a refused clone URL is explained", async () => {
  const stale = new Err.ComponentOperationError(["Modified by another writer"], {
    fromPlatform: true,
    codes: ["CONCURRENT_MODIFICATION"],
    nothingWritten: true,
  });
  const refused = recorder();
  await runUpdate(catalogOps({ update: stale }).ops, refused.io, BOARD, { summary: "x" }, "posix");
  assert.deepEqual([refused.failed, refused.notices], [["Modified by another writer"], ["Nothing was changed."]]);

  const lost = recorder();
  const unknown = new Err.ComponentOutcomeUnknownError("update", "task-board", "HTTP 502", new Error("x"));
  await runUpdate(catalogOps({ update: unknown }).ops, lost.io, BOARD, { summary: "x" }, "posix");
  assert.deepEqual(lost.failed, [unknown.message]);
  assert.ok(lost.notices[0].endsWith(LOOKUP));

  const badUrl = recorder();
  const urlError = new Err.ComponentUrlError("Not a component repo URL");
  await runUpdate(catalogOps({ update: urlError }).ops, badUrl.io, CLONE, { summary: "x" }, "posix");
  assert.deepEqual(badUrl.failed, ["Not a component repo URL"]);
  assert.match(badUrl.notices[0], /this clone's origin.*b6p component update/);
});

test("create, list and update throw on what they do not word", async () => {
  const other = new Error("no sign-in");
  await assert.rejects(runCreate(catalogOps({ create: other }).ops, recorder().io, NEW, "posix"), (e) => e === other);
  await assert.rejects(runList(catalogOps({ list: other }).ops, recorder().io, { origin: ORIGIN }), (e) => e === other);
  await assert.rejects(runUpdate(catalogOps({ update: other }).ops, recorder().io, BOARD, { summary: "x" }, "posix"), (e) => e === other);
});
