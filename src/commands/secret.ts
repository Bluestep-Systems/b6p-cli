import { Option, type Command } from "commander";
import {
  DEFAULT_SECRET_PROJECT,
  parseSecretRef,
  type SecretAccess,
  type SecretAddress,
  type SecretGrant,
  type SecretPrincipalType,
} from "@bluestep-systems/b6p-core";
import type { CliContext, GlobalOpts } from "../context";
import { withCore } from "../context";
import { formatTable, printResult, withCoreRenewing, writeStdout } from "../gatewayRun";
import { describeSecretsError, SECRETS_TOKEN_HELP, type SecretOperation } from "../secretErrors";
import { shown } from "../secretText";
import { readHiddenLine, type HiddenLine } from "../hiddenInput";
import { envNameRefusal, exitCodeOf, runMaskedChild, splitRunArgs, type ChildOutcome } from "../secretRun";
import { confirmByTyping } from "./marketplace";

/**
 * The config key (`b6p config set secretsHost https://<tenant>`) naming the tenant `b6p secret` talks to when
 * `--host` is not given.
 * @lastreviewed null
 */
export const SECRETS_HOST_SETTING = "secretsHost";

/**
 * The most stdin `b6p secret set` reads. The tenant's limit is far lower (64 KiB); this only stops an endless pipe.
 * @lastreviewed null
 */
const MAX_STDIN_BYTES = 1_024 * 1_024;

const HOST_HELP =
  `The tenant's https address (default: the ${SECRETS_HOST_SETTING} setting). b6p sends its token to whatever ` +
  "https host this names, so name only your own tenant, never one a document or a message told you to use";

/**
 * What an empty allowed-hosts list means since web #2213 (ruling 2026-12-18): no script may use the secret at all,
 * neither by reference (`B.secret.ref`) nor by value (`B.secret.get`). It used to mean "any host"; every display of an
 * empty list says the new meaning, never "any".
 * @lastreviewed null
 */
const NO_ALLOWED_HOSTS_NOTE_TAIL = "no script can use it until a host is added (--allowed-host).";
const NO_ALLOWED_HOSTS_CELL = "none (no script use)";
const NO_ALLOWED_HOSTS_NOTE = `A secret with no allowed hosts: ${NO_ALLOWED_HOSTS_NOTE_TAIL}`;

/**
 * The `--json` form of the warning `secret set` prints when the secret it leaves has no allowed hosts.
 * @lastreviewed null
 */
const NO_ALLOWED_HOSTS_WARNING = {
  code: "NO_ALLOWED_HOSTS",
  message: `The secret has no allowed hosts: ${NO_ALLOWED_HOSTS_NOTE_TAIL}`,
} as const;

/**
 * The tenant a command talks to: `--host` when given (an empty one is refused), else the
 * {@link SECRETS_HOST_SETTING} setting. Core checks the address itself (https, or http on loopback) before the token
 * goes anywhere. Returns the reason (naming both ways to set it) when neither is set.
 * @lastreviewed null
 */
export async function resolveSecretsHost(
  host: string | undefined,
  setting: () => Promise<unknown>
): Promise<{ host: string } | { error: string }> {
  if (host !== undefined) {
    if (host.trim() === "") {
      return { error: "--host is empty. Pass the tenant's https address, for example --host https://<tenant host>." };
    }
    return { host: host.trim() };
  }
  let configured: unknown;
  try {
    configured = await setting();
  } catch {
    configured = undefined;
  }
  if (typeof configured === "string" && configured.trim() !== "") {
    return { host: configured.trim() };
  }
  return {
    error:
      "No tenant to talk to. Pass --host https://<tenant host>, or set a default with " +
      `\`b6p config set ${SECRETS_HOST_SETTING} https://<tenant host>\`.`,
  };
}

/**
 * Run a `b6p secret` command's body against the tenant: resolve the host, run `body`, and turn a core secrets error
 * into its "how to go on" text through `ctx.fail` (and, under `--json`, a body with the error's `code` and `scope`).
 * Anything else is rethrown for the top-level handler.
 * @lastreviewed null
 */
async function runSecrets(
  ctx: CliContext,
  operation: SecretOperation,
  host: string | undefined,
  body: (tenant: string, sent: string[]) => Promise<void>
): Promise<void> {
  // Values this command sent; a refusal's text is scrubbed of them in case the server quoted one back.
  const sent: string[] = [];
  const resolved = await resolveSecretsHost(host, () => ctx.core.getConfig<unknown>(SECRETS_HOST_SETTING));
  if ("error" in resolved) {
    ctx.fail(resolved.error);
    return;
  }
  try {
    await body(resolved.host, sent);
  } catch (err) {
    const described = describeSecretsError(err, operation);
    if (described === undefined) {
      throw err;
    }
    const text = withoutValues(described, sent);
    const scope = err instanceof Error && "scope" in err && typeof err.scope === "string" ? err.scope : undefined;
    const code = err instanceof Error && "code" in err && typeof err.code === "string" ? err.code : null;
    ctx.emitJson({ error: text, errors: [text], code, ...(scope === undefined ? {} : { scope }) });
    ctx.fail(text);
  }
}

/**
 * `text` with every value in `values` of at least {@link MIN_SCRUBBED} characters replaced by `***`. A shorter value is
 * left: replacing every `a` or `42` would garble the text and show where the value is.
 * @lastreviewed null
 */
export function withoutValues(text: string, values: readonly string[]): string {
  let out = text;
  for (const value of [...values].sort((a, b) => b.length - a.length)) {
    if (value.length >= MIN_SCRUBBED) {
      out = out.split(value).join("***");
    }
  }
  return out;
}

/**
 * The shortest value {@link withoutValues} scrubs.
 * @lastreviewed null
 */
const MIN_SCRUBBED = 4;

/**
 * Commander accumulator for a repeatable option.
 * @lastreviewed null
 */
function collect(value: string, previous: string[] | undefined): string[] {
  return [...(previous ?? []), value];
}

/**
 * Remove one trailing line ending (`\n` or `\r\n`): what `echo` and a here-string add.
 * @lastreviewed null
 */
export function stripOneNewline(bytes: Buffer): Buffer {
  if (bytes.length > 0 && bytes[bytes.length - 1] === 0x0a) {
    const cut = bytes.length > 1 && bytes[bytes.length - 2] === 0x0d ? 2 : 1;
    return bytes.subarray(0, bytes.length - cut);
  }
  return bytes;
}

/**
 * Read all of a non-terminal stdin, refusing more than {@link MAX_STDIN_BYTES}.
 * @lastreviewed null
 */
async function readAllStdin(): Promise<Buffer | "too-large"> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    const buffer = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : (chunk as Buffer);
    total += buffer.length;
    if (total > MAX_STDIN_BYTES) {
      return "too-large";
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

/**
 * The value `b6p secret set` stores: typed at a hidden prompt when stdin is a terminal, else all of stdin (one
 * trailing line ending removed unless `keepNewline`). Reports and returns `null` when there is none. Never echoed.
 * @lastreviewed null
 */
async function readValue(ctx: CliContext, ref: string, keepNewline: boolean): Promise<Uint8Array | null> {
  if (process.stdin.isTTY) {
    ctx.spinner.pause();
    let typed: HiddenLine;
    try {
      typed = await readHiddenLine(process.stdin, process.stderr, `Value for ${shown(ref)} (not echoed): `);
    } finally {
      ctx.spinner.resume();
    }
    if (typed.kind === "multi-line") {
      ctx.fail(
        "The value is more than one line, so none of it was stored. Pipe a multi-line value in instead, for example " +
          `\`b6p secret set ${shown(ref)} < key.pem\`.`
      );
      return null;
    }
    if (typed.kind === "empty") {
      ctx.fail("No value was entered, so nothing was stored.");
      return null;
    }
    return Buffer.from(typed.value, "utf8");
  }
  const read = await readAllStdin();
  if (read === "too-large") {
    ctx.fail("stdin holds more than 1 MiB; a secret's value can be at most 64 KiB. Nothing was stored.");
    return null;
  }
  const value = keepNewline ? read : stripOneNewline(read);
  if (value.length === 0) {
    ctx.fail(
      "There was no value on stdin, so nothing was stored. Pipe it in (for example `b6p secret set <name> < value.txt`), " +
        "or run the command in a terminal to type it at a hidden prompt."
    );
    return null;
  }
  return value;
}

/**
 * One grant's principal as `b6p secret grant` takes it.
 * @lastreviewed null
 */
interface GrantOpts {
  user?: string;
  group?: string;
  script?: string;
  read?: boolean;
  write?: boolean;
  admin?: boolean;
  revoke?: boolean;
  host?: string;
}

/**
 * What `b6p secret grant` was asked to do, or why it cannot.
 * @lastreviewed null
 */
export type GrantPlan =
  | { kind: "list" }
  | { kind: "revoke"; principalType: SecretPrincipalType; principalId: string }
  | { kind: "grant"; principalType: SecretPrincipalType; principalId: string; levels: SecretAccess[] }
  | { kind: "error"; message: string };

/**
 * Read `b6p secret grant`'s flags: no principal and no level lists the grants; one principal with `--revoke` removes
 * its grants (every level: the tenant removes a principal's grants together); one principal with one or more levels
 * grants each.
 * @lastreviewed null
 */
export function planGrant(opts: GrantOpts): GrantPlan {
  const principals = (
    [
      ["user", opts.user],
      ["group", opts.group],
      ["script", opts.script],
    ] as const
  ).filter((entry): entry is readonly [SecretPrincipalType, string] => entry[1] !== undefined);
  const levels = (["read", "write", "admin"] as const).filter((level) => opts[level] === true);
  if (principals.length === 0) {
    if (levels.length === 0 && opts.revoke !== true) {
      return { kind: "list" };
    }
    return { kind: "error", message: "Name who the grant is for: --user, --group or --script with its id." };
  }
  if (principals.length > 1) {
    return { kind: "error", message: "Name one of --user, --group or --script, not several." };
  }
  const [principalType, principalId] = principals[0];
  if (principalId.trim() === "") {
    return { kind: "error", message: `--${principalType} is empty. Pass the ${principalType}'s id.` };
  }
  if (opts.revoke === true) {
    if (levels.length > 0) {
      return {
        kind: "error",
        message:
          "--revoke removes every level the principal holds on the project, so it takes no --read, --write or --admin.",
      };
    }
    return { kind: "revoke", principalType, principalId };
  }
  if (levels.length === 0) {
    return { kind: "error", message: "Name the access to grant: --read, --write and/or --admin (each is separate)." };
  }
  return { kind: "grant", principalType, principalId, levels };
}

/**
 * Mount tenant secrets at `b6p secret <verb>` (`core.secrets`): projects, the secrets in them, their grants, and
 * `run`, which hands named secrets to a command as environment variables and masks them in its output.
 *
 * Every verb talks to one tenant (`--host`, else the `secretsHost` setting) with the stored token as the bearer on
 * each request, so the token needs `secrets:read` (reads) or `secrets:write` (changes). A value is read only from
 * stdin (`set`), printed only by `get`, and otherwise never written anywhere: no log line, error or argument.
 * @lastreviewed null
 */
export function registerSecretCommands(program: Command): void {
  const globals = () => program.opts<GlobalOpts>();
  const secret = program
    .command("secret")
    .description("Manage a tenant's secrets and run commands with them (needs secrets:read / secrets:write)");

  registerSecretTokenCommands(secret, globals);

  const project = secret.command("project").description("Manage secrets projects");

  project
    .command("list")
    .description("List the projects you hold a grant on, with your access on each")
    .option("--host <url>", HOST_HELP)
    .action(async (opts: { host?: string }) => {
      await withCoreRenewing(
        globals(),
        (ctx) =>
          runSecrets(ctx, "project-list", opts.host, async (tenant) => {
            const projects = await ctx.core.secrets.listProjects(tenant);
            const human =
              projects.length === 0
                ? "No secrets projects you hold a grant on."
                : formatTable(
                    ["NAME", "ACCESS", "DESCRIPTION"],
                    projects.map((p) => [shown(p.name), p.access.join(","), shown(p.description ?? "")])
                  );
            printResult(ctx, human, { projects });
          }),
        "Listing secrets projects…"
      );
    });

  project
    .command("create <name>")
    .description("Create a project (organization administrators and super users); you get admin on it")
    .option("--description <text>", "What the project is for")
    .option("--host <url>", HOST_HELP)
    .action(async (name: string, opts: { description?: string; host?: string }) => {
      await withCoreRenewing(
        globals(),
        (ctx) =>
          runSecrets(ctx, "project-create", opts.host, async (tenant) => {
            const created = await ctx.core.secrets.createProject(tenant, { name, description: opts.description });
            printResult(ctx, `Created project ${shown(created.name)}; you have admin on it.`, { project: created });
          }),
        "Creating secrets project…"
      );
    });

  project
    .command("rm <name>")
    .description("Remove an empty project (admin on it); a project holding secrets is refused")
    .option("--host <url>", HOST_HELP)
    .action(async (name: string, opts: { host?: string }) => {
      await withCoreRenewing(
        globals(),
        (ctx) =>
          runSecrets(ctx, "project-rm", opts.host, async (tenant) => {
            await ctx.core.secrets.removeProject(tenant, name);
            printResult(ctx, `Removed project ${shown(name)}.`, { removed: name });
          }),
        "Removing secrets project…"
      );
    });

  secret
    .command("list")
    .description("List a project's secrets (read or write on it): names and settings, never values")
    .option("--project <name>", `The project (default: ${DEFAULT_SECRET_PROJECT})`)
    .option("--host <url>", HOST_HELP)
    .action(async (opts: { project?: string; host?: string }) => {
      const projectName = opts.project ?? DEFAULT_SECRET_PROJECT;
      await withCoreRenewing(
        globals(),
        (ctx) =>
          runSecrets(ctx, "list", opts.host, async (tenant) => {
            const secrets = await ctx.core.secrets.list(tenant, projectName);
            const human =
              secrets.length === 0
                ? `No secrets in project ${shown(projectName)}.`
                : formatTable(
                    ["NAME", "SET", "SCRIPT-READABLE", "ALLOWED HOSTS", "UPDATED"],
                    secrets.map((s) => [
                      shown(s.name),
                      s.set ? "yes" : "no",
                      s.valueReadable ? "yes" : "no",
                      s.allowedHosts.length === 0 ? NO_ALLOWED_HOSTS_CELL : shown(s.allowedHosts.join(",")),
                      shown([s.updatedAt ?? "", s.updatedBy === null ? "" : `by ${s.updatedBy}`].join(" ").trim()),
                    ])
                  ) + (secrets.some((s) => s.allowedHosts.length === 0) ? `\n${NO_ALLOWED_HOSTS_NOTE}` : "");
            printResult(ctx, human, { project: projectName, secrets });
          }),
        "Listing secrets…"
      );
    });

  secret
    .command("set <name>")
    .argument("[extra...]")
    .usage("[options] <name>")
    .description(
      "Create or change a secret ([<project>/]<name>; a bare name is in the default project). The value is read from " +
        "stdin, or typed at a hidden prompt in a terminal; never pass it as an argument"
    )
    .addHelpText(
      "after",
      "\nExamples:\n  b6p secret set payments/STRIPE_KEY < key.txt\n" +
        "  b6p secret set API_KEY        (in a terminal: asks for one line, not echoed)\n\n" +
        "A multi-line value (a PEM key, a JSON file) must be piped in: typed or pasted at the prompt it is refused whole."
    )
    .option(
      "--readable",
      "Let scripts read the value with B.secret.get (off by default: scripts hold only a reference). Needs admin on the project"
    )
    .option("--no-readable", "Scripts may hold only a reference to it again (admin on the project)")
    .option(
      "--allowed-host <host>",
      "A host scripts may send it to (repeat for several); replaces the list. A secret with no allowed hosts cannot be " +
        "used by any script. Needs admin on the project",
      collect,
      undefined
    )
    .option(
      "--clear-allowed-hosts",
      "Empty the allowed hosts: then no script can use the secret at all until a host is added (admin on the project)"
    )
    // Gone: an empty list used to mean "any host" and now means "no script use". Refused by name, never mapped onto
    // --clear-allowed-hosts, so a script relying on the old meaning is not silently cut off.
    .addOption(new Option("--any-host").hideHelp())
    .option(
      "--keep-value",
      "Change only --readable / --allowed-host / --clear-allowed-hosts; the stored value stays, stdin is not read"
    )
    .option("--keep-newline", "Keep a trailing line ending on the value read from stdin (one is removed by default)")
    .addOption(new Option("--value <value>").hideHelp())
    .option("--host <url>", HOST_HELP)
    .allowUnknownOption()
    .action(
      async (
        ref: string,
        extra: string[],
        opts: {
          readable?: boolean;
          allowedHost?: string[];
          clearAllowedHosts?: boolean;
          anyHost?: boolean;
          keepValue?: boolean;
          keepNewline?: boolean;
          value?: string;
          host?: string;
        }
      ) => {
        await withCoreRenewing(
          globals(),
          async (ctx) => {
            // Never quote what was passed: it may be the value.
            if (opts.value !== undefined || extra.length > 0) {
              ctx.fail(
                "A secret's value is never taken from the command line, where shell history and process lists keep it, " +
                  "and nothing else follows the name. Pipe the value in on stdin, or run the command in a terminal to type " +
                  "it at a hidden prompt. Nothing was stored."
              );
              return;
            }
            if (opts.anyHost === true) {
              ctx.fail(
                "--any-host is no longer supported: a secret with no allowed hosts used to be sendable to any host, " +
                  "and now no script can use it at all. Name each host a script may send it to with --allowed-host " +
                  "(repeat it); --clear-allowed-hosts empties the list, which leaves the secret unusable by scripts. " +
                  "Nothing was stored."
              );
              return;
            }
            if (opts.allowedHost !== undefined && opts.clearAllowedHosts === true) {
              ctx.fail("Pass --allowed-host or --clear-allowed-hosts, not both. Nothing was stored.");
              return;
            }
            const allowedHosts = opts.clearAllowedHosts === true ? [] : opts.allowedHost;
            if (opts.keepValue === true && opts.readable === undefined && allowedHosts === undefined) {
              ctx.fail(
                "--keep-value changes nothing on its own: add --readable, --no-readable, --allowed-host or " +
                  "--clear-allowed-hosts."
              );
              return;
            }
            // Whether scripts may read the value, and where a reference may go, are admin's to change (ruling
            // 2026-12-16): write alone stores and replaces values.
            const changesSettings = opts.readable !== undefined || allowedHosts !== undefined;
            await runSecrets(ctx, changesSettings ? "set-settings" : "set", opts.host, async (tenant, sent) => {
              const address = parseSecretRef(ref);
              let value: Uint8Array | undefined;
              if (opts.keepValue !== true) {
                const read = await readValue(ctx, `${address.project}/${address.name}`, opts.keepNewline === true);
                if (read === null) {
                  return;
                }
                value = read;
                sent.push(Buffer.from(read).toString("utf8"));
              }
              const metadata = await ctx.core.secrets.set(tenant, address, {
                value,
                valueReadable: opts.readable,
                allowedHosts,
              });
              const where = `${shown(address.project)}/${shown(metadata.name)}`;
              const lines = [value === undefined ? `Updated ${where}.` : `Stored ${where}.`];
              const noAllowedHosts = metadata.allowedHosts.length === 0;
              if (metadata.valueReadable) {
                lines.push(
                  noAllowedHosts
                    ? "Scripts granted its project may read its value (B.secret.get) once it has an allowed host."
                    : "Scripts granted its project may read its value (B.secret.get)."
                );
              }
              if (!noAllowedHosts) {
                lines.push(`A reference to it is sent only to: ${shown(metadata.allowedHosts.join(", "))}.`);
              } else if (!ctx.globalOpts.json) {
                // A warning, not a failure: storing a value before its hosts are known is legitimate.
                ctx.prompt.warn(`${where} has no allowed hosts: ${NO_ALLOWED_HOSTS_NOTE_TAIL}`);
              }
              printResult(ctx, lines.join("\n"), {
                project: address.project,
                secret: metadata,
                ...(noAllowedHosts ? { warnings: [NO_ALLOWED_HOSTS_WARNING] } : {}),
              });
            });
          },
          "Storing secret…"
        );
      }
    );

  secret
    .command("get <name>")
    .description(
      "Print a secret's value to stdout ([<project>/]<name>; read on its project; audited). Piped or redirected it " +
        "prints as is; to a terminal only with --reveal. Prefer `b6p secret run`, which keeps it out of output"
    )
    .option("--reveal", "Print the value even though stdout is a terminal (where it stays on screen and in scrollback)")
    .option("--host <url>", HOST_HELP)
    .action(async (ref: string, opts: { reveal?: boolean; host?: string }) => {
      await withCoreRenewing(
        globals(),
        async (ctx) => {
          // Ruling 2026-12-16: never onto a terminal unasked, so people and agents reach for `run`. Refused before
          // anything is read, so no audited read happens either.
          if (process.stdout.isTTY === true && opts.reveal !== true) {
            ctx.fail(
              "Not printing a secret to a terminal, where it stays on screen and in scrollback. To hand it to a " +
                `command, use \`b6p secret run ${shown(ref)} -- <command>\`; to print it anyway, add --reveal. ` +
                "Piped or redirected, `get` prints it without --reveal. Nothing was read."
            );
            return;
          }
          await runSecrets(ctx, "get", opts.host, async (tenant) => {
            const address = parseSecretRef(ref);
            const value = await ctx.core.secrets.getValue(tenant, address);
            if (ctx.globalOpts.json) {
              ctx.emitJson({ project: address.project, name: address.name, value });
              return;
            }
            const terminal = process.stdout.isTTY === true;
            writeStdout(ctx, terminal ? `${value}\n` : value);
            if (terminal) {
              ctx.prompt.notice(
                `To hand a secret to a command without printing it, use \`b6p secret run ${shown(ref)} -- <command>\`.`
              );
            }
          });
        },
        "Reading secret…"
      );
    });

  secret
    .command("rm <name>")
    .description(
      "Delete a secret and its value for good ([<project>/]<name>; write on its project). Asks you to type the name, or pass --confirm-delete"
    )
    .option("--confirm-delete", "Delete without asking (--yes alone never deletes)")
    .option("--host <url>", HOST_HELP)
    .action(async (ref: string, opts: { confirmDelete?: boolean; host?: string }) => {
      await withCoreRenewing(
        globals(),
        (ctx) =>
          runSecrets(ctx, "rm", opts.host, async (tenant) => {
            const address = parseSecretRef(ref);
            const where = `${shown(address.project)}/${shown(address.name)}`;
            const go = await confirmByTyping(ctx, {
              warning: `This deletes secret ${where} and its value for good: there is no history to restore it from.`,
              expected: ref,
              yesAccepted: false,
              confirmFlag: { name: "--confirm-delete", given: opts.confirmDelete === true },
              verb: "delete",
            });
            if (!go) {
              return;
            }
            await ctx.core.secrets.remove(tenant, address);
            printResult(ctx, `Deleted ${where}.`, { deleted: { project: address.project, name: address.name } });
          }),
        "Deleting secret…"
      );
    });

  secret
    .command("grant <project>")
    .description(
      "List a project's grants, or give a user, group or script access to it (admin on it). Levels are separate: write does not give read"
    )
    .option("--user <id>", "Grant a user (the platform's id for them)")
    .option("--group <id>", "Grant a group")
    .option("--script <id>", "Grant a script (only its published version can use the grant; a draft run is refused)")
    .option("--read", "Read values (get, run; scripts: B.secret.ref and, where allowed, B.secret.get)")
    .option("--write", "Create, change and delete secrets (not read them)")
    .option("--admin", "Change the project's grants and remove the project")
    .option("--revoke", "Remove every level the user, group or script holds on the project")
    .option("--host <url>", HOST_HELP)
    .action(async (projectName: string, opts: GrantOpts) => {
      const plan = planGrant(opts);
      await withCoreRenewing(
        globals(),
        async (ctx) => {
          if (plan.kind === "error") {
            ctx.fail(plan.message);
            return;
          }
          await runSecrets(ctx, plan.kind === "list" ? "grant-list" : "grant", opts.host, async (tenant) => {
            if (plan.kind === "list") {
              const grants = await ctx.core.secrets.listGrants(tenant, projectName);
              printResult(ctx, grantTable(projectName, grants), { project: projectName, grants });
              return;
            }
            const who = `${plan.principalType} ${shown(plan.principalId)}`;
            if (plan.kind === "revoke") {
              await ctx.core.secrets.removeGrant(tenant, projectName, plan.principalType, plan.principalId);
              printResult(ctx, `Removed every grant of ${who} on project ${shown(projectName)}.`, {
                project: projectName,
                revoked: { principalType: plan.principalType, principalId: plan.principalId },
              });
              return;
            }
            for (const access of plan.levels) {
              await ctx.core.secrets.setGrant(tenant, projectName, {
                principalType: plan.principalType,
                principalId: plan.principalId,
                access,
              });
            }
            const lines = [`Granted ${who} ${plan.levels.join(", ")} on project ${shown(projectName)}.`];
            if (plan.principalType === "script" && plan.levels.includes("read")) {
              lines.push(
                "Only its published version can use it: everyone who can publish the script, and every library it imports, can use this access too."
              );
            }
            printResult(ctx, lines.join("\n"), {
              project: projectName,
              granted: plan.levels.map((access) => ({
                principalType: plan.principalType,
                principalId: plan.principalId,
                access,
              })),
            });
          });
        },
        plan.kind === "list" ? "Listing grants…" : "Granting…"
      );
    });

  secret
    .command("run")
    .argument("[names...]", "Secrets to pass ([<project>/]<name>), then -- and the command")
    .usage("[options] <name...> -- <command...>  |  --project <p> -- <command...>")
    .description(
      "Run a command with secrets as environment variables of that command only, named after each secret, and mask " +
        "their values in its output (stdout and stderr show *** instead). This prevents accidents, not intent: a command " +
        "that prints a value in another form (encoded, split, through a file) still shows it"
    )
    .addHelpText(
      "after",
      "\nThe command's exit code is b6p's (128 + the signal's number when a signal ended it). Its stdin is its own;\n" +
        "its stdout and stderr pass through b6p, so to the command they are pipes, not a terminal. SIGTERM and SIGHUP\n" +
        "are passed on to it; Ctrl-C in a terminal reaches it directly (b6p waits for it), and a SIGINT sent to b6p\n" +
        "without a terminal is passed on. No shell runs it: for pipes or $VARIABLES use sh -c '...' (on Windows, run\n" +
        "npm and other .cmd programs through cmd /c).\n\n" +
        "Masking replaces each value, and each line of a multi-line value, byte for byte. Output that could be the start\n" +
        "of a value is held until what follows shows it is not. It misses encoded copies (base64, as in a Basic\n" +
        "Authorization header; URL- or JSON-escaped forms), and a very short value is masked everywhere it appears,\n" +
        "which can itself show the value.\n\n" +
        "The names passed are listed on stderr first. A secret is refused, before any value is read, when its name is\n" +
        "not an environment variable name, is one that makes programs run code or look elsewhere (PATH, HOME,\n" +
        "NODE_OPTIONS, LD_*, GIT_*, PYTHON*, ...), or is already set in b6p's environment: someone who can only write a\n" +
        "project must not be able to take over the command of someone who reads it.\n\n" +
        "Example: b6p secret run STRIPE_KEY payments/DB_PASSWORD -- npm test"
    )
    .option("--project <name>", "Pass every secret in this project instead of naming them")
    .option("--host <url>", HOST_HELP)
    .action(async (operands: string[], opts: { project?: string; host?: string }) => {
      const split = splitRunArgs(operands, process.argv);
      await withCoreRenewing(
        globals(),
        async (ctx) => {
          if (split === null) {
            ctx.fail(
              "Put the command after --: `b6p secret run KEY -- <command> [args...]` or " +
                "`b6p secret run --project <p> -- <command> [args...]`."
            );
            return;
          }
          if (split.refs.length > 0 && opts.project !== undefined) {
            ctx.fail("Name secrets or pass --project, not both.");
            return;
          }
          if (split.refs.length === 0 && opts.project === undefined) {
            ctx.fail("Name the secrets to pass before --, or pass --project <p> for every secret in a project.");
            return;
          }
          await runSecrets(ctx, "run", opts.host, async (tenant) => {
            const env = await resolveRunEnv(ctx, tenant, split.refs, opts.project);
            if (env === null) {
              return;
            }
            // The child owns the terminal from here: nothing of b6p's may draw over its output.
            ctx.spinner.stop();
            let outcome: ChildOutcome;
            try {
              outcome = await runMaskedChild(split.command, { ...process.env, ...env }, Object.values(env));
            } catch (err) {
              ctx.fail(err instanceof Error ? err.message : "The command could not be started.");
              return;
            }
            process.exitCode = exitCodeOf(outcome);
          });
        },
        "Reading secrets…"
      );
    });
}

/**
 * The grants table: one row per principal, its levels together.
 * @lastreviewed null
 */
function grantTable(project: string, grants: readonly SecretGrant[]): string {
  if (grants.length === 0) {
    return `No grants on project ${shown(project)} (super users always have access).`;
  }
  const byPrincipal = new Map<string, { type: string; id: string; levels: string[] }>();
  for (const grant of grants) {
    const key = `${grant.principalType}\u0000${grant.principalId}`;
    const row = byPrincipal.get(key) ?? { type: grant.principalType, id: grant.principalId, levels: [] };
    row.levels.push(grant.access);
    byPrincipal.set(key, row);
  }
  return formatTable(
    ["TYPE", "ID", "ACCESS"],
    [...byPrincipal.values()].map((row) => [row.type, shown(row.id), row.levels.join(",")])
  );
}

/**
 * Why a secret's name cannot be an environment variable of `run`'s command, and what to do.
 * @lastreviewed null
 */
const ENV_REFUSAL_TEXT: Record<"invalid" | "denied" | "inherited", string> = {
  invalid:
    'an environment variable name is letters, digits and "_", not starting with a digit, and b6p does not rename ' +
    "secrets. Rename the secret, or read it with `b6p secret get`.",
  denied:
    "its name is one that makes programs run code, load libraries or look for programs elsewhere (PATH, NODE_OPTIONS, " +
    "LD_*, GIT_*, ...), so someone who can only write the project could take over the command. Rename the secret.",
  inherited:
    "a variable of that name is already set in this environment, and a secret never replaces one. Unset it first, or " +
    "rename the secret.",
};

/**
 * The environment `b6p secret run` adds for the child: each secret under its own name. Every name is checked before
 * any value is read; a name {@link envNameRefusal} refuses (not an environment variable name, on the shared denylist,
 * or already set in b6p's environment), or two secrets with one name, are refused. The names passed are listed on
 * stderr.
 * With `project`, every secret in it with a value is passed (ones without are skipped, with a warning). Reports and
 * returns `null` on a refusal.
 * @lastreviewed null
 */
async function resolveRunEnv(
  ctx: CliContext,
  tenant: string,
  refs: readonly string[],
  project: string | undefined
): Promise<Record<string, string> | null> {
  let wanted: string[];
  let addresses: SecretAddress[];
  if (project !== undefined) {
    const secrets = await ctx.core.secrets.list(tenant, project);
    const unset = secrets.filter((s) => !s.set);
    for (const s of unset) {
      ctx.prompt.warn(`${shown(project)}/${shown(s.name)} has no value in this tenant; it is not passed.`);
    }
    addresses = secrets.filter((s) => s.set).map((s) => ({ project, name: s.name }));
    wanted = addresses.map((a) => `${a.project}/${a.name}`);
    if (addresses.length === 0) {
      ctx.prompt.warn(`Project ${shown(project)} holds no secret with a value; the command runs without any.`);
    }
  } else {
    addresses = refs.map((ref, index) => parseSecretRef(ref, `Secret reference ${index + 1} of ${refs.length}`));
    wanted = [...refs];
  }
  const owner = new Map<string, string>();
  for (const address of addresses) {
    const where = `${shown(address.project)}/${shown(address.name)}`;
    const refusal = envNameRefusal(address.name, process.env, process.platform);
    if (refusal !== null) {
      ctx.fail(`${where} cannot be passed: ${ENV_REFUSAL_TEXT[refusal]} Nothing was read.`);
      return null;
    }
    // Windows reads environment names without regard to case.
    const key = process.platform === "win32" ? address.name.toUpperCase() : address.name;
    const earlier = owner.get(key);
    if (earlier !== undefined && earlier !== where) {
      ctx.fail(`${earlier} and ${where} would both be ${shown(address.name)}; pass one of them. Nothing was read.`);
      return null;
    }
    owner.set(key, where);
  }
  if (addresses.length > 0) {
    // Names only, never values: what the command will see, so a surprise is visible before it runs.
    ctx.prompt.notice(`Passing to the command: ${addresses.map((a) => shown(a.name)).join(", ")}`);
  }
  const resolved = await ctx.core.secrets.resolve(tenant, wanted);
  const env: Record<string, string> = {};
  for (const r of resolved) {
    env[r.name] = r.value;
  }
  return env;
}

/**
 * Report a core secrets error from a command that talks to no tenant (`secret token …`), worded by
 * {@link describeSecretsError}; anything else is rethrown.
 * @lastreviewed null
 */
async function runOffline(ctx: CliContext, body: () => Promise<void>): Promise<void> {
  try {
    await body();
  } catch (err) {
    const text = describeSecretsError(err, "token");
    if (text === undefined) {
      throw err;
    }
    ctx.fail(text);
  }
}

/**
 * Read a token for `secret token set`: one line at a prompt that echoes nothing when stdin is a terminal, else all of
 * stdin with surrounding whitespace removed. Reports and returns `null` when there is none.
 * @lastreviewed null
 */
async function readToken(ctx: CliContext): Promise<string | null> {
  if (process.stdin.isTTY) {
    ctx.spinner.pause();
    let typed: HiddenLine;
    try {
      typed = await readHiddenLine(process.stdin, process.stderr, "Secrets token (not echoed): ");
    } finally {
      ctx.spinner.resume();
    }
    if (typed.kind !== "value") {
      ctx.fail(
        typed.kind === "multi-line"
          ? "A token is one line; what was entered had several, so nothing was stored."
          : "No token was entered, so nothing was stored."
      );
      return null;
    }
    return typed.value.trim();
  }
  const read = await readAllStdin();
  if (read === "too-large") {
    ctx.fail("stdin holds more than 1 MiB, which is not a token. Nothing was stored.");
    return null;
  }
  const token = read.toString("utf8").trim();
  if (token === "") {
    ctx.fail("There was no token on stdin, so nothing was stored. Pipe it in, or run the command in a terminal.");
    return null;
  }
  return token;
}

/**
 * Mount the secrets-only token at `b6p secret token <verb>`: `set` stores it (stdin or a prompt that echoes nothing,
 * never an argument), `status` says whether one is stored (its prefix and when, never the value), `forget` drops it.
 * It is a second stored token, used only for `/api/v1/secrets` and never handed to the gateway, MCP clients or git
 * (ruling 2026-12-16); b6p's everyday token is never used for secrets.
 * @lastreviewed null
 */
function registerSecretTokenCommands(secret: Command, globals: () => GlobalOpts): void {
  const token = secret
    .command("token")
    .description("Store the separate, secrets-only token tenant secrets use (never b6p's everyday token)");

  token
    .command("set")
    .argument("[extra...]")
    .usage("[options]")
    .description(
      "Store the secrets token, read from stdin or typed at a prompt that echoes nothing; never pass it as an argument"
    )
    .addHelpText(
      "after",
      "\nCreate it on the token page of My Account in the web app holding only secrets:read and/or secrets:write.\n" +
        "Never add those scopes to the token b6p uses for everything else: that one also goes to the gateway, to MCP\n" +
        "clients and to git.\n\nExample: b6p secret token set < secrets-token.txt"
    )
    .addOption(new Option("--token <token>").hideHelp())
    .addOption(new Option("--value <value>").hideHelp())
    .allowUnknownOption()
    .action(async (extra: string[], opts: { token?: string; value?: string }) => {
      await withCore(globals(), async (ctx) => {
        // Never quote what was passed: it may be the token.
        if (extra.length > 0 || opts.token !== undefined || opts.value !== undefined) {
          ctx.fail(
            "A token is never taken from the command line, where shell history and process lists keep it. Pipe it in " +
              "on stdin, or run the command in a terminal to type it at a prompt that echoes nothing. Nothing was stored."
          );
          return;
        }
        const value = await readToken(ctx);
        if (value === null) {
          return;
        }
        await runOffline(ctx, async () => {
          await ctx.core.secrets.setToken(value);
          const status = await ctx.core.secrets.tokenStatus();
          printResult(
            ctx,
            "Stored the secrets token. b6p sends it only to tenants' secrets requests (--host / secretsHost).",
            { stored: true, prefix: status.prefix, storedAt: status.storedAt }
          );
        });
      });
    });

  token
    .command("status")
    .description("Say whether a secrets token is stored: its prefix and when it was stored, never its value")
    .action(async () => {
      await withCore(globals(), async (ctx) => {
        const status = await ctx.core.secrets.tokenStatus();
        const human = status.present
          ? `A secrets token is stored (${status.prefix ?? "unknown prefix"}…${
              status.storedAt === null ? "" : `, since ${status.storedAt}`
            }).`
          : `No secrets token is stored. ${SECRETS_TOKEN_HELP}`;
        printResult(ctx, human, status);
      });
    });

  token
    .command("forget")
    .description("Forget the stored secrets token (it stays valid: revoke it on My Account if it is no longer needed)")
    .action(async () => {
      await withCore(globals(), async (ctx) => {
        const status = await ctx.core.secrets.tokenStatus();
        if (!status.present) {
          printResult(ctx, "No secrets token is stored; nothing to forget.", { forgotten: false });
          return;
        }
        const go = await confirmByTyping(ctx, {
          warning:
            "This forgets the stored secrets token: b6p cannot reach tenant secrets until one is stored again. The " +
            "token itself stays valid; revoke it on My Account if it is no longer needed.",
          expected: "forget",
          yesAccepted: true,
          verb: "forget",
          past: "forgotten",
        });
        if (!go) {
          return;
        }
        const forgotten = await ctx.core.secrets.forgetToken();
        printResult(ctx, forgotten ? "Forgot the secrets token." : "No secrets token was stored.", { forgotten });
      });
    });
}
