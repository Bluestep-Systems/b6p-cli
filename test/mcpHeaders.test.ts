// Spec for `b6p auth mcp-headers`, run by an MCP client (Claude Code's headersHelper, Codex's
// http_headers_helper), never by a person. The header is core's (`core.gateway.mcpHeaders`); this pins the
// wiring: stdout carries the header JSON and nothing else, a terminal is refused, only the gateway's URL gets
// the token, and every failure is one fixed, token-free stderr line with exit 1.
//
// Synthetic tokens only, and every CLI run uses a throwaway HOME (isolatedEnv), so the real ~/.b6p is never read.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Err, FakeGateway, SharedFilePersistence } from "@bluestep-systems/b6p-core";
import {
  MCP_HEADERS_LINES,
  mcpHeadersHelperArgs,
  mcpHeadersFailureLine,
  mcpHeadersUrlArg,
  runMcpHeadersHelper,
  type McpHeadersSource,
} from "../src/mcpHeadersHelper";
import { isolatedEnv } from "./isolatedEnv";

const CLI = path.resolve(__dirname, "../dist/cli.js");
const TOKEN = "b6pt_mcp_headers_test_0001";

// ── Unit: the helper's I/O ────────────────────────────────────────────

function fakeProcess(opts: { tty?: boolean; argv?: string[]; env?: NodeJS.ProcessEnv; stdoutFails?: boolean } = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const exits: number[] = [];
  const stream = (into: string[], fails: boolean, isTTY: boolean) => ({
    isTTY,
    write(text: string, cb: (e?: Error | null) => void) {
      if (fails) {
        cb(Object.assign(new Error("EPIPE"), { code: "EPIPE" }));
        return false;
      }
      into.push(text);
      cb();
      return true;
    },
    on() {
      return this;
    },
  });
  const proc = {
    argv: opts.argv ?? ["node", "cli.js", "auth", "mcp-headers"],
    env: opts.env ?? {},
    stdout: stream(out, opts.stdoutFails === true, opts.tty === true),
    stderr: stream(err, false, false),
    on() {
      return proc;
    },
    exit(code: 0 | 1) {
      exits.push(code);
    },
  };
  return { proc, out, err, exits };
}

function source(record: { url?: string }[] = [], headers = { Authorization: `Bearer ${TOKEN}` }): McpHeadersSource {
  return async (options) => {
    record.push(options);
    return headers;
  };
}

test("mcpHeadersHelperArgs: the first two words are auth mcp-headers, whatever flags stand around them", () => {
  assert.deepEqual(mcpHeadersHelperArgs(["node", "b6p", "auth", "mcp-headers"]), []);
  assert.deepEqual(mcpHeadersHelperArgs(["node", "b6p", "auth", "mcp-headers", "--url", "x"]), ["--url", "x"]);
  assert.deepEqual(mcpHeadersHelperArgs(["node", "b6p", "--json", "auth", "mcp-headers"]), []);
  assert.deepEqual(mcpHeadersHelperArgs(["node", "b6p", "--help", "--verbose", "auth", "mcp-headers", "-h"]), ["-h"]);
  assert.deepEqual(mcpHeadersHelperArgs(["node", "b6p", "auth", "--json", "mcp-headers"]), []);
  assert.equal(mcpHeadersHelperArgs(["node", "b6p", "kb", "read", "auth", "mcp-headers"]), null);
  assert.equal(mcpHeadersHelperArgs(["node", "b6p", "auth", "status"]), null);
  assert.equal(mcpHeadersHelperArgs(["node", "b6p", "--json"]), null);
});

test("mcpHeadersUrlArg reads --url and --url=, ignores everything else, and refuses a repeat or a missing value", () => {
  assert.equal(mcpHeadersUrlArg([]), null);
  assert.equal(mcpHeadersUrlArg(["--json", "--verbose", "--debug"]), null);
  assert.equal(mcpHeadersUrlArg(["--url", "https://g/mcp"]), "https://g/mcp");
  assert.equal(mcpHeadersUrlArg(["--verbose", "--url=https://g/mcp"]), "https://g/mcp");
  assert.equal(mcpHeadersUrlArg(["--url"]), "invalid");
  assert.equal(mcpHeadersUrlArg(["--url", "a", "--url", "a"]), "invalid");
});

test("prints exactly the header JSON on stdout, nothing on stderr, and exits 0", async () => {
  const calls: { url?: string }[] = [];
  const f = fakeProcess();
  await runMcpHeadersHelper(source(calls), undefined, f.proc);
  assert.deepEqual(f.out, [`{"Authorization":"Bearer ${TOKEN}"}\n`]);
  assert.deepEqual(f.err, []);
  assert.deepEqual(f.exits, [0]);
  assert.deepEqual(calls, [{}], "with no URL from anywhere, the gateway is assumed");
});

test("a terminal on stdout is refused before the token is asked for", async () => {
  const calls: { url?: string }[] = [];
  const f = fakeProcess({ tty: true });
  await runMcpHeadersHelper(source(calls), undefined, f.proc);
  assert.deepEqual(f.out, []);
  assert.deepEqual(f.err, [MCP_HEADERS_LINES.tty]);
  assert.deepEqual(f.exits, [1]);
  assert.deepEqual(calls, [], "the token store is never read");
});

test("CLAUDE_CODE_MCP_SERVER_URL and --url reach core; two different ones are refused", async () => {
  const calls: { url?: string }[] = [];
  let f = fakeProcess({ env: { CLAUDE_CODE_MCP_SERVER_URL: "https://g/mcp" } });
  await runMcpHeadersHelper(source(calls), undefined, f.proc);
  assert.deepEqual(calls.at(-1), { url: "https://g/mcp" });

  f = fakeProcess({ argv: ["node", "cli.js", "auth", "mcp-headers", "--url", "https://g/mcp"] });
  await runMcpHeadersHelper(source(calls), undefined, f.proc);
  assert.deepEqual(calls.at(-1), { url: "https://g/mcp" });

  f = fakeProcess({ env: { CLAUDE_CODE_MCP_SERVER_URL: "" } });
  await runMcpHeadersHelper(source(calls), undefined, f.proc);
  assert.deepEqual(calls.at(-1), { url: "" }, "present but empty is still a URL for core to refuse");

  const before = calls.length;
  f = fakeProcess({
    env: { CLAUDE_CODE_MCP_SERVER_URL: "https://g/mcp" },
    argv: ["node", "cli.js", "auth", "mcp-headers", "--url=https://evil/mcp"],
  });
  await runMcpHeadersHelper(source(calls), undefined, f.proc);
  assert.equal(calls.length, before);
  assert.deepEqual(f.out, []);
  assert.deepEqual(f.err, [MCP_HEADERS_LINES.twoUrls]);
  assert.deepEqual(f.exits, [1]);

  f = fakeProcess({ argv: ["node", "cli.js", "auth", "mcp-headers", "--url"] });
  await runMcpHeadersHelper(source(calls), undefined, f.proc);
  assert.deepEqual(f.err, [MCP_HEADERS_LINES.badArgs]);
  assert.deepEqual(f.exits, [1]);
});

test("each failure from core is one fixed line, never the error's message, and nothing on stdout", async () => {
  const cases: [Error, string][] = [
    [new Err.GatewayConfigError(`off origin ${TOKEN}`), MCP_HEADERS_LINES.offOrigin],
    [new Err.GatewayAuthError(`missing ${TOKEN}`, "token-missing", null), MCP_HEADERS_LINES.signedOut],
    [new Err.GatewayAuthError(`malformed ${TOKEN}`, "token-malformed", null), MCP_HEADERS_LINES.malformed],
    [new Error(`anything ${TOKEN}`), MCP_HEADERS_LINES.failed],
  ];
  for (const [error, line] of cases) {
    assert.equal(mcpHeadersFailureLine(error), line);
    const f = fakeProcess();
    await runMcpHeadersHelper(
      async () => {
        throw error;
      },
      undefined,
      f.proc
    );
    assert.deepEqual(f.out, []);
    assert.deepEqual(f.err, [line]);
    assert.deepEqual(f.exits, [1]);
  }
  for (const line of Object.values(MCP_HEADERS_LINES)) {
    assert.doesNotMatch(line, /b6pt_\w/, "no token");
  }
});

test("a failing stdout write exits 1 with its fixed line on stderr", async () => {
  const f = fakeProcess({ stdoutFails: true });
  await runMcpHeadersHelper(source(), undefined, f.proc);
  assert.deepEqual(f.out, []);
  assert.deepEqual(f.err, [MCP_HEADERS_LINES.stdoutFailed]);
  assert.deepEqual(f.exits, [1]);
});

// ── End to end: the bundled CLI against core's FakeGateway ─────────────

let gateway: FakeGateway;
let home: string;

function b6p(
  args: string[],
  env: NodeJS.ProcessEnv = {},
  stdin = ""
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      env: isolatedEnv(home, env),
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
  home = fs.mkdtempSync(path.join(os.tmpdir(), "b6p-cli-mcp-"));
  gateway = await FakeGateway.start();
  gateway.grantToken(TOKEN, ["mcp", "kb:read"]);
  assert.equal((await b6p(["config", "set", "gatewayUrl", gateway.url])).code, 0);
});

after(async () => {
  await gateway.stop();
  fs.rmSync(home, { recursive: true, force: true });
});

test("e2e: signed out, exit 1 with the sign-in line and nothing on stdout", async () => {
  const r = await b6p(["auth", "mcp-headers"]);
  assert.equal(r.code, 1);
  assert.equal(r.stdout, "");
  assert.equal(r.stderr, MCP_HEADERS_LINES.signedOut);
});

test("e2e: the gateway's /mcp gets the header; any other server gets nothing; nothing is sent to the gateway", async () => {
  assert.equal((await b6p(["auth", "set"], {}, `${TOKEN}\n`)).code, 0);
  const sent = gateway.requests.length;
  const expected = `{"Authorization":"Bearer ${TOKEN}"}\n`;

  const ok = await b6p(["auth", "mcp-headers"], { CLAUDE_CODE_MCP_SERVER_URL: `${gateway.url}/mcp` });
  assert.equal(ok.code, 0, ok.stderr);
  assert.equal(ok.stdout, expected);
  assert.equal(ok.stderr, "");

  const codex = await b6p(["auth", "mcp-headers"]);
  assert.equal(codex.stdout, expected, "no URL (Codex): the gateway is assumed");

  const rootFlags = await b6p(["--json", "--verbose", "auth", "mcp-headers", "--url", `${gateway.url}/mcp`]);
  assert.equal(rootFlags.code, 0, rootFlags.stderr);
  assert.equal(rootFlags.stdout, expected, "root flags change nothing: no JSON body, no log line");

  for (const url of ["https://example.com/mcp", `${gateway.url.replace("127.0.0.1", "localhost")}/mcp`, "not a url"]) {
    const r = await b6p(["auth", "mcp-headers"], { CLAUDE_CODE_MCP_SERVER_URL: url });
    assert.equal(r.code, 1, url);
    assert.equal(r.stdout, "", url);
    assert.equal(r.stderr, MCP_HEADERS_LINES.offOrigin, url);
  }
  const both = await b6p(["auth", "mcp-headers", "--url", "https://example.com/mcp"], {
    CLAUDE_CODE_MCP_SERVER_URL: `${gateway.url}/mcp`,
  });
  assert.equal(both.code, 1);
  assert.equal(both.stdout, "");
  assert.equal(both.stderr, MCP_HEADERS_LINES.twoUrls);

  assert.equal(gateway.requests.length, sent, "the helper is offline");
});

test("e2e: malformed cache entries print nothing, even under --unhandled-rejections=warn", async () => {
  // A stored ScriptKey that does not revive: its error quotes the classid, here a synthetic token. Core's silent
  // session and its contained background loads keep it, and any warning, off the helper's stderr.
  const leak = "b6pt_mcp_headers_cache_leak_0001";
  const statePath = path.join(home, ".b6p", "state.json");
  const original = fs.readFileSync(statePath, "utf8");
  const bad = { __serializable: "ScriptKey", classid: leak, seqnum: "" };
  const stale = { host: "a.example", lastAccess: Date.now() - 4 * 24 * 60 * 60 * 1_000 };
  fs.writeFileSync(
    statePath,
    JSON.stringify({
      ...JSON.parse(original),
      "b6p:u_cache": { U1: [bad, stale] },
      "b6p:script_metadata": { all: [bad] },
    })
  );
  try {
    const r = await b6p(["auth", "mcp-headers"], { NODE_OPTIONS: "--unhandled-rejections=warn" });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout, `{"Authorization":"Bearer ${TOKEN}"}\n`);
    assert.equal(r.stderr, "", "nothing but the helper's own lines, and here none");
    assert.doesNotMatch(r.stdout + r.stderr, new RegExp(leak));
  } finally {
    fs.writeFileSync(statePath, original);
  }
});

test("e2e: a malformed stored credential is the fixed line alone: core's own warning is silenced", async () => {
  // Written through core's own store into this test's throwaway ~/.b6p: a value that is not a bearer envelope.
  // Core warns about it through the logger; the helper's session is silent, so only the fixed line is printed.
  const store = new SharedFilePersistence(path.join(home, ".b6p"));
  const original = await store.getSecret("bearerAuth");
  await store.setSecret("bearerAuth", "not json");
  try {
    const r = await b6p(["auth", "mcp-headers"]);
    assert.equal(r.code, 1);
    assert.equal(r.stdout, "");
    assert.equal(r.stderr, MCP_HEADERS_LINES.signedOut);
  } finally {
    if (original === undefined) {
      await store.deleteSecret("bearerAuth");
    } else {
      await store.setSecret("bearerAuth", original);
    }
  }
});

test("e2e: --help and --version anywhere still reach the helper, never Commander's help", async () => {
  const expected = `{"Authorization":"Bearer ${TOKEN}"}\n`;
  for (const args of [
    ["--help", "auth", "mcp-headers"],
    ["auth", "mcp-headers", "--help"],
    ["--version", "auth", "--json", "mcp-headers"],
  ]) {
    const r = await b6p(args);
    assert.equal(r.code, 0, `${args.join(" ")}: ${r.stderr}`);
    assert.equal(r.stdout, expected, args.join(" "));
  }
});

test("e2e: a closed stdout exits 1 with the fixed line, root flags first or not", async (t) => {
  if (process.platform === "win32") {
    t.skip("EPIPE on a closed pipe is POSIX behaviour");
    return;
  }
  for (const args of [
    ["auth", "mcp-headers"],
    ["--json", "auth", "mcp-headers"],
  ]) {
    const r = await new Promise<{ code: number | null; stderr: string }>((resolve, reject) => {
      const child = spawn(process.execPath, [CLI, ...args], {
        env: isolatedEnv(home),
        stdio: ["ignore", "pipe", "pipe"],
      });
      // Close the reading end at once: the helper's write then fails with EPIPE.
      child.stdout.destroy();
      let stderr = "";
      child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, stderr }));
    });
    assert.equal(r.code, 1, args.join(" "));
    assert.equal(r.stderr, MCP_HEADERS_LINES.stdoutFailed, args.join(" "));
  }
});
