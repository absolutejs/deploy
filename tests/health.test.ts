import { beforeEach, describe, expect, test } from "bun:test";
import { createDeployer, type DeployStep, type Target } from "../src";
import { CloudTargetTimeoutError, createCloudTarget } from "../src/cloudTarget";
import {
  createDigitalOceanClient,
  DigitalOceanError,
} from "../src/digitalocean";
import {
  clearDeployHealthLog,
  createDeployHealthChecks,
  type DeployHealthCheckName,
} from "../src/health";
import { providerFetch } from "../src/providerFetch";

/* Bun's fetch type carries preconnect; a stub borrows the real one. */
const stub = (respond: () => Promise<Response>) =>
  Object.assign(respond, { preconnect: fetch.preconnect });

const run = async (name: DeployHealthCheckName) => {
  const check = createDeployHealthChecks({ graceMs: 0 }).find(
    (candidate) => candidate.name === name,
  );
  if (!check) throw new Error(`no ${name}`);
  return check.check();
};

beforeEach(clearDeployHealthLog);

describe("deploy_providers", () => {
  test("a hung API call ends at its deadline and counts", async () => {
    const hang = providerFetch(
      "vultr",
      (_input, init) =>
        new Promise((_resolve, reject) =>
          init?.signal?.addEventListener("abort", () =>
            reject(init.signal?.reason),
          ),
        ),
      50,
    );
    await expect(hang("https://api.vultr.test/")).rejects.toThrow();
    expect(await run("deploy_providers")).toMatchObject({
      observed: { failing: ["vultr"] },
      status: "warn",
    });
  });

  test("DigitalOcean's droplet limit fails at once, through the real client", async () => {
    const client = createDigitalOceanClient("token", {
      fetch: stub(async () =>
        Response.json(
          {
            id: "unprocessable_entity",
            message:
              "creating this/these droplet(s) will exceed your droplet limit",
          },
          { status: 422 },
        ),
      ),
    });
    const failure = await client
      .request("POST", "/droplets", {})
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(DigitalOceanError);
    expect(await run("deploy_providers")).toMatchObject({
      message:
        "A cloud provider failed: the account is at its limit (servers, IPs or volumes)",
      status: "fail",
    });
  });

  test("an unknown droplet or a bad size is about the request", async () => {
    const answer = (status: number, message: string) =>
      createDigitalOceanClient("token", {
        fetch: stub(async () => Response.json({ message }, { status })),
      })
        .request("GET", "/droplets/1")
        .catch(() => undefined);
    await answer(404, "The resource you were accessing could not be found.");
    await answer(422, "Size is not available in this region.");
    expect((await run("deploy_providers")).status).toBe("pass");
    await answer(401, "Unable to authenticate you");
    expect(await run("deploy_providers")).toMatchObject({
      message: "A cloud provider failed: it refuses the app's credentials",
      status: "fail",
    });
  });
});

describe("deploy_provisioning", () => {
  type Server = { id: number; ip?: string; status: string };
  const provision = (server: Server, probeSsh: () => Promise<boolean>) => {
    let clock = 0;
    return createCloudTarget<Server>(
      {
        create: async () => server,
        destroy: async () => {},
        fetch: async () => server,
        findByName: async () => undefined,
        getId: (current) => current.id,
        getIpv4: (current) => current.ip,
        getStatus: (current) => current.status,
        isReady: (current) => current.status === "active",
      },
      {
        describeTarget: (ssh) => ssh,
        entityWord: "droplet",
        logPrefix: "[do]",
        name: "fleet-1",
        now: () => (clock += 200_000),
        probeSsh,
        provider: "digitalocean",
        region: "nyc1",
        sleep: async () => {},
      },
    );
  };

  test("a server that never becomes ready, or never answers SSH, counts", async () => {
    const never = await provision(
      { id: 1, status: "new" },
      async () => true,
    ).catch((error: unknown) => error);
    expect(never).toBeInstanceOf(CloudTargetTimeoutError);
    expect((never as CloudTargetTimeoutError).stage).toBe("ready");
    await provision(
      { id: 2, ip: "203.0.113.9", status: "active" },
      async () => false,
    ).catch(() => undefined);
    const result = await run("deploy_provisioning");
    expect(result).toMatchObject({ observed: { failures: 2 }, status: "warn" });
    await provision(
      { id: 3, ip: "203.0.113.10", status: "active" },
      async () => false,
    ).catch(() => undefined);
    expect(await run("deploy_provisioning")).toMatchObject({
      // A timeout then two unreachable: mixed reasons name none.
      message: "Provisioning a server failed 3 times in a row",
      status: "fail",
    });
  });
});

describe("releases", () => {
  const target: Target = {
    description: "mock",
    exec: async () => ({ exitCode: 0, stderr: "", stdout: "" }),
    upload: async () => {},
  };
  const deployWith = (steps: DeployStep[], signal?: AbortSignal) =>
    createDeployer({
      appName: "app",
      source: { kind: "directory", root: "/local" },
      steps,
      target,
    })
      .deploy(signal ? { signal } : {})
      .catch(() => undefined);
  const failing = (name: string, message: string): DeployStep => ({
    name,
    run: async () => {
      throw new Error(message);
    },
  });

  test("an app's failing readiness check only warns", async () => {
    for (let index = 0; index < 4; index += 1)
      await deployWith([
        failing("verify", "verify failed: app never became ready"),
      ]);
    expect((await run("deploy_app_steps")).status).toBe("warn");
    expect((await run("deploy_releases")).status).toBe("pass");
  });

  test("a full disk fails, even in an app step", async () => {
    await deployWith([
      failing(
        "install",
        "install failed (exit 1): ENOSPC: No space left on device, write",
      ),
    ]);
    await deployWith([
      failing(
        "install",
        "install failed (exit 1): ENOSPC: No space left on device, write",
      ),
    ]);
    await deployWith([
      failing(
        "install",
        "install failed (exit 1): ENOSPC: No space left on device, write",
      ),
    ]);
    expect(await run("deploy_app_steps")).toMatchObject({
      message:
        "An app's release step failed 3 times in a row: the disk is full",
      status: "fail",
    });
  });

  test("the deployer's own steps fail; a later success clears them", async () => {
    for (let index = 0; index < 3; index += 1)
      await deployWith([
        failing("link", "link failed (exit 1): ln: cannot create"),
      ]);
    expect((await run("deploy_releases")).status).toBe("fail");
    await deployWith([{ name: "link", run: async () => {} }]);
    expect((await run("deploy_releases")).status).toBe("warn");
  });

  test("a cancelled release is not a failure", async () => {
    const controller = new AbortController();
    await deployWith(
      [
        {
          name: "link",
          run: async () => {
            controller.abort(new Error("superseded"));
            throw new Error("aborted");
          },
        },
      ],
      controller.signal,
    );
    expect((await run("deploy_releases")).observed).toMatchObject({
      failures: 0,
    });
  });
});
