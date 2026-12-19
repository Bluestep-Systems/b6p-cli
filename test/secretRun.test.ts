// Unit spec for `b6p secret`'s pure parts: the output masking, splitting run's operands at `--`, the environment
// name rule, the exit code, the grant flags, the host lookup and the error texts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { Err } from "@bluestep-systems/b6p-core";
import {
  SecretMasker,
  DENIED_ENV_NAMES,
  DENIED_ENV_PREFIXES,
  decideTerminalDelivery,
  envNameRefusal,
  exitCodeOf,
  isEnvName,
  maskNeedles,
  pipeMasked,
  signalPlan,
  splitRunArgs,
} from "../src/secretRun";
import { planGrant, resolveSecretsHost, stripOneNewline, withoutValues } from "../src/commands/secret";
import { shown } from "../src/secretText";
import { readHiddenLine, type RawInput } from "../src/hiddenInput";
import { PromptCancelledError } from "../src/providers/CliPrompt";
import { describeSecretsError } from "../src/secretErrors";

function maskAll(values: string[], chunks: string[]): string {
  const masker = new SecretMasker(values);
  const out = chunks.map((c) => masker.push(Buffer.from(c, "utf8")).toString("utf8")).join("");
  return out + masker.end().toString("utf8");
}

test("masks a value in one chunk, repeated, and next to other text", () => {
  assert.equal(maskAll(["hunter2"], ["pw=hunter2; again hunter2!"]), "pw=***; again ***!");
});

test("masks a value split across chunks, at every split point", () => {
  const value = "sk_live_abc123";
  const text = `before ${value} after`;
  for (let i = 1; i < text.length; i++) {
    assert.equal(maskAll([value], [text.slice(0, i), text.slice(i)]), "before *** after", `split at ${i}`);
  }
  // One byte at a time.
  assert.equal(maskAll([value], [...text]), "before *** after");
});

test("releases a held-back prefix that never completed, at the next chunk or at the end", () => {
  assert.equal(maskAll(["secret"], ["a sec", "ond"]), "a second");
  assert.equal(maskAll(["secret"], ["ends with secr"]), "ends with secr");
});

test("holds nothing back when no value could start there", () => {
  const masker = new SecretMasker(["zzz"]);
  assert.equal(masker.push(Buffer.from("hello\n")).toString(), "hello\n");
});

test("the longest overlapping value wins; a shorter one is masked when the longer does not complete", () => {
  assert.equal(maskAll(["abc", "abcdef"], ["x abcdef y"]), "x *** y");
  assert.equal(maskAll(["abc", "abcdef"], ["x abcd", "ef y"]), "x *** y");
  assert.equal(maskAll(["abc", "abcdef"], ["x abcd", "zz"]), "x ***dzz");
});

test("masks multi-byte UTF-8 split inside a character", () => {
  const value = "pässwörd";
  const bytes = Buffer.from(`[${value}]`, "utf8");
  const masker = new SecretMasker([value]);
  const out = Buffer.concat([masker.push(bytes.subarray(0, 3)), masker.push(bytes.subarray(3)), masker.end()]);
  assert.equal(out.toString("utf8"), "[***]");
});

test("a multi-line value is masked whole and line by line; empty values are ignored", () => {
  const pem = "-----BEGIN KEY-----\nMIIBOgIBAAJBAK\n-----END KEY-----";
  assert.equal(maskAll([pem, ""], [`a ${pem} b`]), "a *** b");
  assert.equal(maskAll([pem], ["line: MIIBOgIBAAJBAK\n"]), "line: ***\n");
  assert.deepEqual(
    maskNeedles(["", "ab\ncd"]).map((b) => b.toString()),
    ["ab\ncd"],
    "lines under 4 characters are not masked alone"
  );
});

test("pipeMasked copies a stream through the masker and releases the tail at the end", async () => {
  const from = new PassThrough();
  const to = new PassThrough();
  let out = "";
  to.on("data", (d: Buffer) => (out += d.toString()));
  const done = pipeMasked(from, to, ["topsecret"]);
  from.write("a top");
  from.write("secret b top");
  from.end();
  await done;
  assert.equal(out, "a *** b top");
});

test("splitRunArgs reads where the references end from the raw command line", () => {
  const argv = ["node", "cli.js", "secret", "run", "A", "p/B", "--", "env", "-x", "--", "y"];
  assert.deepEqual(splitRunArgs(["A", "p/B", "env", "-x", "--", "y"], argv), {
    refs: ["A", "p/B"],
    command: ["env", "-x", "--", "y"],
  });
  assert.deepEqual(splitRunArgs(["env"], ["node", "cli.js", "secret", "run", "--project", "p", "--", "env"]), {
    refs: [],
    command: ["env"],
  });
  assert.equal(splitRunArgs(["A"], ["node", "cli.js", "secret", "run", "A"]), null, "no --");
  assert.equal(splitRunArgs(["A"], ["node", "cli.js", "secret", "run", "A", "--"]), null, "nothing after --");
});

test("environment names: letters, digits and _, not starting with a digit", () => {
  for (const ok of ["API_KEY", "_x", "a1"]) {
    assert.equal(isEnvName(ok), true, ok);
  }
  for (const bad of ["api-key", "1KEY", "a.b", ""]) {
    assert.equal(isEnvName(bad), false, bad);
  }
});

test("exit code: the child's own, or 128 + the signal", () => {
  assert.equal(exitCodeOf({ code: 0, signal: null }), 0);
  assert.equal(exitCodeOf({ code: 7, signal: null }), 7);
  assert.equal(exitCodeOf({ code: null, signal: "SIGTERM" }), 143);
  assert.equal(exitCodeOf({ code: null, signal: null }), 1);
});

test("stripOneNewline removes exactly one LF or CRLF", () => {
  assert.equal(stripOneNewline(Buffer.from("v\n\n")).toString(), "v\n");
  assert.equal(stripOneNewline(Buffer.from("v\r\n")).toString(), "v");
  assert.equal(stripOneNewline(Buffer.from("v")).toString(), "v");
});

test("planGrant reads the grant flags", () => {
  assert.deepEqual(planGrant({}), { kind: "list" });
  assert.deepEqual(planGrant({ user: "u1", read: true, admin: true }), {
    kind: "grant",
    principalType: "user",
    principalId: "u1",
    levels: ["read", "admin"],
  });
  assert.deepEqual(planGrant({ group: "g", revoke: true }), {
    kind: "revoke",
    principalType: "group",
    principalId: "g",
  });
  assert.equal(planGrant({ read: true }).kind, "error");
  assert.equal(planGrant({ user: "a", group: "b", read: true }).kind, "error");
  assert.equal(planGrant({ user: "a" }).kind, "error");
  assert.equal(planGrant({ user: "a", revoke: true, write: true }).kind, "error");
  assert.equal(planGrant({ user: " ", read: true }).kind, "error");
});

test("resolveSecretsHost: --host first, then the setting, else an error naming both", async () => {
  assert.deepEqual(await resolveSecretsHost("https://t.example", async () => "https://other"), {
    host: "https://t.example",
  });
  assert.deepEqual(await resolveSecretsHost(undefined, async () => "https://other"), { host: "https://other" });
  const none = await resolveSecretsHost(undefined, async () => undefined);
  assert.ok("error" in none && /--host/.test(none.error) && /secretsHost/.test(none.error));
  const empty = await resolveSecretsHost("", async () => "https://other");
  assert.ok("error" in empty && /empty/.test(empty.error));
  const unreadable = await resolveSecretsHost(undefined, async () => {
    throw new Error("x");
  });
  assert.ok("error" in unreadable);
});

test("describeSecretsError: core's message first, then the way out; undefined for other errors", () => {
  const scope = new Err.SecretsScopeMissingError("GET x: no scope", "secrets:read", { code: "SCOPE_MISSING" });
  const text = describeSecretsError(scope, "get") ?? "";
  assert.ok(text.startsWith("GET x: no scope\n"));
  assert.match(text, /`secrets:read`/);
  assert.match(text, /The secrets token lacks the `secrets:read` scope/);
  assert.match(text, /b6p secret token set/);
  assert.doesNotMatch(text, /b6p auth set|b6p auth login/, "never points at the everyday token");

  const missing = new Err.SecretsAuthError("GET x: no token", "secrets-token-missing");
  const missingText = describeSecretsError(missing, "list") ?? "";
  assert.match(missingText, /holding only `secrets:read`/);
  assert.match(missingText, /never add these scopes to the token b6p uses for everything else/);

  const forbidden = new Err.SecretsForbiddenError("PUT y", { project: "payments", secretName: "K" });
  assert.match(describeSecretsError(forbidden, "set") ?? "", /needs write access on project payments/);
  assert.match(describeSecretsError(forbidden, "project-create") ?? "", /Only organization administrators/);
  const settings = describeSecretsError(forbidden, "set-settings") ?? "";
  assert.match(settings, /can only be changed with admin on project payments/);
  assert.match(settings, /with write you can store and replace values/);

  const notFound = new Err.SecretsNotFoundError("GET z", { project: "p", secretName: "K" });
  assert.match(describeSecretsError(notFound, "get") ?? "", /b6p secret list --project p/);

  assert.equal(describeSecretsError(new Error("other"), "get"), undefined);
});

test("describeSecretsError redacts a token-shaped name", () => {
  const token = "b6p_t_" + "A".repeat(40);
  const err = new Err.SecretsNotSetError("GET v", { project: "default", secretName: token });
  assert.ok(!(describeSecretsError(err, "get") ?? "").includes(token));
});

test("signalPlan: a terminal's Ctrl-C is not forwarded (the child has it already); SIGTERM and SIGHUP always are", () => {
  const tty = signalPlan("linux", true);
  assert.equal(tty.get("SIGINT"), "ignore", "handled, so b6p stays alive, but not passed on");
  assert.equal(tty.get("SIGTERM"), "forward");
  assert.equal(tty.get("SIGHUP"), "forward");

  const piped = signalPlan("linux", false);
  assert.equal(piped.get("SIGINT"), "forward", "without a terminal a SIGINT was sent to b6p alone");
  assert.equal(piped.get("SIGTERM"), "forward");

  const windows = signalPlan("win32", true);
  assert.equal(windows.get("SIGINT"), "ignore");
  assert.equal(windows.has("SIGHUP"), false);
});

test("decideTerminalDelivery: from the terminal's foreground group, never from stdin alone", () => {
  const base = { platform: "linux" as NodeJS.Platform, stdioTTY: [false, false, false], devTtyOpens: () => false };
  assert.equal(
    decideTerminalDelivery({ ...base, psOutput: "  4242  4242\n" }),
    true,
    "foreground: the terminal has it"
  );
  assert.equal(
    decideTerminalDelivery({ ...base, stdioTTY: [false, true, true], psOutput: "4242 4242" }),
    true,
    "stdin piped in a terminal still gets the terminal's Ctrl-C"
  );
  assert.equal(decideTerminalDelivery({ ...base, psOutput: "4300 4242" }), false, "a background job");
  assert.equal(
    decideTerminalDelivery({ ...base, stdioTTY: [true, true, true], psOutput: "-1 4242" }),
    false,
    "no controlling terminal: ps decides, not the stdio"
  );
  assert.equal(decideTerminalDelivery({ ...base, psOutput: null, devTtyOpens: () => true }), true, "no ps: /dev/tty");
  assert.equal(decideTerminalDelivery({ ...base, psOutput: "garbage" }), false);
  assert.equal(decideTerminalDelivery({ ...base, psOutput: "garbage", stdioTTY: [false, true, false] }), true);
  assert.equal(
    decideTerminalDelivery({ ...base, platform: "win32", psOutput: null, stdioTTY: [false, false, true] }),
    true
  );
  assert.equal(decideTerminalDelivery({ ...base, platform: "win32", psOutput: null }), false);
});

test("envNameRefusal: invalid names, the shared denylist (any case), and names already set", () => {
  const env = { API_KEY: "x", Path: "y" };
  assert.equal(envNameRefusal("api-key", env, "linux"), "invalid");
  for (const name of [
    "PATH",
    "path",
    "NODE_OPTIONS",
    "LD_PRELOAD",
    "DYLD_INSERT_LIBRARIES",
    "GIT_SSH_COMMAND",
    "PYTHONSTARTUP",
    "npm_config_script_shell",
    "BASH_ENV",
    "JAVA_TOOL_OPTIONS",
    "B6P_TOKEN",
    "HTTPS_PROXY",
    "KUBECONFIG",
    "MSBUILDSTARTUPDIRECTORY",
  ]) {
    assert.equal(envNameRefusal(name, {}, "linux"), "denied", name);
  }
  assert.equal(envNameRefusal("API_KEY", env, "linux"), "inherited");
  assert.equal(envNameRefusal("api_key", env, "linux"), null, "POSIX names are case-sensitive");
  assert.equal(envNameRefusal("api_key", env, "win32"), "inherited", "Windows names are not");
  assert.equal(envNameRefusal("STRIPE_KEY", env, "linux"), null);
});

test("withoutValues scrubs values of 4 or more characters, longest first", () => {
  assert.equal(withoutValues("bad 'sk_live_1' and sk_live_12", ["sk_live_1", "sk_live_12"]), "bad '***' and ***");
  assert.equal(withoutValues("abc a", ["abc", "a"]), "abc a", "short values are left");
});

test("shown drops every control character and redacts token shapes", () => {
  assert.equal(shown("a\u001b]52;c;aGk=\u0007b\u009bc\nd\te"), "a]52;c;aGk=bcde");
  const token = "b6p_t_" + "B".repeat(40);
  assert.ok(!shown(`x ${token}`).includes(token));
});

/** A fake terminal: a PassThrough that records raw-mode changes. */
function fakeTty(): RawInput & PassThrough & { modes: boolean[] } {
  const input = new PassThrough() as PassThrough & RawInput & { modes: boolean[]; isRaw: boolean };
  input.modes = [];
  input.isRaw = false;
  input.setRawMode = (mode: boolean) => {
    input.modes.push(mode);
    input.isRaw = mode;
    return input;
  };
  return input;
}

async function hidden(chunks: { text: string; afterMs?: number }[]) {
  const input = fakeTty();
  const output = new PassThrough();
  let written = "";
  output.on("data", (d: Buffer) => (written += d.toString()));
  const result = readHiddenLine(input, output, "Value: ", 40);
  for (const chunk of chunks) {
    await new Promise((r) => setTimeout(r, chunk.afterMs ?? 0));
    input.write(chunk.text);
  }
  try {
    return { result: await result, written, input };
  } catch (err) {
    return { error: err, written, input };
  }
}

test("readHiddenLine: one line, echoing nothing, raw mode restored", async () => {
  const { result, written, input } = await hidden([{ text: "s3cr" }, { text: "et\u007fT\r" }]);
  assert.deepEqual(result, { kind: "value", value: "s3creT" });
  assert.equal(written, "Value: \n", "nothing of the value, not even its length");
  assert.deepEqual(input.modes, [true, false]);
});

test("readHiddenLine: CRLF and Ctrl-D end the line; nothing typed is empty", async () => {
  assert.deepEqual((await hidden([{ text: "v1\r\n" }])).result, { kind: "value", value: "v1" });
  assert.deepEqual((await hidden([{ text: "v2\u0004" }])).result, { kind: "value", value: "v2" });
  assert.deepEqual((await hidden([{ text: "\r" }])).result, { kind: "empty" });
});

test("readHiddenLine: a multi-line paste is refused whole, in one read or several, and its rest is drained", async () => {
  const one = await hidden([{ text: "-----BEGIN KEY-----\rMIIB\r-----END KEY-----\r" }]);
  assert.deepEqual(one.result, { kind: "multi-line" });
  const later = await hidden([{ text: "{\r" }, { text: '  "k": 1\r}\r', afterMs: 10 }]);
  assert.deepEqual(later.result, { kind: "multi-line" });
  assert.equal(later.input.readableLength, 0, "nothing left unread for the shell");
});

test("readHiddenLine: Ctrl-C cancels", async () => {
  const { error } = await hidden([{ text: "abc\u0003" }]);
  assert.ok(error instanceof PromptCancelledError);
});

// Pinned: identical to the shared denylist web refuses at set time (campaign process.md). Change both together.
test("the denylist is exactly the shared one", () => {
  assert.deepEqual(
    [...DENIED_ENV_NAMES],
    [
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
    ]
  );
  assert.deepEqual(
    [...DENIED_ENV_PREFIXES],
    [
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
    ]
  );
});
