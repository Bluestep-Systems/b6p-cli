import type {
  GatewayLoginResult,
  GatewayLogoutResult,
  GatewayRenewResult,
  GatewayRevokeProblem,
  GatewaySignInAccount,
  GatewaySignInStatus,
} from "@bluestep-systems/b6p-core";
import type { BrowserBlocker } from "./browser";
import { detectShellDialect, shellQuote, type ShellDialect } from "./pushOutcome";
import type { Block, BlockLine } from "./terminalStyle";

/**
 * The wording of `b6p auth login`, `logout`, `refresh`, `status` and the renewal before gateway commands, as pure
 * functions over core's results (`core.gateway.signIn`), so every line has a test. What happened is core's; how it
 * reads in a terminal, and what to run next, is here. Modelled line by line on `gh auth login` (design §1), in the
 * site's words: "sign in", never "log in", in prose.
 *
 * Nothing here ever sees a secret: core's results describe the token (prefix, name, id), never carry it.
 * @lastreviewed null
 */

/**
 * Lines to show: `info` on stderr in human mode only, `notice` on stderr in every mode (`--json` included: the code
 * and the page must reach a person whatever the mode), `warn` as warnings.
 * @lastreviewed null
 */
export interface SignInLines {
  notice: string[];
  info: string[];
  warn: string[];
}

function lines(partial: Partial<SignInLines>): SignInLines {
  return { notice: partial.notice ?? [], info: partial.info ?? [], warn: partial.warn ?? [] };
}

/**
 * The host of a gateway URL, for prose (`gateway.bluestep.net`); the input itself when it is not a URL.
 * @lastreviewed null
 */
export function hostOf(url: string | null | undefined): string {
  if (url === null || url === undefined) {
    return "the gateway";
  }
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/**
 * The date part of an ISO time (`2027-03-05`), or the input when it is not one.
 * @lastreviewed null
 */
export function dateOf(iso: string): string {
  return /^\d{4}-\d{2}-\d{2}T/.test(iso) ? iso.slice(0, 10) : iso;
}

/**
 * Who, for prose: the sign-in name (usually an email address), or `null` when the gateway did not say.
 * @lastreviewed null
 */
function who(account: GatewaySignInAccount | null): string | null {
  return account === null ? null : account.login;
}

/**
 * `--hostname <host>` as the gateway URL to use: `gateway.example.com` becomes `https://gateway.example.com`; a
 * full `https://` (or `http://`) URL is kept as its origin. `null` when it is not usable.
 * @lastreviewed null
 */
export function hostnameToGatewayUrl(input: string): string | null {
  const raw = input.trim();
  if (raw === "") {
    return null;
  }
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    return null;
  }
  if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") {
    return null;
  }
  if (url.pathname !== "/" && url.pathname !== "") {
    return null;
  }
  return url.origin;
}

/**
 * The lines that hand the person the code (design §1.1, §1.2). `blocker` is why b6p will not open a browser, or
 * `null` when it will ask for Enter first (that prompt is the caller's: {@link pressEnterLine}).
 * @lastreviewed null
 */
export function codeLines(userCode: string, verificationUri: string, blocker: BrowserBlocker | null): string[] {
  const first = `! First copy your one-time code: ${userCode}`;
  if (blocker === null) {
    return [first];
  }
  return [first, "Open this URL in a browser on any device to continue:", `  ${verificationUri}`];
}

/**
 * The Enter prompt, gh's wording with the gateway's host.
 * @lastreviewed null
 */
export function pressEnterLine(verificationUri: string): string {
  return `Press Enter to open ${hostOf(verificationUri)} in your browser...`;
}

/**
 * What to say when the browser could not be opened (gh's wording); b6p keeps waiting.
 * @lastreviewed null
 */
export function browserFailedLines(verificationUri: string, error: unknown): string[] {
  const why = error instanceof Error ? error.message : String(error);
  return [
    `! Failed opening a web browser at ${verificationUri}`,
    `  ${why}`,
    "  Please try entering the URL in your browser manually",
  ];
}

/**
 * The spinner's label while b6p waits for the browser.
 * @lastreviewed null
 */
export function waitingLabel(expiresAt: string, now = Date.now()): string {
  const minutes = Math.max(1, Math.round((Date.parse(expiresAt) - now) / 60_000));
  const left = Number.isNaN(minutes) ? "" : ` (expires in ${minutes} minute${minutes === 1 ? "" : "s"})`;
  return `Waiting for you to approve in the browser${left}…`;
}

/**
 * Why a token was not revoked, as the end of a sentence.
 * @lastreviewed null
 */
function revokeProblemText(problem: GatewayRevokeProblem, host: string): string {
  switch (problem) {
    case "pasted":
      return "it was pasted with `b6p auth set`, so it may be in use elsewhere";
    case "other-gateway":
      return "another gateway made it, and b6p only sends a token to the gateway that made it";
    case "unreachable":
      return `b6p couldn't reach ${host}`;
    case "already-gone":
      return "the gateway no longer takes it (it expired or was revoked)";
    case "scope-missing":
      return "it lacks the tokens:self scope, so it may not revoke itself";
    case "failed":
      return "the gateway refused";
    default:
      return assertNever(problem);
  }
}

function assertNever(value: never): never {
  throw new Error(`Unhandled value: ${String(value)}`);
}

/**
 * What a finished sign-in says (design §1.1, §1.3, §1.4).
 * @lastreviewed null
 */
export function loginLines(result: GatewayLoginResult): SignInLines {
  const host = hostOf(result.gateway);
  const as = who(result.account);
  const notice: string[] = [as === null ? `✓ Signed in to ${host}` : `✓ Signed in to ${host} as ${as}`];
  const warn: string[] = [];
  const replaced = result.replaced;
  let stored = `✓ Token "${result.alias}" stored.`;
  if (replaced !== null && replaced.method === "login" && replaced.revoked) {
    const before = who(replaced.account);
    if (before !== null && as !== null && before.toLowerCase() !== as.toLowerCase()) {
      warn.push(
        `This replaces ${before} on this computer; that account's token${replaced.alias === null ? "" : ` "${replaced.alias}"`} was revoked.`
      );
    } else {
      stored = `✓ Token "${result.alias}" stored; the one it replaces was revoked.`;
    }
  }
  notice.push(stored);
  if (result.expiresAt === null) {
    notice.push("  It never expires.");
  } else if (result.refreshable) {
    notice.push(`  It expires ${dateOf(result.expiresAt)} and renews itself while you use b6p.`);
  } else {
    notice.push(`  It expires ${dateOf(result.expiresAt)}.`);
  }
  if (replaced !== null && replaced.method === "pasted") {
    notice.push("  The pasted token it replaces was not revoked: revoke it on My Account if nothing else uses it.");
  } else if (
    replaced !== null &&
    !replaced.revoked &&
    replaced.problem !== null &&
    replaced.problem !== "already-gone"
  ) {
    const name = replaced.alias === null ? "The token it replaces" : `The token it replaces ("${replaced.alias}")`;
    warn.push(
      `${name} was not revoked: ${revokeProblemText(replaced.problem, host)}. It stays live until it expires or you revoke it on My Account.`
    );
  }
  return lines({ notice, warn });
}

/**
 * What an already-stored token makes `b6p auth login` ask first (design §1.3): the lines that say what is stored,
 * the question, and its default answer. `null` when nothing is stored.
 * @lastreviewed null
 */
export function alreadySignedIn(
  status: GatewaySignInStatus
): { lines: string[]; question: string; defaultYes: boolean } | null {
  if (!status.signedIn) {
    return null;
  }
  if (status.method === "login") {
    const host = hostOf(status.signedInGateway);
    const as = who(status.account);
    const expiry = status.expiresAt === null ? "never expires" : `expires ${dateOf(status.expiresAt)}`;
    return {
      lines: [
        as === null ? `You're signed in to ${host}` : `You're signed in to ${host} as ${as}`,
        `(token "${status.alias ?? "unnamed"}", ${expiry}).`,
      ],
      question: "? Sign in again? This replaces that token on this computer.",
      defaultYes: false,
    };
  }
  return {
    lines: [`You're signed in to ${hostOf(status.gateway)} with a pasted token (stored with \`b6p auth set\`).`],
    question: "? Replace it with a browser sign-in?",
    defaultYes: true,
  };
}

/**
 * What `b6p auth logout` says (design §1.6). gh's exit code: 0 whenever the token is forgotten, revoked or not.
 * @param gateway The configured gateway, for a pasted token's host
 * @lastreviewed null
 */
export function logoutLines(result: GatewayLogoutResult, gateway: string | null): SignInLines {
  if (!result.wasSignedIn) {
    return lines({ notice: ["Not signed in; there was nothing to sign out of."] });
  }
  const host = hostOf(gateway);
  const as = who(result.account);
  const notice: string[] = [];
  const warn: string[] = [];
  const signedOutOf = as === null ? `✓ Signed out of ${host}.` : `✓ Signed out of ${host} (${as}).`;
  if (result.revoked) {
    notice.push(signedOutOf);
    notice.push(
      result.method === "pasted"
        ? "  The pasted token was revoked."
        : `  Token${result.alias === null ? "" : ` "${result.alias}"`} revoked.`
    );
  } else if (result.problem === "pasted") {
    notice.push("✓ Signed out on this computer.");
    notice.push(
      "  The pasted token is still live; revoke it on My Account if nothing else uses it, or sign out with `b6p auth logout --revoke`."
    );
  } else if (result.problem === "unreachable") {
    warn.push(`Couldn't reach ${host} to revoke it: it stays live until it expires or you revoke it on My Account.`);
    notice.push("✓ Signed out on this computer.");
  } else if (result.problem === "already-gone") {
    notice.push(signedOutOf);
    notice.push("  The token had already expired or been revoked.");
  } else if (result.problem !== null) {
    warn.push(
      `The token was not revoked: ${revokeProblemText(result.problem, host)}. It stays live until it expires or you revoke it on My Account.`
    );
    notice.push("✓ Signed out on this computer.");
  }
  if (!result.forgotten) {
    warn.push(
      "Another b6p stored a different token while this one signed out; that token was left as it is (`b6p auth status`)."
    );
  }
  return lines({ notice, warn });
}

/**
 * What `b6p auth status --check` learned about the stored token from the gateway: its own row, or `null` when it may
 * not read it (that needs `tokens:self`).
 * @lastreviewed null
 */
export type LiveToken = { alias: string; expiresAt: string | null; refreshable: boolean } | null;

/**
 * The sign-in block of `b6p auth status` (design §1.7): the gateway, then one line per fact about the stored token.
 * Offline it is what b6p stored; after `--check`, the gateway's own answer (`live`) is used for the name and the
 * expiry, so the token is described once.
 * @param live The token's row from `--check`; `undefined` when the gateway was not asked or could not say
 * @param dialect How to quote the alias in the printed rotate command: it may hold any punctuation
 * @lastreviewed null
 */
export function statusBlock(
  status: GatewaySignInStatus,
  live?: LiveToken,
  dialect: ShellDialect = detectShellDialect()
): Block {
  const heading = `Gateway - ${hostOf(status.gateway)}`;
  if (!status.signedIn) {
    const details = ["Run `b6p auth login` (or `b6p auth set` with a token from My Account)."];
    return { heading, lines: [{ tone: "error", text: "Not signed in.", details }] };
  }
  const pasted = status.method === "pasted";
  const as = who(status.account);
  const alias = live?.alias ?? status.alias;
  const masked = status.tokenPrefix === null ? "(not a platform token)" : `${status.tokenPrefix}************`;
  const details = [`Token:   ${masked}${alias === null ? "" : ` "${alias}"`}`];
  const text = pasted
    ? "Token stored (pasted with `b6p auth set`)"
    : `Signed in${as === null ? "" : ` as ${as}`} (browser sign-in)`;
  const lines: BlockLine[] = [{ tone: "ok", text, details }];
  if (!pasted && status.scopes !== null) {
    details.push(`Scopes:  ${status.scopes.join(", ")}`);
  }
  const expires = (iso: string | null, rest: string): string =>
    `Expires: ${iso === null ? "never" : dateOf(iso)}${rest}`;
  const renews = "; renews itself while you use b6p";
  if (live) {
    if (!live.refreshable) {
      details.push(expires(live.expiresAt, "; not refreshable"));
    } else if (pasted) {
      details.push(
        expires(live.expiresAt, "; refreshable"),
        `For a new expiry: \`b6p auth token rotate --tokenid ${shellQuote(live.alias, dialect)} --days 90\``
      );
    } else {
      details.push(expires(live.expiresAt, live.expiresAt === null ? "" : renews));
    }
  } else if (pasted) {
    if (live === null) {
      details.push("Expires: unknown (reading it needs the tokens:self scope)");
    }
  } else if (status.expiresAt !== null && status.expired === true) {
    lines.push({
      tone: "error",
      text: `Expired ${dateOf(status.expiresAt)}. Run \`b6p auth login\` to sign in again.`,
    });
  } else {
    details.push(expires(status.expiresAt, status.expiresAt !== null && status.refreshable === true ? renews : ""));
  }
  if (!pasted && status.onConfiguredGateway === false) {
    lines.push({
      tone: "warn",
      text: `Made by ${hostOf(status.signedInGateway)}, but b6p is set to use ${hostOf(status.gateway)}.`,
      details: ["Run `b6p auth login` to sign in there."],
    });
  }
  return { heading, lines };
}

/**
 * The one stderr line a failed renewal before a gateway command prints (the command goes on). `null` when there is
 * nothing to say. A {@link GatewayRenewResult} whose error carries a replacement token is not this line's: the
 * caller shows the secret ({@link renewCarriesSecret}).
 * @lastreviewed null
 */
export function renewFailureLine(result: GatewayRenewResult): string | null {
  if (result.reason !== "failed") {
    return null;
  }
  const why = firstLine(result.error);
  const expiry = result.expiresAt === null ? "" : ` (it expires ${dateOf(result.expiresAt)})`;
  return `Couldn't renew b6p's sign-in token${expiry}${why === "" ? "" : `: ${why}`}. b6p tries again tomorrow; \`b6p auth refresh\` tries now.`;
}

function firstLine(error: Error | null): string {
  if (error === null) {
    return "";
  }
  return error.message.split("\n")[0].trim().replace(/\.$/, "");
}

/**
 * What `b6p auth refresh` (a forced renewal) says: `info` lines on success, or the `failure` text (exit 1). A
 * failure carrying a replacement token is the caller's to show first.
 * @lastreviewed null
 */
export function refreshOutcome(
  result: GatewayRenewResult,
  status: GatewaySignInStatus
): { info: string[]; failure: string | null } {
  const name = status.alias === null ? "the sign-in token" : `"${status.alias}"`;
  switch (result.reason) {
    case "renewed":
      return {
        info: [`✓ Renewed ${name}; expires ${result.expiresAt === null ? "never" : dateOf(result.expiresAt)}.`],
        failure: null,
      };
    case "not-signed-in":
      return { info: [], failure: "Not signed in, so there is nothing to renew. Run `b6p auth login`." };
    case "pasted":
      return {
        info: [],
        failure:
          "The stored token was pasted with `b6p auth set`, so b6p doesn't renew it. Rotate it with `b6p auth token rotate --tokenid <alias> --days 90` if it is refreshable, or sign in with `b6p auth login` for a token that renews itself.",
      };
    case "not-refreshable":
      return {
        info: [],
        failure: `${cap(name)} is not refreshable, so it can't be renewed. Run \`b6p auth login\` to sign in again.`,
      };
    case "never-expires":
      return { info: [`${cap(name)} never expires; there is nothing to renew.`], failure: null };
    case "other-gateway":
      return {
        info: [],
        failure: `${cap(name)} was made by ${hostOf(status.signedInGateway)}, not the gateway b6p is set to use (${hostOf(status.gateway)}), and is renewed only there. Run \`b6p auth login\` to sign in to ${hostOf(status.gateway)}.`,
      };
    case "expired":
      return { info: [], failure: `${cap(name)} has expired. Run \`b6p auth login\` to sign in again.` };
    case "not-due":
    case "checked-recently":
      return {
        info: [
          `${cap(name)} was not renewed; it expires ${result.expiresAt === null ? "never" : dateOf(result.expiresAt)}.`,
        ],
        failure: null,
      };
    case "failed":
      return { info: [], failure: `Couldn't renew ${name}: ${firstLine(result.error) || "the renewal failed"}.` };
    default:
      return assertNever(result.reason);
  }
}

function cap(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}
