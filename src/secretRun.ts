import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import type { Readable, Writable } from "node:stream";

/**
 * What a masked value is replaced with in a child's output.
 * @lastreviewed null
 */
export const MASK = "***";

/**
 * The shortest line of a multi-line value that is masked on its own as well (see {@link maskNeedles}).
 * @lastreviewed null
 */
const MIN_LINE_MASK = 4;

/**
 * An environment variable name `b6p secret run` will set: letters, digits and `_`, not starting with a digit. A secret
 * name outside this form is refused, never rewritten (no mangling: the child would read a name nobody chose).
 * @lastreviewed null
 */
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Whether `name` can be used as an environment variable name as it stands.
 * @lastreviewed null
 */
export function isEnvName(name: string): boolean {
  return ENV_NAME.test(name);
}

/**
 * Split `b6p secret run`'s operands into the secret references and the command to run.
 *
 * Commander drops the `--` it stops option parsing at, so where the references end is read from the raw command line:
 * everything after its first `--` is the command, and the operands commander handed over must end with exactly that.
 * @param operands The operands commander gave the action (references then command, `--` removed)
 * @param argv The raw command line (`process.argv`)
 * @returns The references and the command, or `null` when there is no `--`, no command after it, or the two do not
 *   agree
 * @lastreviewed null
 */
export function splitRunArgs(
  operands: readonly string[],
  argv: readonly string[]
): { refs: string[]; command: string[] } | null {
  const dashes = argv.indexOf("--");
  if (dashes < 0) {
    return null;
  }
  const command = argv.slice(dashes + 1);
  if (command.length === 0 || command.length > operands.length) {
    return null;
  }
  const refs = operands.slice(0, operands.length - command.length);
  const tail = operands.slice(operands.length - command.length);
  if (!tail.every((arg, i) => arg === command[i])) {
    return null;
  }
  return { refs: [...refs], command: [...command] };
}

/**
 * The byte strings a child's output is masked for: every value, and each line of a multi-line value that is at least
 * {@link MIN_LINE_MASK} characters long (a program that prints a key line by line still has each line masked). Empty
 * values are left out. Longest first, no repeats.
 * @lastreviewed null
 */
export function maskNeedles(values: readonly string[]): Buffer[] {
  const seen = new Set<string>();
  const add = (text: string): void => {
    if (text.length > 0) {
      seen.add(text);
    }
  };
  for (const value of values) {
    add(value);
    if (/[\r\n]/.test(value)) {
      for (const line of value.split(/\r?\n|\r/)) {
        if (line.length >= MIN_LINE_MASK) {
          add(line);
        }
      }
    }
  }
  return [...seen].map((text) => Buffer.from(text, "utf8")).sort((a, b) => b.length - a.length);
}

/**
 * Replaces every exact byte occurrence of a set of values with {@link MASK} in a stream of chunks, including an
 * occurrence split across chunks.
 *
 * Bytes that could still be the start of a value are held back until the next chunk shows whether they are, so
 * output can lag by less than one value's length; {@link end} releases them. Where values overlap, the longest one
 * that can still match wins: a shorter value is not masked while a longer one it begins might yet complete.
 * @lastreviewed null
 */
export class SecretMasker {
  private readonly byFirstByte = new Map<number, Buffer[]>();
  private readonly mask: Buffer;
  private carry: Buffer = Buffer.alloc(0);

  /**
   * @param values The values to mask (see {@link maskNeedles})
   * @param mask What replaces each one (default {@link MASK})
   * @lastreviewed null
   */
  constructor(values: readonly string[], mask: string = MASK) {
    this.mask = Buffer.from(mask, "utf8");
    for (const needle of maskNeedles(values)) {
      const list = this.byFirstByte.get(needle[0]) ?? [];
      list.push(needle);
      this.byFirstByte.set(needle[0], list);
    }
  }

  /**
   * Mask one chunk. Returns what can be written now; may be empty.
   * @lastreviewed null
   */
  push(chunk: Buffer): Buffer {
    return this.scan(this.carry.length === 0 ? chunk : Buffer.concat([this.carry, chunk]), false);
  }

  /**
   * The stream ended: mask and release whatever was held back.
   * @lastreviewed null
   */
  end(): Buffer {
    const rest = this.carry;
    this.carry = Buffer.alloc(0);
    return rest.length === 0 ? rest : this.scan(rest, true);
  }

  private scan(buf: Buffer, final: boolean): Buffer {
    const out: Buffer[] = [];
    let start = 0;
    let i = 0;
    while (i < buf.length) {
      const candidates = this.byFirstByte.get(buf[i]);
      if (candidates === undefined) {
        i++;
        continue;
      }
      const available = buf.length - i;
      let full = 0;
      let partial = false;
      for (const needle of candidates) {
        if (needle.length <= available) {
          if (full === 0 && buf.compare(needle, 0, needle.length, i, i + needle.length) === 0) {
            // Longest first, so the first full match is the longest.
            full = needle.length;
          }
        } else if (!final && buf.compare(needle, 0, available, i, buf.length) === 0) {
          partial = true;
        }
      }
      if (partial) {
        // A longer value may still complete here: hold everything from i until the next chunk.
        break;
      }
      if (full > 0) {
        out.push(buf.subarray(start, i), this.mask);
        i += full;
        start = i;
        continue;
      }
      i++;
    }
    out.push(buf.subarray(start, i));
    this.carry = final ? Buffer.alloc(0) : Buffer.from(buf.subarray(i));
    return Buffer.concat(out);
  }
}

/**
 * Copy `from` to `to` through a {@link SecretMasker}, honouring `to`'s back-pressure. Resolves once `from` has ended
 * (or closed) and the held-back tail has been written. `to` is never ended: it is the CLI's own stdout or stderr.
 * @lastreviewed null
 */
export function pipeMasked(from: Readable, to: Writable, values: readonly string[]): Promise<void> {
  const masker = new SecretMasker(values);
  return new Promise((resolve) => {
    let done = false;
    const finish = (): void => {
      if (done) {
        return;
      }
      done = true;
      const tail = masker.end();
      if (tail.length > 0) {
        to.write(tail);
      }
      resolve();
    };
    from.on("data", (chunk: Buffer | string) => {
      const masked = masker.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
      if (masked.length > 0 && !to.write(masked)) {
        from.pause();
        to.once("drain", () => from.resume());
      }
    });
    from.once("end", finish);
    from.once("close", finish);
    from.once("error", finish);
  });
}

/**
 * How `b6p secret run` handles each signal while its child runs: `forward` passes it on to the child; `ignore` only
 * keeps b6p alive (so it can wait for the child and pass its exit status through) without passing it on.
 * @lastreviewed null
 */
export type SignalAction = "forward" | "ignore";

/**
 * The signals `b6p secret run` handles while its child runs, and what it does with each.
 *
 * The child is started in b6p's own process group (never detached). When b6p is in its controlling terminal's
 * foreground process group, so is the child, and the terminal delivers Ctrl-C's SIGINT to both: forwarding it as well
 * would make the child see two. SIGINT is then only ignored by b6p. Otherwise a SIGINT was sent to b6p alone (by
 * `kill`, a CI runner, a parent process), so it is forwarded. SIGTERM and SIGHUP are always forwarded (SIGHUP does not
 * exist on Windows).
 * @param platform `process.platform`
 * @param terminalDeliversSigint Whether a terminal's Ctrl-C reaches the child directly ({@link terminalDeliversSigint})
 * @lastreviewed null
 */
export function signalPlan(
  platform: NodeJS.Platform,
  terminalDeliversSigint: boolean
): ReadonlyMap<NodeJS.Signals, SignalAction> {
  const plan = new Map<NodeJS.Signals, SignalAction>([
    ["SIGINT", terminalDeliversSigint ? "ignore" : "forward"],
    ["SIGTERM", "forward"],
  ]);
  if (platform !== "win32") {
    plan.set("SIGHUP", "forward");
  }
  return plan;
}

/**
 * What {@link decideTerminalDelivery} looks at. Each probe is injectable for tests.
 * @lastreviewed null
 */
export interface TerminalProbe {
  /** `process.platform` @lastreviewed null */
  platform: NodeJS.Platform;
  /** Whether each of stdin, stdout and stderr is a terminal @lastreviewed null */
  stdioTTY: readonly boolean[];
  /**
   * `ps -o tpgid= -o pgid= -p <pid>`'s output for b6p, or `null` when it could not be run (POSIX only).
   * @lastreviewed null
   */
  psOutput: string | null;
  /** Whether `/dev/tty` can be opened, i.e. b6p has a controlling terminal (POSIX only) @lastreviewed null */
  devTtyOpens: () => boolean;
}

/**
 * Whether Ctrl-C in a terminal reaches b6p's child directly, decided from the controlling terminal, never from stdin
 * alone (`run … < /dev/null` typed in a terminal still gets the terminal's SIGINT).
 *
 * - POSIX, `ps` answered: true exactly when b6p's process group is its terminal's foreground group (`tpgid == pgid`).
 *   No controlling terminal (`tpgid` -1) or a background job: false.
 * - POSIX, `ps` unavailable: true when b6p has a controlling terminal (`/dev/tty` opens) or any of its stdio is one.
 * - Windows: true when any of its stdio is a console (Ctrl-C goes to every process attached to it).
 * @lastreviewed null
 */
export function decideTerminalDelivery(probe: TerminalProbe): boolean {
  const anyTTY = probe.stdioTTY.some((t) => t);
  if (probe.platform === "win32") {
    return anyTTY;
  }
  if (probe.psOutput !== null) {
    const numbers = probe.psOutput.trim().split(/\s+/).map(Number);
    if (numbers.length === 2 && numbers.every((n) => Number.isInteger(n))) {
      const [tpgid, pgid] = numbers;
      return tpgid > 0 && tpgid === pgid;
    }
  }
  return anyTTY || probe.devTtyOpens();
}

/**
 * The live {@link TerminalProbe} for this process. `ps` is run by absolute path only (`/bin/ps`, `/usr/bin/ps`),
 * never looked up on `PATH`.
 * @lastreviewed null
 */
export function terminalDeliversSigint(): boolean {
  const platform = process.platform;
  let psOutput: string | null = null;
  if (platform !== "win32") {
    const ps = ["/bin/ps", "/usr/bin/ps"].find((candidate) => fs.existsSync(candidate));
    if (ps !== undefined) {
      try {
        psOutput = execFileSync(ps, ["-o", "tpgid=", "-o", "pgid=", "-p", String(process.pid)], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
          timeout: 2_000,
        });
      } catch {
        psOutput = null;
      }
    }
  }
  return decideTerminalDelivery({
    platform,
    stdioTTY: [process.stdin.isTTY === true, process.stdout.isTTY === true, process.stderr.isTTY === true],
    psOutput,
    devTtyOpens: () => {
      try {
        fs.closeSync(fs.openSync("/dev/tty", "r"));
        return true;
      } catch {
        return false;
      }
    },
  });
}

/**
 * Environment names a secret may never be passed under by `b6p secret run` (and web refuses at set time): they make
 * a program run code, load a library or change where it looks for programs. Compared without regard to case.
 * The list is shared with web (campaign process.md, ruling 2026-12-16).
 * @lastreviewed null
 */
export const DENIED_ENV_NAMES: ReadonlySet<string> = new Set([
  "PATH",
  "HOME",
  "SHELL",
  "ENV",
  "BASH_ENV",
  "IFS",
  "CDPATH",
  "PS4",
  "PROMPT_COMMAND",
  "SHELLOPTS",
  "BASHOPTS",
  "TMPDIR",
  "TMP",
  "TEMP",
  "EDITOR",
  "VISUAL",
  "PAGER",
  "BROWSER",
  "GCONV_PATH",
  "LOCPATH",
  "HOSTALIASES",
  "RES_OPTIONS",
  "NLSPATH",
  "JAVA_TOOL_OPTIONS",
  "_JAVA_OPTIONS",
  "JDK_JAVA_OPTIONS",
  "CLASSPATH",
  "PERL5OPT",
  "PERL5LIB",
  "PERLLIB",
  "RUBYOPT",
  "RUBYLIB",
  "GEM_HOME",
  "GEM_PATH",
  "COMSPEC",
  "PATHEXT",
  "PSMODULEPATH",
  "OPENSSL_CONF",
  "OPENSSL_ENGINES",
  "ZDOTDIR",
  "INPUTRC",
  "LESSOPEN",
  "LESSCLOSE",
  "RUSTC_WRAPPER",
  "RUSTFLAGS",
  "GOFLAGS",
  "PHPRC",
  "PHP_INI_SCAN_DIR",
  "MAVEN_OPTS",
  "GRADLE_OPTS",
  "ANT_OPTS",
  "SBT_OPTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "REQUESTS_CA_BUNDLE",
  "CURL_CA_BUNDLE",
  "PERL5DB",
]);

/**
 * Prefixes of environment names a secret may never be passed under (see {@link DENIED_ENV_NAMES}).
 * @lastreviewed null
 */
export const DENIED_ENV_PREFIXES: readonly string[] = [
  "LD_",
  "DYLD_",
  "NODE_",
  "NPM_CONFIG_",
  "YARN_",
  "PYTHON",
  "PIP_",
  "GIT_",
  "SSH_",
  "GNUPG",
  "GPG_",
  "DOCKER_",
  "KUBE",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "CURL_",
  "WGETRC",
  "B6P_",
  "ELECTRON_",
  "DOTNET_",
  "COR_",
  "CORECLR_",
  "MSBUILD",
  "LUA_",
  "XDG_",
  "CARGO_",
  "R_PROFILE",
  "R_ENVIRON",
  "R_LIBS",
];

/**
 * Why `b6p secret run` will not pass a secret under `name`, or `null` when it may.
 *
 * - `invalid`: not an environment variable name (letters, digits, `_`, not starting with a digit); never renamed.
 * - `denied`: on the shared denylist ({@link DENIED_ENV_NAMES}, {@link DENIED_ENV_PREFIXES}), without regard to case.
 * - `inherited`: already set in b6p's own environment (without regard to case on Windows): a secret never replaces
 *   a variable the command would otherwise get, so someone with only write on a project cannot redirect it.
 * @lastreviewed null
 */
export function envNameRefusal(
  name: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform
): "invalid" | "denied" | "inherited" | null {
  if (!isEnvName(name)) {
    return "invalid";
  }
  const upper = name.toUpperCase();
  if (DENIED_ENV_NAMES.has(upper) || DENIED_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix))) {
    return "denied";
  }
  const present =
    platform === "win32"
      ? Object.keys(env).some((key) => key.toUpperCase() === upper && env[key] !== undefined)
      : env[name] !== undefined;
  return present ? "inherited" : null;
}

/**
 * How a child run by {@link runMaskedChild} ended.
 * @lastreviewed null
 */
export interface ChildOutcome {
  /** The child's exit code, or `null` when a signal ended it @lastreviewed null */
  code: number | null;
  /** The signal that ended it, or `null` @lastreviewed null */
  signal: NodeJS.Signals | null;
}

/**
 * The exit code `b6p secret run` ends with: the child's own, or `128 +` the signal's number when a signal ended it
 * (as a shell reports it), `1` when neither is known.
 * @lastreviewed null
 */
export function exitCodeOf(outcome: ChildOutcome): number {
  if (outcome.code !== null) {
    return outcome.code;
  }
  if (outcome.signal !== null) {
    const number = os.constants.signals[outcome.signal];
    return typeof number === "number" ? 128 + number : 1;
  }
  return 1;
}

/**
 * Run `command` with `env`, its stdin inherited and its stdout and stderr passed through a {@link SecretMasker} for
 * `values`. Signals the CLI receives meanwhile are handled as {@link signalPlan} says (a terminal's Ctrl-C is not
 * forwarded: the child has it already). Resolves when the child has exited and its
 * output has been written; rejects only when it could not be started (the error names the program, never `env`).
 *
 * No shell runs the command: it is the program and its arguments, as typed after `--`.
 * @lastreviewed null
 */
export function runMaskedChild(
  command: readonly string[],
  env: NodeJS.ProcessEnv,
  values: readonly string[],
  io: { stdout: Writable; stderr: Writable } = { stdout: process.stdout, stderr: process.stderr }
): Promise<ChildOutcome> {
  return new Promise((resolve, reject) => {
    const [program, ...args] = command;
    const child = spawn(program, args, { env, stdio: ["inherit", "pipe", "pipe"], windowsHide: true });
    const plan = signalPlan(process.platform, terminalDeliversSigint());
    const onSignal = (signal: NodeJS.Signals): void => {
      // An "ignore" signal still has this listener, which is what keeps b6p from exiting on it.
      if (plan.get(signal) === "forward" && child.exitCode === null && child.signalCode === null) {
        child.kill(signal);
      }
    };
    for (const signal of plan.keys()) {
      process.on(signal, onSignal);
    }
    const stopForwarding = (): void => {
      for (const signal of plan.keys()) {
        process.removeListener(signal, onSignal);
      }
    };
    const piped = Promise.all([
      pipeMasked(child.stdout, io.stdout, values),
      pipeMasked(child.stderr, io.stderr, values),
    ]);
    child.once("error", (err: NodeJS.ErrnoException) => {
      stopForwarding();
      // Only the program and the error code: the error object also carries the spawn arguments.
      reject(new Error(`Could not start ${program}: ${err.code ?? err.message}.`));
    });
    child.once("exit", (code, signal) => {
      stopForwarding();
      void piped.then(() => resolve({ code, signal }));
    });
  });
}
