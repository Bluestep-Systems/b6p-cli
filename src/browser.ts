import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

/**
 * What decides whether `b6p auth login` offers to open a browser: the platform, the environment, whether stdin is a
 * terminal (someone is there to press Enter), and how to tell whether a file exists (for the trusted openers).
 * @lastreviewed null
 */
export interface BrowserEnvironment {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  stdinIsTTY: boolean;
  /**
   * Whether `file` exists as a regular file. Defaults to the file system.
   * @lastreviewed null
   */
  exists?: (file: string) => boolean;
}

/**
 * Why b6p will not open a browser, or `null` when it may (gh's rules, design §1.2):
 * - `no-browser`: `--no-browser` was passed;
 * - `ssh`: b6p runs over SSH (`SSH_CONNECTION` or `SSH_TTY`), so a browser would open on the wrong computer;
 * - `no-display`: Linux (or another Unix) with neither `DISPLAY` nor `WAYLAND_DISPLAY`, and no `BROWSER` set;
 * - `no-opener`: no opener in a trusted place ({@link browserCommand});
 * - `no-tty`: stdin is not a terminal, so nobody can press Enter (an agent, a pipe).
 * @lastreviewed null
 */
export type BrowserBlocker = "no-browser" | "ssh" | "no-display" | "no-opener" | "no-tty";

/**
 * Whether `b6p auth login` may offer to open the browser, and if not, why.
 * @param e The platform, environment and stdin
 * @param noBrowser `--no-browser` was passed
 * @lastreviewed null
 */
export function browserBlocker(e: BrowserEnvironment, noBrowser: boolean): BrowserBlocker | null {
  if (noBrowser) {
    return "no-browser";
  }
  if (nonEmpty(e.env.SSH_CONNECTION) || nonEmpty(e.env.SSH_TTY)) {
    return "ssh";
  }
  if (
    e.platform !== "darwin" &&
    e.platform !== "win32" &&
    !nonEmpty(e.env.DISPLAY) &&
    !nonEmpty(e.env.WAYLAND_DISPLAY) &&
    !nonEmpty(e.env.BROWSER)
  ) {
    return "no-display";
  }
  if (browserCommand(e, "https://example.invalid/device") === null) {
    return "no-opener";
  }
  if (!e.stdinIsTTY) {
    return "no-tty";
  }
  return null;
}

/**
 * Where b6p looks for `xdg-open` on Linux and other Unixes: system folders only, never `PATH` or the current folder.
 * @lastreviewed null
 */
export const TRUSTED_UNIX_DIRS = ["/usr/bin", "/bin", "/usr/local/bin", "/run/current-system/sw/bin"] as const;

/**
 * The command that opens `url` in the person's browser, always by absolute path and never through a shell, so a
 * file in the current folder (a checkout) or on `PATH` can never be run in its place:
 * - `$BROWSER`, when it is an absolute path to a file that exists (a bare name is ignored);
 * - macOS: `/usr/bin/open`;
 * - Windows: `%SystemRoot%\System32\rundll32.exe url.dll,FileProtocolHandler <url>` (`SystemRoot` when it is an
 *   absolute path, else `C:\Windows`);
 * - elsewhere: `xdg-open` from {@link TRUSTED_UNIX_DIRS}.
 * `null` when there is none; b6p then prints the address instead.
 * @lastreviewed null
 */
export function browserCommand(e: BrowserEnvironment, url: string): { command: string; args: string[] } | null {
  const exists = e.exists ?? isFile;
  const custom = e.env.BROWSER;
  if (custom !== undefined && nonEmpty(custom)) {
    const absolute = e.platform === "win32" ? path.win32.isAbsolute(custom) : path.posix.isAbsolute(custom);
    if (absolute && exists(custom)) {
      return { command: custom, args: [url] };
    }
  }
  if (e.platform === "win32") {
    const root = e.env.SystemRoot ?? e.env.SYSTEMROOT;
    const base = root !== undefined && /^[A-Za-z]:\\/.test(root) ? root.replace(/\\+$/, "") : "C:\\Windows";
    return { command: path.win32.join(base, "System32", "rundll32.exe"), args: ["url.dll,FileProtocolHandler", url] };
  }
  if (e.platform === "darwin") {
    return exists("/usr/bin/open") ? { command: "/usr/bin/open", args: [url] } : null;
  }
  for (const dir of TRUSTED_UNIX_DIRS) {
    const candidate = path.posix.join(dir, "xdg-open");
    if (exists(candidate)) {
      return { command: candidate, args: [url] };
    }
  }
  return null;
}

function isFile(file: string): boolean {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/**
 * Open `url` in the browser. Resolves once the opener has handed it over (exited 0, or still running after a few
 * seconds, as a browser started directly through `$BROWSER` does); rejects with what went wrong otherwise.
 * @lastreviewed null
 */
export function openBrowser(url: string, e: BrowserEnvironment): Promise<void> {
  const opener = browserCommand(e, url);
  if (opener === null) {
    return Promise.reject(new Error("no browser opener was found in a trusted location"));
  }
  const { command, args } = opener;
  const platform = e.platform;
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const settle = (error?: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      if (error === undefined) {
        resolve();
      } else {
        reject(error);
      }
    };
    const child = spawn(command, args, { stdio: "ignore", detached: platform !== "win32", windowsHide: true });
    const timer = setTimeout(() => {
      child.unref();
      settle();
    }, 3_000);
    child.once("error", (err) => settle(err));
    child.once("exit", (code) => {
      settle(code === 0 ? undefined : new Error(`${command} exited with code ${code ?? "unknown"}`));
    });
  });
}

function nonEmpty(value: string | undefined): boolean {
  return value !== undefined && value.trim() !== "";
}
