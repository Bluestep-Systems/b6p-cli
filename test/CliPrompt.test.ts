// Regression tests for CliPrompt's end-of-input handling.
//
// THE BUG (ClickUp 86bb8f6v0, and the blocker found while bumping to core
// 0.6.0): readline's `question()` promise never settles once stdin has ended.
// Nothing rejected, nothing resolved — the event loop simply drained and node
// exited **0**. Two user-visible faces of the same defect:
//
//   * `b6p --yes pull <url>` on a machine with no stored credentials printed
//     "Enter your access token:" and exited 0 having pulled nothing. Core 0.5.0
//     replaced basic auth with bearer tokens and has no migration path, so this
//     was every existing user's first run after upgrading.
//   * A push that hit a SECOND "upstairs file changed" prompt with only one
//     piped answer died with readline's internal "readline was closed" (the
//     cached interface had already closed at EOF), after uploading some files.
//
// THE FIX: `ask()` races `question()` against the interface's `close` event and
// throws NonInteractiveInputError instead, and stdin ending is remembered so a
// later prompt fails fast with the same actionable message rather than
// readline's internal error. The CLI's top-level catch turns that into a
// message on stderr and exit 1.
import { describe, it } from "node:test";
import assert from "node:assert";
import { PassThrough } from "node:stream";
import { CliPrompt, NonInteractiveInputError } from "../src/providers/CliPrompt";

/** A stdin stand-in: not a TTY, so the masked read falls back to the line read. */
function makeInput(lines: string[], opts: { keepOpen?: boolean } = {}): PassThrough {
  const input = new PassThrough();
  for (const line of lines) {
    input.write(line + "\n");
  }
  if (!opts.keepOpen) {
    input.end();
  }
  return input;
}

function makeOutput(): PassThrough {
  const out = new PassThrough();
  out.resume(); // drain, so writes never block
  return out;
}

// Every test must finish on its own; a hang here is the bug under test. Node's
// test runner would otherwise sit until the suite timeout with no diagnosis.
const WATCHDOG_MS = 5_000;
function withTimeout<T>(promise: Promise<T>, label: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(`HUNG: ${label} did not settle within ${WATCHDOG_MS}ms`)), WATCHDOG_MS).unref()
    ),
  ]);
}

describe("CliPrompt end-of-input handling", () => {
  it("reads a piped answer", async () => {
    const prompt = new CliPrompt({ input: makeInput(["a-real-token"]), output: makeOutput() });
    const answer = await withTimeout(prompt.inputBox({ prompt: "Enter your access token" }), "inputBox");
    assert.strictEqual(answer, "a-real-token");
  });

  it("throws instead of hanging when stdin is already at EOF", async () => {
    // The auth blocker: no token stored, nothing on stdin.
    const prompt = new CliPrompt({ input: makeInput([]), output: makeOutput() });
    await assert.rejects(
      () => withTimeout(prompt.inputBox({ prompt: "Enter your access token" }), "inputBox"),
      (e: unknown) => {
        assert.ok(e instanceof NonInteractiveInputError, `expected NonInteractiveInputError, got ${String(e)}`);
        assert.match(e.message, /Enter your access token/);
        assert.match(e.message, /b6p auth set/);
        return true;
      }
    );
  });

  it("throws on a SECOND prompt when only one answer was piped (86bb8f6v0)", async () => {
    const prompt = new CliPrompt({ input: makeInput(["Overwrite"]), output: makeOutput() });
    const first = await withTimeout(prompt.confirm("overwrite file 1?", ["Overwrite", "Cancel"]), "confirm 1");
    assert.strictEqual(first, "Overwrite");
    await assert.rejects(
      () => withTimeout(prompt.confirm("overwrite file 2?", ["Overwrite", "Cancel"]), "confirm 2"),
      (e: unknown) => {
        // Must be our actionable error, NOT readline's "readline was closed".
        assert.ok(e instanceof NonInteractiveInputError, `expected NonInteractiveInputError, got ${String(e)}`);
        assert.doesNotMatch(e.message, /readline was closed/);
        return true;
      }
    );
  });

  it("throws rather than hanging on a masked (password) read at EOF", async () => {
    const prompt = new CliPrompt({ input: makeInput([]), output: makeOutput() });
    await assert.rejects(
      () => withTimeout(prompt.inputBox({ prompt: "Password", password: true }), "masked inputBox"),
      NonInteractiveInputError
    );
  });

  it("auto-confirms without touching stdin under --yes", async () => {
    // stdin deliberately left open and empty: if confirm() read from it, the
    // watchdog would fire.
    const prompt = new CliPrompt({ autoYes: true, input: makeInput([], { keepOpen: true }), output: makeOutput() });
    const answer = await withTimeout(prompt.confirm("Sync?", ["Cancel", "Sync"]), "confirm");
    assert.strictEqual(answer, "Cancel", "--yes must take the FIRST option, which core makes the safe one");
  });

  it("returns a default value under --yes without reading stdin", async () => {
    const prompt = new CliPrompt({ autoYes: true, input: makeInput([], { keepOpen: true }), output: makeOutput() });
    const answer = await withTimeout(prompt.inputBox({ prompt: "Workspace", value: "/tmp/ws" }), "inputBox");
    assert.strictEqual(answer, "/tmp/ws");
  });

  it("matches a confirm answer case-insensitively, and empty input takes the default", async () => {
    // Each answer is delivered AFTER its question is registered, as a person typing would.
    const input = makeInput([], { keepOpen: true });
    const prompt = new CliPrompt({ input, output: makeOutput() });
    const first = prompt.confirm("q1", ["Cancel", "Sync"]);
    input.write("sYnC\n");
    assert.strictEqual(await withTimeout(first, "confirm 1"), "Sync");
    const second = prompt.confirm("q2", ["Cancel", "Sync"]);
    input.write("\n");
    assert.strictEqual(await withTimeout(second, "confirm 2"), "Cancel", "empty answer takes the first option");
  });

  it("answers one prompt per line when every line arrives at once (printf 'A\\nB\\n' | b6p …)", async () => {
    // readline emits a `line` for every buffered line as soon as the bytes arrive. The second
    // line used to arrive with no question pending and was dropped, so the second prompt threw
    // NonInteractiveInputError (b6p-core close-wave verification, row 13).
    const input = makeInput(["Overwrite all", "Yes"], { keepOpen: true });
    const prompt = new CliPrompt({ input, output: makeOutput() });
    const first = await withTimeout(prompt.confirm("overwrite?", ["Cancel", "Overwrite all"]), "confirm 1");
    const second = await withTimeout(prompt.confirm("delete?", ["No", "Yes"]), "confirm 2");
    assert.strictEqual(first, "Overwrite all");
    assert.strictEqual(second, "Yes");
  });

  it("reads an ended stream line by line, like `< answers.txt`, then fails at the end", async () => {
    // The stream ends before the first prompt is even asked: every line is already queued.
    const prompt = new CliPrompt({ input: makeInput(["Overwrite all", "Yes", "a-token"]), output: makeOutput() });
    assert.strictEqual(
      await withTimeout(prompt.confirm("q1", ["Cancel", "Overwrite all"]), "confirm 1"),
      "Overwrite all"
    );
    assert.strictEqual(await withTimeout(prompt.confirm("q2", ["No", "Yes"]), "confirm 2"), "Yes");
    assert.strictEqual(await withTimeout(prompt.inputBox({ prompt: "Token", password: true }), "inputBox"), "a-token");
    await assert.rejects(() => withTimeout(prompt.confirm("q4", ["No", "Yes"]), "confirm 4"), NonInteractiveInputError);
  });

  it("still answers a prompt from a line that arrived while none was waiting", async () => {
    const input = makeInput([], { keepOpen: true });
    const prompt = new CliPrompt({ input, output: makeOutput() });
    const first = prompt.confirm("q1", ["No", "Yes"]);
    input.write("Yes\nNo\n"); // the second line arrives before the second prompt exists
    assert.strictEqual(await withTimeout(first, "confirm 1"), "Yes");
    await new Promise((resolve) => setImmediate(resolve));
    assert.strictEqual(await withTimeout(prompt.confirm("q2", ["No", "Yes"]), "confirm 2"), "No");
  });

  it("writes a piped answer after its prompt, but never a secret", async () => {
    const output = new PassThrough();
    let written = "";
    output.on("data", (chunk: Buffer) => {
      written += chunk.toString("utf8");
    });
    const prompt = new CliPrompt({ input: makeInput(["Yes", "s3cret-token"]), output });
    await withTimeout(prompt.confirm("Delete them?", ["No", "Yes"]), "confirm");
    await withTimeout(prompt.inputBox({ prompt: "Enter your access token", password: true }), "inputBox");
    assert.match(written, /Delete them\?\n\[No\] \/ Yes: Yes\n/);
    assert.match(written, /Enter your access token: \n/);
    assert.doesNotMatch(written, /s3cret-token/);
  });

  it("writes prompts and messages to the injected output, never stdout", async () => {
    const output = new PassThrough();
    let written = "";
    output.on("data", (chunk: Buffer) => {
      written += chunk.toString("utf8");
    });
    const prompt = new CliPrompt({ input: makeInput(["x"]), output });
    await withTimeout(prompt.inputBox({ prompt: "Question" }), "inputBox");
    prompt.warn("careful");
    prompt.error("broken");
    assert.match(written, /Question/);
    assert.match(written, /WARNING: careful/);
    assert.match(written, /ERROR: broken/);
  });
});

/** An output stream that records what was written to it. */
function recordingOutput(): { output: PassThrough; text: () => string } {
  const output = new PassThrough();
  let written = "";
  output.on("data", (chunk: Buffer) => {
    written += chunk.toString("utf8");
  });
  return { output, text: () => written };
}

// ClickUp 86bc2h3ef. Core 0.8.0 puts the safe answer first in every prompt that overwrites or
// deletes, and --yes answers the first option, so --yes declines. But --yes used to answer without
// printing anything, so an agent (no TTY) never saw which files it had declined.
describe("CliPrompt confirmations: --yes shows what it answered", () => {
  const overwrite = "2 file(s) would overwrite a platform version nobody here has seen:\n\nscripts/app.ts\nREADME.md";

  it("prints the question, the options and the safe answer on a destructive prompt", async () => {
    const rec = recordingOutput();
    const prompt = new CliPrompt({ autoYes: true, input: makeInput([], { keepOpen: true }), output: rec.output });
    const answer = await withTimeout(
      prompt.confirm(overwrite, ["Cancel", "Overwrite all"], { destructive: true, safeOption: "Cancel" }),
      "confirm"
    );
    assert.strictEqual(answer, "Cancel");
    assert.match(rec.text(), /scripts\/app\.ts\nREADME\.md\n\[Cancel\] \/ Overwrite all: Cancel/);
    assert.match(rec.text(), /answered by --yes: the safe choice; --yes never confirms an overwrite or a delete/);
  });

  it("prints it under --json too: stderr is where an agent reads it", async () => {
    const rec = recordingOutput();
    const prompt = new CliPrompt({
      autoYes: true,
      json: true,
      input: makeInput([], { keepOpen: true }),
      output: rec.output,
    });
    await withTimeout(
      prompt.confirm("Delete them?", ["No", "Yes"], { destructive: true, safeOption: "No" }),
      "confirm"
    );
    assert.match(rec.text(), /Delete them\?\n\[No\] \/ Yes: No  \(answered by --yes/);
  });

  it("says 'the default' on a prompt that destroys nothing", async () => {
    const rec = recordingOutput();
    const prompt = new CliPrompt({ autoYes: true, input: makeInput([], { keepOpen: true }), output: rec.output });
    assert.strictEqual(await withTimeout(prompt.confirm("Continue?", ["Yes", "No"]), "confirm"), "Yes");
    assert.match(rec.text(), /Continue\?\n\[Yes\] \/ No: Yes  \(answered by --yes: the default\)/);
  });

  it("takes the named safe option even if a destructive prompt lists it second", async () => {
    // Core's contract puts it first; this keeps --yes safe if that ever slips.
    const prompt = new CliPrompt({ autoYes: true, input: makeInput([], { keepOpen: true }), output: makeOutput() });
    const answer = await withTimeout(
      prompt.confirm("Delete them?", ["Yes", "No"], { destructive: true, safeOption: "No" }),
      "confirm"
    );
    assert.strictEqual(answer, "No");
  });

  it("an empty answer also takes the named safe option", async () => {
    const rec = recordingOutput();
    const prompt = new CliPrompt({ input: makeInput([""]), output: rec.output });
    const answer = await withTimeout(
      prompt.confirm("Delete them?", ["Yes", "No"], { destructive: true, safeOption: "No" }),
      "confirm"
    );
    assert.strictEqual(answer, "No");
    assert.match(rec.text(), /Yes \/ \[No\]: /, "the default shown in brackets is the one taken");
  });

  it("says so when an answer matches no option, and returns undefined", async () => {
    // The old per-file label: piping "Overwrite" to the batch prompt used to decline silently.
    const rec = recordingOutput();
    const prompt = new CliPrompt({ input: makeInput(["Overwrite"]), output: rec.output });
    const answer = await withTimeout(
      prompt.confirm(overwrite, ["Cancel", "Overwrite all"], { destructive: true, safeOption: "Cancel" }),
      "confirm"
    );
    assert.strictEqual(answer, undefined);
    assert.match(rec.text(), /"Overwrite" is not one of the answers \(Cancel, Overwrite all\), so none was chosen\./);
  });

  // ClickUp 1k5g91bye0f. A person at a terminal had to type the whole answer ("Switch to git").
  describe("short answers typed at a terminal", () => {
    /** Ask one question on a terminal, type one line, and return the answer taken and what was shown. */
    async function typed(
      line: string,
      options: string[],
      opts: { destructive?: boolean; safeOption?: string } = {}
    ): Promise<{ answer: string | undefined; shown: string }> {
      const input = Object.assign(new PassThrough(), { isTTY: true });
      const rec = recordingOutput();
      const prompt = new CliPrompt({ input, output: rec.output });
      const asked = prompt.confirm("Switch it to git?", options, opts);
      input.write(line + "\n");
      return { answer: await withTimeout(asked, "confirm"), shown: rec.text() };
    }
    const SWITCH = ["Cancel", "Switch to git"];
    const safe = { destructive: true, safeOption: "Cancel" };

    it("takes y, yes, n and no on a two-answer question, and shows which is the default", async () => {
      const y = await typed("y", SWITCH, safe);
      assert.strictEqual(y.answer, "Switch to git");
      assert.match(y.shown, /Switch it to git\? \[y\/N\]: /);
      assert.doesNotMatch(y.shown, /\[Cancel\]/, "the answers are not listed");
      assert.strictEqual((await typed("YES", SWITCH, safe)).answer, "Switch to git");
      assert.strictEqual((await typed("n", SWITCH, safe)).answer, "Cancel");
      assert.strictEqual((await typed("no", SWITCH, safe)).answer, "Cancel");
      assert.strictEqual((await typed("", SWITCH, safe)).answer, "Cancel", "Enter still takes the safe answer");
      assert.strictEqual((await typed("Switch to git", SWITCH, safe)).answer, "Switch to git", "the full text works");
    });

    it("shows the default in capitals, whichever answer it is", async () => {
      const no = await typed("y", ["No", "Yes"], { destructive: true, safeOption: "No" });
      assert.strictEqual(no.answer, "Yes");
      assert.match(no.shown, /Switch it to git\? \[y\/N\]: /);
      const yes = await typed("", ["Yes", "No"]);
      assert.strictEqual(yes.answer, "Yes");
      assert.match(yes.shown, /Switch it to git\? \[Y\/n\]: /);
    });

    it("knows the no of a pair by its wording when no safe option is named", async () => {
      assert.strictEqual((await typed("y", ["Overwrite", "Cancel"])).answer, "Overwrite");
      assert.strictEqual((await typed("n", ["Overwrite", "Cancel"])).answer, "Cancel");
    });

    it("takes the start of an answer when only one answer starts that way", async () => {
      assert.strictEqual((await typed("b", ["Keep", "Replace", "Back up"])).answer, "Back up");
      // No yes/no on a pair with no "No" or "Cancel" and no safe option, or on three answers.
      const pair = await typed("y", ["Keep", "Replace"]);
      assert.strictEqual(pair.answer, undefined);
      assert.match(pair.shown, /Switch it to git\?\n\[Keep\] \/ Replace: /);
      assert.strictEqual((await typed("y", ["Keep", "Replace", "Back up"])).answer, undefined);
    });

    it("takes no first letters on a yes/no question, whose answers are not listed", async () => {
      for (const line of ["s", "Switch", "c"]) {
        const r = await typed(line, SWITCH, safe);
        assert.strictEqual(r.answer, undefined, line);
        assert.match(r.shown, /is not one of the answers \(Cancel, Switch to git\), so none was chosen\./);
      }
    });

    it("reads y as the yes even when the yes is the safe option", async () => {
      const opts = { destructive: true, safeOption: "Yes" };
      assert.strictEqual((await typed("y", ["Yes", "No"], opts)).answer, "Yes");
      assert.strictEqual((await typed("n", ["Yes", "No"], opts)).answer, "No");
    });

    it("never answers a question with a line typed before it showed", async () => {
      const input = Object.assign(new PassThrough(), { isTTY: true });
      const rec = recordingOutput();
      const prompt = new CliPrompt({ input, output: rec.output });
      const first = prompt.confirm("Switch it to git?", SWITCH, safe);
      input.write("y\ny\nyes\n");
      assert.strictEqual(await withTimeout(first, "first"), "Switch to git");
      const second = prompt.confirm("Delete them?", ["No", "Yes"], { destructive: true, safeOption: "No" });
      let settled = false;
      void second.then(() => (settled = true));
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.strictEqual(settled, false, "the lines typed early were dropped, so it waits");
      input.write("n\n");
      assert.strictEqual(await withTimeout(second, "second"), "No");
    });

    it("chooses nothing, and says why, when the start fits more than one answer", async () => {
      const r = await typed("re", ["Keep", "Replace", "Rename"]);
      assert.strictEqual(r.answer, undefined);
      assert.match(r.shown, /"re" matches more than one answer \(Keep, Replace, Rename\), so none was chosen\./);
    });
  });

  it("takes only the full text from a piped answer: no y, no start of an answer", async () => {
    for (const line of ["y", "Overwrite", "o", "Overwrite all "]) {
      const rec = recordingOutput();
      const prompt = new CliPrompt({ input: makeInput([line]), output: rec.output });
      const answer = await withTimeout(
        prompt.confirm(overwrite, ["Cancel", "Overwrite all"], { destructive: true, safeOption: "Cancel" }),
        "confirm"
      );
      assert.strictEqual(answer, undefined, line);
      assert.match(rec.text(), /\[Cancel\] \/ Overwrite all: /, "a piped question is worded as before");
      assert.doesNotMatch(rec.text(), /y\/N/);
    }
  });

  it("notice and warn reach the output under --json; info does not", () => {
    // Core's liveVerified: null and kept-files messages are warnings; the CLI's next-step lines are
    // notices. Both must reach a --json caller on stderr.
    const rec = recordingOutput();
    const prompt = new CliPrompt({ json: true, input: makeInput([]), output: rec.output });
    prompt.info("chatty");
    prompt.warn("Could not verify the live copy of 1 file(s)");
    prompt.notice("To overwrite them, run: b6p push --overwrite x");
    assert.doesNotMatch(rec.text(), /chatty/);
    assert.match(rec.text(), /WARNING: Could not verify the live copy/);
    assert.match(rec.text(), /^To overwrite them, run: b6p push --overwrite x$/m);
  });
});
