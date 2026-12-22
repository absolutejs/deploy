/**
 * @absolutejs/deploy/digitalocean — provision-or-reuse Target adapter
 * for DigitalOcean droplets.
 *
 * What it does:
 *
 *   1. Looks up a droplet by `name`. If present and active, reuses it.
 *   2. If not present, creates it via the DO v2 API and waits for
 *      `status === 'active'` with a public IPv4 assigned.
 *   3. Waits for SSH readiness (TCP connect on port 22 with backoff,
 *      or a caller-supplied probe).
 *   4. Returns a Target that wraps sshTarget against the droplet's
 *      public IPv4, plus `dropletId`, `ipv4`, and a `destroy()` helper.
 *
 * Idempotent by name — calling twice with the same name returns the
 * same droplet, no duplicates created. If multiple droplets share
 * the name, throws (the caller has drifted state to clean up).
 *
 * Narrow DigitalOceanClientLike interface keeps the dots-on-the-i
 * SDK out as a hard dep. Default client uses `fetch` against
 * `api.digitalocean.com`; pass your own for retry / observability.
 */

import { providerFetch } from "./providerFetch";
import type { Target } from "./targets";
import { createCloudTarget, type CloudTargetHooks } from "./cloudTarget";

const DO_API_BASE = "https://api.digitalocean.com/v2";

/**
 * Minimal subset of DO API calls we make. Lets callers BYO a client
 * with retry / observability / etc. (e.g. wrap got, undici, or a
 * tenant-scoped client that injects different tokens per call).
 */
export type DigitalOceanClientLike = {
  request: <T = unknown>(
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    path: string,
    body?: unknown,
  ) => Promise<T>;
};

/** A DigitalOcean droplet record, narrowed to what we inspect. */
export type DigitalOceanDroplet = {
  id: number;
  name: string;
  status: "new" | "active" | "off" | "archive";
  region?: { slug: string };
  size_slug?: string;
  /** The droplet's size as billed: memory in MiB, disk in GB, prices in dollars. */
  size?: {
    disk: number;
    memory: number;
    price_hourly: number;
    price_monthly: number;
    slug: string;
    vcpus: number;
  };
  created_at?: string;
  networks: {
    v4: Array<{ ip_address: string; type: "public" | "private" }>;
    v6?: Array<{ ip_address: string; type: "public" | "private" }>;
  };
  tags?: string[];
};

export type DigitalOceanTargetOptions = {
  /** API token (https://cloud.digitalocean.com/account/api/tokens). Required unless `client` is set. */
  token?: string;
  /** Custom client. Overrides token-built default. */
  client?: DigitalOceanClientLike;

  // ── Droplet shape ────────────────────────────────────────────────
  /** Droplet name. Also the idempotency key. */
  name: string;
  /** Region slug — `'nyc3'`, `'sfo3'`, `'ams3'`, etc. */
  region: string;
  /** Size slug — `'s-1vcpu-1gb'`, `'s-2vcpu-4gb'`, etc. */
  size: string;
  /** Image slug, snapshot id, or backup id. e.g. `'ubuntu-22-04-x64'`. */
  image: string | number;
  /** SSH key fingerprints OR numeric ids. At least one required to ssh in. */
  sshKeys: ReadonlyArray<string | number>;
  /** Tags applied at creation. Useful for `listDroplets({ tag })`. */
  tags?: ReadonlyArray<string>;
  /** cloud-init user data — a shell script or YAML config. */
  userData?: string;
  /** VPC UUID. Defaults to the account's default VPC for the region. */
  vpcUuid?: string;
  /** Enable IPv6. Default false. */
  ipv6?: boolean;
  /** Enable monitoring agent. Default false. */
  monitoring?: boolean;

  // ── SSH wrap ────────────────────────────────────────────────────
  /** SSH login user. Default `'root'`. */
  user?: string;
  /** Path to SSH identity file forwarded to sshTarget. */
  identity?: string;
  /** SSH port. Default 22. */
  port?: number;

  // ── Timing ──────────────────────────────────────────────────────
  /** Max time to wait for droplet `active` + IPv4. Default 5 min. */
  provisionTimeoutMs?: number;
  /** Max time to wait for SSH probe to succeed. Default 2 min. */
  sshReadinessTimeoutMs?: number;
  /** Poll interval for provision + ssh probe. Default 5 s. */
  pollIntervalMs?: number;

  // ── Observability + injection points ───────────────────────────
  /** Called with status updates (one line each). Default: noop. */
  onLog?: (line: string) => void;
  /**
   * Override the SSH readiness probe. Default opens a TCP socket to
   * `host:port`. Tests pass a fake probe to skip real network IO.
   */
  probeSsh?: (host: string, port: number) => Promise<boolean>;
  /**
   * Sleep used between polls. Default `setTimeout`-based. Tests can
   * pass a synchronous resolver to skip real waits.
   */
  sleep?: (ms: number) => Promise<void>;
  /** Wall clock. Defaults to `Date.now`. Tests can swap. */
  now?: () => number;
};

export type DigitalOceanTarget = Target & {
  readonly dropletId: number;
  readonly ipv4: string;
  /** Destroy the droplet via the DO API. */
  destroy: () => Promise<void>;
};

export class DigitalOceanError extends Error {
  readonly status: number;
  readonly body: unknown;
  constructor(message: string, status: number, body: unknown) {
    super(message);
    this.name = "DigitalOceanError";
    this.status = status;
    this.body = body;
  }
}

/**
 * fetch-backed default client. Talks JSON to `api.digitalocean.com/v2`.
 * Throws DigitalOceanError on non-2xx with the response body attached
 * so the caller can switch on `err.status`.
 */
const parseErrorBody = (text: string): unknown => {
  if (text.length === 0) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
};

const ERROR_REASON_LIMIT = 300;

const errorReason = (body: unknown) => {
  const message =
    typeof body === "object" && body !== null
      ? Reflect.get(body, "message")
      : body;

  return typeof message === "string" && message.trim().length > 0
    ? message.trim().slice(0, ERROR_REASON_LIMIT)
    : null;
};

export const createDigitalOceanClient = (
  token: string,
  options: { baseUrl?: string; fetch?: typeof fetch } = {},
): DigitalOceanClientLike => {
  const base = options.baseUrl ?? DO_API_BASE;
  const f = providerFetch("digitalocean", options.fetch);
  return {
    request: async <T>(
      method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
      path: string,
      body?: unknown,
    ): Promise<T> => {
      const init: RequestInit = {
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        method,
      };
      if (body !== undefined) init.body = JSON.stringify(body);
      const response = await f(`${base}${path}`, init);
      if (response.status === 204) return undefined as T;
      const text = await response.text();
      if (!response.ok) {
        const parsed = parseErrorBody(text);
        // DigitalOcean names the cause in `message` ("creating this
        // droplet will exceed your droplet limit", an unknown size...);
        // a bare "422 Unprocessable Entity" leaves the caller guessing.
        const reason = errorReason(parsed);
        throw new DigitalOceanError(
          `DigitalOcean API ${method} ${path} failed: ${response.status} ${response.statusText}${reason ? `: ${reason}` : ""}`,
          response.status,
          parsed,
        );
      }
      return (text.length > 0 ? JSON.parse(text) : undefined) as T;
    },
  };
};

const resolveClient = (
  options: Pick<DigitalOceanTargetOptions, "client" | "token">,
): DigitalOceanClientLike => {
  if (options.client !== undefined) return options.client;
  if (options.token !== undefined && options.token.length > 0) {
    return createDigitalOceanClient(options.token);
  }
  throw new Error(
    "[deploy/digitalocean] either `token` or `client` must be provided",
  );
};

const publicIpv4 = (droplet: DigitalOceanDroplet): string | undefined =>
  droplet.networks.v4.find((net) => net.type === "public")?.ip_address;

/**
 * Find a droplet by name. Returns undefined if absent.
 * Throws if more than one droplet shares the name (drifted state).
 */
/** A droplet size, narrowed to what size substitution compares. */
export type DigitalOceanSize = {
  slug: string;
  available: boolean;
  regions: string[];
  vcpus: number;
  memory: number;
  disk: number;
  price_monthly: number;
};

/** Whether DigitalOcean refused a create because the region does not offer
 *  the size (after substitution, because it offers nothing comparable). */
export const isDigitalOceanSizeUnavailable = (error: unknown) =>
  error instanceof DigitalOceanError &&
  error.status === 422 &&
  /size is not available/i.test(error.message);
const sizeUnavailable = isDigitalOceanSizeUnavailable;

/* DigitalOcean's CPU classes, slowest first: basic shared vCPUs, premium
 * shared (Intel or AMD, a newer and faster processor), then dedicated
 * (CPU-optimized, general purpose, memory- or storage-optimized). */
const CPU_CLASS_RANK = { basic: 0, dedicated: 2, premium: 1 } as const;

/** A size's CPU class, from its slug. */
export const digitalOceanCpuClass = (slug: string) => {
  if (/^(c|c2|g|gd|m|m3|m6|so|so1_5)-/.test(slug)) return "dedicated" as const;
  if (/^s-.*-(intel|amd)$/.test(slug)) return "premium" as const;

  return "basic" as const;
};

/**
 * The cheapest size DigitalOcean offers in `region` with at least the
 * vCPUs, memory and disk of `size`, in at least its CPU class, or `null`
 * when there is none. GPU sizes are never substitutes, and a premium or
 * dedicated size is never replaced by a slower class: a premium Intel
 * Studio host substituted with a basic one booted apps about twice as
 * slowly (AbsoluteJS, 2026-12-02).
 */
export const equivalentDigitalOceanSize = (
  sizes: readonly DigitalOceanSize[],
  size: string,
  region: string,
): DigitalOceanSize | null => {
  const wanted = sizes.find((candidate) => candidate.slug === size);
  if (!wanted) return null;
  const floor = CPU_CLASS_RANK[digitalOceanCpuClass(wanted.slug)];

  return (
    sizes
      .filter(
        (candidate) =>
          candidate.slug !== size &&
          candidate.available &&
          candidate.regions.includes(region) &&
          !candidate.slug.startsWith("gpu-") &&
          CPU_CLASS_RANK[digitalOceanCpuClass(candidate.slug)] >= floor &&
          candidate.vcpus >= wanted.vcpus &&
          candidate.memory >= wanted.memory &&
          candidate.disk >= wanted.disk,
      )
      .sort(
        (left, right) =>
          left.price_monthly - right.price_monthly ||
          left.vcpus - right.vcpus ||
          left.memory - right.memory ||
          left.slug.localeCompare(right.slug),
      )[0] ?? null
  );
};

/**
 * POST /droplets. When DigitalOcean stops offering the requested size in
 * the region ("Size is not available in this region", which happens to
 * regular sizes in busy regions without notice), retries once with the
 * cheapest size there that is at least as large, and reports the swap
 * through `onSubstitute`. Any other failure is thrown as it was.
 */
export const createDigitalOceanDroplet = async (
  client: DigitalOceanClientLike,
  body: Record<string, unknown> & { region: string; size: string },
  onSubstitute: (from: string, to: string, region: string) => void = (
    from,
    to,
    region,
  ) =>
    console.warn(
      `[deploy/digitalocean] ${from} is not available in ${region}; created ${to} instead`,
    ),
): Promise<DigitalOceanDroplet> => {
  try {
    const created = await client.request<{ droplet: DigitalOceanDroplet }>(
      "POST",
      "/droplets",
      body,
    );
    return created.droplet;
  } catch (error) {
    if (!sizeUnavailable(error)) throw error;
    const { sizes } = await client.request<{ sizes: DigitalOceanSize[] }>(
      "GET",
      "/sizes?per_page=200",
    );
    const substitute = equivalentDigitalOceanSize(
      sizes,
      body.size,
      body.region,
    );
    if (!substitute)
      throw new DigitalOceanError(
        `${(error as Error).message} No size with at least its vCPUs, memory and disk is available there either.`,
        422,
        (error as DigitalOceanError).body,
      );
    const created = await client.request<{ droplet: DigitalOceanDroplet }>(
      "POST",
      "/droplets",
      { ...body, size: substitute.slug },
    );
    onSubstitute(body.size, substitute.slug, body.region);
    return created.droplet;
  }
};

export const findDigitalOceanDroplet = async (
  client: DigitalOceanClientLike,
  name: string,
): Promise<DigitalOceanDroplet | undefined> => {
  // DO's list endpoint supports `name=` exact-match filtering.
  const body = await client.request<{ droplets: DigitalOceanDroplet[] }>(
    "GET",
    `/droplets?name=${encodeURIComponent(name)}`,
  );
  const matches = body.droplets.filter((droplet) => droplet.name === name);
  if (matches.length === 0) return undefined;
  if (matches.length > 1) {
    throw new Error(
      `[deploy/digitalocean] multiple droplets named "${name}" (${matches
        .map((droplet) => droplet.id)
        .join(", ")}). Resolve manually before adopting.`,
    );
  }
  return matches[0];
};

// DigitalOcean's largest page; its default is 20.
const LIST_PAGE_SIZE = 200;
// 100,000 rows. Past this the listing is refused rather than cut short.
const LIST_MAX_PAGES = 500;

/**
 * Every row of a DigitalOcean list endpoint, following its pages. A list
 * read as one page stops at 20 rows, and a caller that treats the list as
 * the whole fleet then sees every droplet past the 20th as gone. So a
 * listing is complete or it throws; it is never silently short.
 */
export const listAllDigitalOcean = async <T>(
  client: DigitalOceanClientLike,
  path: string,
  field: string,
): Promise<T[]> => {
  const rows: T[] = [];
  const separator = path.includes("?") ? "&" : "?";
  for (let page = 1; page <= LIST_MAX_PAGES; page += 1) {
    const body = await client.request<
      { links?: { pages?: { next?: string } } } & Record<string, unknown>
    >("GET", `${path}${separator}per_page=${LIST_PAGE_SIZE}&page=${page}`);
    const items = body[field];
    if (!Array.isArray(items))
      throw new Error(`[deploy/digitalocean] ${path} returned no ${field}`);
    rows.push(...(items as T[]));
    if (!body.links?.pages?.next || items.length === 0) return rows;
  }
  throw new Error(
    `[deploy/digitalocean] ${path} has more than ${LIST_MAX_PAGES} pages`,
  );
};

/** List droplets, optionally filtered by tag: every page of them. */
export const listDigitalOceanDroplets = async (options: {
  token?: string;
  client?: DigitalOceanClientLike;
  tag?: string;
}): Promise<DigitalOceanDroplet[]> =>
  listAllDigitalOcean<DigitalOceanDroplet>(
    resolveClient(options),
    options.tag !== undefined
      ? `/droplets?tag_name=${encodeURIComponent(options.tag)}`
      : "/droplets",
    "droplets",
  );

/** Destroy a droplet by id. No-op if already gone. */
export const destroyDigitalOceanDroplet = async (options: {
  token?: string;
  client?: DigitalOceanClientLike;
  id: number;
}): Promise<void> => {
  const client = resolveClient(options);
  try {
    await client.request("DELETE", `/droplets/${options.id}`);
  } catch (error) {
    if (error instanceof DigitalOceanError && error.status === 404) {
      return; // already destroyed — idempotent
    }
    throw error;
  }
};

/**
 * Provision-or-reuse a DO droplet by name, wait for SSH, return a
 * Target. Idempotent: same name → same droplet.
 */
export const digitalOceanTarget = async (
  options: DigitalOceanTargetOptions,
): Promise<DigitalOceanTarget> => {
  const client = resolveClient(options);

  const hooks: CloudTargetHooks<DigitalOceanDroplet> = {
    create: async () => {
      return createDigitalOceanDroplet(client, {
        name: options.name,
        region: options.region,
        size: options.size,
        image: options.image,
        ssh_keys: [...options.sshKeys],
        ...(options.tags !== undefined ? { tags: [...options.tags] } : {}),
        ...(options.userData !== undefined
          ? { user_data: options.userData }
          : {}),
        ...(options.vpcUuid !== undefined ? { vpc_uuid: options.vpcUuid } : {}),
        ...(options.ipv6 === true ? { ipv6: true } : {}),
        ...(options.monitoring === true ? { monitoring: true } : {}),
      });
    },
    destroy: (id) => destroyDigitalOceanDroplet({ client, id }),
    fetch: async (id) => {
      const refreshed: { droplet: DigitalOceanDroplet } = await client.request(
        "GET",
        `/droplets/${id}`,
      );
      return refreshed.droplet;
    },
    findByName: (name) => findDigitalOceanDroplet(client, name),
    getId: (droplet) => droplet.id,
    getIpv4: publicIpv4,
    getStatus: (droplet) => droplet.status,
    isReady: (droplet) => droplet.status === "active",
  };

  const result = await createCloudTarget(hooks, {
    describeTarget: (sshDescription) =>
      `digitalocean droplet "${options.name}" (${sshDescription})`,
    entityWord: "droplet",
    logPrefix: "[do]",
    provider: "digitalocean",
    name: options.name,
    region: options.region,
    ...(options.user !== undefined ? { user: options.user } : {}),
    ...(options.identity !== undefined ? { identity: options.identity } : {}),
    ...(options.port !== undefined ? { port: options.port } : {}),
    ...(options.provisionTimeoutMs !== undefined
      ? { provisionTimeoutMs: options.provisionTimeoutMs }
      : {}),
    ...(options.sshReadinessTimeoutMs !== undefined
      ? { sshReadinessTimeoutMs: options.sshReadinessTimeoutMs }
      : {}),
    ...(options.pollIntervalMs !== undefined
      ? { pollIntervalMs: options.pollIntervalMs }
      : {}),
    ...(options.onLog !== undefined ? { onLog: options.onLog } : {}),
    ...(options.probeSsh !== undefined ? { probeSsh: options.probeSsh } : {}),
    ...(options.sleep !== undefined ? { sleep: options.sleep } : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
  });

  return {
    description: result.description,
    destroy: result.destroy,
    dropletId: result.id,
    exec: result.exec,
    ipv4: result.ipv4,
    upload: result.upload,
    ...(result.close !== undefined ? { close: result.close } : {}),
  };
};
