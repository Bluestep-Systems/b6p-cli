import { Err } from "@bluestep-systems/b6p-core";
import { withCore } from "./context";

/**
 * The helper's own arguments when this run is an MCP client calling b6p as its header helper, else `null`:
 * `b6p auth mcp-headers [--url <u>]`, the command Claude Code's `headersHelper` and Codex's `http_headers_helper`
 * are configured with. It is that run when the first two words that are not flags are `auth` and `mcp-headers`,
 * whatever flags stand before or between them (`b6p --json auth mcp-headers`, `b6p --help auth mcp-headers`), so
 * every spelling Commander would route to the command reaches this protected path instead, before Commander and
 * before `main()`'s stdout handler, and nothing else can print or set the exit code. There, {@link mcpHeadersArgsVerdict}
 * answers a help or version flag with fixed help and refuses any other argument but `--url` (root flags included), so
 * neither prints the token. b6p's root flags take no value, so no flag's value can be mistaken for a word. The arguments
 * are the ones after `mcp-headers`.
 * @param argv `process.argv`
 * @lastreviewed null
 */
export function mcpHeadersHelperArgs(argv: readonly string[]): string[] | null {
  const words: number[] = [];
  for (let i = 2; i < argv.length && words.length < 2; i++) {
    if (!argv[i].startsWith("-")) {
      words.push(i);
    }
  }
  if (words.length === 2 && argv[words[0]] === "auth" && argv[words[1]] === "mcp-headers") {
    return argv.slice(words[1] + 1);
  }
  return null;
}

/**
 * The arguments of an `auth mcp-headers` run on either side of its command words: `leading`, everything before or
 * between `auth` and `mcp-headers` (root flags), and `trailing`, everything after `mcp-headers` (the helper's own,
 * {@link mcpHeadersHelperArgs}); `null` when the run is not one.
 * @param argv `process.argv`
 * @lastreviewed null
 */
export function mcpHeadersSplitArgs(argv: readonly string[]): { leading: string[]; trailing: string[] } | null {
  const trailing = mcpHeadersHelperArgs(argv);
  if (trailing === null) {
    return null;
  }
  const leading = argv.slice(2, argv.length - trailing.length).filter((arg) => arg !== "auth" && arg !== "mcp-headers");
  return { leading, trailing };
}

/** A person asking what the command is: answered with {@link MCP_HEADERS_HELP}, never the token. @lastreviewed null */
const HELP_FLAGS: ReadonlySet<string> = new Set(["-h", "--help", "-V", "--version"]);

/**
 * Whether the helper may go on to the token. `"help"` when any argument, on either side, asks for help or the version
 * (a person or an agent reading about the command must never be handed the token). `"unexpected"` when anything stands
 * before or between the command words (root flags included), or anything after them is not `--url <u>` or
 * `--url=<u>`: the documented helper lines pass nothing else, so the helper fails closed. Else `"ok"`. A repeated or
 * valueless `--url` is `"ok"` here and refused by {@link mcpHeadersUrlArg}, which reads the same `trailing` list.
 * @param leading the arguments before or between `auth` and `mcp-headers`
 * @param trailing the arguments after `mcp-headers`
 * @lastreviewed null
 */
export function mcpHeadersArgsVerdict(
  leading: readonly string[],
  trailing: readonly string[]
): "ok" | "help" | "unexpected" {
  if ([...leading, ...trailing].some((arg) => HELP_FLAGS.has(arg))) {
    return "help";
  }
  if (leading.length > 0) {
    return "unexpected";
  }
  for (let i = 0; i < trailing.length; i++) {
    const arg = trailing[i];
    if (arg === "--url") {
      i++;
    } else if (!arg.startsWith("--url=")) {
      return "unexpected";
    }
  }
  return "ok";
}

/**
 * What `--help` (or `--version`) prints for `auth mcp-headers`, on stdout, with exit `0`. Fixed text: the token store
 * is never opened for it.
 * @lastreviewed null
 */
export const MCP_HEADERS_HELP =
  "Usage: b6p auth mcp-headers [--url <mcp-url>]\n" +
  "\n" +
  "Prints the gateway MCP's Authorization header for an MCP client's header helper (Claude Code's headersHelper,\n" +
  "Codex's http_headers_helper). It is not for people or agents to run: its output is your token.\n" +
  "To check the connection, run `b6p auth status --check`.\n";

/**
 * The `--url` the helper was given (`--url <u>` or `--url=<u>`), `null` for none, or `"invalid"` when it was
 * given twice or without a value. Every other argument is ignored here; {@link mcpHeadersArgsVerdict} has already
 * answered help and refused anything the helper does not take, from the same list.
 * @param args the arguments after `auth mcp-headers`
 * @lastreviewed null
 */
export function mcpHeadersUrlArg(args: readonly string[]): string | null | "invalid" {
  let url: string | null = null;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    let value: string | undefined;
    if (arg === "--url") {
      value = args[i + 1];
      i++;
      if (value === undefined) {
        return "invalid";
      }
    } else if (arg.startsWith("--url=")) {
      value = arg.slice("--url=".length);
    } else {
      continue;
    }
    if (url !== null) {
      return "invalid";
    }
    url = value;
  }
  return url;
}

/**
 * The fixed stderr lines, one per way the helper can fail. None quotes an error message, an argument or the
 * environment, so none can carry the token or a URL with credentials in it. (Claude Code and Codex show none of
 * this to the user; it is for a person running the helper by hand. `b6p auth status --check` says why.)
 * @lastreviewed null
 */
export const MCP_HEADERS_LINES = {
  tty: "b6p auth mcp-headers is for an MCP client (Claude Code's headersHelper, Codex's http_headers_helper); nothing was printed to a terminal.\n",
  badArgs: "b6p auth mcp-headers: --url was given twice or without a value; nothing was printed.\n",
  unexpected:
    "b6p auth mcp-headers: it takes only --url <mcp-url>; nothing was printed. See b6p auth mcp-headers --help.\n",
  twoUrls: "b6p auth mcp-headers: --url and CLAUDE_CODE_MCP_SERVER_URL name different servers; nothing was printed.\n",
  offOrigin:
    "b6p auth mcp-headers: the MCP server is not b6p's gateway (or its URL is not a URL); b6p's token is given only for the gateway.\n",
  signedOut: "b6p auth mcp-headers: b6p has no token; run `b6p auth login` (or `b6p auth set`) in your own terminal.\n",
  malformed:
    "b6p auth mcp-headers: the stored token is not a platform token (b6p_g_, b6p_t_ or b6pt_); run `b6p auth login`, or `b6p auth set` and paste the whole token.\n",
  failed: "b6p auth mcp-headers: the header could not be made; run `b6p auth status --check`.\n",
  stdoutFailed: "b6p auth mcp-headers: the header could not be written to stdout.\n",
} as const;

/**
 * A writable the helper writes to: `process.stdout` and `process.stderr` satisfy it.
 * @lastreviewed null
 */
export interface McpHelperStream {
  isTTY?: boolean;
  write(text: string, callback: (err?: Error | null) => void): unknown;
  on(event: "error", listener: (err: Error) => void): unknown;
}

/**
 * The slice of `process` the helper uses, injectable for tests.
 * @lastreviewed null
 */
export interface McpHelperProcess {
  argv: readonly string[];
  env: NodeJS.ProcessEnv;
  stdout: McpHelperStream;
  stderr: McpHelperStream;
  on(event: "unhandledRejection" | "uncaughtException", listener: () => void): unknown;
  exit(code: 0 | 1): void;
}

/**
 * Core's `core.gateway.mcpHeaders`, run in a core session of its own.
 * @lastreviewed null
 */
export type McpHeadersSource = (options: { url?: string }) => Promise<{ Authorization: string }>;

function write(stream: McpHelperStream, text: string): Promise<void> {
  return new Promise((resolve, reject) => {
    stream.write(text, (err) => (err ? reject(err) : resolve()));
  });
}

/**
 * The fixed line for an error from {@link McpHeadersSource}. The error's own message is never used.
 * @lastreviewed null
 */
export function mcpHeadersFailureLine(err: unknown): string {
  if (err instanceof Err.GatewayConfigError) {
    return MCP_HEADERS_LINES.offOrigin;
  }
  if (err instanceof Err.GatewayAuthError) {
    return err.reason === "token-missing"
      ? MCP_HEADERS_LINES.signedOut
      : err.reason === "token-malformed"
        ? MCP_HEADERS_LINES.malformed
        : MCP_HEADERS_LINES.failed;
  }
  return MCP_HEADERS_LINES.failed;
}

/**
 * Run one `b6p auth mcp-headers` call from an MCP client, before Commander parses anything: print the
 * `Authorization` header for the gateway's `/mcp` as one JSON object (`{"Authorization":"Bearer …"}`), what
 * Claude Code's `headersHelper` and Codex's `http_headers_helper` read, and exit `0`. The header is core's
 * (`core.gateway.mcpHeaders`: the stored token, offline, the URL held to the gateway's origin).
 *
 * A help or version flag anywhere on the line prints {@link MCP_HEADERS_HELP} and exits `0`, before anything else:
 * the token store is never opened.
 *
 * Refused, with one fixed line on stderr, exit `1` and nothing on stdout:
 * - any argument but `--url <u>` after `mcp-headers`, root flags included (before the token store is opened);
 * - stdout is a terminal (checked first, before the token store is opened), so a person or an agent's shell
 *   cannot put the token on a screen by running it;
 * - the server URL (`CLAUDE_CODE_MCP_SERVER_URL`, which Claude Code sets, or `--url`) is not on the gateway's
 *   origin, or the two name different servers. With neither, the gateway is assumed (Codex passes no URL);
 * - b6p is signed out, or the stored value is not a token;
 * - anything else, including an uncaught exception. Never `{}` with exit `0`: that
 *   would connect unauthenticated.
 * A failing stdout write (a closed pipe, a full disk) exits `1` too, with its own fixed line when stderr can take it. An unhandled rejection (core's background cache hydration) is ignored: the
 * outcome is the header's alone. The token is never written anywhere but stdout.
 * @param source `core.gateway.mcpHeaders`, run inside a core session
 * @param args the arguments after `mcp-headers` (default: {@link mcpHeadersHelperArgs} of `proc.argv`)
 * @lastreviewed null
 */
export async function runMcpHeadersHelper(
  source: McpHeadersSource,
  args?: readonly string[],
  proc: McpHelperProcess = process
): Promise<void> {
  let done = false;
  const finish = (line: string | null, code: 0 | 1): void => {
    if (done) {
      return;
    }
    done = true;
    if (line === null) {
      proc.exit(code);
      return;
    }
    try {
      proc.stderr.write(line, () => proc.exit(code));
    } catch {
      proc.exit(code);
    }
  };
  proc.stdout.on("error", () => finish(MCP_HEADERS_LINES.stdoutFailed, 1));
  proc.stderr.on("error", () => proc.exit(1));
  // Core's caches hydrate in the background as the SDK is built; one that fails has nothing to do with the header,
  // so it is swallowed (never printed: its text is not ours to vouch for). The header's own failure is caught below.
  proc.on("unhandledRejection", () => {});
  proc.on("uncaughtException", () => finish(MCP_HEADERS_LINES.failed, 1));

  const split = mcpHeadersSplitArgs(proc.argv);
  const trailing = args ?? split?.trailing ?? [];
  const verdict = mcpHeadersArgsVerdict(split?.leading ?? [], trailing);
  if (verdict === "help") {
    try {
      await write(proc.stdout, MCP_HEADERS_HELP);
    } catch {
      finish(MCP_HEADERS_LINES.stdoutFailed, 1);
      return;
    }
    finish(null, 0);
    return;
  }
  if (verdict === "unexpected") {
    finish(MCP_HEADERS_LINES.unexpected, 1);
    return;
  }
  if (proc.stdout.isTTY === true) {
    finish(MCP_HEADERS_LINES.tty, 1);
    return;
  }
  const flag = mcpHeadersUrlArg(trailing);
  if (flag === "invalid") {
    finish(MCP_HEADERS_LINES.badArgs, 1);
    return;
  }
  // Present but empty is still given: core refuses it as not a URL (fail closed).
  const fromEnv = proc.env.CLAUDE_CODE_MCP_SERVER_URL;
  if (fromEnv !== undefined && flag !== null && fromEnv !== flag) {
    finish(MCP_HEADERS_LINES.twoUrls, 1);
    return;
  }
  const url = fromEnv ?? flag ?? undefined;
  let headers: { Authorization: string };
  try {
    headers = await source(url === undefined ? {} : { url });
  } catch (err) {
    finish(mcpHeadersFailureLine(err), 1);
    return;
  }
  try {
    await write(proc.stdout, JSON.stringify({ Authorization: headers.Authorization }) + "\n");
  } catch {
    finish(MCP_HEADERS_LINES.stdoutFailed, 1);
    return;
  }
  finish(null, 0);
}

/**
 * `core.gateway.mcpHeaders` in a core session of its own, for the helper: `quiet`, so no spinner; `silent`, so
 * core writes no log line or progress (a warning about a malformed cache entry or stored credential never reaches
 * stderr); and no root flags, so no prompt or JSON body.
 * @lastreviewed null
 */
export function mcpHeadersWithCore(options: { url?: string }): Promise<{ Authorization: string }> {
  return withCore({ quiet: true, silent: true }, (ctx) => ctx.core.gateway.mcpHeaders(options));
}
