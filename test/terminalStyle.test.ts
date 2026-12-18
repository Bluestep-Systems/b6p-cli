// Spec for how reports look: blocks with a blank line before each, color only on a terminal that takes it, and the
// same facts in plain text. Also CliPrompt's side of it: blocks, warnings and errors, and the one-line question.
import { test } from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { CliPrompt } from "../src/providers/CliPrompt";
import { colorEnabled, paintMarked, renderBlock, type Block } from "../src/terminalStyle";

const REPORT: Block = {
  heading: "Git setup",
  lines: [
    { tone: "plain", text: "git now uses this token for:" },
    { tone: "ok", text: "gateway.bluestep.net" },
    { tone: "warn", text: "u1: not set up", details: ["Do this."], alert: "u1 is not set up. Do this." },
    { tone: "error", text: "mcp scope: missing" },
  ],
};

test("a block in plain text: a blank line, the heading, one fact per line, details under theirs", () => {
  assert.equal(
    renderBlock(REPORT, false),
    "\nGit setup\n  git now uses this token for:\n  ✓ gateway.bluestep.net\n  ! u1: not set up\n    Do this.\n  X mcp scope: missing\n"
  );
});

test("a block in color: cyan heading, green check, yellow warning, red error; the same text underneath", () => {
  const colored = renderBlock(REPORT, true);
  assert.ok(colored.includes("\x1b[36mGit setup\x1b[39m"));
  assert.ok(colored.includes("  \x1b[32m✓\x1b[39m gateway.bluestep.net\n"));
  assert.ok(colored.includes("  \x1b[33m! u1: not set up\x1b[39m\n    Do this.\n"));
  assert.ok(colored.includes("  \x1b[31mX mcp scope: missing\x1b[39m\n"));
  assert.equal(colored.replace(/\x1b\[\d+m/g, ""), renderBlock(REPORT, false));
});

test("a turn block: rule and highlighted heading in color; plain text has neither", () => {
  const turn: Block = { heading: "Replace?", turn: true, lines: [{ tone: "plain", text: "No: nothing changes." }] };
  assert.equal(renderBlock(turn, false), "\nYOUR TURN - Replace?\n\n  No: nothing changes.\n\n");
  assert.match(renderBlock(turn, true), /^\n\x1b\[33m=+\x1b\[39m\n\x1b\[30m\x1b\[43mYOUR TURN - Replace\?/);
});

test("color only when stdout and stderr are terminals, without NO_COLOR, CI or a dumb terminal", () => {
  assert.equal(colorEnabled({ TERM: "xterm" }, true, true), true);
  assert.equal(colorEnabled({}, true, true), true, "Windows sets no TERM");
  assert.equal(colorEnabled({}, false, true), false);
  assert.equal(colorEnabled({}, true, false), false);
  assert.equal(colorEnabled({ NO_COLOR: "1" }, true, true), false);
  assert.equal(colorEnabled({ NO_COLOR: "" }, true, true), true, "no-color.org: an empty value does not count");
  assert.equal(colorEnabled({ CI: "true" }, true, true), false);
  assert.equal(colorEnabled({ CI: "false" }, true, true), true);
  assert.equal(colorEnabled({ TERM: "dumb" }, true, true), false);
});

test("paintMarked colors a line by the mark it starts with, and nothing else", () => {
  assert.equal(paintMarked("✓ Signed in", true), "\x1b[32m✓\x1b[39m Signed in");
  assert.equal(paintMarked("! First copy", true), "\x1b[33m! First copy\x1b[39m");
  assert.equal(paintMarked("plain ✓ text", true), "plain ✓ text");
  assert.equal(paintMarked("✓ Signed in", false), "✓ Signed in");
});

function prompt(opts: { json?: boolean; color?: boolean }) {
  const input = new PassThrough();
  const output = new PassThrough();
  return { p: new CliPrompt({ ...opts, input, output }), input, written: () => String(output.read() ?? "") };
}

test("CliPrompt: blocks in human mode; under --json only their alerts, as WARNING: lines", () => {
  const human = prompt({});
  human.p.block(REPORT);
  assert.equal(human.written(), renderBlock(REPORT, false));
  const json = prompt({ json: true });
  json.p.block(REPORT);
  assert.equal(json.written(), "WARNING: u1 is not set up. Do this.\n");
});

test("CliPrompt: a warning is WARNING: in plain text and a yellow line in color; an error is red", () => {
  const plain = prompt({});
  plain.p.warn("careful");
  plain.p.error("broken");
  assert.equal(plain.written(), "WARNING: careful\nERROR: broken\n");
  const color = prompt({ color: true });
  color.p.warn("careful");
  color.p.error("broken");
  assert.equal(color.written(), "\x1b[33m! careful\x1b[39m\n\x1b[31mERROR: broken\x1b[39m\n");
});

test("CliPrompt.confirm with inlineChoices: one line, the same answers and default", async () => {
  for (const [typed, want] of [
    ["", "No"],
    ["YES", "Yes"],
    ["y", undefined],
  ] as const) {
    const t = prompt({});
    t.input.end(`${typed}\n`);
    assert.equal(await t.p.confirm("Replace them?", ["No", "Yes"], { inlineChoices: "[yes/No]" }), want, typed);
    assert.ok(t.written().startsWith("Replace them? [yes/No]: "));
    t.p.close();
  }
});
