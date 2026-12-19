import { Err } from "@bluestep-systems/b6p-core";
import { shown as shownText } from "./secretText";

/**
 * What a `b6p secret` command was doing, so the "how to go on" text can name the right next step.
 * @lastreviewed null
 */
export type SecretOperation =
  | "project-list"
  | "project-create"
  | "project-rm"
  | "list"
  | "set"
  | "get"
  | "rm"
  | "grant"
  | "grant-list"
  | "run"
  | "token"
  | "set-settings";

/**
 * How a secrets token is made and stored. Tenant secrets take a separate, secrets-only token (ruling 2026-12-16):
 * never tell anyone to add the secrets scopes to b6p's everyday token, which also goes to the gateway, to MCP clients
 * (`auth mcp-headers`) and to git (`auth git-credential`).
 * @lastreviewed null
 */
export const SECRETS_TOKEN_HELP =
  "Create a token on the token page of My Account in the web app holding only `secrets:read` (to read) and/or " +
  "`secrets:write` (to change secrets, projects or grants), and store it with `b6p secret token set`. Keep it separate: " +
  "never add these scopes to the token b6p uses for everything else, which also goes to the gateway, to MCP clients " +
  "and to git.";

/**
 * A project or secret name as an error may show it: redacted of token shapes, since a value pasted in its place must
 * not reach the terminal.
 * @lastreviewed null
 */
function shown(text: string | null): string | null {
  return text === null ? null : shownText(text);
}

/**
 * The access level each operation needs on its project, for the FORBIDDEN text.
 * @lastreviewed null
 */
const FORBIDDEN_NEEDS: Record<SecretOperation, "read" | "write" | "admin"> = {
  "project-list": "read",
  "project-create": "admin",
  "project-rm": "admin",
  list: "read",
  set: "write",
  get: "read",
  rm: "write",
  grant: "admin",
  "grant-list": "admin",
  run: "read",
  token: "read",
  "set-settings": "admin",
};

function assertNever(value: never): never {
  throw new Error(`Unhandled secrets error reason: ${String(value)}`);
}

/**
 * Turn an error thrown by core's `core.secrets` into the text a person (or an agent) should read: core's message
 * (what happened), then the way out. Core's messages never say how to respond; that is this function's job.
 *
 * Returns `undefined` for anything that is not a secrets error, so the caller rethrows it. Pure, and it never sees a
 * value: no secrets error carries one.
 * @param err Anything caught around a `core.secrets` call
 * @param operation What the command was doing
 * @lastreviewed null
 */
export function describeSecretsError(err: unknown, operation: SecretOperation): string | undefined {
  if (!(err instanceof Err.SecretsError)) {
    return undefined;
  }
  const what = err.message;
  const project = shown(err.project);
  const name = shown(err.secretName);
  const ref = project !== null && name !== null ? `${project}/${name}` : (name ?? project);

  if (err instanceof Err.SecretsScopeMissingError) {
    return `${what}\nThe secrets token lacks the \`${err.scope}\` scope, which tenant secrets require on every request. Create one that holds it (only the secrets scopes) on the token page of My Account and store it with \`b6p secret token set\`; never add these scopes to b6p's everyday token.`;
  }
  if (err instanceof Err.SecretsAuthError) {
    switch (err.reason) {
      case "secrets-token-missing":
        return `${what}\nNo secrets token is stored (tenant secrets never use b6p's everyday token). ${SECRETS_TOKEN_HELP}`;
      case "token-invalid":
        return `${what}\nThe tenant did not accept the secrets token: it is expired, revoked or unknown there. ${SECRETS_TOKEN_HELP}`;
      default:
        return assertNever(err.reason);
    }
  }
  if (err instanceof Err.SecretsNotEnabledError) {
    return `${what}\nTenant secrets are switched off for this organization. Only a BlueStep true super user can switch them on; ask BlueStep support. Check that --host names the tenant you meant.`;
  }
  if (err instanceof Err.SecretsNotSetError) {
    const target = ref ?? "<project>/<name>";
    return `${what}\nThe secret exists here but has no value (an organization copy carries names, never values). Set it with \`b6p secret set ${target}\` (the value is read from stdin).`;
  }
  if (err instanceof Err.SecretsNotFoundError) {
    if (name !== null && project !== null) {
      return `${what}\nThere is no secret ${name} in project ${project}, or you hold no grant on the project. See what is there with \`b6p secret list --project ${project}\`; a bare name means the \`default\` project.`;
    }
    if (project !== null) {
      return `${what}\nThere is no project ${project}, or you hold no grant on it. See your projects with \`b6p secret project list\`.`;
    }
    return `${what}\nSee your projects with \`b6p secret project list\`.`;
  }
  if (err instanceof Err.SecretsForbiddenError) {
    if (operation === "project-create") {
      return `${what}\nOnly organization administrators and super users create secrets projects. Ask one to create it; the creator gets admin on it and can grant you access.`;
    }
    if (operation === "set-settings") {
      return `${what}\nWhether scripts may read the value (--readable / --no-readable) and where a reference may be sent (--allowed-host / --clear-allowed-hosts) can only be changed with admin on ${project === null ? "the project" : `project ${project}`}: with write you can store and replace values, nothing else. Leave those options out, or ask someone with admin on it to change them.`;
    }
    const level = FORBIDDEN_NEEDS[operation];
    const on = project === null ? "the project" : `project ${project}`;
    return `${what}\nThis needs ${level} access on ${on}; the levels are separate (write does not give read). Ask someone with admin on it to run \`b6p secret grant ${project ?? "<project>"} --user <your user id> --${level}\`.`;
  }
  if (err instanceof Err.SecretsKeyMissingError) {
    return `${what}\nThe stored value cannot be decrypted, so it cannot be read. Set the secret again with \`b6p secret set ${ref ?? "<project>/<name>"}\` if you have the value; otherwise ask BlueStep support.`;
  }
  if (err instanceof Err.SecretsConflictError) {
    if (operation === "project-create") {
      return `${what}\nA project of that name exists already. See your projects with \`b6p secret project list\`.`;
    }
    if (operation === "project-rm") {
      return `${what}\nA project is removed only once it holds no secrets. List them with \`b6p secret list --project ${project ?? "<project>"}\` and remove each with \`b6p secret rm ${project ?? "<project>"}/<name>\`.`;
    }
    return `${what}\nSomething changed it meanwhile. Read it again and retry.`;
  }
  if (err instanceof Err.SecretsTooLargeError) {
    return `${what}\nA value can be at most 64 KiB of UTF-8. Nothing was stored.`;
  }
  if (err instanceof Err.SecretsInvalidError) {
    return `${what}\nCheck what you passed against \`b6p secret ${operation.startsWith("project") ? "project " : ""}--help\`: names are 1 to 128 letters, digits, "_", "." or "-" not starting with "."; hosts are plain host names.`;
  }
  if (err instanceof Err.SecretsArgumentError) {
    return `${what}\nNothing was sent to the tenant.`;
  }
  if (err instanceof Err.SecretsConfigError) {
    return `${what}\nPass the tenant's https address, for example --host https://<tenant host>, or set a default with \`b6p config set secretsHost https://<tenant host>\`.`;
  }
  if (err instanceof Err.SecretsUnavailableError) {
    return `${what}\nThe tenant could not answer. Try again in a moment; if it keeps failing, check --host.`;
  }
  if (err instanceof Err.SecretsUnexpectedResponseError) {
    switch (err.reason) {
      case "redirect-refused":
        return `${what}\nThe token is only sent to the address given, never through a redirect. Pass the tenant's own https address with --host (the one its pages are served from).`;
      case "unknown-refusal":
        return `${what}\nThis server may not offer tenant secrets yet, or --host is not a tenant. Check the address.`;
      case "off-contract":
        return `${what}\nThis b6p may be older or newer than the server; try \`b6p check-updates\`.`;
      default:
        return assertNever(err.reason);
    }
  }
  return what;
}
