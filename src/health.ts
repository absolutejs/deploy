/**
 * `@absolutejs/deploy/health` — the health checks of deployment, for
 * `@absolutejs/health`. Each check is described, so a status page can import
 * it. All of them are for the team.
 *
 *   const checker = createHealthChecker({ checks: createDeployHealthChecks() });
 *
 * Nothing to wire: every cloud and store client (DigitalOcean, Cloudflare,
 * Hetzner, Linode, Vultr, GCP, App Store Connect, Google Play, ACME) gives
 * each call a deadline and records its answers, cloud targets record their
 * provisioning, and deployers record each step of each release. Messages
 * name providers, steps and outcome kinds only: never a token, host, path or
 * command output.
 */
import type {
  CheckResult,
  HealthCheckDefinition,
  HealthDescription,
  HealthStatus,
} from "@absolutejs/health";
import {
  deployCounts,
  deployHealthEvents,
  type DeployFailureKind,
  type DeployHealthEvent,
  type DeployHealthSeries,
} from "./healthLog";

export {
  clearDeployHealthLog,
  recordDeployFailure,
  recordDeployProblem,
  recordDeploySuccess,
  DEPLOY_FAILURE,
  deployFailure,
  deployFailureKind,
  watchDeployCalls,
  type DeployFailureKind,
  type DeployHealthEvent,
  type DeployHealthSeries,
} from "./healthLog";

export type DeployHealthCheckName =
  | "deploy_providers"
  | "deploy_provisioning"
  | "deploy_releases"
  | "deploy_app_steps";

export type DeployHealthOptions = {
  /** Suggested status page heading, for checks you make public. */
  group?: string;
  /** The window failures are counted over. Default 15 min. */
  windowMs?: number;
  /** Failures in a row, with no success between, that fail a check. Default 3. */
  failAfter?: number;
  /** After the checks are created, how long a failing check passes (with
   *  `observed.wouldBe`). Default 2 min. */
  graceMs?: number;
  /** Leave out checks for parts the app doesn't use. */
  exclude?: readonly DeployHealthCheckName[];
  /** Per check: change its title, impact, audience, group or summary. */
  describe?: Partial<Record<DeployHealthCheckName, Partial<HealthDescription>>>;
  /** Clock, for tests. */
  now?: () => number;
};

const SOURCE = "@absolutejs/deploy";
const MINUTE = 60_000;
const DEFAULT_WINDOW_MS = 15 * MINUTE;
const DEFAULT_GRACE_MS = 2 * MINUTE;
const DEFAULT_FAIL_AFTER = 3;
/* Half of them failing is broken, even when others get through. */
const BROKEN_SHARE = 0.5;
const ATTEMPTS_TO_JUDGE = 5;

/* Refused credentials or missing tables stop everything until fixed. */
const LASTING: readonly DeployHealthEvent["kind"][] = [
  "configuration",
  "credentials",
  "quota",
];
const REASONS: Partial<Record<DeployFailureKind, string>> = {
  busy: ": it is rate limiting or out of capacity",
  conflict: ": writes keep colliding",
  credentials: ": it refuses the app's credentials",
  down: ": it can't be reached, or a new server never answered SSH",
  full: ": the disk is full",
  permission: ": it refuses the app's role",
  protocol: ": it answers in a way the app doesn't expect",
  quota: ": the account is at its limit (servers, IPs or volumes)",
  readonly: ": the disk only accepts reads",
  rejected: ": it refuses the request",
  timeout: ": it doesn't answer in time, or a server never became ready",
};

/* The deployer's own work, and any rollback: these failing is ours. */
const OWN_STEPS = new Set(["prepare", "upload", "link"]);
const ownStep = (key: string) =>
  OWN_STEPS.has(key) || key.startsWith("rollback:");

const verdict = (
  status: HealthStatus,
  message: string,
  observed?: Record<string, unknown>,
): CheckResult => ({ message, status, ...(observed && { observed }) });

const failuresInRow = (events: readonly DeployHealthEvent[]) =>
  events.slice(events.findLastIndex((event) => event.ok) + 1);

const plural = (count: number, one: string, many: string) =>
  `${count} ${count === 1 ? one : many}`;
const times = (count: number) => plural(count, "time", "times");

const reason = (events: readonly DeployHealthEvent[]) => {
  const [first] = events;
  return first &&
    first.kind !== "success" &&
    events.every((event) => event.kind === first.kind)
    ? (REASONS[first.kind] ?? "")
    : "";
};

export const createDeployHealthChecks = (options: DeployHealthOptions = {}) => {
  const now = options.now ?? Date.now;
  const createdAt = now();
  const windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
  const failAfter = options.failAfter ?? DEFAULT_FAIL_AFTER;
  const graceMs = options.graceMs ?? DEFAULT_GRACE_MS;
  const excluded = new Set(options.exclude ?? []);
  const inWindow = `in the last ${Math.round(windowMs / MINUTE)} min`;

  const graced = (result: CheckResult): CheckResult =>
    result.status !== "pass" && now() - createdAt < graceMs
      ? verdict("pass", `Starting: ${result.message}`, {
          ...result.observed,
          wouldBe: result.status,
        })
      : result;

  const checks: HealthCheckDefinition[] = [];
  const add = (
    name: DeployHealthCheckName,
    description: Omit<HealthDescription, "impact"> &
      Partial<Pick<HealthDescription, "impact">>,
    check: () => CheckResult | Promise<CheckResult>,
  ) => {
    if (excluded.has(name)) return;
    const audience =
      options.describe?.[name]?.audience ?? description.audience ?? "team";
    checks.push({
      check: async () => graced(await check()),
      describe: {
        impact: "degraded",
        ...(options.group && audience === "public" && { group: options.group }),
        ...description,
        ...options.describe?.[name],
        audience,
        source: SOURCE,
      },
      kind: "readiness",
      name,
    });
  };

  /* Each part is judged by itself, so one that always fails can't hide behind
   * the others. */
  /* A step whose latest outcome is the disk's fault, not the app's. */
  const machineFault = (keys: (key: string) => boolean) => {
    const since = now() - windowMs;
    const latest = new Map<string, DeployHealthEvent>();
    for (const event of deployHealthEvents("release"))
      if (event.at >= since && keys(event.key)) latest.set(event.key, event);
    return [...latest.values()].some(
      (event) => event.kind === "full" || event.kind === "readonly",
    );
  };

  const judge = (
    series: DeployHealthSeries,
    words: { failed: string; working: string },
    settings: {
      keys?: (key: string) => boolean;
      quiet?: DeployFailureKind;
      share?: number;
    } = {},
  ) => {
    const since = now() - windowMs;
    const tolerated = settings.share ?? 0;
    const events = deployHealthEvents(series).filter(
      (event) => event.at >= since && (settings.keys?.(event.key) ?? true),
    );
    const byPart = Map.groupBy(events, (event) => event.key);
    const parts = [...byPart].map(([key, own]) => {
      const counts = deployCounts(series, key, since);
      return {
        counts,
        failures: own.filter((event) => !event.ok),
        key,
        row: failuresInRow(own),
        share: counts.failed / Math.max(1, counts.failed + counts.ok),
      };
    });
    const worst = parts.toSorted((a, b) => b.row.length - a.row.length);
    const observed = {
      failing: parts
        .filter((part) => part.failures.length > 0)
        .map((part) => part.key),
      failures: parts.reduce((sum, part) => sum + part.counts.failed, 0),
      failuresInRow: worst[0]?.row.length ?? 0,
      successes: parts.reduce((sum, part) => sum + part.counts.ok, 0),
      windowMs,
    };
    const stays = worst.find(({ row }) => {
      const last = row.at(-1);
      return last !== undefined && LASTING.includes(last.kind);
    });
    if (stays)
      return verdict(
        "fail",
        `${words.failed}${reason(stays.row.slice(-1))}`,
        observed,
      );
    const [longest] = worst;
    if (longest && longest.row.length >= failAfter)
      return verdict(
        "fail",
        `${words.failed} ${times(longest.row.length)} in a row${reason(longest.row)}`,
        observed,
      );
    const message = (part: (typeof parts)[number]) =>
      `${words.failed} ${times(part.counts.failed)} ${inWindow}${reason(part.failures)}`;
    const broken = parts.find(
      ({ counts, share }) =>
        counts.failed + counts.ok >= ATTEMPTS_TO_JUDGE && share >= BROKEN_SHARE,
    );
    if (broken) return verdict("fail", message(broken), observed);
    // A quiet kind only counts in a row or as a broken share: anyone can
    // send one forged request.
    const some = parts.find(
      ({ failures, share }) =>
        failures.some((event) => event.kind !== settings.quiet) &&
        share >= tolerated,
    );
    if (some) return verdict("warn", message(some), observed);
    return verdict("pass", words.working, observed);
  };

  add(
    "deploy_providers",
    {
      impact: "partial_outage",
      summary:
        "A cloud or store API (DigitalOcean, Cloudflare, Hetzner, Linode, Vultr, GCP, App Store Connect, Google Play, ACME) fails, refuses the app's credentials, rate limits it, or says the account is at its limit, so servers, DNS, certificates or store releases can't be managed. Each provider is judged by itself; refused credentials and a reached limit fail at once.",
      title: "Cloud providers",
    },
    () =>
      judge("provider", {
        failed: "A cloud provider failed",
        working: "Cloud providers answer",
      }),
  );

  add(
    "deploy_provisioning",
    {
      impact: "partial_outage",
      summary:
        "New servers fail to come up: the provider refuses or errors, a server never becomes ready, or it never answers SSH.",
      title: "Server provisioning",
    },
    () =>
      judge("provision", {
        failed: "Provisioning a server failed",
        working: "Servers come up",
      }),
  );

  add(
    "deploy_releases",
    {
      impact: "partial_outage",
      summary:
        "The deployer's own steps fail (preparing the release directory, uploading, switching the live link) or a rollback fails, so releases can't go live or come back.",
      title: "Releases",
    },
    () =>
      judge(
        "release",
        { failed: "A release step failed", working: "Releases go live" },
        { keys: ownStep },
      ),
  );

  add(
    "deploy_app_steps",
    {
      summary:
        "An app's own steps fail (install, build, restart, the readiness check, custom steps). That's usually the app's code, so this warns; it fails only when the machine is the cause: a full or read-only disk.",
      title: "App release steps",
    },
    () => {
      const result = judge(
        "release",
        { failed: "An app's release step failed", working: "App steps pass" },
        { keys: (key) => !ownStep(key) },
      );
      if (result.status !== "fail") return result;
      return machineFault((key) => !ownStep(key))
        ? result
        : { ...result, status: "warn" };
    },
  );

  return checks;
};
