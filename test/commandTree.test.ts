// Unit spec for the `b6p` command tree.
//
// The point of the noun-first tree is that the top level is a namespace of
// platform subsystems, so a future `b6p forms pull` can be added without
// colliding with anything. That property is invisible to the type checker — it
// lives in commander's runtime registration — so it is pinned here.
//
// Authored in TS and bundled to dist-test/ by esbuild.test.js, then run with
// `node --test`; see the note in WindowsRestartManagerLockDiagnoser.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Command } from "commander";
import { buildProgram } from "../src/program";

/** The top-level verbs that predate the noun-first tree, kept as hidden aliases (deprecated, removal unscheduled). */
const DEPRECATED_ALIASES = ["push", "pull", "audit", "deploy", "setup"];

function program(): Command {
  return buildProgram("0.0.0-test");
}

function child(parent: Command, name: string): Command {
  const found = parent.commands.find((c) => c.name() === name);
  assert.ok(found, `expected a \`${name}\` command`);
  return found;
}

/**
 * Names commander would actually print under "Commands:".
 *
 * Asserted over `visibleCommands` rather than by regex against `helpInformation()`:
 * `\s` matches newlines, so `^\s+push\b` also matches the wrapped continuation
 * line of any description containing that word. The regex form would have passed
 * with the command deleted and failed the day a description wrapped awkwardly.
 */
function visibleTopLevel(): string[] {
  const root = program();
  return root
    .createHelp()
    .visibleCommands(root)
    .map((c) => c.name())
    .filter((n) => n !== "help");
}

test("no script verb occupies a top-level slot", () => {
  const visible = visibleTopLevel();
  for (const noun of ["script", "auth", "sessions", "config"]) {
    assert.ok(visible.includes(noun), `\`${noun}\` should be advertised`);
  }
  // The whole point of the refactor: the deprecated verbs still work but must not
  // occupy an advertised top-level slot, or the noun namespace is not actually free.
  for (const verb of DEPRECATED_ALIASES) {
    assert.ok(!visible.includes(verb), `\`${verb}\` should be hidden`);
  }
});

test("the advertised top level is exactly the documented set", () => {
  // `report` and `check-updates` are machine-local commands, not platform
  // subsystems; they are the acknowledged exceptions to the noun rule (see
  // AGENTS.md). Pinning the whole list means adding anything new is a deliberate
  // decision rather than a drift.
  assert.deepEqual(visibleTopLevel(), [
    "script",
    "component",
    "site",
    "auth",
    "kb",
    "marketplace",
    "secret",
    "sessions",
    "config",
    "report",
    "check-updates",
  ]);
});

test("component owns create, list, update, build, status and publish; a verb on an existing one takes an optional repo URL", () => {
  const component = child(program(), "component");
  assert.deepEqual(
    component.commands.map((c) => c.name()).filter((n) => n !== "help"),
    ["create", "list", "update", "build", "status", "publish"]
  );
  for (const verb of ["update", "build", "status", "publish"]) {
    assert.match(child(component, verb).usage(), /\[repo-url\]/, `${verb} takes an optional repo URL`);
  }
  assert.match(child(component, "create").usage(), /<repo-name>/);
  const create = child(component, "create").options;
  assert.deepEqual(
    create.map((o) => o.long),
    ["--host", "--display-name", "--summary", "--description", "--use-case"]
  );
  assert.ok(create.every((o) => o.mandatory), "a create guesses nothing, the organization least of all");
  const flags = (name: string): string[] => child(component, name).options.map((o) => o.long ?? "");
  assert.deepEqual(flags("list"), ["--host"]);
  assert.deepEqual(flags("update"), ["--display-name", "--summary", "--description", "--use-case"]);
  assert.ok(child(component, "update").options.every((o) => !o.mandatory));
  assert.deepEqual(flags("build"), ["--ref", "--no-wait"]);
  assert.deepEqual(flags("status"), ["--sha"]);
  assert.deepEqual(flags("publish"), []);
});

test("component create and update: every --use-case is kept, in order, and the texts arrive as typed", async () => {
  const texts = ["--display-name", "Task Board", "--summary", "s", "--description", "d"];
  const useCases = ["--use-case", "one", "--use-case", "two", "--use-case", "three"];
  const expected = { displayName: "Task Board", summary: "s", description: "d", useCase: ["one", "two", "three"] };
  for (const [verb, args, more] of [
    ["create", ["task-board", "--host", "https://host.invalid"], { host: "https://host.invalid" }],
    ["update", ["https://host.invalid/git/component/task-board.git"], {}],
  ] as const) {
    const root = program();
    let seen: { arg: unknown; opts: unknown } | undefined;
    child(child(root, "component"), verb).action((arg: unknown, opts: unknown) => {
      seen = { arg, opts };
    });
    await root.parseAsync(["component", verb, ...args, ...texts, ...useCases], { from: "user" });
    assert.deepEqual(seen, { arg: args[0], opts: { ...expected, ...more } }, verb);
  }
});

test("component create, list and update refuse a bad command line before any session", async () => {
  const run = (...args: string[]): Promise<unknown> => program().parseAsync(["component", ...args], { from: "user" });
  const create = (summary: string, host = "https://host.invalid"): Promise<unknown> =>
    run("create", "task-board", "--host", host, "--display-name", "T", "--summary", summary, "--description", "d", "--use-case", "u");
  const url = "https://host.invalid/git/component/task-board.git";
  await assert.rejects(create(" "), /--summary is empty/);
  await assert.rejects(create("s", "http://host.invalid"), /--host must be/);
  await assert.rejects(run("list", "x", "--host", "host.invalid"), /--host must be/);
  await assert.rejects(run("update", url), /Nothing to change/);
  await assert.rejects(run("update", url, "--use-case", "one", "--use-case", ""), /--use-case is empty/);
});

test("site owns deploy and status; deploy takes an optional repo URL and --site/--host/--no-wait", () => {
  const site = child(program(), "site");
  assert.deepEqual(
    site.commands.map((c) => c.name()).filter((n) => n !== "help"),
    ["deploy", "status"]
  );
  const flags = (name: string): string[] => child(site, name).options.map((o) => o.long ?? "");
  assert.deepEqual(flags("deploy"), ["--site", "--host", "--no-wait"]);
  assert.deepEqual(flags("status"), ["--site", "--host"]);
  assert.match(child(site, "deploy").usage(), /\[repo-url\]/);
});

test("script owns every script-tree verb", () => {
  const script = child(program(), "script");
  assert.deepEqual(
    script.commands.map((c) => c.name()).filter((n) => n !== "help"),
    ["push", "pull", "audit", "deploy", "setup"]
  );
});

test("deprecated top-level aliases are still registered and reachable", () => {
  const names = program().commands.map((c) => c.name());
  for (const verb of DEPRECATED_ALIASES) {
    assert.ok(names.includes(verb), `\`b6p ${verb}\` should still resolve`);
  }
});

test("each alias accepts exactly what its namespaced form accepts", () => {
  const root = program();
  const script = child(root, "script");
  for (const verb of DEPRECATED_ALIASES) {
    const alias = child(root, verb);
    const namespaced = child(script, verb);
    assert.deepEqual(
      alias.options.map((o) => o.flags),
      namespaced.options.map((o) => o.flags),
      `${verb}: options drifted`
    );
    assert.equal(alias.usage(), namespaced.usage(), `${verb}: arguments drifted`);
  }
});

test("the alias description carries the deprecation notice", () => {
  // This is the ONLY notice on the paths that never run an action — `b6p push
  // --help`, `b6p help push`, and any argument-validation failure — because the
  // preAction hook does not fire there.
  const root = program();
  const script = child(root, "script");
  for (const verb of DEPRECATED_ALIASES) {
    const alias = child(root, verb);
    assert.ok(
      alias.description().startsWith(child(script, verb).description()),
      `${verb}: alias description should extend the namespaced one`
    );
    assert.match(alias.description(), new RegExp(`deprecated: use \`b6p script ${verb}\``));
    assert.match(alias.helpInformation(), /deprecated/, `${verb}: --help must show the notice`);
  }
});

test("auth exposes a non-prompting status verb", () => {
  // `status` must exist for unattended use — it is the only way a script can ask
  // whether a token is stored without risking an interactive prompt.
  const auth = child(program(), "auth");
  assert.deepEqual(
    auth.commands.map((c) => c.name()).filter((n) => n !== "help"),
    ["set", "login", "logout", "refresh", "status", "setup-git", "git-credential", "mcp-headers", "clear", "token"]
  );
});

test("auth git-credential and mcp-headers are registered but hidden from help; setup-git is shown", () => {
  // git runs `b6p auth git-credential get|store|erase`; a person never types it.
  const auth = child(program(), "auth");
  const visible = auth
    .createHelp()
    .visibleCommands(auth)
    .map((c) => c.name());
  assert.ok(!visible.includes("git-credential"), "git-credential must not be listed in `b6p auth --help`");
  // An MCP client runs `b6p auth mcp-headers`; a person never types it.
  assert.ok(!visible.includes("mcp-headers"), "mcp-headers must not be listed in `b6p auth --help`");
  assert.ok(child(auth, "status").options.some((o) => o.long === "--check"));
  assert.ok(visible.includes("setup-git"));
  assert.ok(child(auth, "setup-git").options.some((o) => o.long === "--remove"));
});

test("kb, marketplace and auth token own their gateway verbs", () => {
  const names = (c: Command) => c.commands.map((x) => x.name()).filter((n) => n !== "help");
  const root = program();
  assert.deepEqual(names(child(root, "kb")), ["list", "pull", "read", "push", "create", "set"]);
  const read = child(child(root, "kb"), "read");
  assert.ok(read.options.some((o) => o.long === "--clone"));
  assert.ok(read.options.some((o) => o.long === "--no-fallback"));
  assert.deepEqual(names(child(root, "marketplace")), [
    "list",
    "pull",
    "create",
    "get",
    "edit",
    "archive",
    "unarchive",
    "rename",
    "delete",
    "push-status",
    "retry",
    "tombstones",
    "purge",
  ]);
  assert.deepEqual(names(child(child(root, "auth"), "token")), ["list", "create", "revoke", "rotate", "refreshable"]);
  assert.ok(!root.commands.some((c) => c.name() === "token"), "token commands live under `auth`, not at the top");
});
