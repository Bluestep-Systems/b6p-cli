// Spec for b6p as git's credential helper: `b6p auth git-credential` (run by git), `b6p auth
// setup-git`, the git block of `b6p auth status`, the setup after `b6p auth set` and the hints after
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
  OFFER_HINT,
  REPLACE_TURN,
  autoSetupBlocks,
  cloneHint,
  describeGitSetupError,
  gitStatusBlock,
  keptResetLine,
  leftAloneBlock,
  partialSetupLine,
  removalBlock,
  replacedBlock,
  setupBlock,
  setupNote,
  statusHint,
} from "../src/gitSetup";
import {
  autoGitSetup,
  gitSetupAfterToken,
  gitSetupMode,
  hintAfterPull,
  runSetupGit,
  settleHeldBack,
  type GitSetupAuto,
} from "../src/gitSetupRun";
import { CliPrompt, PromptCancelledError } from "../src/providers/CliPrompt";
import { renderBlock, type Block } from "../src/terminalStyle";
import { drain } from "./drain";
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

/** Blocks as plain text, as a pipe gets them. */
const text = (...blocks: (Block | null)[]): string =>
  blocks.map((b) => (b === null ? "" : renderBlock(b, false))).join("");
/** What the same blocks write under --json: their alerts only. */
const alerts = (...blocks: (Block | null)[]): string[] =>
  blocks.flatMap((b) => b?.lines ?? []).flatMap((l) => (l.alert === undefined ? [] : [l.alert]));
const KEPT = "Those sites keep their helpers.\n  To replace them later, run `b6p auth setup-git` and answer yes.\n";

const HELD = { host: "*.bluestep.net", helpers: ["store", "includeif.gitdir:~/work/.path"] };

function settleSpec(over: Partial<Parameters<typeof settleHeldBack>[0]> = {}) {
  const asked: string[] = [];
  const said: Block[] = [];
  let replaced = 0;
  const first = setupResult({ heldBack: [HELD] });
  const spec = {
    first,
    interactive: true,
    confirm: async (message: string, _options: string[]) => {
      asked.push(message);
      return "Yes";
    },
    block: (b: Block) => said.push(b),
    replace: async () => {
      replaced++;
      return setupResult({ heldBack: [] });
    },
    ...over,
  };
  return { spec, asked, said, replaced: () => replaced, first };
}

test("held back: the report names per host what git asks now, an includeif key as a conditional include", () => {
  const held = setupResult({ heldBack: [HELD], hosts: [host({ host: "*.bluestep.net", configured: false })] });
  const block = leftAloneBlock(held, false);
  assert.equal(
    text(block),
    [
      "",
      "Left alone",
      "  Another git credential helper already answers for these BlueStep sites:",
      "  ! *.bluestep.net: git asks `store`",
      "    and whatever the file named by `includeif.gitdir:~/work/.path` adds where its condition holds",
      "    (a conditional include in your git config)",
      "",
    ].join("\n")
  );
  assert.deepEqual(alerts(block), []);
  assert.ok(text(leftAloneBlock(held, true)).endsWith(KEPT), "nobody is asked: how to replace them later");
  assert.equal(leftAloneBlock(setupResult(), true), null);
});

test("held back and interactive: the question says what replacing does; yes sets up again replacing", async () => {
  const t = settleSpec();
  const result = await settleHeldBack(t.spec);
  assert.equal(t.replaced(), 1);
  assert.deepEqual(result.heldBack, []);
  assert.deepEqual(t.asked, ["Replace them?"]);
  assert.deepEqual(t.said, [REPLACE_TURN], "what each answer does comes before the question");
  assert.match(text(REPLACE_TURN), /YOUR TURN - Let b6p answer for these sites instead\?/);
  assert.match(text(REPLACE_TURN), /Yes: git asks b6p for them, and no longer the helpers in your system and global/);
  assert.match(text(REPLACE_TURN), /the gateway does not vouch for then gets no credential from them/);
  assert.match(text(REPLACE_TURN), /No: {2}nothing changes\./);
});

test("held back: no keeps the helpers and says how to replace later", async () => {
  const t = settleSpec({ confirm: async () => "No" });
  const result = await settleHeldBack(t.spec);
  assert.equal(t.replaced(), 0);
  assert.equal(result, t.first);
  assert.equal(t.said.length, 2);
  assert.equal(text(t.said[1]), `\n  ${KEPT}`);
});

test("held back: --yes, --json and no terminal never ask and never replace", async () => {
  const t = settleSpec({ interactive: false });
  await settleHeldBack(t.spec);
  assert.equal(t.asked.length, 0);
  assert.equal(t.replaced(), 0);
  assert.deepEqual(t.said, [], "the first report says how to replace them later");
});

test("nothing held back: no question, no replace, nothing said", async () => {
  const t = settleSpec({ first: setupResult() });
  await settleHeldBack(t.spec);
  assert.equal(t.asked.length, 0);
  assert.equal(t.replaced(), 0);
  assert.deepEqual(t.said, []);
});

/** `runSetupGit` on a stub core that holds one row back, with the real CliPrompt and a given stdin. */
async function runHeld(opts: { yes?: boolean; json?: boolean; tty: boolean; typed?: string; replaceFails?: boolean }) {
  const calls: { replaceSiteHelpers?: boolean }[] = [];
  const input = new PassThrough();
  const output = new PassThrough();
  const prompt = new CliPrompt({ autoYes: opts.yes, json: opts.json, input, output });
  const json: unknown[] = [];
  const heldStatus = status({
    hosts: [host(), host({ host: "*.bluestep.net", source: "site-domain", configured: false })],
  });
  const ctx = {
    core: {
      gitCredential: {
        setupStatus: async () => heldStatus,
        setupGit: async (o: { replaceSiteHelpers?: boolean }) => {
          calls.push(o);
          if (opts.replaceFails && o.replaceSiteHelpers) {
            throw new Err.GitCredentialSetupError("the config file is locked.", null);
          }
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
    fail: (m: string) => prompt.error(m),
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
  return { calls, shown: drain(output), json };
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
    assert.doesNotMatch(r.shown, /YOUR TURN|Replace them/);
    assert.equal(r.shown.includes(KEPT), o.json !== true, JSON.stringify(o));
  }
});

test("runSetupGit in a terminal: Enter is the default and means no; typing yes replaces", async () => {
  const enter = await runHeld({ tty: true, typed: "\n" });
  assert.equal(enter.calls.length, 1);
  assert.ok(enter.shown.includes("\nReplace them? [yes/No]: "), enter.shown);
  assert.ok(enter.shown.includes(KEPT), enter.shown);
  const no = await runHeld({ tty: true, typed: "no\n" });
  assert.equal(no.calls.length, 1);
  const yes = await runHeld({ tty: true, typed: "yes\n" });
  assert.deepEqual(yes.calls, [{ cwd: process.cwd() }, { cwd: process.cwd(), replaceSiteHelpers: true }]);
  // This input is not a terminal to CliPrompt (a PassThrough), so only whole words count: short answers are for a
  // person typing (test/CliPrompt.test.ts).
  const y = await runHeld({ tty: true, typed: "y\n" });
  assert.equal(y.calls.length, 1);
  assert.match(y.shown, /"y" is not one of the answers \(No, Yes\), so none was chosen\./);
});

test("runSetupGit: a question nobody answers, or a replacement that fails, still says the first setup's notes", async () => {
  const failed = await runHeld({ tty: true, typed: "yes\n", replaceFails: true });
  assert.equal(failed.calls.length, 2);
  assert.equal(failed.shown.match(/Plain git pull and git push now work/g)?.length, 1, failed.shown);
  assert.match(failed.shown, /ERROR: the config file is locked\./);

  // Ctrl-C and end of input both reject the prompt.
  const shown: string[] = [];
  const ctx = {
    core: { gitCredential: { setupStatus: async () => status(), setupGit: async () => setupResult({ heldBack: [HELD] }) } },
    prompt: {
      block: (b: Block) => shown.push(text(b)),
      confirm: async () => {
        throw new PromptCancelledError();
      },
    },
    spinner: { stop: () => {} },
    globalOpts: {},
    emitJson: () => {},
  } as unknown as Parameters<typeof runSetupGit>[0];
  const before = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
  Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
  try {
    await assert.rejects(runSetupGit(ctx), PromptCancelledError);
  } finally {
    if (before === undefined) {
      delete (process.stdin as { isTTY?: boolean }).isTTY;
    } else {
      Object.defineProperty(process.stdin, "isTTY", before);
    }
  }
  assert.match(shown.at(-1) ?? "", /^\nNote\n {2}Plain git pull and git push now work/);
});

test("a write another helper still gets in the way of is said, with the file: first run, after a yes, after login", () => {
  const u1 = "u1.bluestep.net";
  const stuck = host({ host: u1, configured: false, alsoAsked: ["cache"] });
  const said = `  b6p's entries were written, but are not in full effect yet, for:\n  - ${u1}\n`;
  const result = setupResult({ added: [u1], hosts: [stuck] });
  assert.ok(text(setupBlock(result, "/g")).startsWith(`\nGit setup\n${said}  Written to /g\n  ! ${u1} is not`));
  assert.ok(text(...autoSetupBlocks(result, null)).startsWith(`\nGit setup\n${said}  To undo it, run`));
  const first = setupResult({ added: [GATEWAY], heldBack: [{ host: u1, helpers: ["store"] }] });
  assert.ok(text(replacedBlock(result, first, "/g")).startsWith(`\nGit setup\n${said}  ! ${u1} is not`));
});

test("after a yes, a site that was left alone and is now answered is named too; one still blocked is not", () => {
  const [app, dev] = ["app.bluestep.net", "dev.bluestep.net"];
  const first = setupResult({ heldBack: [HELD, { host: app, helpers: ["store"] }, { host: dev, helpers: ["store"] }] });
  const again = setupResult({
    added: ["*.bluestep.net"],
    alreadyConfigured: [GATEWAY, app, dev],
    hosts: [host(), host({ host: "*.bluestep.net" }), host({ host: app }), host({ host: dev, configured: false })],
  });
  const shown = text(replacedBlock(again, first, "/g"));
  assert.ok(
    shown.startsWith(`\nGit setup\n  git now uses b6p's token for:\n  ✓ *.bluestep.net\n  ✓ ${app}\n  ! ${dev} is not`),
    shown
  );
  assert.doesNotMatch(shown, /gateway/, "the first report already named it");
});

test("a site held back only because the *.bluestep.net row is says so", () => {
  const block = leftAloneBlock(setupResult({ heldBack: [HELD, { host: "app.bluestep.net", helpers: [] }] }), false);
  assert.match(text(block), /! app\.bluestep\.net\n {4}Not changed: b6p replaces the helpers of all BlueStep sites together/);
});

test("the report after a yes says only what changed, and the notes come once, last", () => {
  const u1 = "u1.bluestep.net";
  const stuck = host({ host: "u2.bluestep.net", configured: false, alsoAsked: ["cache"] });
  const first = setupResult({
    added: [u1],
    alreadyConfigured: [GATEWAY],
    hosts: [host(), host({ host: u1 }), stuck, host({ host: "*.bluestep.net", configured: false })],
    heldBack: [HELD],
  });
  const again = setupResult({
    added: ["*.bluestep.net"],
    alreadyConfigured: [GATEWAY, u1],
    hosts: [host(), host({ host: u1 }), stuck, host({ host: "*.bluestep.net" })],
  });
  assert.equal(
    text(replacedBlock(again, first, "/g")),
    "\nGit setup\n  git now uses b6p's token for:\n  ✓ *.bluestep.net\n",
    "not the hosts, the file or the warning already on screen"
  );
  // A site still not set up after the replacement is a new fact: said, with what to do.
  const blocked = { ...again, hosts: [host({ host: "*.bluestep.net", configured: false, alsoAsked: ["cache"] })] };
  assert.match(text(replacedBlock(blocked, first, "/g")), /! \*\.bluestep\.net is not fully set up: git also asks `cache`/);
  // Nothing was written before: the file is said now.
  assert.match(text(replacedBlock(again, { ...first, added: [] }, "/g")), /Written to \/g/);

  assert.match(text(setupNote(again, true)), /A helper set in a repository's own git config can still run there/);
  assert.doesNotMatch(text(setupNote(first, false)), /repository's own git config/);
  assert.equal(setupNote(setupResult({ hosts: [stuck] }), false), null);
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
    block: () => {},
    replace: async () => assert.fail("Enter must not replace"),
  });
  assert.deepEqual(seen, [["No", "Yes"]]);
});

test("a held-back row keeps the token-exposure warning, without the move-your-entries advice", () => {
  const result = setupResult({
    heldBack: [HELD],
    hosts: [host({ host: "*.bluestep.net", configured: false, alsoAsked: ["store"] })],
  });
  const blocks = [setupBlock(result, "/g"), leftAloneBlock(result, false)];
  assert.match(text(...blocks), /\n {4}`store` could see or keep the token wherever b6p answers\.\n/);
  assert.doesNotMatch(text(...blocks), /never moves or removes/);
  assert.deepEqual(alerts(...blocks), [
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

test("setup output: one host per line, the file written; the note says a draft push still needs b6p script push", () => {
  const result = setupResult({
    alreadyConfigured: ["u1.bluestep.net"],
    hosts: [host(), host({ host: "u1.bluestep.net" })],
  });
  const block = setupBlock(result, "/home/u/.gitconfig");
  assert.equal(
    text(block),
    [
      "",
      "Git setup",
      "  git now uses b6p's token for:",
      "  ✓ gateway.bluestep.net",
      "  ✓ u1.bluestep.net (already set up)",
      "  Written to /home/u/.gitconfig",
      "",
    ].join("\n")
  );
  assert.deepEqual(alerts(block), []);
  assert.match(text(setupNote(result, false)), /does not build or publish it; that still takes `b6p script push`/);
});

test("setup output when everything was set up already says nothing changed", () => {
  assert.equal(
    text(setupBlock(setupResult({ added: [], alreadyConfigured: [GATEWAY] }), null)),
    "\nGit setup\n  Nothing changed. git already uses b6p's token for:\n  ✓ gateway.bluestep.net\n"
  );
});

test("setup output warns about a host another helper still answers, naming the entry and what to do", () => {
  const blocked = host({
    host: "u1.bluestep.net",
    source: "script-pull",
    configured: false,
    alsoAsked: ["cache"],
    others: [{ key: "credential.https://u1.bluestep.net.helper", value: "cache", file: "/repo/.git/config" }],
  });
  const block = setupBlock(setupResult({ added: ["u1.bluestep.net"], hosts: [host(), blocked] }), "/g");
  const said = alerts(block);
  assert.equal(said.length, 1);
  assert.match(text(block), /\n {2}! u1\.bluestep\.net is not fully set up: git also asks `cache`/);
  assert.doesNotMatch(text(block), /✓ u1\.bluestep\.net/);
  assert.match(said[0], /u1\.bluestep\.net is not fully set up: git also asks `cache`/);
  assert.match(said[0], /`credential\.https:\/\/u1\.bluestep\.net\.helper = cache` in \/repo\/\.git\/config/);
  assert.match(
    said[0],
    /move it before b6p's \[credential "https:\/\/u1\.bluestep\.net"\] section, or remove it/
  );
});

test("kept resets are reported, with why, on setup and on removal", () => {
  const shared = { url: `https://${GATEWAY}`, file: "/g", reason: "shared-key" as const };
  const unconfirmed = { url: `https://${GATEWAY}`, file: "/g", reason: "unconfirmed" as const };
  const line = (kept: Parameters<typeof keptResetLine>[0]) => text({ heading: null, lines: [keptResetLine(kept)] });
  assert.match(line(shared), /Left an empty `helper =` that b6p wrote for https:\/\/gateway\.bluestep\.net in \/g\./);
  assert.match(line(shared), /cannot remove only b6p's/);
  assert.match(line(unconfirmed), /interrupted/);
  assert.deepEqual(setupBlock(setupResult({ keptResets: [shared] }), "/g")?.lines.at(-1), keptResetLine(shared));

  const removal = removalBlock({ removed: [`https://${GATEWAY}`], keptResets: [unconfirmed] });
  assert.match(text(removal), /Removed b6p's git credential entries for:\n {2}✓ https:\/\/gateway\.bluestep\.net\n/);
  assert.deepEqual(removal.lines.at(-1), keptResetLine(unconfirmed));
  assert.equal(
    text(removalBlock({ removed: [], keptResets: [] })),
    "\nGit setup\n  b6p had no git credential entries to remove.\n"
  );
});

test("auth status's git block: set up, not set up (and why), no host, and git too old", () => {
  assert.equal(
    text(gitStatusBlock(status({ hosts: [host()], configured: true }))),
    "\nGit setup\n  ✓ gateway.bluestep.net\n"
  );
  const mixed = [host(), host({ host: "*.bluestep.net", configured: false, alsoAsked: ["store"] })];
  assert.equal(
    text(gitStatusBlock(status({ hosts: [...mixed, host({ host: "u1.bluestep.net", configured: false })] }))),
    [
      "",
      "Git setup",
      "  ✓ gateway.bluestep.net",
      "  ! *.bluestep.net: not set up (git also asks `store`)",
      "  ! u1.bluestep.net: not set up",
      "  To set it up, run `b6p auth setup-git`.",
      "",
    ].join("\n")
  );
  assert.match(text(gitStatusBlock(status({ hosts: [] }))), /There is no host for b6p to answer git for yet/);
  assert.equal(
    text(gitStatusBlock({ error: "git 2.20.0 is older than 2.27.0, which this needs." })),
    "\nGit setup\n  ! Cannot check git: git 2.20.0 is older than 2.27.0, which this needs.\n"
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
  const calls = { said: [] as Block[], setup: 0 };
  const a: GitSetupAuto = {
    mode: "auto",
    interactive: true,
    status: async () => status(),
    b6pOnPath: () => true,
    setup: async () => {
      calls.setup += 1;
      return { result: setupResult(), file: "/home/ada/.gitconfig" };
    },
    block: (b) => calls.said.push(b),
    ...over,
  };
  return { a, calls };
}

test("gitSetupMode: --setup-git is always, --no-setup-git never, neither is auto", () => {
  assert.equal(gitSetupMode(true), "always");
  assert.equal(gitSetupMode(false), "never");
  assert.equal(gitSetupMode(undefined), "auto");
});

test("at a terminal git is set up without a question, and one block says what, where and how to undo", async () => {
  const { a, calls } = auto();
  assert.deepEqual(await autoGitSetup(a), { configured: true, hint: null, added: [GATEWAY], ...NONE });
  assert.equal(calls.setup, 1);
  assert.equal(
    text(...calls.said),
    [
      "",
      "Git setup",
      "  git now uses this token for:",
      "  ✓ gateway.bluestep.net",
      "  Written to /home/ada/.gitconfig",
      "  To undo it, run `b6p auth setup-git --remove`.",
      "  To skip it next time, pass --no-setup-git.",
      "",
    ].join("\n")
  );
  assert.deepEqual(alerts(...calls.said), []);
});

test("without a terminal (piped, --yes, --json) git is left alone with the hint, unless --setup-git", async () => {
  const quiet = auto({ interactive: false });
  assert.deepEqual(await autoGitSetup(quiet.a), { configured: false, hint: OFFER_HINT, added: [], ...NONE });
  assert.equal(quiet.calls.setup, 0, "CI and agents never get their git config changed unasked");
  assert.equal(text(...quiet.calls.said), `\nGit setup\n  ${OFFER_HINT}\n`);

  const asked = auto({ interactive: false, mode: "always" });
  assert.deepEqual((await autoGitSetup(asked.a)).added, [GATEWAY]);
  assert.equal(asked.calls.setup, 1);
});

test("--no-setup-git leaves git alone at a terminal too and prints the hint", async () => {
  const { a, calls } = auto({ mode: "never" });
  assert.deepEqual(await autoGitSetup(a), { configured: false, hint: OFFER_HINT, added: [], ...NONE });
  assert.equal(calls.setup, 0);
  assert.equal(text(...calls.said), `\nGit setup\n  ${OFFER_HINT}\n`);
});

test("the setup block names the helpers git no longer asks and any reset left; --json carries both", async () => {
  const kept = { url: `https://${GATEWAY}`, file: "/g", reason: "shared-key" as const };
  const { a, calls } = auto({
    setup: async () => ({ result: setupResult({ otherHelpers: ["manager"], keptResets: [kept] }), file: "/g" }),
  });
  const outcome = await autoGitSetup(a);
  assert.deepEqual(outcome.otherHelpers, ["manager"]);
  assert.deepEqual(outcome.keptResets, [kept]);
  assert.match(text(...calls.said), /git no longer asks your other helpers \(`manager`\) for these hosts\./);
  assert.match(text(...calls.said), /They still answer for every other host\./);
  assert.deepEqual(calls.said[0].lines.at(-1), keptResetLine(kept));

  // Nothing written: the helpers are not said to be bypassed by this run.
  assert.deepEqual(autoSetupBlocks(setupResult({ added: [], otherHelpers: ["manager"] }), null), []);

  // Written but still blocked by a helper after b6p's: not said to be cut off there; its warning says why.
  const blocked = setupResult({
    hosts: [host({ configured: false, alsoAsked: ["manager"] })],
    otherHelpers: ["manager"],
  });
  const blocks = autoSetupBlocks(blocked, "/g");
  assert.doesNotMatch(text(...blocks), /no longer asks|✓/);
  assert.equal(alerts(...blocks).length, 1);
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
  assert.equal(alerts(...calls.said).length, 1);
  assert.match(text(...calls.said), /! u1\.bluestep\.net is not fully set up: git also asks `cache`/);
});

test("a setup that fails with nothing written never fails the sign-in: a warning and the hint", async () => {
  const { a, calls } = auto({
    setup: async () => {
      throw new Err.GitCredentialSetupError("git 2.30.0 is older than 2.42.0, which this needs.", null);
    },
  });
  assert.deepEqual(await autoGitSetup(a), { configured: false, hint: OFFER_HINT, added: [], ...NONE });
  // Core's words, then the command to run: never "run the command again", which here would be the sign-in.
  const why = "git was not set up to use this token: git 2.30.0 is older than 2.42.0, which this needs.";
  assert.deepEqual(alerts(...calls.said), [why]);
  assert.equal(text(...calls.said), `\nGit setup\n  ! ${why}\n  ${OFFER_HINT}\n`);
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
  assert.deepEqual(alerts(...calls.said), [line]);
  assert.match(text(...calls.said), /entries were written for:\n {6}gateway\.bluestep\.net\n/);
  assert.match(line, /only partly set up: b6p's entries were written for gateway\.bluestep\.net/);
  assert.match(line, /Run `b6p auth setup-git` to finish, or `b6p auth setup-git --remove` to undo it\./);
  assert.ok(!text(...calls.said).includes(OFFER_HINT), "not the plain hint: that would read as nothing written");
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
  assert.deepEqual(alerts(...calls.said), [outcome.hint]);
  assert.match(outcome.hint ?? "", /^git may be partly set up: setup stopped \(disk full\)/);
  assert.match(outcome.hint ?? "", /`b6p auth setup-git --remove` to undo it\.$/);
  assert.doesNotMatch(text(...calls.said), /was not set up/);
});

test("with no b6p on the PATH git is left alone, and a warning says why and what to do", async () => {
  const { a, calls } = auto({ b6pOnPath: () => false });
  assert.deepEqual(await autoGitSetup(a), { configured: false, hint: B6P_NOT_ON_PATH, added: [], ...NONE });
  assert.equal(calls.setup, 0, "nothing is written: git could not run the helper, and its old ones would be off");
  assert.deepEqual(alerts(...calls.said), [B6P_NOT_ON_PATH]);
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
    assert.deepEqual(calls, { said: [], setup: 0 });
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
  assert.deepEqual(
    calls.said.map((b) => b.heading),
    ["Git setup", "Left alone"]
  );
  assert.match(text(calls.said[0]), /git no longer asks your other helpers \(`store`, `manager`\) for these hosts\./);
  assert.match(text(calls.said[1]), /! \*\.bluestep\.net: git asks `store`\n/);
  assert.ok(text(calls.said[1]).endsWith(KEPT));
  assert.deepEqual(alerts(...calls.said), []);
});

/** `gitSetupAfterToken` on a stub core that holds `*.bluestep.net` back, with a stand-in `b6p` on the PATH. */
async function autoHeld(mode: "auto" | "always", interactive: boolean) {
  const calls: { cwd?: string; replaceSiteHelpers?: boolean }[] = [];
  const said: Block[] = [];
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
    prompt: { block: (b: Block) => void said.push(b) },
  } as unknown as Parameters<typeof gitSetupAfterToken>[0];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "b6p-path-"));
  fs.writeFileSync(path.join(dir, process.platform === "win32" ? "b6p.cmd" : "b6p"), "");
  const before = process.env.PATH;
  process.env.PATH = dir;
  try {
    const outcome = await gitSetupAfterToken(ctx, mode, interactive);
    return { calls, said, outcome };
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
    assert.ok(text(...r.said).includes(KEPT), label);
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
  assert.doesNotMatch(set.stderr, /git now uses this token/);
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
    /! gateway\.bluestep\.net: not set up \(git also asks `store`\)\n {2}! \*\.bluestep\.net: not set up \(git also asks `store`\)/
  );

  const setup = await b6p(["auth", "setup-git"]);
  assert.equal(setup.code, 0, setup.stderr);
  assert.match(
    setup.stderr,
    /git now uses b6p's token for:\n {2}✓ gateway\.bluestep\.net\n {2}Written to .*\.gitconfig\n/
  );
  // The global `store` answers BlueStep sites unasked, so the *.bluestep.net pair is held back, not written;
  // --yes never replaces it.
  assert.match(setup.stderr, /\n\nLeft alone\n/, "a blank line between blocks in plain text too");
  assert.match(setup.stderr, /! \*\.bluestep\.net: git asks `store`\n/);
  assert.ok(setup.stderr.includes(KEPT), setup.stderr);
  assert.equal(setup.stderr.match(/Plain git pull and git push now work/g)?.length, 1);
  assert.doesNotMatch(setup.stderr, /====|YOUR TURN/, "piped: no rule, no question");
  assert.doesNotMatch(fs.readFileSync(gitconfig, "utf8"), /\*\.bluestep\.net/);
  assert.equal(setup.stdout, "");
  assert.match(fs.readFileSync(gitconfig, "utf8"), /\[credential "https:\/\/gateway\.bluestep\.net"\]\n\thelper =\n/);

  const again = await b6p(["auth", "setup-git"]);
  assert.match(again.stderr, /Nothing changed\. git already uses b6p's token for:\n {2}✓ gateway\.bluestep\.net\n/);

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
  assert.match(removal.stderr, /Removed b6p's git credential entries for:\n {2}✓ https:\/\/gateway\.bluestep\.net\n/);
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
    assert.match(setup.stderr, /! gateway\.bluestep\.net is not fully set up: git also asks `cache`/);
    assert.match(setup.stderr, /in .*repo\/\.git\/config/);
    // Under --json the blocks are not shown; the warning still reaches stderr, on one line.
    const json = await b6p(["--json", "auth", "setup-git"], "", { cwd: repo });
    assert.match(
      json.stderr,
      /^WARNING: gateway\.bluestep\.net is not fully set up: git also asks `cache`.* Because of .*repo\/\.git\/config\. b6p never moves .*\n/
    );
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
  assert.match(s.stderr, /! Cannot check git: git 2\.20\.0 is older than 2\.27\.0/);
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
      /git now uses this token for:\n {2}✓ gateway\.bluestep\.net\n {2}✓ \*\.bluestep\.net\n {2}Written to .+\n {2}To undo it, run `b6p auth setup-git --remove`\.\n {2}To skip it next time, pass --no-setup-git\./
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
    assert.match(r.stderr, /git now uses this token for:\n {2}✓ gateway\.bluestep\.net\n {2}Written to /);
    assert.match(r.stderr, /! \*\.bluestep\.net: git asks `store`\n/);
    assert.ok(r.stderr.includes(KEPT), r.stderr);
    assert.match(r.stderr, /git no longer asks your other helpers \(`store`\) for these hosts\./);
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
