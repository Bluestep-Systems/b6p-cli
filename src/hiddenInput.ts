import type { Readable, Writable } from "node:stream";
import { PromptCancelledError } from "./providers/CliPrompt";

/**
 * The part of a terminal stdin {@link readHiddenLine} uses; `process.stdin` satisfies it on a TTY.
 * @lastreviewed null
 */
export type RawInput = Readable & {
  isRaw?: boolean;
  setRawMode?: (mode: boolean) => unknown;
};

/**
 * What {@link readHiddenLine} read: one line, nothing, or more than one line (refused whole: nothing of it is kept).
 * @lastreviewed null
 */
export type HiddenLine = { kind: "value"; value: string } | { kind: "empty" } | { kind: "multi-line" };

/**
 * How long input must be quiet after Enter before the read ends, in milliseconds: a paste arrives in several reads,
 * and every one of them is read and discarded here, so none is left in the terminal for the shell.
 * @lastreviewed null
 */
const SETTLE_MS = 150;

/**
 * Read one line from a terminal in raw mode for a secret's value, echoing nothing (not even one `*` per character,
 * which would show the value's length).
 *
 * A value must be one line. When anything follows the line ending (a pasted PEM key or JSON, which terminals send with
 * `\r` between lines), the whole input is refused as `multi-line`, never cut to its first line. After Enter the read
 * goes on until the input has been quiet for a moment, discarding what arrives, so a paste's remaining lines are not
 * left in the terminal for the shell to run once b6p exits.
 *
 * Ctrl-C rejects with {@link PromptCancelledError} (after the same draining); Backspace deletes; Ctrl-D ends the line;
 * a short escape sequence (an arrow key) is ignored. Raw mode is restored whatever happens.
 * @param input The terminal (`process.stdin`, a TTY with `setRawMode`)
 * @param output Where the prompt goes (stderr)
 * @param prompt The prompt text
 * @param settleMs How long the input must be quiet after Enter (tests shorten it)
 * @lastreviewed null
 */
export function readHiddenLine(
  input: RawInput,
  output: Writable,
  prompt: string,
  settleMs: number = SETTLE_MS
): Promise<HiddenLine> {
  return new Promise<HiddenLine>((resolve, reject) => {
    const setRawMode = typeof input.setRawMode === "function" ? input.setRawMode.bind(input) : undefined;
    const wasRaw = input.isRaw === true;
    output.write(prompt);
    setRawMode?.(true);
    input.setEncoding("utf8");
    input.resume();

    let value = "";
    let ended: "line" | "cancel" | null = null;
    let multiLine = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const finish = (): void => {
      input.removeListener("data", onData);
      setRawMode?.(wasRaw);
      input.pause();
      output.write("\n");
      if (ended === "cancel") {
        value = "";
        reject(new PromptCancelledError());
        return;
      }
      if (multiLine) {
        value = "";
        resolve({ kind: "multi-line" });
        return;
      }
      resolve(value === "" ? { kind: "empty" } : { kind: "value", value });
    };
    const settle = (): void => {
      if (timer !== null) {
        clearTimeout(timer);
      }
      timer = setTimeout(finish, settleMs);
    };

    const onData = (chunk: string): void => {
      if (ended !== null) {
        // Draining: whatever arrives now is discarded, and after a line it means the input had more lines.
        if (ended === "line") {
          multiLine = true;
        }
        settle();
        return;
      }
      if (chunk.charCodeAt(0) === 0x1b && chunk.length <= 8) {
        // An arrow or function key: never part of the value.
        return;
      }
      for (let i = 0; i < chunk.length; i++) {
        const char = chunk[i];
        if (char === "\r" || char === "\n" || char === "\u0004") {
          let rest = chunk.slice(i + 1);
          if (char === "\r" && rest.startsWith("\n")) {
            rest = rest.slice(1);
          }
          ended = "line";
          if (rest.length > 0) {
            multiLine = true;
          }
          settle();
          return;
        }
        if (char === "\u0003") {
          ended = "cancel";
          settle();
          return;
        }
        if (char === "\u007f" || char === "\b") {
          value = value.slice(0, -1);
        } else if (char >= " ") {
          value += char;
        }
      }
    };
    input.on("data", onData);
  });
}
