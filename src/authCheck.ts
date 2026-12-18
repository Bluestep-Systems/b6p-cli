import { Err, type GatewayMcpCheck, type GatewayMcpProblem } from "@bluestep-systems/b6p-core";
import { describeGatewayError } from "./gatewayErrors";
import type { LiveToken } from "./signIn";
import type { Block, BlockLine } from "./terminalStyle";

/**
 * Why `b6p auth status --check` failed: core's {@link GatewayMcpProblem}, or `unreachable` when the gateway's answer
 * could not establish a verdict (network, 5xx, an answer b6p does not understand).
 * @lastreviewed null
 */
export type AuthCheckReason = GatewayMcpProblem | "unreachable";

/**
 * The `check` field of `b6p --json auth status --check`.
 *
 * - `ok`: the gateway takes the stored token for its MCP and the token holds `kb:read`.
 * - `reason`: why not (`null` when `ok`). `scope-missing` names the scope in `missingScope`.
 * - `scopes`: whether the token holds `mcp` (the gateway's `/mcp` took it) and `kb:read` (b6p's knowledge-base
 *   reads); `null` where it could not be told.
 * - `token`: the token's own row (alias, expiry, refreshable) when it may list its owner's tokens (`tokens:self`).
 * - `status`: the status `/mcp` answered, `null` when nothing reached it.
 * - `error`: for `unreachable`, what went wrong and what to do.
 * @lastreviewed null
 */
export interface AuthCheck {
  ok: boolean;
  reason: AuthCheckReason | null;
  missingScope: string | null;
  scopes: { mcp: boolean | null; "kb:read": boolean | null };
  token: { alias: string; expiresAt: string | null; refreshable: boolean } | null;
  status: number | null;
  error: string | null;
}

/**
 * What {@link runAuthCheck} calls: core's `gateway.mcpCheck`.
 * @lastreviewed null
 */
export interface AuthCheckGateway {
  mcpCheck(): Promise<GatewayMcpCheck>;
}

function unreachable(err: unknown): AuthCheck {
  return {
    ok: false,
    reason: "unreachable",
    missingScope: null,
    scopes: { mcp: null, "kb:read": null },
    token: null,
    status: null,
    error: describeGatewayError(err) ?? "The gateway could not be asked.",
  };
}

/**
 * Ask the gateway whether the stored token works for b6p's tools, through core's `mcpCheck` alone: the verdict, the
 * token's row and its scopes (`mcp`, `kb:read`) all come from one read of the stored token, so a token replaced in
 * between cannot mix into the answer. A gateway failure is `unreachable`; anything that is not a gateway error is
 * thrown.
 * @lastreviewed null
 */
export async function runAuthCheck(gateway: AuthCheckGateway): Promise<AuthCheck> {
  let r: GatewayMcpCheck;
  try {
    r = await gateway.mcpCheck();
  } catch (err) {
    if (err instanceof Err.GatewayError) {
      return unreachable(err);
    }
    throw err;
  }
  const token =
    r.token === null ? null : { alias: r.token.alias, expiresAt: r.token.expiresAt, refreshable: r.token.refreshable };
  const kbRead = r.scopes["kb:read"];
  const scopes = { mcp: r.scopes.mcp, "kb:read": kbRead };
  if (!r.accepted) {
    return {
      ok: false,
      reason: r.problem,
      missingScope: r.problem === "scope-missing" ? (r.scope ?? "mcp") : null,
      scopes,
      token,
      status: r.status,
      error: null,
    };
  }
  if (kbRead === false) {
    return {
      ok: false,
      reason: "scope-missing",
      missingScope: "kb:read",
      scopes,
      token,
      status: r.status,
      error: null,
    };
  }
  return { ok: true, reason: null, missingScope: null, scopes, token, status: r.status, error: null };
}

/**
 * Whether the gateway was asked about a token and gave a verdict on it.
 * @lastreviewed null
 */
function answered(check: AuthCheck): boolean {
  return check.reason !== "unreachable" && check.reason !== "token-missing" && check.reason !== "token-malformed";
}

/**
 * The token's row for `b6p auth status`'s sign-in block: `null` when the token may not read its own row
 * (`tokens:self`), `undefined` when nothing says why there is no row. Only an accepted check (`mcp` held) can tell:
 * core gives no row with a refusal, whatever the token holds.
 * @lastreviewed null
 */
export function liveToken(check: AuthCheck): LiveToken | undefined {
  return check.token ?? (check.scopes.mcp === true ? null : undefined);
}

function scopeLine(scope: string, held: boolean | null): BlockLine {
  if (held === null) {
    return { tone: "plain", text: `- ${scope} scope: unknown` };
  }
  return held ? { tone: "ok", text: `${scope} scope` } : { tone: "error", text: `${scope} scope: missing` };
}

/**
 * What `b6p auth status --check` says about the check: what was found (`block`, `null` when nothing was), and, when it failed, the failure with
 * its way out (`failure`, reported through `ctx.fail` so the command exits 1). The token's name and expiry are in the
 * sign-in block ({@link liveToken}).
 * @lastreviewed null
 */
export function describeAuthCheck(check: AuthCheck): { block: Block | null; failure: string | null } {
  const lines: BlockLine[] = [];
  if (check.ok) {
    lines.push({ tone: "ok", text: "The gateway accepts the token for its MCP and for knowledge-base reads." });
  }
  if (answered(check)) {
    lines.push(scopeLine("mcp", check.scopes.mcp), scopeLine("kb:read", check.scopes["kb:read"]));
  }
  const block: Block | null = lines.length === 0 ? null : { heading: "Gateway check", lines };
  if (check.ok) {
    return { block, failure: null };
  }
  const failure = ((): string => {
    switch (check.reason) {
      case "token-missing":
        return "No access token stored, so nothing was checked. Run `b6p auth login`, or `b6p auth set` with a token from My Account.";
      case "token-malformed":
        return "The stored value is not a platform token (one beginning `b6p_g_`, `b6p_t_` or `b6pt_`), so nothing was checked. Run `b6p auth login`, or `b6p auth set` and paste the whole token, prefix included.";
      case "token-invalid":
        return "The gateway does not accept the stored token: it has expired or was revoked. Run `b6p auth login` to sign in again, or create a new token on My Account and run `b6p auth set`.";
      case "scope-missing":
        return `The stored token lacks the \`${check.missingScope ?? "mcp"}\` scope. BlueStep's tools need \`mcp\` (the gateway MCP) and \`kb:read\` (knowledge-base reads): mint a token with both and run \`b6p auth set\`.`;
      case "not-permitted":
        return "The gateway's MCP refused the stored token (not permitted). Check that your account may use the gateway's tools.";
      case "unreachable":
        return check.error ?? "The gateway could not be asked.";
      default:
        return "The check failed.";
    }
  })();
  return { block, failure };
}
