import * as readline from "readline/promises";
import type { Readable, Writable } from "node:stream";
import type { ConfirmOptions, Prompt } from "@bluestep-systems/b6p-core";
import type { FailureTracker } from "../exit";
import { colorEnabled, paintLine, paintMarked, renderBlock, type Block } from "../terminalStyle";

/**
 * Thrown when the core asks for input that stdin cannot supply - piped input
 * that ran out, or a closed/absent stdin.
 *
 * This exists because the alternative is silent success. readline's question()
 * promise never settles once stdin has ended: the event loop drains, node exits
 * **0**, and a command that did nothing reports success to the shell. Every
 * non-interactive b6p run without stored credentials hit exactly that
 * (Enter your access token: then exit 0, nothing pulled), as does any push that
 * reaches a second overwrite prompt with only one piped answer. Failing loudly
 * is the point; do not soften this into a return value.
 * @lastreviewed null
 */
export class NonInteractiveInputError extends Error {
  constructor(query: string) {
    super(
      `No input available for prompt: \"${query.trim()}\". stdin reached end of input, so this ` +
        `value cannot be asked for interactively. Run the command in a terminal, pipe an answer, ` +
        `or configure the value up front (for credentials: \`b6p auth set\`).`
    );
    this.name = "NonInteractiveInputError";
  }
}

/**
 * Thrown when the user interrupts a prompt with Ctrl-C, so the top level can
 * exit `130` (the conventional 128 + SIGINT) rather than a generic failure.
 * @lastreviewed null
 */
export class PromptCancelledError extends Error {
  constructor() {
    super("Cancelled");
    this.name = "PromptCancelledError";
  }
}

/**
 * CLI implementation of the prompt provider.
 *
 * When `autoYes` is true, confirmations return their default (the first option,
 * or the safe one on a destructive prompt) and print the question and the answer
 * taken, and input boxes return their default value when they have one. An input box
 * with no default still needs a real answer: it is read from stdin, and if stdin
 * has nothing to give, {@link NonInteractiveInputError} is thrown rather than
 * hanging on a promise that can never settle.
 * @lastreviewed null
 */
export interface ActivityPauser {
  pause(): void;
  resume(): void;
}

/** The subset of a stdin-like stream this provider uses. process.stdin satisfies it structurally. */
type InputStream = Readable & {
  isTTY?: boolean;
  isRaw?: boolean;
  setRawMode?: (mode: boolean) => unknown;
};

/**
 * Core's options for a question, plus how the CLI's own questions show their answers.
 * @lastreviewed null
 */
export interface CliConfirmOptions extends ConfirmOptions {
  /**
   * The answers as shown right after the question, on its line (`[y/N]`), instead of on a line of their own. Only
   * the wording: the answers taken and the default are the same.
   */
  inlineChoices?: string;
}

/** An answer that means "no" by its own wording, so the other answer of a pair is the yes. */
const NEGATIVE_ANSWERS = new Set(["no", "cancel"]);

/**
 * Which of two answers `y` and `n` stand for. The no is the answer worded "No" or "Cancel", or else the prompt's safe
 * option.
 * @returns `null` when there are not exactly two answers, or neither one is the no
 * @lastreviewed null
 */
function yesNoPair(options: string[], safeOption: string | undefined): { yes: string; no: string } | null {
  if (options.length !== 2) {
    return null;
  }
  const no = options.find((o) => NEGATIVE_ANSWERS.has(o.toLowerCase())) ?? options.find((o) => o === safeOption);
  const yes = options.find((o) => o !== no);
  return no === undefined || yes === undefined ? null : { yes, no };
}

/**
 * The answers a typed reply stands for, case-insensitively: the one it spells in full, else `y`/`yes`/`n`/`no` on a
 * yes/no pair, else, with the answers listed, every one it is the start of. A pair does not list its answers, so an `s`
 * meant as "stop" must not pick "Switch to git".
 * @returns One answer when the reply is clear, none when it matches nothing, several when it is the start of more than one
 * @lastreviewed null
 */
function matchAnswer(reply: string, options: string[], pair: { yes: string; no: string } | null): string[] {
  const typed = reply.toLowerCase();
  const exact = options.find((o) => o.toLowerCase() === typed);
  if (exact !== undefined) {
    return [exact];
  }
  if (pair !== null) {
    if (typed === "y" || typed === "yes") {
      return [pair.yes];
    }
    return typed === "n" || typed === "no" ? [pair.no] : [];
  }
  return options.filter((o) => o.toLowerCase().startsWith(typed));
}

export class CliPrompt implements Prompt {
  private rl: readline.Interface | null = null;
  private readonly autoYes: boolean;
  private readonly jsonMode: boolean;
  private readonly color: boolean;
  private pauser: ActivityPauser | null = null;
  private failures: FailureTracker | null = null;
  private readonly input: InputStream;
  private readonly output: Writable;
  /** Set once stdin has ended; every later prompt fails fast instead of re-reading a dead stream. */
  private stdinExhausted = false;
  /**
   * Lines that arrived while no prompt was waiting, oldest first. Piped input (`printf 'A\nB\n' |`,
   * `< answers.txt`) delivers every line at once; each one answers the next prompt instead of
   * being dropped.
   * @lastreviewed null
   */
  private readonly queue: string[] = [];
  /**
   * The prompt waiting for a line, if any. At most one: core asks one question at a time.
   * @lastreviewed null
   */
  private waiter: { query: string; resolve: (line: string) => void; reject: (error: Error) => void } | null = null;
  /**
   * Interfaces closed on purpose by {@link discardRL}: their `close` is not stdin ending.
   * @lastreviewed null
   */
  private readonly discarded = new WeakSet<readline.Interface>();

  constructor(
    opts: { autoYes?: boolean; json?: boolean; input?: InputStream; output?: Writable; color?: boolean } = {}
  ) {
    this.autoYes = opts.autoYes ?? false;
    this.jsonMode = opts.json ?? false;
    this.input = opts.input ?? process.stdin;
    this.output = opts.output ?? process.stderr; // keep stdout clean for --json
    this.color =
      opts.color ??
      (opts.output === undefined &&
        !this.jsonMode &&
        colorEnabled(process.env, process.stdout.isTTY === true, process.stderr.isTTY === true));
  }

  /**
   * Attach the tracker that decides this invocation's exit code. See
   * {@link FailureTracker} for why `error` counts and `warn` does not.
   * @lastreviewed null
   */
  setFailureTracker(failures: FailureTracker | null): void {
    this.failures = failures;
  }

  /** Attach a background activity indicator (e.g. Spinner) that should be
   *  paused while the prompt reads from stdin or writes user-facing text. */
  setActivityPauser(pauser: ActivityPauser | null): void {
    this.pauser = pauser;
  }

  private async aroundIO<T>(fn: () => Promise<T>): Promise<T> {
    this.pauser?.pause();
    try {
      return await fn();
    } finally {
      this.pauser?.resume();
    }
  }

  private getRL(): readline.Interface {
    if (!this.rl) {
      const rl = readline.createInterface({
        input: this.input,
        output: this.output,
      });
      // One listener for the interface's whole life, not one question() per prompt: readline
      // emits a `line` for every buffered line as soon as the bytes arrive, and a line with no
      // question pending was simply lost. Queue it for the next prompt instead.
      rl.on("line", (line: string) => {
        const waiter = this.waiter;
        if (waiter) {
          this.waiter = null;
          waiter.resolve(line);
        } else {
          this.queue.push(line);
        }
      });
      // stdin ending is terminal for interactive input. Remember it so the next
      // prompt reports the real problem instead of readline's internal
      // \"readline was closed\" from a reused dead interface. readline emits the
      // last line before `close`, so a delivered answer is already queued or
      // handed over by now.
      // Ctrl-C on a terminal reaches readline, not the process: a prompt waiting for a line is cancelled (exit
      // 130 at the top level), as the masked read does. Without a listener readline closes the interface, which
      // read as stdin ending and exited 1.
      rl.on("SIGINT", () => {
        const waiter = this.waiter;
        if (waiter) {
          this.waiter = null;
          this.output.write("\n");
          waiter.reject(new PromptCancelledError());
        }
        this.discardRL();
      });
      rl.once("close", () => {
        if (this.discarded.has(rl)) {
          return;
        }
        this.stdinExhausted = true;
        if (this.rl === rl) {
          this.rl = null;
        }
        const waiter = this.waiter;
        if (waiter) {
          this.waiter = null;
          if (!this.input.isTTY) {
            // End the prompt's line, so the error that follows doesn't start on it.
            this.output.write("\n");
          }
          waiter.reject(new NonInteractiveInputError(waiter.query));
        }
      });
      this.rl = rl;
    }
    return this.rl;
  }

  /**
   * Close and forget the current interface **without** treating it as stdin
   * ending - used by the masked read, which deliberately tears the interface
   * down so it can drive raw mode itself.
   *
   * The interface is marked, never stripped of its `close` listeners: one of them is readline's own, which takes
   * its `keypress` listener off stdin. With that one removed the closed interface stayed attached and echoed every
   * key of the next prompt beside the new interface ("yyeess" at the git question after `auth login`'s Enter
   * prompt).
   * @lastreviewed null
   */
  private discardRL(): void {
    const rl = this.rl;
    this.rl = null;
    if (rl) {
      this.discarded.add(rl);
      rl.close();
    }
  }

  /**
   * Read one line, rejecting rather than hanging when stdin cannot answer.
   *
   * A line that already arrived (piped input delivers them all at once) answers straight away;
   * otherwise the prompt waits for the next `line`, or rejects when stdin ends first. readline's
   * question() is not used: its promise never settles at end of input, and a line that arrives
   * while no question() is pending is dropped.
   *
   * On a non-TTY input nothing echoes the answer, so it is written after the prompt (unless
   * `secret`), which keeps the transcript readable: prompt, answer, newline.
   * @param query The fully-formatted prompt to display
   * @param opts.secret Never write the answer out (a token read on a non-TTY)
   * @returns The line the user (or piped input) supplied
   * @throws a {@link NonInteractiveInputError} When stdin has ended with no line left for this prompt
   * @lastreviewed null
   */
  private async ask(query: string, opts: { secret?: boolean } = {}): Promise<string> {
    const echo = (answer: string): string => {
      if (!this.input.isTTY) {
        this.output.write(opts.secret ? "\n" : `${answer}\n`);
      }
      return answer;
    };
    const queued = this.queue.shift();
    if (queued !== undefined) {
      this.output.write(query);
      return echo(queued);
    }
    if (this.stdinExhausted) {
      throw new NonInteractiveInputError(query);
    }
    const rl = this.getRL();
    const answer = await new Promise<string>((resolve, reject) => {
      this.waiter = { query, resolve, reject };
      // setPrompt + prompt rather than a raw write, so a TTY redraws the prompt while the user edits.
      rl.setPrompt(query);
      rl.prompt();
    });
    return echo(answer);
  }

  async inputBox(options: { prompt: string; password?: boolean; value?: string }): Promise<string | undefined> {
    if (this.autoYes && options.value !== undefined) {
      return options.value;
    }
    const query = `${options.prompt}: `;
    if (options.password) {
      return this.aroundIO(() => this.readMasked(query));
    }
    return this.aroundIO(async () => {
      const answer = await this.ask(query);
      return answer || undefined;
    });
  }

  /**
   * Read a line from stdin without echoing the typed characters, masking each
   * with `*`. Output goes to stderr to keep stdout clean for `--json`.
   *
   * Requires a TTY with raw-mode support; when stdin is not a TTY (e.g. piped
   * input) masking is impossible, so it falls back to the standard readline
   * question, which echoes. Handles Enter/Ctrl-D (submit), Ctrl-C (rejects with
   * {@link PromptCancelledError}) and Backspace.
   *
   * @param query The fully-formatted prompt to display (e.g. `"Password: "`).
   * @returns The entered string, or `undefined` if the input was empty.
   * @lastreviewed null
   */
  private readMasked(query: string): Promise<string | undefined> {
    const input = this.input;
    const output = this.output;

    if (!input.isTTY || typeof input.setRawMode !== "function") {
      // Cannot mask non-TTY input — fall back to the line read, which never writes a secret out.
      return this.ask(query, { secret: true }).then((answer) => answer || undefined);
    }
    // A line typed ahead of this prompt is already in the queue (and was already echoed by the TTY).
    const queued = this.queue.shift();
    if (queued !== undefined) {
      output.write(`${query}\n`);
      return Promise.resolve(queued || undefined);
    }
    const setRawMode = input.setRawMode.bind(input);

    return new Promise<string | undefined>((resolve, reject) => {
      output.write(query);
      let value = "";
      let done = false;

      // A readline interface created earlier (e.g. by the username prompt)
      // stays attached to stdin and echoes every keystroke via its own
      // `keypress` handler. Merely pausing it is not enough: resuming stdin for
      // the raw read re-enables that echo, printing the real character next to
      // each masking `*`. Close it and strip the `keypress` listeners so our
      // masking is the only writer. We deliberately leave `data` listeners
      // alone: Node's `emitKeypressEvents` installs a shared, idempotent
      // `data`→`keypress` decoder there, and removing it would prevent any
      // later readline prompt (recreated lazily by getRL()) from receiving
      // input at all.
      // discardRL() rather than close(): this teardown is deliberate and must
      // NOT be recorded as stdin ending.
      this.discardRL();
      input.removeAllListeners("keypress");

      const wasRaw = input.isRaw === true;
      setRawMode(true);
      input.resume();
      input.setEncoding("utf8");

      const cleanup = (): void => {
        if (done) {
          return;
        }
        done = true;
        input.removeListener("data", onData);
        setRawMode(wasRaw);
        input.pause();
      };

      const onData = (chunk: string): void => {
        // Arrow/function keys arrive as a single chunk starting with ESC (0x1b).
        // Drop the whole sequence so its bytes are never added to the value.
        if (chunk.charCodeAt(0) === 0x1b) {
          return;
        }
        for (const char of chunk) {
          switch (char) {
            case "\n":
            case "\r":
            case "\u0004": // Ctrl-D (EOT)
              output.write("\n");
              cleanup();
              resolve(value || undefined);
              return;
            case "\u0003": // Ctrl-C (ETX)
              output.write("\n");
              cleanup();
              // Reject rather than re-raising SIGINT at ourselves: the default signal
              // disposition terminates the process immediately, racing teardown and any
              // pending stdout flush. The top level maps this to EXIT_SIGINT.
              reject(new PromptCancelledError());
              return;
            case "\u007f": // Backspace (DEL)
            case "\b":
              if (value.length > 0) {
                value = value.slice(0, -1);
                output.write("\b \b");
              }
              break;
            default:
              // Echo printable characters as `*`; ignore other control bytes
              // (arrow keys, escape sequences, etc.).
              if (char >= " ") {
                value += char;
                output.write("*");
              }
          }
        }
      };

      input.on("data", onData);
    });
  }

  /**
   * Ask a question with a fixed set of answers.
   *
   * The default is `options[0]`, which core makes the safe option on a destructive prompt; if a
   * destructive prompt ever names a `safeOption` that isn't first, that one is the default instead,
   * so neither `--yes` nor an empty answer can confirm an overwrite or a delete.
   *
   * Under `--yes` nothing is read, but the question, the options and the answer taken are printed,
   * in every mode (`--json` included): an agent never sees a prompt otherwise, and so would never
   * learn which files `--yes` declined to overwrite or delete (ClickUp 86bc2h3ef).
   * @param message The question
   * @param options The answers to offer, default first
   * @param opts Whether the prompt overwrites or deletes something, its safe answer, and how the answers are shown
   * @returns The option chosen, or `undefined` for an answer that matches none
   * @lastreviewed null
   */
  async confirm(message: string, options: string[], opts: CliConfirmOptions = {}): Promise<string | undefined> {
    const fallback =
      opts.destructive && opts.safeOption !== undefined && options.includes(opts.safeOption)
        ? opts.safeOption
        : options[0];
    const optStr = options.map((o) => (o === fallback ? `[${o}]` : o)).join(" / ");
    if (this.autoYes) {
      const why = opts.destructive ? "the safe choice; --yes never confirms an overwrite or a delete" : "the default";
      this.notice(`${message}\n${optStr}: ${fallback}  (answered by --yes: ${why})`);
      return fallback;
    }
    // Short answers are for a person at a terminal. A piped answer comes from a script, where the start of an answer
    // may be an older, narrower label ("Overwrite" for one file, now "Overwrite all"), so it must be the full text.
    const typedByPerson = this.input.isTTY === true;
    const pair = typedByPerson ? yesNoPair(options, opts.safeOption) : null;
    const yesNo = pair === null ? "" : fallback === pair.yes ? "Y/n" : "y/N";
    let question: string;
    if (opts.inlineChoices !== undefined) {
      question = `${message} ${opts.inlineChoices}: `;
    } else if (pair === null) {
      question = `${message}\n${optStr}: `;
    } else {
      // The question itself says what a yes does, so the answers are not listed.
      question = `${message} [${yesNo}]: `;
    }
    return this.aroundIO(async () => {
      if (typedByPerson) {
        // A second `y` and Enter typed while the last answer was still at work was not meant for this question.
        this.queue.length = 0;
      }
      const line = await this.ask(question);
      const answer = typedByPerson ? line.trim() : line;
      if (!answer) {
        return fallback;
      }
      const matches = typedByPerson
        ? matchAnswer(answer, options, pair)
        : options.filter((o) => o.toLowerCase() === answer.toLowerCase());
      if (matches.length !== 1) {
        const problem = matches.length === 0 ? "is not one of the answers" : "matches more than one answer";
        this.output.write(`"${answer}" ${problem} (${options.join(", ")}), so none was chosen.\n`);
        return undefined;
      }
      return matches[0];
    });
  }

  /**
   * A plain line on stderr that is shown in every mode, `--json` included (unlike {@link info}),
   * without the `WARNING:` prefix: for what a caller must see to go on, such as the command that
   * confirms an overwrite.
   * @param message The text to print
   * @lastreviewed null
   */
  notice(message: string): void {
    this.pauser?.pause();
    this.output.write(`${paintMarked(message, this.color)}\n`);
    this.pauser?.resume();
  }

  /**
   * Print a report's block. Human output only: under `--json` just its alerts are written, each as a warning.
   * @param block What to say
   * @lastreviewed null
   */
  block(block: Block): void {
    if (this.jsonMode) {
      for (const line of block.lines) {
        if (line.alert !== undefined) {
          this.warn(line.alert);
        }
      }
      return;
    }
    this.pauser?.pause();
    this.output.write(renderBlock(block, this.color));
    this.pauser?.resume();
  }

  info(message: string): void {
    if (!this.jsonMode) {
      this.pauser?.pause();
      this.output.write(`${message}\n`);
      this.pauser?.resume();
    }
  }

  async popup(message: string): Promise<void> {
    this.info(message);
  }

  /**
   * A warning: a yellow line on a color terminal, `WARNING: …` in plain text.
   * @lastreviewed null
   */
  warn(message: string): void {
    this.pauser?.pause();
    this.output.write(this.color ? `${paintLine("warn", `! ${message}`, true)}\n` : `WARNING: ${message}\n`);
    this.pauser?.resume();
  }

  /**
   * Report a failed operation. This is the channel that decides the exit code.
   * @lastreviewed null
   */
  error(message: string): void {
    // Record before writing: the count must not depend on output mode or on the write succeeding.
    this.failures?.record(message);
    this.pauser?.pause();
    this.output.write(`${paintLine("error", `ERROR: ${message}`, this.color)}\n`);
    this.pauser?.resume();
  }

  /**
   * Show `message` and wait for Enter (`b6p auth login`'s "Press Enter to open … in your browser..."). Any line
   * answers it. Ctrl-C rejects with {@link PromptCancelledError}; end of input with
   * {@link NonInteractiveInputError}. Not answered by `--yes`: callers skip it then, and ask only when stdin is a
   * terminal.
   *
   * `signal` cancels it too (with {@link PromptCancelledError}, the interface closed): Ctrl-C reaches the process
   * rather than readline when readline's output is not a terminal (`b6p auth login 2>login.log`), and the process's
   * handler aborts the signal.
   * @param message The whole line to show, without a trailing newline
   * @param signal Cancels the prompt when it aborts
   * @lastreviewed null
   */
  async waitForEnter(message: string, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      throw new PromptCancelledError();
    }
    let onAbort: (() => void) | undefined;
    const cancelled = new Promise<never>((_, reject) => {
      onAbort = () => {
        const waiter = this.waiter;
        this.waiter = null;
        this.discardRL();
        const error = new PromptCancelledError();
        waiter?.reject(error);
        reject(error);
      };
      signal?.addEventListener("abort", onAbort, { once: true });
    });
    cancelled.catch(() => undefined);
    try {
      await this.aroundIO(async () => {
        await Promise.race([this.ask(message), cancelled]);
      });
    } finally {
      if (onAbort !== undefined) {
        signal?.removeEventListener("abort", onAbort);
      }
    }
    this.release();
  }

  /**
   * Hand the terminal back: close the readline interface (if any) without treating it as stdin ending, so the
   * terminal leaves raw mode and Ctrl-C reaches the process as SIGINT again. For a command that waits on something
   * other than stdin after its prompts (`b6p auth login` while it polls). A later prompt opens a new interface.
   * @lastreviewed null
   */
  release(): void {
    this.discardRL();
  }

  /** Close the readline interface. Call when the CLI is done. */
  close(): void {
    this.rl?.close();
    this.rl = null;
  }
}
