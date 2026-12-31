// End-to-end specs for `b6p script`: the built CLI against a stand-in site on loopback, with a throwaway home.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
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
