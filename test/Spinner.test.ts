// Spinner teardown: once the frame is cleared, nothing more is written, so a second stop (withCore's teardown after
// a command stopped the spinner itself) cannot erase output printed since (`b6p kb read`'s page, whose last line
// may have no newline, shares the terminal line with stderr).
import { test } from "node:test";
import assert from "node:assert/strict";
import { Spinner } from "../src/providers/Spinner";

function captureStderr(fn: () => void): string {
  const original = process.stderr.write.bind(process.stderr);
  let written = "";
  process.stderr.write = ((chunk: string | Uint8Array): boolean => {
    written += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  }) as typeof process.stderr.write;
  try {
    fn();
  } finally {
    process.stderr.write = original;
  }
  return written;
}

const ERASE = "\r\x1b[K";

test("a stopped spinner writes nothing on a second stop or a pause", () => {
  const s = new Spinner("Working…", { enabled: true });
  const first = captureStderr(() => {
    s.start();
    s.stop();
  });
  assert.ok(first.endsWith(ERASE), "the drawn frame is erased once");
  assert.equal(
    captureStderr(() => {
      s.stop();
      s.pause();
      s.stop();
    }),
    ""
  );
});

test("pause erases once; a stop while paused writes nothing more", () => {
  const s = new Spinner("Working…", { enabled: true });
  const out = captureStderr(() => {
    s.start();
    s.pause();
    s.stop();
  });
  assert.equal(out.split(ERASE).length - 1, 1);
  assert.ok(out.endsWith(ERASE));
});

test("a spinner never started writes nothing on stop", () => {
  const s = new Spinner("Working…", { enabled: true });
  assert.equal(
    captureStderr(() => s.stop()),
    ""
  );
});
