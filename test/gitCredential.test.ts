// Spec for b6p as git's credential helper: `b6p auth git-credential` (run by git), `b6p auth
// setup-git`, the git line of `b6p auth status`, the setup after `b6p auth set` and the hints after
// a pull. Behaviour is core's (`core.gitCredential`); this pins the wiring and the wording.
//
// Every run that reaches git uses a throwaway HOME, XDG_CONFIG_HOME and GIT_CONFIG_GLOBAL, and
// GIT_CONFIG_NOSYSTEM=1 (see isolatedEnv), so the real user's git config and ~/.b6p are never read
// or written.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { PassThrough, Readable } from "node:stream";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  Err,
  type GitCredentialHostStatus,
  type GitCredentialSetupResult,
  type GitCredentialSetupStatus,
} from "@bluestep-systems/b6p-core";
import { HELPER_DIAGNOSTIC, isGitCredentialHelperArgv, runGitCredentialHelper } from "../src/gitCredentialHelper";
import { nodeGuardExitCode } from "../src/nodeGuard";
import {
  B6P_NOT_ON_PATH,
  b6pOnPath,
  bypassedHelpersLine,
  cloneHint,
  describeAutoSetup,
  describeGitSetupError,
  describeRemoval,
  describeSetup,
  gitStatusLine,
  keptResetLine,
  partialSetupLine,
  statusHint,
} from "../src/gitSetup";
import {
  OFFER_HINT,
  autoGitSetup,
  gitSetupAfterToken,
  gitSetupMode,
  hintAfterPull,
  runSetupGit,
  settleHeldBack,
  type GitSetupAuto,
} from "../src/gitSetupRun";
import { CliPrompt } from "../src/providers/CliPrompt";
import { isolatedEnv } from "./isolatedEnv";

const CLI = path.resolve(__dirname, "../dist/cli.js");
const TOKEN = "b6pt_git_credential_test_0001";
const GATEWAY = "gateway.bluestep.net";
const posixOnly = { skip: process.platform === "win32" ? "uses POSIX shell stand-ins on PATH" : false };

// ── Unit: the helper's I/O ────────────────────────────────────────────

/** A stand-in `process` for runGitCredentialHelper: records writes, listeners and exits. */
function fakeProcess(input = "protocol=https\nhost=h\n\n", opts: { stdoutFails?: boolean } = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const exits: number[] = [];
  const listeners = new Map<string, (() => void)[]>();
  const streamErrors: ((e: Error) => void)[] = [];
  const stream = (into: string[], fails: boolean) => ({
    write(text: string, cb: (e?: Error | null) => void) {
      if (fails) {
        const e = Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
        cb(e);
        for (const l of streamErrors) {
          l(e);
        }
        return false;
      }
      into.push(text);
      cb();
      return true;
    },
    on(_event: "error", l: (e: Error) => void) {
      streamErrors.push(l);
      return this;
    },
  });
  const proc = {
    stdin: Readable.from([Buffer.from(input)]),
    stdout: stream(out, opts.stdoutFails === true),
    stderr: stream(err, false),
    on(event: "unhandledRejection" | "uncaughtException", l: () => void) {
      listeners.set(event, [...(listeners.get(event) ?? []), l]);
      return proc;
    },
    exit(code: 0) {
      exits.push(code);
    },
  };
  const fire = (event: string) => (listeners.get(event) ?? []).forEach((l) => l());
  return { proc, out, err, exits, fire };
}

test("git-credential writes exactly core's answer, is handed git's action and request, and exits 0", async () => {
  const seen: [string, string][] = [];
  const answerText = `username=b6p\npassword=${TOKEN}\n`;
  const f = fakeProcess();
  await runGitCredentialHelper(
    "get",
    async (action, input) => {
      seen.push([action, input]);
      return answerText;
    },
    f.proc
  );
  assert.deepEqual(f.out, [answerText]);
  assert.deepEqual(f.err, []);
  assert.deepEqual(f.exits, [0]);
  assert.deepEqual(seen, [["get", "protocol=https\nhost=h\n\n"]]);
});

test("git-credential exits 0 with nothing on stdout when answering throws, and never prints the error", async () => {
  const f = fakeProcess();
  await runGitCredentialHelper(
    "get",
    async () => {
      throw new Error(`boom ${TOKEN}`);
    },
    f.proc
  );
  assert.deepEqual(f.out, []);
  assert.deepEqual(f.err, [HELPER_DIAGNOSTIC]);
  assert.deepEqual(f.exits, [0]);
});

test("git-credential with no action asks core with an empty action and writes nothing for an empty answer", async () => {
  let asked: string | undefined;
  const f = fakeProcess();
  await runGitCredentialHelper(
    undefined,
    async (action) => {
      asked = action;
      return "";
    },
    f.proc
  );
  assert.equal(asked, "");
  assert.deepEqual(f.out, []);
  assert.deepEqual(f.exits, [0]);
});

test("git-credential: a failing stdout write (any code, not only EPIPE) is contained and exits 0", async () => {
  const f = fakeProcess(undefined, { stdoutFails: true });
  await runGitCredentialHelper("get", async () => `username=b6p\npassword=${TOKEN}\n`, f.proc);
  assert.ok(f.exits.length > 0 && f.exits.every((c) => c === 0), `exits: ${f.exits}`);
  assert.doesNotMatch(f.err.join(""), new RegExp(TOKEN));
});

test("git-credential: an unhandled rejection while answering is one line and the answer still goes out", async () => {
  const f = fakeProcess();
  await runGitCredentialHelper(
    "get",
    async () => {
      f.fire("unhandledRejection");
      f.fire("unhandledRejection");
      return "username=b6p\npassword=x\n";
    },
    f.proc
  );
  assert.deepEqual(f.out, ["username=b6p\npassword=x\n"]);
  assert.deepEqual(f.err, [HELPER_DIAGNOSTIC], "one generic line, however many");
  assert.deepEqual(f.exits, [0]);
});

test("git-credential: an uncaught exception exits 0", async () => {
  const f = fakeProcess();
  await runGitCredentialHelper(
    "get",
    async () => {
      f.fire("uncaughtException");
      return "";
    },
    f.proc
  );
  assert.ok(f.exits.every((c) => c === 0));
  assert.deepEqual(f.err, [HELPER_DIAGNOSTIC]);
});

test("the helper is recognised by position only: `auth git-credential ...`, not the word anywhere", () => {
  const argv = (...rest: string[]) => ["node", "cli.js", ...rest];
  assert.equal(isGitCredentialHelperArgv(argv("auth", "git-credential", "get")), true);
  assert.equal(isGitCredentialHelperArgv(argv("auth", "git-credential", "get", "--help")), true);
  assert.equal(isGitCredentialHelperArgv(argv("script", "pull", "--workspace", "git-credential")), false);
  assert.equal(isGitCredentialHelperArgv(argv("--verbose", "auth", "git-credential", "get")), false);
  assert.equal(isGitCredentialHelperArgv(argv("auth", "status", "git-credential")), false);
  // The too-old-Node guard exits 0 only for the helper.
  assert.equal(nodeGuardExitCode(argv("auth", "git-credential", "get")), 0);
  assert.equal(nodeGuardExitCode(argv("script", "pull", "--workspace", "git-credential", "https://x")), 1);
});

// ── Unit: held-back helpers ───────────────────────────────────────────

const HELD = { host: "*.bluestep.net", helpers: ["store", "includeif.gitdir:~/work/.path"] };

function settleSpec(over: Partial<Parameters<typeof settleHeldBack>[0]> = {}) {
  const asked: string[] = [];
  const said: string[] = [];
  let replaced = 0;
  const first = setupResult({ heldBack: [HELD] });
  const spec = {
    first,
    interactive: true,
    confirm: async (message: string, _options: string[]) => {
      asked.push(message);
      return "Yes";
    },
    info: (m: string) => said.push(m),
    replace: async () => {
      replaced++;
      return setupResult({ heldBack: [] });
    },
    ...over,
  };
  return { spec, asked, said, replaced: () => replaced, first };
}

test("held back: the report names per host what git asks now, an includeif key as a conditional include", () => {
  const lines = describeSetup(
    setupResult({ heldBack: [HELD], hosts: [host({ host: "*.bluestep.net", configured: false })] }),
    "/g"
  );
  assert.ok(
    lines.info.some((l) =>
      l.includes(
        "git currently asks these for *.bluestep.net: `store`, and whatever the file named by `includeif.gitdir:~/work/.path` adds"
      )
    )
  );
  assert.deepEqual(lines.warn, []);
  assert.deepEqual(
    describeSetup(setupResult(), "/g").info.filter((l) => l.startsWith("Left alone")),
    []
  );
});

test("held back and interactive: the question says what replacing does; yes sets up again replacing", async () => {
  const t = settleSpec();
  const result = await settleHeldBack(t.spec);
  assert.equal(t.replaced(), 1);
  assert.deepEqual(result.heldBack, []);
  assert.equal(t.asked.length, 1);
  assert.match(t.asked[0], /Let b6p answer for these sites instead\? Git then asks b6p, and not the helpers listed/);
  assert.deepEqual(t.said, []);
});

test("held back: no keeps the helpers and says how to replace later", async () => {
  const t = settleSpec({ confirm: async () => "No" });
  const result = await settleHeldBack(t.spec);
  assert.equal(t.replaced(), 0);
  assert.equal(result, t.first);
  assert.deepEqual(t.said, [
    "Those sites keep their helpers.",
    "To replace them later, run `b6p auth setup-git` and answer yes.",
  ]);
});

test("held back: --yes, --json and no terminal never ask and never replace", async () => {
  const t = settleSpec({ interactive: false });
  await settleHeldBack(t.spec);
  assert.equal(t.asked.length, 0);
  assert.equal(t.replaced(), 0);
  assert.equal(t.said.length, 2);
});

test("nothing held back: no question, no replace, nothing said", async () => {
  const t = settleSpec({ first: setupResult() });
  await settleHeldBack(t.spec);
  assert.equal(t.asked.length, 0);
  assert.equal(t.replaced(), 0);
  assert.deepEqual(t.said, []);
});

/** `runSetupGit` on a stub core that holds one row back, with the real CliPrompt and a given stdin. */
async function runHeld(opts: { yes?: boolean; json?: boolean; tty: boolean; typed?: string }) {
  const calls: { replaceSiteHelpers?: boolean }[] = [];
  const input = new PassThrough();
  const output = new PassThrough();
  const prompt = new CliPrompt({ autoYes: opts.yes, json: opts.json, input, output });
  const info: string[] = [];
  const json: unknown[] = [];
  prompt.info = (m: string) => void info.push(m);
  const heldStatus = status({ hosts: [host({ host: "*.bluestep.net", source: "site-domain", configured: false })] });
  const ctx = {
    core: {
      gitCredential: {
        setupStatus: async () => heldStatus,
        setupGit: async (o: { replaceSiteHelpers?: boolean }) => {
          calls.push(o);
          return setupResult({
            added: [],
            hosts: heldStatus.hosts,
            heldBack: o.replaceSiteHelpers === true ? [] : [HELD],
          });
        },
      },
    },
    prompt,
    spinner: { stop: () => {} },
    globalOpts: { yes: opts.yes, json: opts.json },
    emitJson: (p: unknown) => void json.push(p),
  } as unknown as Parameters<typeof runSetupGit>[0];
  const before = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
  Object.defineProperty(process.stdin, "isTTY", { value: opts.tty, configurable: true });
  try {
    const pending = runSetupGit(ctx);
    if (opts.typed !== undefined) {
      input.write(opts.typed);
    }
    await pending;
  } finally {
    if (before === undefined) {
      delete (process.stdin as { isTTY?: boolean }).isTTY;
    } else {
      Object.defineProperty(process.stdin, "isTTY", before);
    }
    prompt.close();
  }
  return { calls, info, json };
}

test("runSetupGit with a row held back: --yes, --json and no TTY never replace", async () => {
  for (const o of [
    { yes: true, tty: true },
    { json: true, tty: true },
    { tty: false },
    { yes: true, json: true, tty: false },
  ]) {
    const r = await runHeld(o);
    assert.deepEqual(r.calls, [{ cwd: process.cwd() }], JSON.stringify(o));
    assert.equal(r.json.length, 1);
    assert.deepEqual((r.json[0] as { heldBack: unknown[] }).heldBack, [HELD]);
  }
});

test("runSetupGit in a terminal: Enter is the default and means no; typing yes replaces", async () => {
  const enter = await runHeld({ tty: true, typed: "\n" });
  assert.equal(enter.calls.length, 1);
  assert.ok(enter.info.includes("Those sites keep their helpers."));
  const no = await runHeld({ tty: true, typed: "no\n" });
  assert.equal(no.calls.length, 1);
  const yes = await runHeld({ tty: true, typed: "yes\n" });
  assert.deepEqual(yes.calls, [{ cwd: process.cwd() }, { cwd: process.cwd(), replaceSiteHelpers: true }]);
});

test("the replace question lists no as the first (default) option", async () => {
  const seen: string[][] = [];
  await settleHeldBack({
    first: setupResult({ heldBack: [HELD] }),
    interactive: true,
    confirm: async (_m, options) => {
      seen.push(options);
      return options[0];
    },
    info: () => {},
    replace: async () => assert.fail("Enter must not replace"),
  });
  assert.deepEqual(seen, [["No", "Yes"]]);
});

test("a held-back row keeps the token-exposure warning, without the move-your-entries advice", () => {
  const lines = describeSetup(
    setupResult({
      heldBack: [HELD],
      hosts: [host({ host: "*.bluestep.net", configured: false, alsoAsked: ["store"] })],
    }),
    "/g"
  );
  assert.deepEqual(lines.warn, [
    "*.bluestep.net: git also asks `store`, which could see or keep the token wherever b6p answers.",
  ]);
});

// ── Unit: wording ─────────────────────────────────────────────────────

function host(over: Partial<GitCredentialHostStatus> = {}): GitCredentialHostStatus {
  return { host: GATEWAY, source: "gateway", configured: true, alsoAsked: [], others: [], ...over };
}

function setupResult(over: Partial<GitCredentialSetupResult> = {}): GitCredentialSetupResult {
  return {
    added: [GATEWAY],
    alreadyConfigured: [],
    hosts: [host()],
    otherHelpers: [],
    keptResets: [],
    heldBack: [],
    scope: "global",
    ...over,
  };
}

function status(over: Partial<GitCredentialSetupStatus> = {}): GitCredentialSetupStatus {
  return { hosts: [host({ configured: false })], configured: false, otherHelpers: [], scope: "global", ...over };
}

test("setup output names the hosts and the file written, and that a draft push still needs b6p script push", () => {
  const lines = describeSetup(setupResult(), "/home/u/.gitconfig");
  assert.match(lines.info[0], /Set git to use b6p's token for gateway\.bluestep\.net, in \/home\/u\/\.gitconfig\./);
  assert.ok(lines.info.some((l) => /does not build or publish it; that still takes `b6p script push`/.test(l)));
  assert.deepEqual(lines.warn, []);
});

test("setup output when everything was set up already says nothing changed", () => {
  const lines = describeSetup(setupResult({ added: [], alreadyConfigured: [GATEWAY] }), null);
  assert.match(lines.info[0], /git already uses b6p's token for gateway\.bluestep\.net; nothing changed\./);
});

test("setup output warns about a host another helper still answers, naming the entry and what to do", () => {
  const blocked = host({
    host: "u1.bluestep.net",
    source: "script-pull",
    configured: false,
    alsoAsked: ["cache"],
    others: [{ key: "credential.https://u1.bluestep.net.helper", value: "cache", file: "/repo/.git/config" }],
  });
  const lines = describeSetup(setupResult({ added: ["u1.bluestep.net"], hosts: [host(), blocked] }), "/g");
  assert.equal(lines.warn.length, 1);
  assert.match(lines.warn[0], /u1\.bluestep\.net is not fully set up: git also asks `cache`/);
  assert.match(lines.warn[0], /`credential\.https:\/\/u1\.bluestep\.net\.helper = cache` in \/repo\/\.git\/config/);
  assert.match(
    lines.warn[0],
    /move it before b6p's \[credential "https:\/\/u1\.bluestep\.net"\] section, or remove it/
  );
});

test("kept resets are reported, with why, on setup and on removal", () => {
  const shared = { url: `https://${GATEWAY}`, file: "/g", reason: "shared-key" as const };
  const unconfirmed = { url: `https://${GATEWAY}`, file: "/g", reason: "unconfirmed" as const };
  assert.match(keptResetLine(shared), /cannot remove only b6p's/);
  assert.match(keptResetLine(unconfirmed), /interrupted/);
  assert.ok(describeSetup(setupResult({ keptResets: [shared] }), "/g").info.includes(keptResetLine(shared)));

  const removal = describeRemoval({ removed: [`https://${GATEWAY}`], keptResets: [unconfirmed] });
  assert.deepEqual(removal.info, [
    `Removed b6p's git credential entries for https://${GATEWAY}.`,
    keptResetLine(unconfirmed),
  ]);
  assert.deepEqual(describeRemoval({ removed: [], keptResets: [] }).info, [
    "b6p had no git credential entries to remove.",
  ]);
});

test("auth status's git line: set up, not set up (and why), no host, and git too old", () => {
  assert.equal(gitStatusLine(status({ hosts: [host()], configured: true })), "git: set up for gateway.bluestep.net.");
  assert.equal(gitStatusLine(status()), "git: not set up for gateway.bluestep.net; run `b6p auth setup-git`.");
  assert.equal(
    gitStatusLine(status({ hosts: [host({ configured: false, alsoAsked: ["store"] })] })),
    "git: not set up for gateway.bluestep.net (git also asks `store`); run `b6p auth setup-git`."
  );
  assert.match(gitStatusLine(status({ hosts: [] })), /^git: no host for b6p to answer yet/);
  assert.equal(
    gitStatusLine({ error: "git 2.20.0 is older than 2.27.0, which this needs." }),
    "git: cannot check (git 2.20.0 is older than 2.27.0, which this needs.)"
  );
});

test("git floor errors say what to do", () => {
  assert.equal(
    describeGitSetupError("git 2.30.0 is older than 2.42.0, which this needs."),
    "git 2.30.0 is older than 2.42.0, which this needs. Update git, then run the command again."
  );
  assert.match(describeGitSetupError("git could not be run; it may not be installed."), /Install git/);
});

test("pull hints: only when the clone's host is not set up; none off the allowlist or when set up", () => {
  assert.equal(cloneHint(null), null);
  assert.equal(cloneHint(host()), null);
  assert.equal(
    cloneHint(host({ configured: false })),
    "To let plain git pull and git push here use your b6p token, run `b6p auth setup-git`."
  );
  assert.match(cloneHint(host({ configured: false, alsoAsked: ["store"] })) ?? "", /git here also asks `store`/);
  assert.equal(statusHint(status({ hosts: [host()], configured: true })), null);
  assert.match(statusHint(status()) ?? "", /for gateway\.bluestep\.net, run `b6p auth setup-git`\./);
});

test("a pull's hint never fails the pull: an error is a debug line only", async () => {
  const info: string[] = [];
  const debug: string[] = [];
  const report = { info: (m: string) => info.push(m), debug: (m: string) => debug.push(m) };
  await hintAfterPull(report, async () => {
    throw new Err.GitCredentialSetupError("git could not be run; it may not be installed.", null);
  });
  assert.deepEqual(info, []);
  assert.equal(debug.length, 1);
  await hintAfterPull(report, async () => "the hint");
  assert.deepEqual(info, ["the hint"]);
  await hintAfterPull(report, async () => null);
  assert.deepEqual(info, ["the hint"]);
});

// ── Unit: git set up after `auth set` and `auth login` ───────────────

const NONE = { otherHelpers: [], keptResets: [], heldBack: [] };

function auto(over: Partial<GitSetupAuto> = {}) {
  const calls = { info: [] as string[], warn: [] as string[], setup: 0 };
  const a: GitSetupAuto = {
    mode: "auto",
    interactive: true,
    status: async () => status(),
    b6pOnPath: () => true,
    setup: async () => {
      calls.setup += 1;
      return { result: setupResult(), file: "/home/ada/.gitconfig" };
    },
    info: (m) => calls.info.push(m),
    warn: (m) => calls.warn.push(m),
    ...over,
  };
  return { a, calls };
}

test("gitSetupMode: --setup-git is always, --no-setup-git never, neither is auto", () => {
  assert.equal(gitSetupMode(true), "always");
  assert.equal(gitSetupMode(false), "never");
  assert.equal(gitSetupMode(undefined), "auto");
});

test("at a terminal git is set up without a question, and one line says what, where and how to undo", async () => {
  const { a, calls } = auto();
  assert.deepEqual(await autoGitSetup(a), { configured: true, hint: null, added: [GATEWAY], ...NONE });
  assert.equal(calls.setup, 1);
  assert.deepEqual(calls.info, [
    `Set git to use this token for ${GATEWAY}, in /home/ada/.gitconfig. Undo it with \`b6p auth setup-git --remove\`; skip it next time with --no-setup-git.`,
  ]);
  assert.deepEqual(calls.warn, []);
});

test("without a terminal (piped, --yes, --json) git is left alone with the hint, unless --setup-git", async () => {
  const quiet = auto({ interactive: false });
  assert.deepEqual(await autoGitSetup(quiet.a), { configured: false, hint: OFFER_HINT, added: [], ...NONE });
  assert.equal(quiet.calls.setup, 0, "CI and agents never get their git config changed unasked");
  assert.deepEqual(quiet.calls.info, [OFFER_HINT]);

  const asked = auto({ interactive: false, mode: "always" });
  assert.deepEqual((await autoGitSetup(asked.a)).added, [GATEWAY]);
  assert.equal(asked.calls.setup, 1);
});

test("--no-setup-git leaves git alone at a terminal too and prints the hint", async () => {
  const { a, calls } = auto({ mode: "never" });
  assert.deepEqual(await autoGitSetup(a), { configured: false, hint: OFFER_HINT, added: [], ...NONE });
  assert.equal(calls.setup, 0);
  assert.deepEqual(calls.info, [OFFER_HINT]);
});

test("the setup line names the helpers git no longer asks and any reset left; --json carries both", async () => {
  const kept = { url: `https://${GATEWAY}`, file: "/g", reason: "shared-key" as const };
  const { a, calls } = auto({
    setup: async () => ({ result: setupResult({ otherHelpers: ["manager"], keptResets: [kept] }), file: "/g" }),
  });
  const outcome = await autoGitSetup(a);
  assert.deepEqual(outcome.otherHelpers, ["manager"]);
  assert.deepEqual(outcome.keptResets, [kept]);
  assert.equal(calls.info.length, 3);
  assert.equal(calls.info[1], bypassedHelpersLine(["manager"], [GATEWAY]));
  assert.match(
    calls.info[1],
    /For gateway\.bluestep\.net, git no longer asks your other credential helpers \(`manager`\)/
  );
  assert.equal(calls.info[2], keptResetLine(kept));

  // Nothing written: the helpers are not said to be bypassed by this run.
  const none = describeAutoSetup(setupResult({ added: [], otherHelpers: ["manager"] }), null);
  assert.deepEqual(none, { info: [], warn: [] });

  // Written but still blocked by a helper after b6p's: not said to be cut off there; its warning says why.
  const blocked = setupResult({
    hosts: [host({ configured: false, alsoAsked: ["manager"] })],
    otherHelpers: ["manager"],
  });
  const lines = describeAutoSetup(blocked, "/g");
  assert.equal(lines.info.length, 1);
  assert.equal(lines.warn.length, 1);
  const out = await autoGitSetup(auto({ setup: async () => ({ result: blocked, file: "/g" }) }).a);
  assert.deepEqual(out.otherHelpers, []);
});

test("a host that is still not set up after the automatic setup is a warning, and configured is false", async () => {
  const blocked = host({ host: "u1.bluestep.net", configured: false, alsoAsked: ["cache"] });
  const { a, calls } = auto({
    setup: async () => ({
      result: setupResult({ hosts: [host({ configured: true }), blocked], added: [GATEWAY] }),
      file: "/g",
    }),
  });
  const outcome = await autoGitSetup(a);
  assert.equal(outcome.configured, false);
  assert.equal(calls.info.length, 1);
  assert.equal(calls.warn.length, 1);
  assert.match(calls.warn[0], /u1\.bluestep\.net is not fully set up: git also asks `cache`/);
});

test("a setup that fails with nothing written never fails the sign-in: a warning and the hint", async () => {
  const { a, calls } = auto({
    setup: async () => {
      throw new Err.GitCredentialSetupError("git 2.30.0 is older than 2.42.0, which this needs.", null);
    },
  });
  assert.deepEqual(await autoGitSetup(a), { configured: false, hint: OFFER_HINT, added: [], ...NONE });
  // Core's words, then the command to run: never "run the command again", which here would be the sign-in.
  assert.deepEqual(calls.warn, [
    "git was not set up to use this token: git 2.30.0 is older than 2.42.0, which this needs.",
  ]);
  assert.deepEqual(calls.info, [OFFER_HINT]);
});

test("a setup that stops partway is said to be partial, naming the hosts already written", async () => {
  const tenant = "u1.bluestep.net";
  let reads = 0;
  const { a, calls } = auto({
    status: async () => {
      reads += 1;
      // Before: neither host. After the failure: the gateway was written, the tenant was not.
      return reads === 1
        ? status({ hosts: [host({ configured: false }), host({ host: tenant, configured: false })] })
        : status({ hosts: [host({ configured: true }), host({ host: tenant, configured: false })] });
    },
    setup: async () => {
      throw new Err.GitCredentialSetupError("could not lock /home/ada/.gitconfig.", null);
    },
  });
  const outcome = await autoGitSetup(a);
  const line = partialSetupLine([GATEWAY], "could not lock /home/ada/.gitconfig.");
  assert.deepEqual(outcome, { configured: false, hint: line, added: [GATEWAY], ...NONE });
  assert.deepEqual(calls.warn, [line]);
  assert.match(line, /only partly set up: b6p's entries were written for gateway\.bluestep\.net/);
  assert.match(line, /Run `b6p auth setup-git` to finish, or `b6p auth setup-git --remove` to undo it\./);
  assert.deepEqual(calls.info, [], "not the plain hint: that would read as nothing written");
});

test("a setup that fails when git cannot be read again says it may be partial, never 'not set up'", async () => {
  let reads = 0;
  const { a, calls } = auto({
    status: async () => {
      reads += 1;
      if (reads > 1) {
        throw new Err.GitCredentialSetupError("git could not be run.", null);
      }
      return status();
    },
    setup: async () => {
      throw new Error("disk full");
    },
  });
  const outcome = await autoGitSetup(a);
  assert.equal(outcome.configured, null);
  assert.equal(calls.warn.length, 1);
  assert.match(calls.warn[0], /^git may be partly set up: setup stopped \(disk full\)/);
  assert.match(calls.warn[0], /`b6p auth setup-git --remove` to undo it\.$/);
  assert.doesNotMatch(calls.warn[0], /was not set up/);
});

test("with no b6p on the PATH git is left alone, and a warning says why and what to do", async () => {
  const { a, calls } = auto({ b6pOnPath: () => false });
  assert.deepEqual(await autoGitSetup(a), { configured: false, hint: B6P_NOT_ON_PATH, added: [], ...NONE });
  assert.equal(calls.setup, 0, "nothing is written: git could not run the helper, and its old ones would be off");
  assert.deepEqual(calls.warn, [B6P_NOT_ON_PATH]);
  assert.match(B6P_NOT_ON_PATH, /no `b6p` on your PATH .+ then run `b6p auth setup-git`\./);
});

test("b6pOnPath: a file named b6p in a PATH folder; .exe, .cmd and .bat too on Windows; nothing is run", () => {
  const files =
    (...present: string[]) =>
    (file: string) =>
      present.includes(file);
  assert.equal(b6pOnPath("/usr/bin:/home/ada/.npm/bin", "linux", files("/home/ada/.npm/bin/b6p")), true);
  assert.equal(b6pOnPath("/usr/bin::/opt", "linux", files("/home/ada/Downloads/b6p")), false);
  assert.equal(b6pOnPath("/usr/bin", "linux", files("/usr/bin/b6p.exe")), false);
  assert.equal(b6pOnPath(undefined, "linux", files("/b6p")), false);
  assert.equal(b6pOnPath("", "darwin", files("b6p")), false, "an empty PATH entry is not the current folder");
  const win = 'C:\\Windows;"C:\\Program Files\\b6p";C:\\npm';
  assert.equal(b6pOnPath(win, "win32", files("C:\\Program Files\\b6p\\b6p.exe")), true);
  assert.equal(b6pOnPath(win, "win32", files("C:\\npm\\b6p.cmd")), true);
  assert.equal(b6pOnPath(win, "win32", files("C:\\Users\\ada\\Downloads\\b6p-windows-x64.exe")), false);
});

test("nothing is done or said when git is set up, there is no host, or git cannot be checked", async () => {
  for (const s of [
    async () => status({ hosts: [host()], configured: true }),
    async () => status({ hosts: [] }),
    async (): Promise<GitCredentialSetupStatus> => {
      throw new Err.GitCredentialSetupError("git 2.20.0 is older than 2.27.0, which this needs.", null);
    },
  ]) {
    const { a, calls } = auto({ status: s });
    await autoGitSetup(a);
    assert.deepEqual(calls, { info: [], warn: [], setup: 0 });
  }
});

// ── Unit: held-back sites in the automatic setup ─────────────────────

/** A setup that wrote the gateway and held `*.bluestep.net` back, `store` answering it and `manager` generic. */
function heldAutoResult(): GitCredentialSetupResult {
  return setupResult({
    added: [GATEWAY],
    hosts: [host(), host({ host: "*.bluestep.net", source: "site-domain", configured: false, alsoAsked: [] })],
    otherHelpers: ["store", "manager"],
    heldBack: [HELD],
  });
}

test("auto setup with a site held back: reported with how to replace it, no move-your-entries warning", async () => {
  const { a, calls } = auto({
    setup: async () => {
      calls.setup += 1;
      return { result: heldAutoResult(), file: "/g" };
    },
  });
  const outcome = await autoGitSetup(a);
  assert.equal(calls.setup, 1);
  assert.deepEqual(outcome, {
    configured: false,
    hint: null,
    added: [GATEWAY],
    otherHelpers: ["store", "manager"],
    keptResets: [],
    heldBack: [HELD],
  });
  assert.ok(calls.info.includes("Left alone, because another git credential helper already answers for these BlueStep sites:"));
  assert.ok(calls.info.some((l) => l.includes("git currently asks these for *.bluestep.net: `store`")));
  assert.ok(calls.info.includes("Those sites keep their helpers."));
  assert.ok(calls.info.includes("To replace them later, run `b6p auth setup-git` and answer yes."));
  assert.ok(calls.info.some((l) => l.includes("git no longer asks your other credential helpers (`store`, `manager`)")));
  assert.deepEqual(calls.warn, []);
});

/** `gitSetupAfterToken` on a stub core that holds `*.bluestep.net` back, with a stand-in `b6p` on the PATH. */
async function autoHeld(mode: "auto" | "always", interactive: boolean) {
  const calls: { cwd?: string; replaceSiteHelpers?: boolean }[] = [];
  const info: string[] = [];
  const warn: string[] = [];
  const heldStatus = status({ hosts: [host({ host: "*.bluestep.net", source: "site-domain", configured: false })] });
  const ctx = {
    core: {
      gitCredential: {
        setupStatus: async () => heldStatus,
        setupGit: async (o: { cwd?: string; replaceSiteHelpers?: boolean }) => {
          calls.push(o);
          // Nothing added, so the run does not ask the real git for its global file.
          return setupResult({ added: [], hosts: heldStatus.hosts, heldBack: [HELD] });
        },
      },
    },
    prompt: { info: (m: string) => void info.push(m), warn: (m: string) => void warn.push(m) },
  } as unknown as Parameters<typeof gitSetupAfterToken>[0];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "b6p-path-"));
  fs.writeFileSync(path.join(dir, process.platform === "win32" ? "b6p.cmd" : "b6p"), "");
  const before = process.env.PATH;
  process.env.PATH = dir;
  try {
    const outcome = await gitSetupAfterToken(ctx, mode, interactive);
    return { calls, info, warn, outcome };
  } finally {
    process.env.PATH = before;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("login/set with a site held back: one setupGit, never replaceSiteHelpers, reported, heldBack in --json", async () => {
  for (const [mode, interactive] of [
    ["auto", true],
    ["always", false],
    ["always", true],
  ] as const) {
    const r = await autoHeld(mode, interactive);
    const label = `${mode} interactive=${interactive}`;
    assert.deepEqual(r.calls, [{ cwd: process.cwd() }], label);
    assert.ok(!("replaceSiteHelpers" in r.calls[0]), label);
    assert.ok(r.info.includes("Those sites keep their helpers."), label);
    assert.deepEqual(r.outcome.heldBack, [HELD], label);
    assert.equal(r.outcome.configured, false, label);
    assert.deepEqual(r.outcome.otherHelpers, [], label);
  }
});

// ── End to end: the built CLI and real git ────────────────────────────

let home: string;
let bin: string;

interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** The built CLI with a throwaway home, and `bin` (holding a stand-in `b6p`) first on PATH. */
function b6p(args: string[], stdin = "", opts: { cwd?: string; path?: string } = {}): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      cwd: opts.cwd ?? home,
      env: isolatedEnv(home, { PATH: opts.path ?? `${bin}${path.delimiter}${process.env.PATH ?? ""}` }),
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

function git(args: string[], input = "", cwd = home): { code: number | null; stdout: string; stderr: string } {
  const r = spawnSync("git", args, {
    cwd,
    input,
    encoding: "utf8",
    env: isolatedEnv(home, { PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`, GIT_TERMINAL_PROMPT: "0" }),
  });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

const GET = `protocol=https\nhost=${GATEWAY}\n\n`;

before(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "b6p-cli-gitcred-"));
  bin = path.join(home, "bin");
  fs.mkdirSync(bin);
  // The helper setup-git writes is `!b6p auth git-credential`: point `b6p` at this build.
  fs.writeFileSync(
    path.join(bin, "b6p"),
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(CLI)} "$@"\n`,
    { mode: 0o755 }
  );
  // --no-setup-git: git is left alone (the tests below set it up themselves), with the one-line hint.
  const set = await b6p(["auth", "set", "--no-setup-git"], `${TOKEN}\n`);
  assert.equal(set.code, 0, set.stderr);
  assert.match(set.stderr, /To let plain git pull and git push use this token, run `b6p auth setup-git`\./);
  assert.doesNotMatch(set.stderr, /Set git to use this token/);
});

after(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

test("e2e: git-credential get answers only the token's two lines on stdout, exit 0, nothing on stderr", async () => {
  const r = await b6p(["auth", "git-credential", "get"], GET);
  assert.equal(r.code, 0);
  assert.equal(r.stdout, `username=b6p\npassword=${TOKEN}\n`);
  assert.equal(r.stderr, "");
});

test("e2e: git-credential answers nothing, exit 0, for another host, store, erase, an unknown action or none", async () => {
  for (const [args, input] of [
    [["get"], "protocol=https\nhost=gateway.bluestep.net.evil.example\n\n"],
    [["get"], `protocol=http\nhost=${GATEWAY}\n\n`],
    [["store"], `${GET.trim()}\nusername=b6p\npassword=${TOKEN}\n\n`],
    [["erase"], `${GET.trim()}\nusername=b6p\npassword=${TOKEN}\n\n`],
    [["bogus"], GET],
    [[], GET],
  ] as [string[], string][]) {
    const r = await b6p(["auth", "git-credential", ...args], input);
    assert.equal(r.code, 0, `${args.join(" ")}: ${r.stderr}`);
    assert.equal(r.stdout, "", args.join(" "));
    assert.doesNotMatch(r.stderr, new RegExp(TOKEN));
  }
  // Flags git never passes change nothing: no JSON body, no failure.
  const flagged = await b6p(["--json", "auth", "git-credential", "get", "--extra"], GET);
  assert.equal(flagged.code, 0, flagged.stderr);
  assert.equal(flagged.stdout, `username=b6p\npassword=${TOKEN}\n`);
  // erase never signs b6p out.
  assert.equal((await b6p(["auth", "git-credential", "get"], GET)).stdout, `username=b6p\npassword=${TOKEN}\n`);
});

test("e2e: git-credential still exits 0 with empty stdout when b6p's state cannot be read", async () => {
  const broken = fs.mkdtempSync(path.join(os.tmpdir(), "b6p-cli-gitcred-broken-"));
  try {
    fs.writeFileSync(path.join(broken, ".b6p"), "not a directory");
    const child = spawnSync(process.execPath, [CLI, "auth", "git-credential", "get"], {
      input: GET,
      encoding: "utf8",
      env: isolatedEnv(broken),
    });
    assert.equal(child.status, 0, child.stderr);
    assert.equal(child.stdout, "");
  } finally {
    fs.rmSync(broken, { recursive: true, force: true });
  }
});

test("e2e: setup-git, status, plain git, removal", posixOnly, async () => {
  const gitconfig = path.join(home, ".gitconfig");
  fs.writeFileSync(gitconfig, "[credential]\n\thelper = store\n");

  const before = await b6p(["auth", "status"]);
  assert.equal(before.code, 0);
  assert.match(
    before.stderr,
    /git: not set up for gateway\.bluestep\.net, \*\.bluestep\.net \(git also asks `store`\)/
  );

  const setup = await b6p(["auth", "setup-git"]);
  assert.equal(setup.code, 0, setup.stderr);
  assert.match(
    setup.stderr,
    new RegExp(`Set git to use b6p's token for gateway\\.bluestep\\.net, in .*\\.gitconfig\\.`)
  );
  // The global `store` answers BlueStep sites unasked, so the *.bluestep.net pair is held back, not written;
  // --yes never replaces it.
  assert.match(setup.stderr, /git currently asks these for \*\.bluestep\.net: `store`\./);
  assert.match(setup.stderr, /Those sites keep their helpers\.\nTo replace them later, run `b6p auth setup-git` and answer yes\./);
  assert.doesNotMatch(fs.readFileSync(gitconfig, "utf8"), /\*\.bluestep\.net/);
  assert.equal(setup.stdout, "");
  assert.match(fs.readFileSync(gitconfig, "utf8"), /\[credential "https:\/\/gateway\.bluestep\.net"\]\n\thelper =\n/);

  const again = await b6p(["auth", "setup-git"]);
  assert.match(again.stderr, /git already uses b6p's token for gateway\.bluestep\.net; nothing changed\./);

  const json = await b6p(["--json", "auth", "status"]);
  assert.equal(json.code, 0);
  const body = JSON.parse(json.stdout) as { authenticated: boolean; git: { configured: boolean; error: null } };
  assert.equal(body.authenticated, true);
  // The held-back *.bluestep.net row is not set up, so git is not set up for every host b6p answers for.
  assert.equal(body.git.configured, false);
  assert.equal(body.git.error, null);

  // git itself, through the stand-in `b6p` on PATH.
  const fill = git(["credential", "fill"], GET);
  assert.equal(fill.code, 0, fill.stderr);
  assert.match(fill.stdout, new RegExp(`username=b6p\npassword=${TOKEN}\n`));
  assert.doesNotMatch(fill.stderr, new RegExp(TOKEN));

  const removal = await b6p(["auth", "setup-git", "--remove"]);
  assert.equal(removal.code, 0, removal.stderr);
  assert.match(removal.stderr, /Removed b6p's git credential entries for https:\/\/gateway\.bluestep\.net\./);
  assert.equal(fs.readFileSync(gitconfig, "utf8"), "[credential]\n\thelper = store\n");
  assert.match((await b6p(["auth", "setup-git", "--remove"])).stderr, /b6p had no git credential entries to remove/);
});

test("e2e: setup-git in a clone whose own config asks another helper warns, naming the entry", posixOnly, async () => {
  const repo = path.join(home, "repo");
  fs.mkdirSync(repo, { recursive: true });
  assert.equal(git(["init", "-q"], "", repo).code, 0);
  assert.equal(git(["config", `credential.https://${GATEWAY}.helper`, "cache"], "", repo).code, 0);
  try {
    const setup = await b6p(["auth", "setup-git"], "", { cwd: repo });
    assert.equal(setup.code, 0, setup.stderr);
    assert.match(setup.stderr, /WARNING: gateway\.bluestep\.net is not fully set up: git also asks `cache`/);
    assert.match(setup.stderr, /in .*repo\/\.git\/config/);
  } finally {
    await b6p(["auth", "setup-git", "--remove"]);
  }
});

test("e2e: with a git older than the floor, setup-git fails saying so and status reports it", posixOnly, async () => {
  const oldBin = path.join(home, "old-git-bin");
  fs.mkdirSync(oldBin, { recursive: true });
  fs.writeFileSync(path.join(oldBin, "git"), "#!/bin/sh\necho 'git version 2.20.0'\n", { mode: 0o755 });
  const p = `${oldBin}${path.delimiter}${process.env.PATH ?? ""}`;

  const setup = await b6p(["auth", "setup-git"], "", { path: p });
  assert.equal(setup.code, 1);
  assert.match(
    setup.stderr,
    /git 2\.20\.0 is older than 2\.27\.0, which this needs\. Update git, then run the command again\./
  );

  const s = await b6p(["auth", "status"], "", { path: p });
  assert.equal(s.code, 0, "a negative answer is a report, not a failure");
  assert.match(s.stderr, /git: cannot check \(git 2\.20\.0 is older than 2\.27\.0/);
});

test("e2e: piped auth set leaves git alone with the hint; --setup-git sets it up and says so", posixOnly, async () => {
  const fresh = fs.mkdtempSync(path.join(os.tmpdir(), "b6p-cli-gitcred-auto-"));
  try {
    const env = isolatedEnv(fresh, { PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}` });
    // Piped, as in CI: the hint, and the runner's git config is not touched.
    const piped = spawnSync(process.execPath, [CLI, "auth", "set"], { input: `${TOKEN}\n`, encoding: "utf8", env });
    assert.equal(piped.status, 0, piped.stderr);
    assert.match(piped.stderr, /To let plain git pull and git push use this token, run `b6p auth setup-git`\./);
    assert.ok(!fs.existsSync(path.join(fresh, ".gitconfig")), "git's config was not written");

    const r = spawnSync(process.execPath, [CLI, "auth", "set", "--setup-git"], {
      input: `${TOKEN}\n`,
      encoding: "utf8",
      env,
    });
    assert.equal(r.status, 0, r.stderr);
    assert.match(
      r.stderr,
      /Set git to use this token for gateway\.bluestep\.net, \*\.bluestep\.net, in .+\. Undo it with `b6p auth setup-git --remove`; skip it next time with --no-setup-git\./
    );
    assert.doesNotMatch(r.stderr, /\[Yes\]/);
    assert.match(fs.readFileSync(path.join(fresh, ".gitconfig"), "utf8"), /b6p auth git-credential/);

    // A second run finds git set up: nothing is written or said about it.
    const again = spawnSync(process.execPath, [CLI, "--json", "auth", "set"], {
      input: `${TOKEN}\n`,
      encoding: "utf8",
      env,
    });
    assert.equal(again.status, 0, again.stderr);
    assert.deepEqual(JSON.parse(again.stdout), {
      authenticated: true,
      git: { configured: true, hint: null, added: [], otherHelpers: [], keptResets: [], heldBack: [] },
    });
  } finally {
    fs.rmSync(fresh, { recursive: true, force: true });
  }
});

test("e2e: auth set --json --setup-git names the hosts it set git up for", posixOnly, () => {
  const fresh = fs.mkdtempSync(path.join(os.tmpdir(), "b6p-cli-gitcred-auto-json-"));
  try {
    const r = spawnSync(process.execPath, [CLI, "--json", "auth", "set", "--setup-git"], {
      input: `${TOKEN}\n`,
      encoding: "utf8",
      env: isolatedEnv(fresh, { PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}` }),
    });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout), {
      authenticated: true,
      git: {
        configured: true,
        hint: null,
        added: [GATEWAY, "*.bluestep.net"],
        otherHelpers: [],
        keptResets: [],
        heldBack: [],
      },
    });
  } finally {
    fs.rmSync(fresh, { recursive: true, force: true });
  }
});

test("e2e: auth set --setup-git with a global helper holds *.bluestep.net back, reports it, never replaces", posixOnly, () => {
  const fresh = fs.mkdtempSync(path.join(os.tmpdir(), "b6p-cli-gitcred-auto-held-"));
  try {
    const gitconfig = path.join(fresh, ".gitconfig");
    fs.writeFileSync(gitconfig, "[credential]\n\thelper = store\n");
    const env = isolatedEnv(fresh, { PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}` });
    const r = spawnSync(process.execPath, [CLI, "auth", "set", "--setup-git"], { input: `${TOKEN}\n`, encoding: "utf8", env });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /Set git to use this token for gateway\.bluestep\.net, in /);
    assert.match(r.stderr, /git currently asks these for \*\.bluestep\.net: `store`\./);
    assert.match(r.stderr, /Those sites keep their helpers\.\nTo replace them later, run `b6p auth setup-git` and answer yes\./);
    assert.match(r.stderr, /For gateway\.bluestep\.net, git no longer asks your other credential helpers \(`store`\)/);
    assert.doesNotMatch(fs.readFileSync(gitconfig, "utf8"), /\*\.bluestep\.net/);

    // Still held back, so the next run sets up again and reports it again, in --json too.
    const json = spawnSync(process.execPath, [CLI, "--json", "auth", "set", "--setup-git"], {
      input: `${TOKEN}\n`,
      encoding: "utf8",
      env,
    });
    assert.equal(json.status, 0, json.stderr);
    assert.deepEqual(JSON.parse(json.stdout), {
      authenticated: true,
      git: {
        configured: false,
        hint: null,
        added: [],
        otherHelpers: [],
        keptResets: [],
        heldBack: [{ host: "*.bluestep.net", helpers: ["store"] }],
      },
    });
    assert.doesNotMatch(fs.readFileSync(gitconfig, "utf8"), /\*\.bluestep\.net/);
  } finally {
    fs.rmSync(fresh, { recursive: true, force: true });
  }
});

// ── End to end: the helper's containment (Codex review r1) ────────────

test("e2e: a cache that fails to hydrate does not change the helper's answer or exit code", async () => {
  const broken = fs.mkdtempSync(path.join(os.tmpdir(), "b6p-cli-gitcred-hydrate-"));
  try {
    const env = isolatedEnv(broken);
    const set = spawnSync(process.execPath, [CLI, "auth", "set"], { input: `${TOKEN}\n`, encoding: "utf8", env });
    assert.equal(set.status, 0, set.stderr);
    // A persisted ScriptKey with no seqnum: ScriptMetaDataStore's background hydration rejects.
    fs.writeFileSync(
      path.join(broken, ".b6p", "state.json"),
      JSON.stringify({ "b6p:script_metadata": { all: [{ scriptKey: { __serializable: "ScriptKey", classid: "1" } }] } })
    );
    const r = spawnSync(process.execPath, [CLI, "auth", "git-credential", "get"], {
      input: GET,
      encoding: "utf8",
      env,
    });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, `username=b6p\npassword=${TOKEN}\n`);
    assert.doesNotMatch(r.stderr, /\s+at |ScriptKey/, "no stack trace or error text");
  } finally {
    fs.rmSync(broken, { recursive: true, force: true });
  }
});

test("e2e: --help, --version and unknown flags after the helper's action never print or fail", async () => {
  for (const extra of [["--help"], ["--version"], ["--bogus"], ["-h", "-V"]]) {
    const r = await b6p(["auth", "git-credential", "get", ...extra], GET);
    assert.equal(r.code, 0, `${extra.join(" ")}: ${r.stderr}`);
    assert.equal(r.stdout, `username=b6p\npassword=${TOKEN}\n`, extra.join(" "));
  }
});

test("e2e: a stdout that cannot be written (a full disk) still exits 0", { skip: !fs.existsSync("/dev/full") }, () => {
  const full = fs.openSync("/dev/full", "w");
  try {
    const r = spawnSync(process.execPath, [CLI, "auth", "git-credential", "get"], {
      input: GET,
      stdio: ["pipe", full, "pipe"],
      encoding: "utf8",
      env: isolatedEnv(home),
    });
    assert.equal(r.status, 0, r.stderr);
    assert.doesNotMatch(r.stderr, new RegExp(TOKEN));
    assert.doesNotMatch(r.stderr, /\s+at /);
  } finally {
    fs.closeSync(full);
  }
});

test("e2e: auth set --json --no-setup-git carries the git hint in its result", async () => {
  const fresh = fs.mkdtempSync(path.join(os.tmpdir(), "b6p-cli-gitcred-json-"));
  try {
    const r = spawnSync(process.execPath, [CLI, "--json", "auth", "set", "--no-setup-git"], {
      input: `${TOKEN}\n`,
      encoding: "utf8",
      env: isolatedEnv(fresh),
    });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout), {
      authenticated: true,
      git: { configured: false, hint: OFFER_HINT, added: [], otherHelpers: [], keptResets: [], heldBack: [] },
    });
    assert.ok(!fs.existsSync(path.join(fresh, ".gitconfig")), "git's config was not written");
  } finally {
    fs.rmSync(fresh, { recursive: true, force: true });
  }
});
