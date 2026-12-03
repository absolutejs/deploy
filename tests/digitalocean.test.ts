/**
 * Tests for @absolutejs/deploy/digitalocean. Mock the
 * DigitalOceanClientLike so we never touch the real DO API or open
 * real TCP sockets — the probe is injected via `probeSsh` and sleeps
 * are skipped via `sleep`.
 */
import { describe, expect, test } from "bun:test";
import {
  createDigitalOceanClient,
  createDigitalOceanDroplet,
  digitalOceanCpuClass,
  equivalentDigitalOceanSize,
  destroyDigitalOceanDroplet,
  digitalOceanTarget,
  DigitalOceanError,
  findDigitalOceanDroplet,
  listDigitalOceanDroplets,
  type DigitalOceanClientLike,
  type DigitalOceanDroplet,
  type DigitalOceanSize,
  type DigitalOceanTargetOptions,
} from "../src/digitalocean";

type RecordedCall = {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  path: string;
  body?: unknown;
};

const droplet = (
  overrides: Partial<DigitalOceanDroplet> = {},
): DigitalOceanDroplet => ({
  id: 1001,
  name: "demo",
  networks: {
    v4: [
      { ip_address: "203.0.113.42", type: "public" },
      { ip_address: "10.0.0.1", type: "private" },
    ],
  },
  region: { slug: "nyc3" },
  size_slug: "s-1vcpu-1gb",
  status: "active",
  tags: ["absolutejs"],
  ...overrides,
});

type Script = {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  pathPrefix: string;
  respond: (body?: unknown) => unknown;
};

const makeClient = (
  scripts: Script[],
): { client: DigitalOceanClientLike; calls: RecordedCall[] } => {
  const calls: RecordedCall[] = [];
  let cursor = 0;
  const client: DigitalOceanClientLike = {
    request: async <T>(
      method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
      path: string,
      body?: unknown,
    ): Promise<T> => {
      calls.push({ body, method, path });
      while (cursor < scripts.length) {
        const script = scripts[cursor] as Script;
        if (script.method === method && path.startsWith(script.pathPrefix)) {
          cursor += 1;
          return script.respond(body) as T;
        }
        cursor += 1;
      }
      throw new Error(
        `[mock] no script matched ${method} ${path} (call ${calls.length})`,
      );
    },
  };
  return { calls, client };
};

const baseOptions = (
  overrides: Partial<DigitalOceanTargetOptions> = {},
): DigitalOceanTargetOptions => ({
  image: "ubuntu-22-04-x64",
  name: "demo",
  now: () => 1_000,
  pollIntervalMs: 1,
  probeSsh: async () => true,
  region: "nyc3",
  size: "s-1vcpu-1gb",
  sleep: async () => {},
  sshKeys: ["aa:bb:cc"],
  ...overrides,
});

describe("digitalOceanTarget — provision-or-reuse", () => {
  test("creates a droplet when none exists with the given name", async () => {
    const { client, calls } = makeClient([
      {
        method: "GET",
        pathPrefix: "/droplets?name=",
        respond: () => ({ droplets: [] }),
      },
      {
        method: "POST",
        pathPrefix: "/droplets",
        respond: () => ({ droplet: droplet() }),
      },
    ]);
    const target = await digitalOceanTarget(baseOptions({ client }));
    expect(target.dropletId).toBe(1001);
    expect(target.ipv4).toBe("203.0.113.42");
    expect(target.description).toContain('digitalocean droplet "demo"');
    expect(calls[0]?.method).toBe("GET");
    expect(calls[1]).toMatchObject({
      method: "POST",
      path: "/droplets",
    });
    const createBody = calls[1]?.body as Record<string, unknown>;
    expect(createBody.name).toBe("demo");
    expect(createBody.region).toBe("nyc3");
    expect(createBody.size).toBe("s-1vcpu-1gb");
    expect(createBody.image).toBe("ubuntu-22-04-x64");
    expect(createBody.ssh_keys).toEqual(["aa:bb:cc"]);
  });

  test("reuses an existing droplet with the same name", async () => {
    const { client, calls } = makeClient([
      {
        method: "GET",
        pathPrefix: "/droplets?name=",
        respond: () => ({ droplets: [droplet()] }),
      },
    ]);
    const logs: string[] = [];
    const target = await digitalOceanTarget(
      baseOptions({ client, onLog: (line) => logs.push(line) }),
    );
    expect(target.ipv4).toBe("203.0.113.42");
    expect(calls).toHaveLength(1); // no POST
    expect(logs.some((line) => line.includes("reusing droplet"))).toBe(true);
  });

  test("polls until status becomes active and ipv4 is assigned", async () => {
    let nowValue = 1_000;
    const { client, calls } = makeClient([
      {
        method: "GET",
        pathPrefix: "/droplets?name=",
        respond: () => ({ droplets: [] }),
      },
      {
        method: "POST",
        pathPrefix: "/droplets",
        respond: () => ({
          droplet: droplet({
            networks: { v4: [] },
            status: "new",
          }),
        }),
      },
      {
        method: "GET",
        pathPrefix: "/droplets/1001",
        respond: () => ({
          droplet: droplet({
            networks: { v4: [] },
            status: "new",
          }),
        }),
      },
      {
        method: "GET",
        pathPrefix: "/droplets/1001",
        respond: () => ({ droplet: droplet() }),
      },
    ]);
    const target = await digitalOceanTarget(
      baseOptions({
        client,
        now: () => {
          const value = nowValue;
          nowValue += 100;
          return value;
        },
      }),
    );
    expect(target.ipv4).toBe("203.0.113.42");
    expect(calls.filter((call) => call.path === "/droplets/1001")).toHaveLength(
      2,
    );
  });

  test("throws on provision timeout", async () => {
    const { client } = makeClient([
      {
        method: "GET",
        pathPrefix: "/droplets?name=",
        respond: () => ({ droplets: [] }),
      },
      {
        method: "POST",
        pathPrefix: "/droplets",
        respond: () => ({
          droplet: droplet({ networks: { v4: [] }, status: "new" }),
        }),
      },
      {
        method: "GET",
        pathPrefix: "/droplets/1001",
        respond: () => ({
          droplet: droplet({ networks: { v4: [] }, status: "new" }),
        }),
      },
    ]);
    let nowValue = 0;
    await expect(
      digitalOceanTarget(
        baseOptions({
          client,
          now: () => {
            const value = nowValue;
            nowValue += 600_000;
            return value;
          },
          provisionTimeoutMs: 10_000,
        }),
      ),
    ).rejects.toThrow("provision timeout");
  });

  test("waits for SSH probe to succeed before returning", async () => {
    const { client } = makeClient([
      {
        method: "GET",
        pathPrefix: "/droplets?name=",
        respond: () => ({ droplets: [droplet()] }),
      },
    ]);
    let probeCalls = 0;
    const target = await digitalOceanTarget(
      baseOptions({
        client,
        probeSsh: async () => {
          probeCalls += 1;
          return probeCalls >= 3;
        },
      }),
    );
    expect(target.ipv4).toBe("203.0.113.42");
    expect(probeCalls).toBeGreaterThanOrEqual(3);
  });

  test("throws on SSH readiness timeout", async () => {
    const { client } = makeClient([
      {
        method: "GET",
        pathPrefix: "/droplets?name=",
        respond: () => ({ droplets: [droplet()] }),
      },
    ]);
    let nowValue = 0;
    await expect(
      digitalOceanTarget(
        baseOptions({
          client,
          now: () => {
            const value = nowValue;
            nowValue += 200_000;
            return value;
          },
          probeSsh: async () => false,
          sshReadinessTimeoutMs: 10_000,
        }),
      ),
    ).rejects.toThrow("SSH readiness timeout");
  });

  test("returned target.destroy() calls DELETE /droplets/:id", async () => {
    const { client, calls } = makeClient([
      {
        method: "GET",
        pathPrefix: "/droplets?name=",
        respond: () => ({ droplets: [droplet()] }),
      },
      {
        method: "DELETE",
        pathPrefix: "/droplets/1001",
        respond: () => undefined,
      },
    ]);
    const target = await digitalOceanTarget(baseOptions({ client }));
    await target.destroy();
    expect(calls.some((call) => call.method === "DELETE")).toBe(true);
  });

  test("rejects when neither token nor client is provided", async () => {
    await expect(
      digitalOceanTarget({
        image: "ubuntu-22-04-x64",
        name: "demo",
        region: "nyc3",
        size: "s-1vcpu-1gb",
        sshKeys: ["aa:bb:cc"],
      }),
    ).rejects.toThrow("either `token` or `client`");
  });
});

describe("findDigitalOceanDroplet", () => {
  test("returns undefined when no droplet matches", async () => {
    const { client } = makeClient([
      {
        method: "GET",
        pathPrefix: "/droplets?name=",
        respond: () => ({ droplets: [] }),
      },
    ]);
    expect(await findDigitalOceanDroplet(client, "absent")).toBeUndefined();
  });

  test("throws on ambiguous duplicates", async () => {
    const { client } = makeClient([
      {
        method: "GET",
        pathPrefix: "/droplets?name=",
        respond: () => ({
          droplets: [
            droplet({ id: 1, name: "dup" }),
            droplet({ id: 2, name: "dup" }),
          ],
        }),
      },
    ]);
    await expect(findDigitalOceanDroplet(client, "dup")).rejects.toThrow(
      'multiple droplets named "dup"',
    );
  });

  test("filters by exact name (DO list endpoint is substring-loose)", async () => {
    const { client } = makeClient([
      {
        method: "GET",
        pathPrefix: "/droplets?name=",
        respond: () => ({
          droplets: [droplet({ name: "demo-prod" }), droplet({ name: "demo" })],
        }),
      },
    ]);
    const match = await findDigitalOceanDroplet(client, "demo");
    expect(match?.name).toBe("demo");
  });
});

describe("listDigitalOceanDroplets", () => {
  test("lists all droplets when tag is omitted", async () => {
    const { client, calls } = makeClient([
      {
        method: "GET",
        pathPrefix: "/droplets",
        respond: () => ({ droplets: [droplet(), droplet({ id: 2 })] }),
      },
    ]);
    const result = await listDigitalOceanDroplets({ client });
    expect(result).toHaveLength(2);
    expect(calls[0]?.path).toBe("/droplets?per_page=200&page=1");
  });

  test("filters by tag when supplied", async () => {
    const { client, calls } = makeClient([
      {
        method: "GET",
        pathPrefix: "/droplets?tag_name=",
        respond: () => ({ droplets: [droplet()] }),
      },
    ]);
    await listDigitalOceanDroplets({ client, tag: "prod" });
    expect(calls[0]?.path).toBe("/droplets?tag_name=prod&per_page=200&page=1");
  });

  test("follows every page, so droplets past the first page are not lost", async () => {
    // One page is 20 droplets by default; a fleet sync that read one page
    // would have treated every droplet past the 20th as terminated.
    const { client, calls } = makeClient([
      {
        method: "GET",
        pathPrefix: "/droplets?tag_name=prod&per_page=200&page=1",
        respond: () => ({
          droplets: [droplet(), droplet({ id: 2 })],
          links: { pages: { next: "page=2" } },
        }),
      },
      {
        method: "GET",
        pathPrefix: "/droplets?tag_name=prod&per_page=200&page=2",
        respond: () => ({ droplets: [droplet({ id: 3 })], links: {} }),
      },
    ]);
    const result = await listDigitalOceanDroplets({ client, tag: "prod" });

    expect(result.map((entry) => entry.id)).toEqual([1001, 2, 3]);
    expect(calls).toHaveLength(2);
  });

  test("a malformed page fails the listing instead of shortening it", async () => {
    const { client } = makeClient([
      {
        method: "GET",
        pathPrefix: "/droplets",
        respond: () => ({ message: "unexpected" }),
      },
    ]);

    await expect(listDigitalOceanDroplets({ client })).rejects.toThrow(
      "returned no droplets",
    );
  });
});

describe("destroyDigitalOceanDroplet", () => {
  test("treats 404 as success (idempotent)", async () => {
    const client: DigitalOceanClientLike = {
      request: async () => {
        throw new DigitalOceanError("not found", 404, undefined);
      },
    };
    await expect(
      destroyDigitalOceanDroplet({ client, id: 1001 }),
    ).resolves.toBeUndefined();
  });

  test("rethrows non-404 errors", async () => {
    const client: DigitalOceanClientLike = {
      request: async () => {
        throw new DigitalOceanError("unauthorized", 401, undefined);
      },
    };
    await expect(
      destroyDigitalOceanDroplet({ client, id: 1001 }),
    ).rejects.toThrow("unauthorized");
  });
});

describe("createDigitalOceanClient — default fetch-backed client", () => {
  test("authorizes with the bearer token and parses JSON responses", async () => {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const fakeFetch = (async (url: string, init?: RequestInit) => {
      calls.push({ init, url });
      return new Response(JSON.stringify({ droplets: [droplet()] }), {
        headers: { "content-type": "application/json" },
        status: 200,
      });
    }) as unknown as typeof fetch;
    const client = createDigitalOceanClient("test-token", { fetch: fakeFetch });
    const body = await client.request<{ droplets: DigitalOceanDroplet[] }>(
      "GET",
      "/droplets",
    );
    expect(body.droplets).toHaveLength(1);
    expect(calls[0]?.url).toContain("/v2/droplets");
    const headers = calls[0]?.init?.headers as Record<string, string>;
    expect(headers.authorization).toBe("Bearer test-token");
  });

  test("throws DigitalOceanError with response body on non-2xx", async () => {
    const fakeFetch = (async () =>
      new Response(JSON.stringify({ id: "unauthorized", message: "bad" }), {
        status: 401,
      })) as unknown as typeof fetch;
    const client = createDigitalOceanClient("bad", { fetch: fakeFetch });
    await expect(client.request("GET", "/droplets")).rejects.toMatchObject({
      name: "DigitalOceanError",
      status: 401,
    });
  });

  test("names DigitalOcean's reason in the error message", async () => {
    const fakeFetch = (async () =>
      new Response(
        JSON.stringify({
          id: "unprocessable_entity",
          message:
            "creating this/these droplet(s) will exceed your droplet limit",
        }),
        { status: 422, statusText: "Unprocessable Entity" },
      )) as unknown as typeof fetch;
    const client = createDigitalOceanClient("token", { fetch: fakeFetch });
    await expect(client.request("POST", "/droplets", {})).rejects.toThrow(
      "DigitalOcean API POST /droplets failed: 422 Unprocessable Entity: creating this/these droplet(s) will exceed your droplet limit",
    );
  });

  test("keeps a non-JSON error body instead of failing to parse it", async () => {
    const fakeFetch = (async () =>
      new Response("upstream connect error", {
        status: 503,
        statusText: "Service Unavailable",
      })) as unknown as typeof fetch;
    const client = createDigitalOceanClient("token", { fetch: fakeFetch });
    await expect(client.request("GET", "/droplets")).rejects.toMatchObject({
      body: "upstream connect error",
      message:
        "DigitalOcean API GET /droplets failed: 503 Service Unavailable: upstream connect error",
      name: "DigitalOceanError",
    });
  });
});

const size = (
  slug: string,
  vcpus: number,
  memory: number,
  disk: number,
  price: number,
  regions = ["nyc1", "nyc3"],
): DigitalOceanSize => ({
  available: true,
  disk,
  memory,
  price_monthly: price,
  regions,
  slug,
  vcpus,
});

const catalog: DigitalOceanSize[] = [
  size("s-2vcpu-4gb", 2, 4096, 80, 24, ["nyc1"]),
  size("s-2vcpu-4gb-amd", 2, 4096, 80, 28),
  size("s-2vcpu-4gb-intel", 2, 4096, 120, 32),
  size("s-1vcpu-2gb", 1, 2048, 50, 12),
  size("s-4vcpu-8gb", 4, 8192, 160, 48),
  size("gpu-h100x1-80gb", 20, 245760, 720, 2_500),
];

const unavailable = () => {
  throw new DigitalOceanError(
    "DigitalOcean API POST /droplets failed: 422 Unprocessable Entity: Size is not available in this region.",
    422,
    {
      id: "unprocessable_entity",
      message: "Size is not available in this region.",
    },
  );
};

describe("droplet size substitution", () => {
  test("picks the cheapest size there with at least the same vCPUs, memory and disk", () => {
    expect(
      equivalentDigitalOceanSize(catalog, "s-2vcpu-4gb", "nyc3")?.slug,
    ).toBe("s-2vcpu-4gb-amd");
    expect(
      equivalentDigitalOceanSize(catalog, "s-4vcpu-8gb", "sfo3"),
    ).toBeNull();
    expect(
      equivalentDigitalOceanSize(catalog, "no-such-size", "nyc3"),
    ).toBeNull();
  });

  test("never a slower CPU class: premium stays premium or better, never basic", () => {
    const studio: DigitalOceanSize[] = [
      size("s-8vcpu-16gb", 8, 16384, 320, 96),
      size("s-8vcpu-16gb-intel", 8, 16384, 320, 112, ["nyc1"]),
      size("s-8vcpu-16gb-amd", 8, 16384, 320, 112),
      size("c-8", 8, 16384, 100, 168),
      size("g-8vcpu-32gb", 8, 32768, 100, 252),
    ];
    // Premium Intel unavailable in nyc3: premium AMD, not the cheaper basic.
    expect(
      equivalentDigitalOceanSize(studio, "s-8vcpu-16gb-intel", "nyc3")?.slug,
    ).toBe("s-8vcpu-16gb-amd");
    // A basic size may still move up a class when that is what's offered.
    expect(
      equivalentDigitalOceanSize(
        studio.filter((entry) => entry.slug !== "s-8vcpu-16gb-amd"),
        "s-8vcpu-16gb",
        "nyc1",
      )?.slug,
    ).toBe("s-8vcpu-16gb-intel");
    // No premium or dedicated size large enough there: no substitute at
    // all (the caller tries another region), never basic.
    expect(
      equivalentDigitalOceanSize(
        studio.filter((entry) => entry.slug !== "s-8vcpu-16gb-amd"),
        "s-8vcpu-16gb-intel",
        "nyc3",
      ),
    ).toBeNull();
  });

  test("CPU classes read from the slug", () => {
    expect(digitalOceanCpuClass("s-2vcpu-4gb")).toBe("basic");
    expect(digitalOceanCpuClass("s-8vcpu-16gb-intel")).toBe("premium");
    expect(digitalOceanCpuClass("s-8vcpu-16gb-amd")).toBe("premium");
    expect(digitalOceanCpuClass("c-8")).toBe("dedicated");
    expect(digitalOceanCpuClass("g-8vcpu-32gb")).toBe("dedicated");
  });

  test("retries once with the substitute and reports it", async () => {
    const { client, calls } = makeClient([
      { method: "POST", pathPrefix: "/droplets", respond: unavailable },
      {
        method: "GET",
        pathPrefix: "/sizes",
        respond: () => ({ sizes: catalog }),
      },
      {
        method: "POST",
        pathPrefix: "/droplets",
        respond: () => ({ droplet: droplet({ size_slug: "s-2vcpu-4gb-amd" }) }),
      },
    ]);
    const swaps: string[] = [];
    const created = await createDigitalOceanDroplet(
      client,
      { name: "node", region: "nyc3", size: "s-2vcpu-4gb" },
      (from, to, region) => swaps.push(`${from}->${to}@${region}`),
    );
    expect(created.size_slug).toBe("s-2vcpu-4gb-amd");
    expect(swaps).toEqual(["s-2vcpu-4gb->s-2vcpu-4gb-amd@nyc3"]);
    expect((calls[2]?.body as { size: string }).size).toBe("s-2vcpu-4gb-amd");
  });

  test("says so when nothing at least as large is offered there", async () => {
    const { client } = makeClient([
      { method: "POST", pathPrefix: "/droplets", respond: unavailable },
      {
        method: "GET",
        pathPrefix: "/sizes",
        respond: () => ({ sizes: catalog }),
      },
    ]);
    await expect(
      createDigitalOceanDroplet(
        client,
        { name: "node", region: "sfo3", size: "s-4vcpu-8gb" },
        () => {},
      ),
    ).rejects.toThrow(/No size with at least its vCPUs, memory and disk/);
  });

  test("other failures are not retried", async () => {
    const { client, calls } = makeClient([
      {
        method: "POST",
        pathPrefix: "/droplets",
        respond: () => {
          throw new DigitalOceanError(
            "DigitalOcean API POST /droplets failed: 422 Unprocessable Entity: creating this/these droplet(s) will exceed your droplet limit",
            422,
            {},
          );
        },
      },
    ]);
    await expect(
      createDigitalOceanDroplet(client, {
        name: "n",
        region: "nyc3",
        size: "s-2vcpu-4gb",
      }),
    ).rejects.toThrow(/droplet limit/);
    expect(calls).toHaveLength(1);
  });
});
