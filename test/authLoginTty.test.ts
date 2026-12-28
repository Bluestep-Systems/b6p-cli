// `b6p auth login` on a real terminal: util-linux `script` runs the bundled CLI under a pseudo-terminal, so the
// "Press Enter to open … in your browser..." prompt, the browser hand-off ($BROWSER, a stand-in that records the
// address), the "Sign in again?" question and Ctrl-C at the prompt are exercised as a person meets them. Linux only;
// skipped where `script` is missing. Throwaway HOME, synthetic tokens.
import { test, before, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { FakeGateway } from "@bluestep-systems/b6p-core";
import { isolatedEnv } from "./isolatedEnv";

const CLI = path.resolve(__dirname, "../dist/cli.js");
let usable = false;
let gateway: FakeGateway;
let home: string;

const quote = (a: string) => `'${a.replace(/'/g, `'\\''`)}'`;

interface Tty {
  child: ChildProcessWithoutNullStreams;
  output(): string;
  done: Promise<{ code: number | null; output: string }>;
}

/** Run b6p under a pseudo-terminal; what is written to `child.stdin` is typed at it. */
function tty(args: string[]): Tty {
  const command = [process.execPath, CLI, ...args].map(quote).join(" ");
  const child = spawn("script", ["-qec", command, "/dev/null"], {
    env: isolatedEnv(home, {
      DISPLAY: ":0",
      SSH_CONNECTION: "",
      SSH_TTY: "",
      BROWSER: path.join(home, "browser.sh"),
    }),
    stdio: ["pipe", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (d: Buffer) => (output += d.toString()));
  child.stderr.on("data", (d: Buffer) => (output += d.toString()));
  const done = new Promise<{ code: number | null; output: string }>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, output }));
  });
  return { child, output: () => output, done };
}

async function waitFor(what: string, cond: () => boolean, ms = 10_000): Promise<void> {
  const until = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > until) {
      throw new Error(`Timed out waiting for ${what}`);
    }
    await new Promise((r) => setTimeout(r, 25));
  }
}

before(() => {
  const probe = spawnSync("script", ["-qec", "true", "/dev/null"], { encoding: "utf8" });
  usable = process.platform === "linux" && probe.status === 0;
});

beforeEach(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "b6p-cli-login-tty-"));
  fs.writeFileSync(
    path.join(home, "browser.sh"),
    `#!/bin/sh\nprintf '%s\\n' "$1" > ${quote(path.join(home, "opened"))}\n`,
    {
      mode: 0o755,
    }
  );
  gateway = await FakeGateway.start();
  gateway.deviceLoginInterval = 1;
  const set = spawnSync(process.execPath, [CLI, "config", "set", "gatewayUrl", gateway.url], {
    env: isolatedEnv(home),
  });
  assert.equal(set.status, 0);
});

afterEach(async () => {
  await gateway.stop();
  fs.rmSync(home, { recursive: true, force: true });
});

async function signInOnTerminal(): Promise<{ code: number | null; output: string }> {
  const run = tty(["auth", "login"]);
  await waitFor("the Enter prompt", () => run.output().includes("in your browser..."));
  assert.equal(gateway.deviceLogins.length > 0, true);
  run.child.stdin.write("\r");
  await waitFor("the browser to be opened", () => fs.existsSync(path.join(home, "opened")));
  gateway.approveDeviceLogin();
  await waitFor("the sign-in to finish", () => run.output().includes("Signed in to") || run.child.exitCode !== null);
  run.child.stdin.end();
  const done = await run.done;
  // Nothing is asked after the sign-in (git is set up without a question, or left alone).
  assert.doesNotMatch(done.output, /\[Yes\]|Set up git to use this token\?/);
  return done;
}

test("on a terminal: the code, then Enter opens the plain /device page in the browser, then signed in", async (t) => {
  if (!usable) {
    t.skip("needs util-linux script");
    return;
  }
  const r = await signInOnTerminal();
  assert.equal(r.code, 0, r.output);
  const host = new URL(gateway.url).host;
  assert.match(r.output, /! First copy your one-time code: [A-Z]{4}-[A-Z]{4}/);
  assert.ok(r.output.includes(`Press Enter to open ${host} in your browser...`), r.output);
  assert.ok(r.output.indexOf("one-time code") < r.output.indexOf("Press Enter"), "the code comes first");
  assert.doesNotMatch(r.output, /Open this URL in a browser on any device/, "no address when the browser opens");
  assert.equal(fs.readFileSync(path.join(home, "opened"), "utf8").trim(), `${gateway.url}/device`);
  assert.ok(r.output.includes(`✓ Signed in to ${host} as ada@example.test`), r.output);
});

test("on a terminal, already signed in: asks first, and No (the default) keeps the sign-in", async (t) => {
  if (!usable) {
    t.skip("needs util-linux script");
    return;
  }
  assert.equal((await signInOnTerminal()).code, 0);
  const started = gateway.deviceLogins.length;
  const run = tty(["auth", "login"]);
  await waitFor("the question", () => run.output().includes("Sign in again?"));
  assert.match(run.output(), /You're signed in to .+ as ada@example\.test/);
  run.child.stdin.write("\r");
  run.child.stdin.end();
  const r = await run.done;
  assert.equal(r.code, 0, r.output);
  assert.match(r.output, /Sign in again\? .* \[y\/N\]: /);
  assert.match(r.output, /Kept the current sign-in\./);
  assert.equal(gateway.deviceLogins.length, started, "no new sign-in was started");
});

test("on a terminal, --yes skips the Enter prompt and opens the browser at once", async (t) => {
  if (!usable) {
    t.skip("needs util-linux script");
    return;
  }
  const run = tty(["--yes", "auth", "login"]);
  await waitFor("the browser to be opened", () => fs.existsSync(path.join(home, "opened")));
  assert.doesNotMatch(run.output(), /Press Enter/);
  gateway.approveDeviceLogin();
  run.child.stdin.end();
  const r = await run.done;
  assert.equal(r.code, 0, r.output);
  assert.equal(fs.readFileSync(path.join(home, "opened"), "utf8").trim(), `${gateway.url}/device`);
});

test("on a terminal with stderr to a file, Ctrl-C at the Enter prompt still exits 130", async (t) => {
  if (!usable) {
    t.skip("needs util-linux script");
    return;
  }
  // stdin is the terminal, readline's output (stderr) is not: Ctrl-C reaches the process, not readline.
  const log = path.join(home, "login.log");
  const command = `${[process.execPath, CLI, "auth", "login"].map(quote).join(" ")} 2>${quote(log)}`;
  const child = spawn("script", ["-qec", command, "/dev/null"], {
    env: isolatedEnv(home, { DISPLAY: ":0", SSH_CONNECTION: "", SSH_TTY: "", BROWSER: path.join(home, "browser.sh") }),
    stdio: ["pipe", "pipe", "pipe"],
  });
  const done = new Promise<number | null>((resolve) => child.on("close", (code) => resolve(code)));
  await waitFor(
    "the Enter prompt",
    () => fs.existsSync(log) && fs.readFileSync(log, "utf8").includes("in your browser...")
  );
  child.stdin.write("\x03");
  const timeout = new Promise<string>((resolve) => setTimeout(() => resolve("hung"), 8_000).unref());
  const code = await Promise.race([done, timeout]);
  if (code === "hung") {
    child.kill("SIGKILL");
  }
  assert.equal(code, 130, fs.readFileSync(log, "utf8"));
});

test("on a terminal: Ctrl-C at the Enter prompt exits 130 and stores nothing", async (t) => {
  if (!usable) {
    t.skip("needs util-linux script");
    return;
  }
  const run = tty(["auth", "login"]);
  await waitFor("the Enter prompt", () => run.output().includes("in your browser..."));
  run.child.stdin.write("\x03");
  const r = await run.done;
  assert.equal(r.code, 130, r.output);
  assert.ok(!fs.existsSync(path.join(home, "opened")), "no browser was opened");
  const status = spawnSync(process.execPath, [CLI, "--json", "auth", "status"], {
    env: isolatedEnv(home),
    encoding: "utf8",
  });
  assert.equal(JSON.parse(status.stdout).authenticated, false);
});
