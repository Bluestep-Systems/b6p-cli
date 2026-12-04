import { Gateway } from "@bluestep-systems/b6p-core";

/**
 * The result of reading `--expires`.
 * - `default`: the flag was absent, so the gateway applies its 90-day default.
 * - `never`: the token never expires (needs confirmation, see {@link confirmNeverExpires}).
 * - `at`: an explicit instant, as an ISO-8601 string.
 * - `invalid`: not understood; `message` says what is accepted.
 * @lastreviewed null
 */
export type ExpiresChoice =
  { kind: "default" } | { kind: "never" } | { kind: "at"; iso: string } | { kind: "invalid"; message: string };

const ACCEPTED =
  "Use a number of days like 90d, a date like 2027-03-01, a date-time like 2027-03-01T12:00Z (or with an offset such as +02:00), or never.";
const DAY_MS = 86_400_000;

/**
 * Read an `--expires` value: `90d` (days from now), an ISO date or date-time, or `never`.
 * A date alone means the start of that day, UTC. A past or present instant is refused.
 * @param raw The flag's value, or `undefined` when absent.
 * @param now Injectable clock for tests.
 * @lastreviewed null
 */
export function parseExpires(raw: string | undefined, now: Date = new Date()): ExpiresChoice {
  if (raw === undefined) {
    return { kind: "default" };
  }
  const text = raw.trim();
  if (text.toLowerCase() === "never") {
    return { kind: "never" };
  }
  const days = /^(\d+)d$/i.exec(text);
  if (days) {
    const n = Number(days[1]);
    if (!Number.isSafeInteger(n) || n < 1 || n > 36_500) {
      return {
        kind: "invalid",
        message: `--expires ${raw}: the number of days must be between 1 and 36_500. ${ACCEPTED}`,
      };
    }
    return { kind: "at", iso: new Date(now.getTime() + n * DAY_MS).toISOString() };
  }
  // A date alone is the start of that day, UTC. Anything with a time must be an ISO date-time ending in Z or
  // a numeric offset (seconds and up to nine fractional digits optional), the spelling core accepts.
  const withDate = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  const withTime = /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/.exec(text);
  const parts = withDate ?? withTime;
  if (parts) {
    const full = withDate ? `${text}T00:00:00Z` : text;
    const t = Date.parse(full);
    // Date.parse rolls 2027-02-31 over to March; reject a day that does not exist.
    const day = new Date(Date.UTC(Number(parts[1]), Number(parts[2]) - 1, Number(parts[3])));
    const real = day.getUTCMonth() === Number(parts[2]) - 1 && day.getUTCDate() === Number(parts[3]);
    if (!Number.isNaN(t) && real) {
      if (t <= now.getTime()) {
        return { kind: "invalid", message: `--expires ${raw} is not in the future.` };
      }
      return { kind: "at", iso: new Date(t).toISOString() };
    }
  }
  return { kind: "invalid", message: `--expires ${raw} is not understood. ${ACCEPTED}` };
}

/**
 * The slice of the prompt provider {@link confirmNeverExpires} and {@link confirmRevokeCurrent} use.
 * @lastreviewed null
 */
export interface NeverExpiresPrompt {
  confirm(
    message: string,
    options: string[],
    opts?: { destructive?: boolean; safeOption?: string }
  ): Promise<string | undefined>;
  warn(message: string): void;
}

/**
 * Settle whether a token that never expires may be minted.
 *
 * `--expires never` has to be typed out, so under `--yes` that flag IS the decision and the token is
 * minted (with the warning printed). Without `--yes` the user is asked, with the safe option first and
 * marked destructive, so an empty answer or end of input declines. Nothing but the explicit flag can
 * reach this: `--yes` alone never mints a never-expiring token, because the default is 90 days.
 * @returns whether to go ahead.
 * @lastreviewed null
 */
export async function confirmNeverExpires(prompt: NeverExpiresPrompt, yes: boolean | undefined): Promise<boolean> {
  const warning =
    "A token that never expires stays valid until you revoke it. If it leaks, whoever holds it keeps your access.";
  if (yes) {
    prompt.warn(`${warning} Creating it because --expires never was passed explicitly.`);
    return true;
  }
  const cancel = "Cancel";
  const create = "Create a token that never expires";
  const answer = await prompt.confirm(`${warning} Create it anyway?`, [cancel, create], {
    destructive: true,
    safeOption: cancel,
  });
  return answer === create;
}

/**
 * Settle whether a token may be made refreshable (`b6p auth token refreshable on`, `create --refreshable`).
 *
 * A refreshable token's rotation may set a new expiry, so it can be kept alive for good. The user is
 * asked, with the safe option (Cancel) first and `{ destructive: true, safeOption }`, so an empty answer or
 * end of input declines. Under `--yes` it goes ahead with the warning printed (Brendan's ruling,
 * 2026-12-04): turning it on has to be typed out, as `--expires never` does.
 * @param alias The token's alias, for the question.
 * @param yes Whether `--yes` was passed.
 * @returns whether to go ahead.
 * @lastreviewed null
 */
export async function confirmRefreshable(
  prompt: NeverExpiresPrompt,
  alias: string,
  yes: boolean | undefined
): Promise<boolean> {
  const warning = `A refreshable token can be given a new expiry each time it is rotated, so token "${alias}" could stay valid indefinitely. If it leaks, whoever holds it can keep it alive.`;
  if (yes) {
    prompt.warn(`${warning} Going ahead because --yes was passed.`);
    return true;
  }
  const cancel = "Cancel";
  const proceed = "Make it refreshable";
  const answer = await prompt.confirm(`${warning} Make it refreshable?`, [cancel, proceed], {
    destructive: true,
    safeOption: cancel,
  });
  return answer === proceed;
}

/**
 * Settle whether the token b6p itself is using may be revoked.
 *
 * Revoking it locks b6p out until another token is stored, so unlike any other revoke this one asks,
 * with the safe option (Cancel) first and `{ destructive: true, safeOption }`. Under `--yes` the safe
 * option is the answer, so `--yes` alone declines; the question is never skipped.
 * @param alias The token's alias, for the question.
 * @returns whether to go ahead.
 * @lastreviewed null
 */
export async function confirmRevokeCurrent(prompt: NeverExpiresPrompt, alias: string): Promise<boolean> {
  const cancel = "Cancel";
  const revoke = "Revoke";
  const answer = await prompt.confirm(
    `Token "${alias}" is the one b6p is using. Revoking it locks b6p out until you store another token with \`b6p auth set\`. Revoke it?`,
    [cancel, revoke],
    { destructive: true, safeOption: cancel }
  );
  return answer === revoke;
}

/**
 * The result of reading `--days` on `b6p auth token rotate`: absent (the expiry is kept), a whole number
 * of days from 1 to core's `Gateway.MAX_REFRESH_DAYS`, or anything else.
 * @lastreviewed null
 */
export type RefreshDaysChoice =
  { kind: "keep" } | { kind: "days"; days: number } | { kind: "invalid"; message: string };

/**
 * Read a `--days` value: a whole number of days from 1 to core's `Gateway.MAX_REFRESH_DAYS` (365), with
 * or without a trailing `d`.
 * @param raw The flag's value, or `undefined` when absent.
 * @lastreviewed null
 */
export function parseRefreshDays(raw: string | undefined): RefreshDaysChoice {
  if (raw === undefined) {
    return { kind: "keep" };
  }
  const match = /^(\d+)d?$/i.exec(raw.trim());
  const n = match ? Number(match[1]) : NaN;
  if (!Number.isSafeInteger(n) || n < 1 || n > Gateway.MAX_REFRESH_DAYS) {
    return {
      kind: "invalid",
      message: `--days ${raw} is not understood. Use a whole number of days from 1 to ${Gateway.MAX_REFRESH_DAYS}, such as ${Gateway.REFRESH_DAYS.join(", ")}.`,
    };
  }
  return { kind: "days", days: n };
}
