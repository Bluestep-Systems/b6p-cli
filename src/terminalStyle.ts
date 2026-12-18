import { styleText } from "node:util";

// How b6p's reports look in a terminal: blocks, each with a blank line before it, a short heading and one fact per
// line, as the AI Dev Kit bootstrap prints them. Pure functions: `CliPrompt.block` writes what they return.

/**
 * What a line says about its fact: `ok` (a green check), `warn` (a yellow line), `error` (a red line), or `plain`.
 * @lastreviewed null
 */
export type Tone = "ok" | "warn" | "error" | "plain";

/**
 * One fact in a {@link Block}.
 * @lastreviewed null
 */
export interface BlockLine {
  tone: Tone;
  text: string;
  /** Lines under it, indented: what it consists of, or what to do about it. */
  details?: string[];
  /**
   * Set on a line that must reach the user in every mode: under `--json`, where blocks are not shown, this is printed
   * on stderr as one `WARNING:` line.
   */
  alert?: string;
}

/**
 * A part of a report. `heading: null` is a short answer with no heading of its own. `turn` marks the block before a
 * question: on a color terminal it gets a rule and a highlighted heading, so a wait for an answer is not missed.
 * @lastreviewed null
 */
export interface Block {
  heading: string | null;
  lines: BlockLine[];
  turn?: boolean;
}

const MARKS: Record<Tone, string> = { ok: "✓ ", warn: "! ", error: "X ", plain: "" };
const RULE = "=".repeat(60);

type Format = Parameters<typeof styleText>[0];

function paint(format: Format, text: string, color: boolean): string {
  // The caller decided on color (colorEnabled), so Node's own stream check is off.
  return color ? styleText(format, text, { validateStream: false }) : text;
}

/**
 * Whether b6p may use color: both output streams are terminals, and nobody asked for plain text (`NO_COLOR`, a CI
 * runner's `CI`, a terminal that calls itself `dumb`). An empty `NO_COLOR` counts as not set (no-color.org).
 * @param vars The process's environment variables
 * @lastreviewed null
 */
export function colorEnabled(vars: NodeJS.ProcessEnv, stdoutIsTTY: boolean, stderrIsTTY: boolean): boolean {
  const ci = vars.CI !== undefined && vars.CI !== "" && vars.CI !== "false" && vars.CI !== "0";
  return stdoutIsTTY && stderrIsTTY && !vars.NO_COLOR && !ci && vars.TERM !== "dumb";
}

/**
 * A whole line in its tone's color: warnings and errors, in a block or outside one.
 * @lastreviewed null
 */
export function paintLine(tone: "warn" | "error", text: string, color: boolean): string {
  return paint(tone === "warn" ? "yellow" : "red", text, color);
}

/**
 * A line that carries its own mark (`✓ Signed in to …`, `! First copy …`), colored by that mark; any other text as
 * it is.
 * @lastreviewed null
 */
export function paintMarked(text: string, color: boolean): string {
  if (text.startsWith(MARKS.ok)) {
    return paint("green", "✓", color) + text.slice(1);
  }
  return text.startsWith(MARKS.warn) ? paintLine("warn", text, color) : text;
}

function renderLine(line: BlockLine, color: boolean): string[] {
  const mark = MARKS[line.tone];
  const text =
    line.tone === "error" ? paintLine("error", mark + line.text, color) : paintMarked(mark + line.text, color);
  const indent = " ".repeat(2 + mark.length);
  return [`  ${text}`, ...(line.details ?? []).map((d) => indent + d)];
}

/**
 * A block as text: a blank line, the heading, then its lines (and a blank line before the question a `turn` block
 * leads to). Without `color` it is plain text, with no rule.
 * @lastreviewed null
 */
export function renderBlock(block: Block, color: boolean): string {
  const out = [""];
  if (block.heading !== null && block.turn) {
    const heading = `YOUR TURN - ${block.heading}`;
    out.push(...(color ? [paint("yellow", RULE, color)] : []), paint(["black", "bgYellow"], heading, color), "");
  } else if (block.heading !== null) {
    out.push(paint("cyan", block.heading, color));
  }
  const end = block.turn ? [""] : [];
  return [...out, ...block.lines.flatMap((l) => renderLine(l, color)), ...end].join("\n") + "\n";
}
