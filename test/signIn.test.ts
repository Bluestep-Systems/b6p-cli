// Spec for the wording of `b6p auth login`, `logout`, `refresh`, `status` and the renewal (src/signIn.ts), the
// browser rules (src/browser.ts), the device sign-in error text (src/gatewayErrors.ts), the renewal before gateway
// work (src/gatewayRun.ts) and the Enter prompt (CliPrompt.waitForEnter). Pure functions over core's result shapes;
// tokens are synthetic and must never appear in any line.
import { test } from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import {
  Err,
  type GatewayLoginResult,
  type GatewayLogoutResult,
  type GatewayMintedToken,
  type GatewayRenewResult,
  type GatewaySignInStatus,
} from "@bluestep-systems/b6p-core";
import { browserBlocker, browserCommand, type BrowserEnvironment } from "../src/browser";
import type { CliContext } from "../src/context";
import { describeGatewayError } from "../src/gatewayErrors";
import { renewBeforeGatewayWork } from "../src/gatewayRun";
import { runLogin, TOKEN_HINT } from "../src/loginRun";
import { CliPrompt, PromptCancelledError } from "../src/providers/CliPrompt";
import {
  alreadySignedIn,
  codeLines,
  hostnameToGatewayUrl,
  loginLines,
  logoutLines,
  pressEnterLine,
  refreshOutcome,
  renewFailureLine,
  statusBlock,
  waitingLabel,
} from "../src/signIn";
import { renderBlock } from "../src/terminalStyle";

const GW = "https://gateway.bluestep.net";
const ADA = { name: "Ada Lovelace", login: "ada@example.test" };
const SECRET = "b6p_g_0123456789abcdef0123456789abcdef0123456789abcdef";

/** Files that "exist" for the browser rules: the system openers, and one absolute $BROWSER. */
const PRESENT = new Set(["/usr/bin/xdg-open", "/usr/bin/open", "/opt/firefox/firefox"]);

function env(
  over: Partial<BrowserEnvironment> & { vars?: NodeJS.ProcessEnv; files?: Set<string> } = {}
): BrowserEnvironment {
  const files = over.files ?? PRESENT;
  return {
    platform: over.platform ?? "linux",
    env: over.vars ?? { DISPLAY: ":0" },
    stdinIsTTY: over.stdinIsTTY ?? true,
    exists: (file) => files.has(file),
  };
}

function result(over: Partial<GatewayLoginResult> = {}): GatewayLoginResult {
  return {
    gateway: GW,
    account: ADA,
    alias: "b6p on laptop 2026-12-05 14:03",
    tokenId: "tok_1",
    scopes: ["mcp", "kb:read", "kb:push", "registry:read", "tokens:self"],
    expiresAt: "2027-03-05T14:03:00.000Z",
    refreshable: true,
    replaced: null,
    gatewayChanged: null,
    ...over,
  };
}

function status(over: Partial<GatewaySignInStatus> = {}): GatewaySignInStatus {
  return {
    signedIn: true,
    method: "login",
    tokenPrefix: "b6p_g_",
    gateway: GW,
    signedInGateway: GW,
    onConfiguredGateway: true,
    alias: "b6p on laptop 2026-12-05 14:03",
    tokenId: "tok_1",
    account: ADA,
    scopes: ["mcp", "kb:read"],
    expiresAt: "2027-03-05T14:03:00.000Z",
    refreshable: true,
    daysLeft: 80,
    expired: false,
    renewDue: false,
    ...over,
  };
}

const SIGNED_OUT: GatewaySignInStatus = status({
  signedIn: false,
  method: null,
  tokenPrefix: null,
  signedInGateway: null,
  onConfiguredGateway: null,
  alias: null,
  tokenId: null,
  account: null,
  scopes: null,
  expiresAt: null,
  refreshable: null,
  daysLeft: null,
  expired: null,
  renewDue: null,
});

function logout(over: Partial<GatewayLogoutResult> = {}): GatewayLogoutResult {
  return {
    wasSignedIn: true,
    method: "login",
    alias: "b6p on laptop 2026-12-05 14:03",
    account: ADA,
    revoked: true,
    problem: null,
    forgotten: true,
    ...over,
  };
}

function all(out: { notice: string[]; info: string[]; warn: string[] }): string {
  return [...out.notice, ...out.info, ...out.warn].join("\n");
}

test("browser: gh's rules for when b6p offers to open one", () => {
  assert.equal(browserBlocker(env(), false), null);
  assert.equal(browserBlocker(env(), true), "no-browser");
  assert.equal(browserBlocker(env({ vars: { DISPLAY: ":0", SSH_CONNECTION: "1 2 3 4" } }), false), "ssh");
  assert.equal(browserBlocker(env({ vars: { DISPLAY: ":0", SSH_TTY: "/dev/pts/1" } }), false), "ssh");
  assert.equal(browserBlocker(env({ vars: {} }), false), "no-display");
  assert.equal(browserBlocker(env({ vars: { WAYLAND_DISPLAY: "wayland-0" } }), false), null);
  assert.equal(browserBlocker(env({ vars: { BROWSER: "firefox" } }), false), null, "$BROWSER is a way to open one");
  assert.equal(browserBlocker(env({ platform: "darwin", vars: {} }), false), null, "macOS needs no DISPLAY");
  assert.equal(browserBlocker(env({ platform: "win32", vars: {} }), false), null);
  assert.equal(browserBlocker(env({ stdinIsTTY: false }), false), "no-tty", "nobody to press Enter");
  assert.equal(browserBlocker(env({ files: new Set() }), false), "no-opener", "no trusted xdg-open: print the address");
});

test("browser: openers run by absolute path only, never a name a checkout or PATH could supply", () => {
  const url = `${GW}/device`;
  assert.deepEqual(browserCommand(env({ platform: "darwin", vars: {} }), url), {
    command: "/usr/bin/open",
    args: [url],
  });
  assert.deepEqual(browserCommand(env(), url), { command: "/usr/bin/xdg-open", args: [url] });
  assert.equal(browserCommand(env({ files: new Set(["/home/me/bin/xdg-open"]) }), url), null, "not a system folder");
  assert.deepEqual(browserCommand(env({ platform: "win32", vars: { SystemRoot: "D:\\Win" } }), url), {
    command: "D:\\Win\\System32\\rundll32.exe",
    args: ["url.dll,FileProtocolHandler", url],
  });
  for (const root of [undefined, "", "Windows", ".\\evil", "\\\\server\\share"]) {
    assert.deepEqual(
      browserCommand(env({ platform: "win32", vars: root === undefined ? {} : { SystemRoot: root } }), url)?.command,
      "C:\\Windows\\System32\\rundll32.exe",
      `SystemRoot ${String(root)}`
    );
  }
  assert.deepEqual(browserCommand(env({ vars: { BROWSER: "/opt/firefox/firefox" } }), url), {
    command: "/opt/firefox/firefox",
    args: [url],
  });
  assert.deepEqual(
    browserCommand(env({ vars: { BROWSER: "firefox" } }), url),
    { command: "/usr/bin/xdg-open", args: [url] },
    "a bare $BROWSER name is ignored"
  );
});

test("--hostname: a host or an origin, nothing else", () => {
  assert.equal(hostnameToGatewayUrl("gateway.myassn.com"), "https://gateway.myassn.com");
  assert.equal(hostnameToGatewayUrl(" https://gateway.myassn.com/ "), "https://gateway.myassn.com");
  assert.equal(hostnameToGatewayUrl("http://127.0.0.1:8080"), "http://127.0.0.1:8080");
  for (const bad of ["", "ftp://x", "https://gw.example/path", "https://gw.example/?q=1", "https://u:p@gw.example"]) {
    assert.equal(hostnameToGatewayUrl(bad), null, bad);
  }
});

test("the code comes first; the address only when b6p won't offer to open it; never the code in the address", () => {
  const uri = `${GW}/device`;
  assert.deepEqual(codeLines("WDJB-MJHT", uri, null), ["! First copy your one-time code: WDJB-MJHT"]);
  const ssh = codeLines("WDJB-MJHT", uri, "ssh");
  assert.equal(ssh[0], "! First copy your one-time code: WDJB-MJHT");
  assert.equal(ssh[1], "Open this URL in a browser on any device to continue:");
  assert.equal(ssh[2], `  ${uri}`);
  assert.equal(pressEnterLine(uri), "Press Enter to open gateway.bluestep.net in your browser...");
  assert.equal(
    waitingLabel(new Date(Date.now() + 600_000).toISOString()),
    "Waiting for you to approve in the browser (expires in 10 minutes)…"
  );
});

test("login lines: signed in, stored, expiry, and what became of the token it replaced", () => {
  const plain = loginLines(result());
  assert.deepEqual(plain.notice, [
    "✓ Signed in to gateway.bluestep.net as ada@example.test",
    '✓ Token "b6p on laptop 2026-12-05 14:03" stored.',
    "  It expires 2027-03-05 and renews itself while you use b6p.",
  ]);
  assert.deepEqual(plain.warn, []);

  const same = loginLines(
    result({ replaced: { method: "login", alias: "old", tokenId: "t0", account: ADA, revoked: true, problem: null } })
  );
  assert.match(all(same), /stored; the one it replaces was revoked\./);

  const other = loginLines(
    result({
      account: { name: "Grace", login: "grace@example.test" },
      replaced: { method: "login", alias: "old", tokenId: "t0", account: ADA, revoked: true, problem: null },
    })
  );
  assert.match(
    other.warn.join("\n"),
    /This replaces ada@example\.test on this computer; that account's token "old" was revoked\./
  );

  const pasted = loginLines(
    result({
      replaced: { method: "pasted", alias: null, tokenId: null, account: null, revoked: false, problem: "pasted" },
    })
  );
  assert.match(all(pasted), /The pasted token it replaces was not revoked: revoke it on My Account/);

  for (const problem of ["unreachable", "scope-missing", "failed", "other-gateway"] as const) {
    const kept = loginLines(
      result({ replaced: { method: "login", alias: "old", tokenId: "t0", account: ADA, revoked: false, problem } })
    );
    assert.match(
      kept.warn.join("\n"),
      /The token it replaces \("old"\) was not revoked: .+ It stays live until it expires/,
      problem
    );
  }
  const gone = loginLines(
    result({
      replaced: { method: "login", alias: "old", tokenId: "t0", account: ADA, revoked: false, problem: "already-gone" },
    })
  );
  assert.deepEqual(gone.warn, [], "an already-dead token needs no warning");

  assert.match(all(loginLines(result({ account: null }))), /^✓ Signed in to gateway\.bluestep\.net$/m);
  assert.match(all(loginLines(result({ expiresAt: null }))), /It never expires\./);
});

test("already signed in: a sign-in asks (default no), a pasted token asks (default yes)", () => {
  assert.equal(alreadySignedIn(SIGNED_OUT), null);
  const login = alreadySignedIn(status());
  assert.ok(login !== null);
  assert.deepEqual(login.lines, [
    "You're signed in to gateway.bluestep.net as ada@example.test",
    '(token "b6p on laptop 2026-12-05 14:03", expires 2027-03-05).',
  ]);
  assert.equal(login.question, "? Sign in again? This replaces that token on this computer.");
  assert.equal(login.defaultYes, false);
  const pasted = alreadySignedIn(status({ method: "pasted", signedInGateway: null, alias: null, account: null }));
  assert.ok(pasted !== null);
  assert.match(pasted.lines[0], /with a pasted token/);
  assert.equal(pasted.defaultYes, true);
});

test("logout lines: revoked, offline, pasted, already gone, nothing stored", () => {
  assert.match(
    all(logoutLines(logout(), GW)),
    /✓ Signed out of gateway\.bluestep\.net \(ada@example\.test\)\.\n {2}Token "b6p on laptop .+" revoked\./
  );
  const offline = logoutLines(logout({ revoked: false, problem: "unreachable" }), GW);
  assert.deepEqual(offline.warn, [
    "Couldn't reach gateway.bluestep.net to revoke it: it stays live until it expires or you revoke it on My Account.",
  ]);
  assert.deepEqual(offline.notice, ["✓ Signed out on this computer."]);
  const pasted = logoutLines(
    logout({ method: "pasted", alias: null, account: null, revoked: false, problem: "pasted" }),
    GW
  );
  assert.match(all(pasted), /still live; .*`b6p auth logout --revoke`/);
  const pastedRevoked = logoutLines(logout({ method: "pasted", alias: null, account: null }), GW);
  assert.match(all(pastedRevoked), /The pasted token was revoked\./);
  assert.match(
    all(logoutLines(logout({ revoked: false, problem: "already-gone" }), GW)),
    /had already expired or been revoked/
  );
  assert.match(all(logoutLines(logout({ revoked: false, problem: "scope-missing" }), GW)), /tokens:self/);
  assert.match(all(logoutLines(logout({ forgotten: false }), GW)), /Another b6p stored a different token/);
  assert.match(
    all(logoutLines(logout({ wasSignedIn: false, method: null, alias: null, account: null, revoked: false }), GW)),
    /Not signed in/
  );
});

/** `auth status`'s sign-in block as plain-text lines. */
const shown = (...args: Parameters<typeof statusBlock>): string[] =>
  renderBlock(statusBlock(...args), false).split("\n");
const PASTED = status({ method: "pasted", tokenPrefix: "b6pt_", alias: null, account: null });

test("status lines: sign-in, pasted, signed out, expired, another gateway; the token only as its masked prefix", () => {
  assert.deepEqual(shown(status()), [
    "",
    "Gateway - gateway.bluestep.net",
    "  ✓ Signed in as ada@example.test (browser sign-in)",
    '    Token:   b6p_g_************ "b6p on laptop 2026-12-05 14:03"',
    "    Scopes:  mcp, kb:read",
    "    Expires: 2027-03-05; renews itself while you use b6p",
    "",
  ]);
  assert.deepEqual(shown(PASTED), [
    "",
    "Gateway - gateway.bluestep.net",
    "  ✓ Token stored (pasted with `b6p auth set`)",
    "    Token:   b6pt_************",
    "",
  ]);
  assert.match(shown(SIGNED_OUT).join("\n"), /X Not signed in\.\n {4}Run `b6p auth login`/);
  assert.match(shown(status({ expired: true })).join("\n"), /X Expired 2027-03-05\. Run `b6p auth login`/);
  assert.match(
    shown(status({ signedInGateway: "https://gateway.myassn.com", onConfiguredGateway: false })).join("\n"),
    /! Made by gateway\.myassn\.com, but b6p is set to use gateway\.bluestep\.net/
  );
});

test("status --check: the gateway's answer replaces what b6p stored, so the token is described once", () => {
  const live = { alias: "renamed", expiresAt: "2027-06-01T10:00:00Z", refreshable: true };
  const login = shown(status(), live).join("\n");
  assert.match(login, /\*{12} "renamed"\n/);
  assert.match(login, /Expires: 2027-06-01; renews itself while you use b6p\n/);
  assert.doesNotMatch(login, /2027-03-05|rotate/);
  assert.match(shown(status(), { ...live, refreshable: false }).join("\n"), /Expires: 2027-06-01; not refreshable/);
  assert.match(shown(status(), { ...live, expiresAt: null }).join("\n"), /Expires: never\n/);
  // The gateway could not say: what b6p stored stands.
  assert.match(shown(status(), null).join("\n"), /Expires: 2027-03-05; renews itself/);
  assert.match(shown(PASTED, null).join("\n"), /Expires: unknown \(reading it needs the tokens:self scope\)/);
});

test("status --check quotes the alias in the rotate command for the shell, whatever punctuation it holds", () => {
  const line = (alias: string, dialect: "posix" | "powershell") =>
    shown(PASTED, { alias, expiresAt: null, refreshable: true }, dialect).find((l) => l.includes("rotate")) ?? "";
  assert.match(line("laptop", "posix"), /--tokenid laptop --days 90/);
  assert.match(line("work;home", "posix"), /--tokenid 'work;home' --days 90/);
  assert.match(line("work;home", "powershell"), /--tokenid 'work;home' --days 90/);
  assert.match(line("it's $(x) & y", "posix"), /--tokenid 'it'\\''s \$\(x\) & y' --days 90/);
  assert.match(line("it's $(x) & y", "powershell"), /--tokenid 'it''s \$\(x\) & y' --days 90/);
  assert.match(line("a b|c`d", "posix"), /--tokenid 'a b\|c`d' --days 90/);
});

test("renewal: one line on failure, nothing otherwise", () => {
  const ok: GatewayRenewResult = { renewed: true, reason: "renewed", expiresAt: "2027-03-05T00:00:00Z", error: null };
  assert.equal(renewFailureLine(ok), null);
  assert.equal(renewFailureLine({ ...ok, renewed: false, reason: "not-due" }), null);
  const line = renewFailureLine({
    renewed: false,
    reason: "failed",
    expiresAt: "2027-01-01T00:00:00Z",
    error: new Error("POST /api/v1/tokens/tok_1/rotate: 503.\nmore"),
  });
  assert.equal(
    line,
    "Couldn't renew b6p's sign-in token (it expires 2027-01-01): POST /api/v1/tokens/tok_1/rotate: 503. b6p tries again tomorrow; `b6p auth refresh` tries now."
  );
  assert.ok(!line?.includes("\n"), "one line");
});

test("refresh: every reason is worded; only renewed and never-expires succeed", () => {
  const base: GatewayRenewResult = {
    renewed: false,
    reason: "renewed",
    expiresAt: "2027-06-01T00:00:00Z",
    error: null,
  };
  const ok = refreshOutcome({ ...base, renewed: true }, status());
  assert.deepEqual(ok.info, ['✓ Renewed "b6p on laptop 2026-12-05 14:03"; expires 2027-06-01.']);
  assert.equal(ok.failure, null);
  assert.equal(refreshOutcome({ ...base, reason: "never-expires", expiresAt: null }, status()).failure, null);
  for (const reason of ["not-signed-in", "pasted", "not-refreshable", "other-gateway", "expired", "failed"] as const) {
    const said = refreshOutcome({ ...base, reason, error: reason === "failed" ? new Error("boom") : null }, status());
    assert.ok(said.failure !== null && said.failure.length > 0, reason);
  }
  assert.match(String(refreshOutcome({ ...base, reason: "pasted" }, status()).failure), /b6p auth login/);
});

test("device sign-in errors: every reason says what to do, and none quotes a token", () => {
  const mk = (reason: Err.GatewayDeviceLoginError["reason"], retry: number | null = null, signedIn = false) =>
    describeGatewayError(new Err.GatewayDeviceLoginError("m", reason, null, retry, signedIn)) ?? "";
  assert.match(mk("unavailable"), /This gateway doesn't offer device sign-in yet; use `b6p auth set`/);
  assert.match(mk("denied"), /denied in the browser/);
  assert.match(mk("expired"), /code expired before it was approved .*Run `b6p auth login` again/);
  assert.match(mk("rate-limited", 30), /Wait 30 seconds/);
  assert.match(mk("rate-limited", 600), /Wait 10 minutes/);
  assert.match(mk("rate-limited"), /Wait a few minutes/);
  assert.match(mk("aborted"), /b6p was not signed in/);
  assert.match(mk("aborted", null, true), /b6p is signed in anyway/);
});

test("token errors and the set hint name every prefix, never b6p_o_; a refused sign-in token says to sign in again", () => {
  assert.match(TOKEN_HINT, /`b6p_g_`, `b6p_t_` or `b6pt_`/);
  for (const reason of ["token-missing", "token-malformed"] as const) {
    const t = describeGatewayError(new Err.GatewayAuthError("m", reason, null)) ?? "";
    assert.match(t, /b6p auth login/);
    assert.doesNotMatch(t, /b6p_o_/);
  }
  assert.match(
    describeGatewayError(new Err.GatewayAuthError("m", "token-malformed", null)) ?? "",
    /`b6p_g_`, `b6p_t_` or `b6pt_`/
  );
  const ended = describeGatewayError(new Err.GatewayAuthError("m", "token-invalid", 401), {
    signIn: status({ expired: true }),
  });
  assert.match(
    ended ?? "",
    /Your sign-in on gateway\.bluestep\.net has ended \(the token expired on 2027-03-05, or was revoked\)\. Run `b6p auth login`/
  );
  const pasted = describeGatewayError(new Err.GatewayAuthError("m", "token-invalid", 401), {
    signIn: status({ method: "pasted" }),
  });
  assert.match(pasted ?? "", /Create a new one on My Account and run `b6p auth set`/);
});

test("an off-contract login answer says the sign-in's token was not stored", () => {
  const t = describeGatewayError(new Err.GatewayOffContractTokenError("m", "login", SECRET, false)) ?? "";
  assert.match(t, /sign-in was approved but its token was not stored/);
  assert.ok(!t.includes(SECRET));
});

/** A context with only what renewBeforeGatewayWork touches. */
function renewCtx(renew: GatewayRenewResult, json = false) {
  const failures: string[] = [];
  const warnings: string[] = [];
  const emitted: unknown[] = [];
  const ctx = {
    core: { gateway: { signIn: { renewIfDue: async () => renew } } },
    prompt: { warn: (m: string) => warnings.push(m) },
    spinner: { pause: () => undefined },
    globalOpts: { json },
    emitJson: (p: unknown) => {
      if (json) {
        emitted.push(p);
      }
    },
    fail: (m: string) => failures.push(m),
  } as unknown as CliContext;
  return { ctx, failures, warnings, emitted };
}

async function captureStdout(fn: () => Promise<unknown>): Promise<string> {
  const write = process.stdout.write.bind(process.stdout);
  let out = "";
  process.stdout.write = ((chunk: string | Uint8Array) => {
    out += chunk.toString();
    return true;
  }) as typeof process.stdout.write;
  try {
    await fn();
  } finally {
    process.stdout.write = write;
  }
  return out;
}

test("renewal before gateway work: silent when done, one warning when it fails, goes on", async () => {
  const done = renewCtx({ renewed: true, reason: "renewed", expiresAt: "2027-06-01T00:00:00Z", error: null });
  assert.equal(await renewBeforeGatewayWork(done.ctx), true);
  assert.deepEqual(done.warnings, []);
  const failed = renewCtx({ renewed: false, reason: "failed", expiresAt: null, error: new Error("offline") });
  assert.equal(await renewBeforeGatewayWork(failed.ctx), true);
  assert.equal(failed.warnings.length, 1);
  assert.deepEqual(failed.failures, []);
});

test("renewal before gateway work: a renewed token that could not be stored names the recovery file, never the secret", async () => {
  const replacement: GatewayMintedToken = {
    id: "tok_2",
    token: SECRET,
    alias: "b6p on laptop",
    scopes: [],
    expiresAt: "2027-06-01T00:00:00Z",
    refreshable: true,
    neverExpires: false,
  };
  const kept = new Err.GatewayTokenStoreError("renewed, not stored", replacement);
  kept.recoveryFile = "/home/u/.b6p/recovered-token-2026";
  const offContract = new Err.GatewayOffContractTokenError("renewed, malformed", "rotate", SECRET, false);
  offContract.recoveryFile = "/home/u/.b6p/recovered-token-2027";
  for (const [error, file] of [
    [kept, kept.recoveryFile],
    [offContract, offContract.recoveryFile],
  ] as const) {
    for (const json of [false, true]) {
      const run = renewCtx({ renewed: false, reason: "failed", expiresAt: null, error }, json);
      let go = true;
      const out = await captureStdout(async () => {
        go = await renewBeforeGatewayWork(run.ctx);
      });
      assert.equal(go, false, "the command stops");
      assert.equal(out, "", "nothing on stdout, ever");
      assert.equal(run.failures.length, 1);
      assert.ok(!run.failures[0].includes(SECRET), "never in the error text");
      assert.ok(run.failures[0].includes(String(file)), run.failures[0]);
      if (json) {
        const body = run.emitted[0] as Record<string, unknown>;
        assert.equal(body.secret, undefined);
        assert.equal(body.recoveryFile, file);
        assert.equal(body.operation, "renew");
        assert.equal(body.stored, false);
        assert.ok(!JSON.stringify(body).includes(SECRET));
      }
    }
  }
  // No file and not a terminal (as here): still never printed, and said to be lost.
  const lost = renewCtx({
    renewed: false,
    reason: "failed",
    expiresAt: null,
    error: new Err.GatewayTokenStoreError("renewed, not stored", replacement),
  });
  assert.equal(await captureStdout(() => renewBeforeGatewayWork(lost.ctx)), "");
  assert.match(lost.failures[0], /lost: revoke it on My Account/);
});

test("waitForEnter: any line answers it; end of input fails; Ctrl-C cancels", async () => {
  const input = Object.assign(new PassThrough(), { isTTY: false });
  const output = new PassThrough();
  let shown = "";
  output.on("data", (d: Buffer) => (shown += d.toString()));
  const prompt = new CliPrompt({ input, output });
  input.write("\n");
  await prompt.waitForEnter("Press Enter to open gateway.bluestep.net in your browser...");
  assert.match(shown, /^Press Enter to open gateway\.bluestep\.net in your browser\.\.\./);
  prompt.close();

  // The abort signal (the process's Ctrl-C handler) cancels it too, and closes the interface.
  const quiet = Object.assign(new PassThrough(), { isTTY: false });
  const pSig = new CliPrompt({ input: quiet, output: new PassThrough() });
  const controller = new AbortController();
  const waitingSig = pSig.waitForEnter("Press Enter...", controller.signal);
  setTimeout(() => controller.abort(), 20).unref();
  const bound = new Promise((_, reject) => setTimeout(() => reject(new Error("abort was ignored")), 2_000).unref());
  await assert.rejects(Promise.race([waitingSig, bound]), PromptCancelledError);
  await assert.rejects(pSig.waitForEnter("again", controller.signal), PromptCancelledError, "already aborted");
  pSig.close();

  const ended = Object.assign(new PassThrough(), { isTTY: false });
  const p2 = new CliPrompt({ input: ended, output: new PassThrough() });
  ended.end();
  await assert.rejects(p2.waitForEnter("Press Enter..."), /No input available/);

  const tty = Object.assign(new PassThrough(), { isTTY: false });
  const p3 = new CliPrompt({ input: tty, output: new PassThrough() });
  const waiting = p3.waitForEnter("Press Enter...");
  // readline turns a terminal's Ctrl-C into its own SIGINT event; emit it as a terminal would.
  await new Promise((r) => setImmediate(r));
  const rl = (p3 as unknown as { rl: { emit(event: string): boolean } | null }).rl;
  assert.ok(rl !== null);
  rl.emit("SIGINT");
  // Bounded, so a prompt that ignores Ctrl-C fails here instead of hanging the run.
  const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error("Ctrl-C was ignored")), 2_000).unref());
  await assert.rejects(Promise.race([waiting, timeout]), PromptCancelledError);
  p3.close();
});

test("on a terminal, the question after waitForEnter shows each key once: the Enter prompt's reader is gone", async () => {
  // `b6p auth login`: "Press Enter to open …", then the git question. The first interface, closed without
  // readline's own cleanup, stayed on stdin and echoed every key beside the second one ("yyeess").
  const input = Object.assign(new PassThrough(), { isTTY: true, isRaw: false, setRawMode: () => undefined });
  const output = Object.assign(new PassThrough(), { isTTY: true, columns: 80 });
  let shown = "";
  output.on("data", (d: Buffer) => (shown += d.toString()));
  const tick = (): Promise<void> => new Promise((r) => setImmediate(r));
  const prompt = new CliPrompt({ input, output });

  const entered = prompt.waitForEnter("Press Enter...");
  await tick();
  input.write("\r");
  await entered;
  prompt.release();
  assert.equal(input.listenerCount("keypress"), 0, "the closed interface no longer listens to stdin");

  const asked = prompt.confirm("Set up git?", ["Yes", "No"]);
  await tick();
  const before = shown.length;
  for (const key of "yes") {
    input.write(key);
    await tick();
  }
  assert.equal(input.listenerCount("keypress"), 1, "one reader, the question's");
  input.write("\r");
  assert.equal(await asked, "Yes");
  const typed = shown.slice(before).replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
  assert.equal(typed.trim(), "yes");
  prompt.close();
});

test("login: Ctrl-C after the approval was stored says signed in anyway and is not a failure", async () => {
  const notices: string[] = [];
  const failures: string[] = [];
  const emitted: unknown[] = [];
  const ctx = {
    core: {
      getConfig: async () => undefined,
      gateway: {
        signIn: {
          status: async () => SIGNED_OUT,
          login: async () => {
            throw new Err.GatewayDeviceLoginError(
              "The sign-in was stopped after it was approved; its token is stored.",
              "aborted",
              null,
              null,
              true
            );
          },
        },
      },
    },
    prompt: {
      notice: (m: string) => notices.push(m),
      info: () => undefined,
      warn: () => undefined,
      release: () => undefined,
    },
    spinner: { stop: () => undefined, pause: () => undefined },
    globalOpts: { json: true },
    emitJson: (p: unknown) => emitted.push(p),
    fail: (m: string) => failures.push(m),
    hasFailed: () => failures.length > 0,
  } as unknown as CliContext;
  const exitBefore = process.exitCode;
  await runLogin(ctx, {}, { environment: env({ stdinIsTTY: false }), openBrowser: async () => undefined });
  assert.deepEqual(failures, [], "not a failure: exit 0");
  assert.equal(process.exitCode, exitBefore, "no 130");
  assert.match(notices.join("\n"), /b6p is signed in anyway/);
  assert.deepEqual(emitted[0], {
    signedIn: true,
    aborted: true,
    reason: "aborted",
    message: (emitted[0] as { message: string }).message,
  });
});
