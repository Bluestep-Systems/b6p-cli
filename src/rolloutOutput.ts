import type { GatewayRollout, GatewayRolloutConsumer, GatewayRolloutPusher } from "@bluestep-systems/b6p-core";
import { formatTable } from "./gatewayRun";

/**
 * Whether a rollout's organizations are being applied or already were: the gateway moved the repo, so every
 * organization in it passed its test.
 * @lastreviewed null
 */
function afterMove(rollout: GatewayRollout): boolean {
  return rollout.stage === "APPLYING" || rollout.stage === "APPLIED" || rollout.stage === "BEHIND";
}

/**
 * The one-line progress of a rollout, such as `TESTING: tested 12/40, applied 0/40`. Organizations still waiting
 * for the gateway to ask again are named when there are any, and so are refusals and those left behind.
 *
 * An organization counts as tested once it passed, applied or was refused its test; after the repo moved every
 * organization has passed.
 * @lastreviewed null
 */
export function progressLine(rollout: GatewayRollout): string {
  const { counts } = rollout;
  const total = counts.total;
  const tested = afterMove(rollout) ? total : counts.PASSED + counts.REFUSED + counts.APPLIED + counts.BEHIND;
  const parts = [`tested ${tested}/${total}`, `applied ${counts.APPLIED}/${total}`];
  const retrying = counts.UNAVAILABLE_RETRYING + counts.STALE_RETRYING;
  if (retrying > 0) {
    parts.push(`${retrying} being asked again`);
  }
  if (counts.REFUSED > 0) {
    parts.push(`${counts.REFUSED} refused`);
  }
  if (counts.BEHIND > 0) {
    parts.push(`${counts.BEHIND} behind`);
  }
  return `${rollout.stage}: ${parts.join(", ")}`;
}

/**
 * What a rollout's stage means for the person who pushed, and what to do next. `repo` and `id` name the commands.
 * @lastreviewed null
 */
function stageAdvice(rollout: GatewayRollout): string {
  switch (rollout.stage) {
    case "CHECKING":
      return "The gateway is checking the pushed package.";
    case "TESTING":
      return "The gateway is testing the push in each organization that runs the package. Nothing has moved yet.";
    case "MOVING":
      return "Every organization passed. The gateway is moving the repository onto the push.";
    case "APPLYING":
      return "The repository moved. The gateway is applying the push in each organization.";
    case "APPLIED":
      return "Applied in every organization that runs the package.";
    case "BEHIND":
      return `The repository moved, but the organizations listed below stayed on their old version. Apply them again with \`b6p marketplace retry ${rollout.repo} ${rollout.id}\` (true-super users), or apply the set by hand in each organization.`;
    case "REFUSED":
      return "An organization refused the push, or the pusher lost the authority to push, before the repository moved. The push was discarded and nothing changed. Fix what the reasons below name, then push again.";
    case "STALE_BASE":
      return "The repository moved to another commit while the push was being tested. The push was discarded and nothing changed. Pull, rebase onto the new head and push again.";
    case "EXPIRED":
      return "The push was undecided for too long and was discarded. Nothing changed. Push again.";
    case "NEEDS_A_PERSON":
      return "The forge applied only part of the move, so the push is kept as it is for a person to settle. Ask a BlueStep operator; do not push again meanwhile.";
  }
}

/**
 * The organizations a person must look at: those that refused, were left behind, or carry a code or reason.
 * @lastreviewed null
 */
export function troubledConsumers(rollout: GatewayRollout): GatewayRolloutConsumer[] {
  return rollout.consumers.filter(
    (c) => c.status === "REFUSED" || c.status === "BEHIND" || (c.code !== null && c.status !== "APPLIED")
  );
}

/**
 * The organizations still waiting to be asked, with nothing wrong yet: listed after the troubled ones so a rollout
 * that is still going (or a wait that ran out) names who is outstanding.
 * @lastreviewed null
 */
export function pendingConsumers(rollout: GatewayRollout): GatewayRolloutConsumer[] {
  return rollout.consumers.filter((c) => c.status === "WAITING" && c.code === null);
}

/**
 * Whether the push reached every organization: the rollout is `APPLIED` and no organization is `BEHIND` or `REFUSED`.
 * Only this is success for `--wait`.
 * @lastreviewed null
 */
export function fullyApplied(rollout: GatewayRollout): boolean {
  return rollout.stage === "APPLIED" && !rollout.consumers.some((c) => c.status === "BEHIND" || c.status === "REFUSED");
}

function who(actor: { classid: number; seqnum: number }): string {
  return `user ${actor.classid}/${actor.seqnum}`;
}

/**
 * Who pushed a rollout: a user, or the gateway itself for a rollout it recorded after a crash.
 * @lastreviewed null
 */
function pushedBy(pusher: GatewayRolloutPusher): string {
  return pusher.kind === "crash-recovery" ? "the gateway (recovered after a restart)" : who(pusher);
}

/**
 * The full description of one rollout: its identity, stage, why it ended, and the organizations that need attention
 * (every organization when there are few).
 * @lastreviewed null
 */
export function describeRollout(rollout: GatewayRollout): string {
  const lines = [
    `Rollout ${rollout.id} of ${rollout.repo}`,
    `  stage:     ${rollout.stage}`,
    `  pushed:    ${rollout.pushedAt} by ${pushedBy(rollout.pusher)}`,
    `  commit:    ${rollout.commit ?? "(not recorded)"}`,
  ];
  if (rollout.tags.length > 0) {
    lines.push(`  tags:      ${rollout.tags.map((t) => `${t.tag} (${t.commit.slice(0, 7)})`).join(", ")}`);
  }
  if (rollout.retriedBy !== null) {
    lines.push(`  retried:   ${rollout.retriedBy.at} by ${who(rollout.retriedBy)}`);
  }
  lines.push(`  progress:  ${progressLine(rollout)}`);
  if (rollout.code !== null) {
    lines.push(`  why:       ${rollout.code}${rollout.reason === null ? "" : `: ${rollout.reason}`}`);
  }
  lines.push("", stageAdvice(rollout));
  const troubled = troubledConsumers(rollout);
  const pending = pendingConsumers(rollout);
  const listed = [...troubled, ...pending];
  if (listed.length > 0) {
    const heading = pending.length > 0 ? "need attention or are pending" : "need attention";
    lines.push("", `Organizations that ${heading} (${listed.length} of ${rollout.counts.total}):`);
    lines.push(
      formatTable(
        ["ORGANIZATION", "SETS", "STATUS", "CODE", "REASON"],
        listed.map((c) => [c.tenant, c.sets.join(","), c.status, c.code ?? "", c.reason ?? ""])
      )
    );
  }
  return lines.join("\n");
}

/** How many of the other rollouts are listed beside the newest. */
const OTHERS_LISTED = 5;

/**
 * The older rollouts, briefly: id, stage, when, and how many organizations they reached. At most five.
 * @lastreviewed null
 */
export function describeOthers(others: readonly GatewayRollout[]): string {
  if (others.length === 0) {
    return "";
  }
  const shown = others.slice(0, OTHERS_LISTED);
  const table = formatTable(
    ["ID", "STAGE", "PUSHED", "APPLIED"],
    shown.map((r) => [r.id, r.stage, r.pushedAt, `${r.counts.APPLIED}/${r.counts.total}`])
  );
  const more = others.length > shown.length ? `\n(${others.length - shown.length} more; pass an id to see one)` : "";
  return `Earlier rollouts:\n${table}${more}`;
}

/**
 * The one line that says why a `--wait` failed, after the description.
 * @lastreviewed null
 */
export function waitFailure(rollout: GatewayRollout, timedOut: boolean): string {
  if (timedOut) {
    return `Still ${rollout.stage} when the wait ran out (${progressLine(rollout)}). The gateway goes on without you: run \`b6p marketplace push-status ${rollout.repo} ${rollout.id} --wait\` to follow it.`;
  }
  const troubled = troubledConsumers(rollout);
  const named =
    troubled.length === 0
      ? ""
      : ` Organizations: ${troubled.map((c) => `${c.tenant} (${c.status}${c.code === null ? "" : ` ${c.code}`})`).join(", ")}.`;
  switch (rollout.stage) {
    case "APPLIED":
      return `The rollout is APPLIED, but ${troubled.length === 1 ? "an organization is" : "organizations are"} not applied.${named}`;
    case "BEHIND":
      return `The repository moved, but ${troubled.length} of ${rollout.counts.total} organizations stayed behind.${named}`;
    case "REFUSED":
      return `The push was refused and discarded.${named}`;
    case "STALE_BASE":
      return "The push was discarded: the repository moved under it. Rebase and push again.";
    case "EXPIRED":
      return "The push expired undecided and was discarded.";
    case "NEEDS_A_PERSON":
      return "The forge applied part of the move: a person must settle it.";
    default:
      return `The rollout ended ${rollout.stage}.${named}`;
  }
}
