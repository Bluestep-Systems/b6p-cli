// Unit spec for `b6p secret`'s pure parts: the output masking, splitting run's operands at `--`, the environment
// name rule, the exit code, the grant flags, the host lookup and the error texts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { Err } from "@bluestep-systems/b6p-core";
import {
  SecretMasker,
  exitCodeOf,
  isEnvName,
  maskNeedles,
  pipeMasked,
  signalPlan,
  splitRunArgs,
} from "../src/secretRun";
import { planGrant, resolveSecretsHost, stripOneNewline } from "../src/commands/secret";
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
  assert.match(text, /b6p auth set/);
  assert.match(text, /`b6p auth login` does not ask for them yet/);

  const forbidden = new Err.SecretsForbiddenError("PUT y", { project: "payments", secretName: "K" });
  assert.match(describeSecretsError(forbidden, "set") ?? "", /needs write access on project payments/);
  assert.match(describeSecretsError(forbidden, "project-create") ?? "", /Only organization administrators/);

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
