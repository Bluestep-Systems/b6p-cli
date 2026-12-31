// End-to-end specs for `b6p script`: the built CLI against a stand-in site on loopback, with a throwaway home.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { isolatedEnv } from "./isolatedEnv";

const CLI = path.resolve(__dirname, "../dist/cli.js");
const FOLDER_ID = "100001";
const SCRIPT_ID = "654015___5001";

let root: string;
let home: string;
let site: string;
let server: http.Server;

interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
}

function b6p(args: string[], input = ""): Promise<Run> {
  return new Promise((done) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      cwd: root,
      env: isolatedEnv(home),
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (code) => done({ code, stdout, stderr }));
    child.stdin.end(input);
  });
}

/** What the site answers a GraphQL document: one script, still on WebDAV. */
function answer(query: string): unknown {
  if (query.includes(`"530001___${FOLDER_ID}"`)) {
    return { parents: [{ id: "media-library", displayName: "Site Files" }] };
  }
  if (query.includes('"media-library"')) {
    return { parents: [{ id: SCRIPT_ID, displayName: "MyScript" }] };
  }
  if (query.includes("formulaFolder")) {
    return { remoteObject: query.includes(`"${SCRIPT_ID}"`) ? { formulaFolder: { id: `530001___${FOLDER_ID}` } } : {} };
  }
  return { remoteObject: { gitPublishing: false, gitCloneUrl: null } };
}

before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "b6p-script-"));
  home = path.join(root, "home");
  fs.mkdirSync(home);
  server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      res.setHeader("set-cookie", "JSESSIONID=stand-in; Path=/");
      res.setHeader("b6p-csrf-token", "csrf");
      const url = req.url ?? "";
      if (url.startsWith("/git/")) {
        // No git service: the whole surface answers 404.
        res.writeHead(404).end();
      } else if (url.startsWith("/gql")) {
        const { query } = JSON.parse(body) as { query: string };
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ data: answer(query) }));
      } else if (req.method === "PROPFIND") {
        res.end(
          `<D:multistatus xmlns:D="DAV:"><D:response><D:href>/files/${FOLDER_ID}/</D:href></D:response>` +
            `<D:response><D:href>/files/${FOLDER_ID}/draft/</D:href></D:response></D:multistatus>`
        );
      } else {
        res.end(url.startsWith("/appinfo/u") ? "U100001" : "csrf");
      }
    });
  });
  await new Promise<void>((up) => server.listen(0, "127.0.0.1", up));
  site = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  assert.equal((await b6p(["auth", "set", "--no-setup-git"], "b6pt_script_commands_0001\n")).code, 0);
});

after(() => {
  server.close();
  server.closeAllConnections();
  fs.rmSync(root, { recursive: true, force: true });
});

for (const flags of [["--enable-git"], []]) {
  test(`script pull --json ${flags.join(" ")} on a site with no git service prints the error, not a cancellation`, async () => {
    const run = await b6p(["--json", "--yes", "script", "pull", `${site}files/${FOLDER_ID}/`, ...flags]);
    assert.equal(run.code, 1, run.stderr);
    const out = JSON.parse(run.stdout) as { error?: string; cancelled?: boolean };
    assert.equal(out.cancelled, undefined);
    assert.match(out.error ?? "", /no git service/);
    assert.match(run.stderr, /Ask BlueStep to turn git on/);
    assert.equal(fs.existsSync(path.join(root, "U100001")), false);
  });
}

/** What --json says went wrong: a push has one shape for every outcome, the other commands print the message. */
const errorOf = (run: Run): string => {
  const { error } = JSON.parse(run.stdout) as { error?: string | { howTo: string | null } };
  return (typeof error === "string" ? error : error?.howTo) ?? "";
};

test("script pull takes a git clone URL, or an id with --host; an id alone is refused with both ways", async () => {
  // Getting as far as the site's missing git service means the script was found.
  for (const script of [[`${site}git/${SCRIPT_ID}.git`], [SCRIPT_ID, "--host", site]]) {
    const run = await b6p(["--json", "script", "pull", ...script]);
    assert.match(errorOf(run), /no git service/, run.stderr);
  }
  const alone = await b6p(["--json", "script", "pull", SCRIPT_ID]);
  assert.equal(alone.code, 1);
  assert.match(errorOf(alone), /--host https:\/\/<site>.*git clone URL/s);
});

test("script push, audit and setup find the script from a clone made with git alone", async () => {
  const clone = path.join(root, "any", "folder");
  fs.mkdirSync(clone, { recursive: true });
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=A", "-c", "user.email=a@example.test", ...args], { cwd: clone });
  git("init", "-q", "-b", "draft");
  git("remote", "add", "origin", `${site}git/${SCRIPT_ID}`);
  fs.writeFileSync(path.join(clone, "main.ts"), "export {};\n");
  git("add", ".");
  git("commit", "-q", "-m", "first");

  const author = ["--author", "A <a@example.test>"];
  for (const where of [
    ["--root", clone],
    ["--file", path.join(clone, "main.ts")],
  ]) {
    const push = await b6p(["--json", "script", "push", ...where, ...author]);
    const body = JSON.parse(push.stdout) as { pushed: boolean; error: { message: string } };
    assert.equal(push.code, 1);
    assert.equal(body.pushed, false);
    assert.match(body.error.message, /no git service/, push.stderr);
  }
  // --host would be read by nobody there: the script is the clone's, on the clone's site.
  for (const args of [
    ["push", "--root", clone, "--snapshot", ...author],
    ["pull", "--file", clone],
  ]) {
    const run = await b6p(["--json", "script", ...args, "--host", "https://other.example.test"]);
    assert.equal(run.code, 1);
    assert.match(errorOf(run), /no id was given/, args.join(" "));
  }
  const setup = await b6p(["--json", "script", "setup", "--file", clone]);
  assert.match(setup.stdout, new RegExp(`${site}shared/.*_id=${SCRIPT_ID}`));

  fs.writeFileSync(path.join(clone, "main.ts"), "export {};\r\n");
  const audit = await b6p(["--json", "script", "audit", "--root", clone]);
  assert.equal(audit.code, 1);
  assert.match(errorOf(audit), /core\.autocrlf=false/);
});

test("a path in no script's folder: push, pull and audit exit 1 with what is expected, and ask nothing", async () => {
  const file = path.join(root, "notes.txt");
  fs.writeFileSync(file, "");
  for (const args of [
    ["push", "--file", file],
    ["push", "--root", root],
    ["pull", "--file", file],
    ["audit", "--root", root],
  ]) {
    const run = await b6p(["--json", "script", ...args, ...(args[0] === "push" ? ["--author", "A <a@b.test>"] : [])]);
    assert.equal(run.code, 1, args.join(" "));
    assert.match(errorOf(run), /U######\/<script>\/draft/, args.join(" "));
    if (args[0] === "push") {
      const body = JSON.parse(run.stdout) as { pushed: boolean; error: { kind: string } };
      assert.equal(body.pushed, false);
      assert.equal(body.error.kind, "SCRIPT_NOT_FOUND");
    }
    assert.doesNotMatch(run.stderr, /Paste/);
  }
});
