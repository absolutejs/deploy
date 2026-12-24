import { test, expect } from "bun:test";
import { generateKeyPairSync, sign, createHash } from "node:crypto";
import {
  mkdtemp,
  rm,
  mkdir,
  readlink,
  symlink,
  readdir,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  issueReleaseReceipt,
  signLocalBuild,
} from "@absolutejs/attest/compliance";
import {
  createReleaseArtifact,
  localTarget,
  sshTarget,
  extractReleaseArtifact,
} from "../src";
import {
  createVerifiedDeployer,
  type VerifiedOptions,
  type VerifiedEvidence,
} from "../src/verified";
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const keys = () => {
  const pair = generateKeyPairSync("ed25519");
  return {
    ...pair,
    pem: pair.publicKey.export({ format: "pem", type: "spki" }).toString(),
  };
};
const permit = { operator: "operator", reason: "new installation" };
const fixture = async () => {
  const dir = await mkdtemp(join(tmpdir(), "verified-test-"));
  const root = dir + "/target",
    builder = keys(),
    host = keys(),
    logs = "private logs";
  const entries = new Map<string, VerifiedEvidence>();
  const add = async (id: string) => {
    const source = dir + "/" + id;
    await mkdir(source);
    await Bun.write(source + "/package.json", JSON.stringify({ name: id }));
    await Bun.write(source + "/app", id);
    const artifact = await createReleaseArtifact({
      sourceRoot: source,
      releaseId: id,
    });
    try {
      const archivePath = source + ".tar.gz",
        diagnosticsPath = source + ".log";
      await Bun.write(archivePath, artifact.file);
      await Bun.write(diagnosticsPath, logs);
      const expected = {
        tree: "b".repeat(40),
        commit: "a".repeat(40),
        target: "box",
        environment: { PORT: 3000 },
        platform: process.platform,
        architecture: process.arch,
        bun: Bun.version,
      };
      const release = {
        organization: "org",
        system: "app",
        environment: "production",
        repository: "org/app",
        id,
        tree: expected.tree,
        commit: expected.commit,
        configurationSha256: sha(JSON.stringify(expected.environment)),
        toolchainSha256: sha(Bun.version),
        binarySha256: artifact.metadata.sha256,
      };
      const signed = {
        ...expected,
        logsSha256: sha(logs),
        artifact: {
          bytes: artifact.metadata.bytes,
          sha256: release.binarySha256,
        },
      };
      const bytes = await artifact.file.bytes();
      const policy = { kind: "local" as const, builderPublicKey: builder.pem };
      const verification = await issueReleaseReceipt({
        target: release,
        policy,
        verifierKey: host.privateKey,
        evidence: {
          kind: "local",
          artifact: bytes,
          signature: signLocalBuild(release, bytes, builder.privateKey),
        },
      });
      const value: VerifiedEvidence = {
        archivePath,
        diagnosticsPath,
        release,
        policy,
        verification,
        verifierPublicKey: host.pem,
        expected,
        trustedPublicKey: builder.pem,
        migrations: "not-required",
        receipt: {
          algorithm: "Ed25519",
          signed,
          signatureOfCompactJson: sign(
            null,
            Buffer.from(JSON.stringify(signed)),
            builder.privateKey,
          ).toString("base64"),
        },
      };
      entries.set(id, value);
      return value;
    } finally {
      await artifact.dispose();
    }
  };
  const calls: string[] = [];
  let running = "";
  const options: VerifiedOptions = {
    organization: "org",
    appName: "app",
    rootPath: root,
    repository: "org/app",
    environment: "production",
    targetId: "box",
    target: localTarget({ root }),
    resolve: async (id) => entries.get(id)!,
    healthyRelease: async () => running,
    processManager: {
      reload: async (_, ctx) => {
        calls.push(ctx.releaseId);
        running = ctx.releaseId;
      },
      stop: async () => {
        calls.push("stop");
        running = "";
      },
    },
  };
  return {
    root,
    calls,
    options,
    add,
    active: () => readlink(root + "/current"),
    clean: () => rm(dir, { recursive: true, force: true }),
  };
};
test("first activation requires both receipts, explicit approval, diagnostics and migration clearance", async () => {
  const f = await fixture();
  try {
    const data = await f.add("a");
    const d = createVerifiedDeployer(f.options);
    const deploy = () => d.deploy("a", { firstDeployment: permit });
    await expect(d.deploy("a")).rejects.toThrow();
    const original = structuredClone(data);
    for (const patch of [
      { verification: { ...data.verification, verifiedAt: 1 } },
      { receipt: { ...data.receipt, signatureOfCompactJson: "bad" } },
      { migrations: { pending: 0, failed: 0, rollbackCompatible: true } },
      { migrations: { pending: 1, failed: 0, rollbackCompatible: true } },
      { expected: { ...data.expected, target: "other" } },
      { release: { ...data.release, configurationSha256: sha("other") } },
    ]) {
      Object.assign(data, patch);
      await expect(deploy()).rejects.toThrow();
      Object.assign(data, original);
    }
    await Bun.write(data.diagnosticsPath, "changed");
    await expect(deploy()).rejects.toThrow();
    await Bun.write(data.diagnosticsPath, "private logs");
    await Bun.write(data.archivePath, "changed");
    await expect(deploy()).rejects.toThrow();
    expect(f.calls).toEqual([]);
  } finally {
    await f.clean();
  }
}, 30000);
test("deploy, restart failure, health mismatch, restoration and verified rollback", async () => {
  const f = await fixture();
  try {
    for (const id of ["a", "b", "c", "d"]) await f.add(id);
    const reload = f.options.processManager.reload;
    f.options.processManager.reload = async (t, c) => {
      if (c.releaseId === "c") throw Error("restart");
      await reload(t, c);
    };
    const health = f.options.healthyRelease;
    f.options.healthyRelease = async (c) =>
      c.releaseId === "d" ? "other" : health(c);
    const d = createVerifiedDeployer(f.options);
    await d.deploy("a", { firstDeployment: permit });
    await d.deploy("b");
    await expect(d.deploy("c")).rejects.toThrow("restored");
    await expect(d.deploy("d")).rejects.toThrow("restored");
    expect(await f.active()).toEndWith("/b");
    await d.rollback("a");
    expect(await f.active()).toEndWith("/a");
    await Bun.write(f.root + "/releases/b/app", "tampered");
    await expect(d.rollback("b")).rejects.toThrow("files changed");
    await expect(d.rollback("c")).rejects.toThrow();
    expect(await f.active()).toEndWith("/a");
    expect(f.calls).toEqual(["a", "b", "b", "d", "b", "a"]);
  } finally {
    await f.clean();
  }
}, 30000);
test("failed bootstrap stops and unlinks, keeps audit evidence, and permits reviewed retry", async () => {
  const f = await fixture();
  try {
    await f.add("a");
    const d = createVerifiedDeployer({
      ...f.options,
      healthyRelease: async () => "wrong",
    });
    await expect(d.deploy("a", { firstDeployment: permit })).rejects.toThrow(
      "stopped",
    );
    expect(f.calls).toEqual(["a", "stop"]);
    await expect(f.active()).rejects.toThrow();
    const events = f.root + "/.verified/events/";
    const event = await Bun.file(events + (await readdir(events))[0]).json();
    expect(event.outcome).toBe("stopped");
    expect(event.approval).toEqual(permit);
    await createVerifiedDeployer(f.options).deploy("a", {
      firstDeployment: permit,
    });
  } finally {
    await f.clean();
  }
}, 30000);
test("legacy adoption requires a completed record, verified files and actual health", async () => {
  const f = await fixture();
  try {
    const old = await f.add("old");
    await f.add("next");
    const path = f.root + "/releases/old";
    await extractReleaseArtifact({
      archivePath: old.archivePath,
      destination: path,
    });
    await symlink(path, f.root + "/current");
    const d = createVerifiedDeployer(f.options);
    await expect(d.deploy("next")).rejects.toThrow();
    await expect(d.migrateCurrent("old", permit)).rejects.toThrow();
    await Bun.write(
      path + "/.deploy-meta.json",
      JSON.stringify({
        releaseId: "old",
        status: "completed",
        startedAt: 1,
        endedAt: 2,
        completedSteps: ["verify"],
      }),
    );
    await expect(d.migrateCurrent("old", permit)).rejects.toThrow("health");
    await f.options.processManager.reload(f.options.target, {
      releaseId: "old",
      releasePath: path,
      currentPath: f.root + "/current",
      appName: "app",
      env: {},
    });
    await d.migrateCurrent("old", permit);
    await d.deploy("next");
    await d.rollback("old");
    expect(await f.active()).toBe(path);
  } finally {
    await f.clean();
  }
}, 30000);
test("changed transfer, competing writers and admission changes cannot switch current", async () => {
  const f = await fixture();
  try {
    const data = await f.add("a");
    const upload = f.options.target.upload;
    const d = createVerifiedDeployer(f.options);
    const deploy = () => d.deploy("a", { firstDeployment: permit });
    f.options.target.upload = async (from, to) => {
      await expect(deploy()).rejects.toThrow();
      await upload(from, to);
      await Bun.write(to + "/source/extra", "other");
    };
    await expect(deploy()).rejects.toThrow("files changed");
    f.options.target.upload = async (from, to) => {
      await upload(from, to);
      data.migrations = { failed: 1, pending: 0, rollbackCompatible: true };
    };
    await expect(deploy()).rejects.toThrow("migration");
    expect(f.calls).toEqual([]);
  } finally {
    await f.clean();
  }
}, 30000);

if (process.env.DEPLOY_TEST_PORT && process.env.DEPLOY_TEST_KEYS) {
  for (const rsync of [true, false]) {
    test(
      "loopback SSH transfer with " + (rsync ? "rsync" : "scp"),
      async () => {
        const f = await fixture();
        try {
          await f.add("first");
          const keys = process.env.DEPLOY_TEST_KEYS;
          const remote = sshTarget({
            host: "127.0.0.1",
            user: "fixture",
            port: Number(process.env.DEPLOY_TEST_PORT),
            rsync,
            identity: keys + "/client",
            knownHosts: keys + "/known",
            sshFlags: ["-o", "IdentitiesOnly=yes", "-o", "IdentityAgent=none"],
          });
          const d = createVerifiedDeployer({ ...f.options, target: remote });
          await d.deploy("first", { firstDeployment: permit });
          expect(await f.active()).toEndWith("/first");
        } finally {
          await f.clean();
        }
      },
      60000,
    );
  }
}

test("bootstrap refuses unrelated files and never relies on a stale release directory", async () => {
  const f = await fixture();
  try {
    await f.add("a");
    await Bun.write(f.root + "/unmanaged", "existing data");
    const d = createVerifiedDeployer(f.options);
    await expect(d.deploy("a", { firstDeployment: permit })).rejects.toThrow();
    await rm(f.root + "/unmanaged");
    await mkdir(f.root + "/releases/old");
    await expect(d.deploy("a", { firstDeployment: permit })).rejects.toThrow();
    expect(f.calls).toEqual([]);
  } finally {
    await f.clean();
  }
}, 30000);
test("recovery rechecks diagnostics even after a successful standby check", async () => {
  const f = await fixture();
  try {
    const old = await f.add("old");
    await f.add("bad");
    const reload = f.options.processManager.reload;
    f.options.processManager.reload = async (t, c) => {
      if (c.releaseId === "bad") {
        await Bun.write(old.diagnosticsPath, "changed");
        throw Error("reload");
      }
      await reload(t, c);
    };
    const d = createVerifiedDeployer(f.options);
    await d.deploy("old", { firstDeployment: permit });
    await expect(d.deploy("bad")).rejects.toThrow("Recovery failed");
    expect(f.calls).toEqual(["old"]);
    const path = f.root + "/.verified/events/";
    const statuses = await Promise.all(
      (await readdir(path)).map(
        async (file) => (await Bun.file(path + file).json()).status,
      ),
    );
    expect(statuses).toContain("recovery-failed");
    const journal = await Bun.file(f.root + "/.verified/pending").json();
    await expect(d.retryRecovery("wrong", permit)).rejects.toThrow();
    await expect(d.retryRecovery(journal.attempt, permit)).rejects.toThrow();
    await Bun.write(old.diagnosticsPath, "private logs");
    await d.retryRecovery(journal.attempt, permit);
    expect(await f.active()).toEndWith("/old");
    await expect(d.retryRecovery(journal.attempt, permit)).rejects.toThrow();
  } finally {
    await f.clean();
  }
}, 30000);
test("failed manual rollback reactivates the previous checked release and runs its probe", async () => {
  const f = await fixture();
  try {
    await f.add("a");
    await f.add("b");
    const health = f.options.healthyRelease;
    let fail = false;
    const probes: string[] = [];
    f.options.healthyRelease = async (c) => {
      probes.push(c.releaseId);
      return fail && c.releaseId === "a" ? "wrong" : health(c);
    };
    const d = createVerifiedDeployer(f.options);
    await d.deploy("a", { firstDeployment: permit });
    await d.deploy("b");
    fail = true;
    await expect(d.rollback("a")).rejects.toThrow("restored");
    expect(await f.active()).toEndWith("/b");
    expect(probes).toEqual(["a", "b", "a", "b"]);
  } finally {
    await f.clean();
  }
}, 30000);
test("real Bun HTTP release probe and process recovery", async () => {
  const f = await fixture();
  let proc: Bun.Subprocess | undefined;
  let url = "";
  const stop = async () => {
    if (proc) {
      proc.kill();
      await proc.exited;
      proc = undefined;
    }
  };
  try {
    await f.add("good");
    await f.add("bad");
    const d = createVerifiedDeployer({
      ...f.options,
      processManager: {
        stop,
        reload: async (_, ctx) => {
          await stop();
          const child = Bun.spawn(
            [
              process.execPath,
              "-e",
              'const id=await Bun.file("app").text();const server=Bun.serve({hostname:"127.0.0.1",port:0,fetch:()=>new Response(id,{status:id==="bad"?503:200})});console.log(server.url.href)',
            ],
            { cwd: ctx.currentPath, stdout: "pipe" },
          );
          proc = child;
          const reader = child.stdout.getReader();
          const { value } = await reader.read();
          url = new TextDecoder().decode(value).trim();
          if (!url.startsWith("http://127.0.0.1:"))
            throw Error("Missing local probe URL");
          reader.releaseLock();
        },
      },
      healthyRelease: async () => {
        const r = await fetch(url, { signal: AbortSignal.timeout(2000) });
        if (!r.ok) throw Error("unhealthy");
        return r.text();
      },
    });
    await d.deploy("good", { firstDeployment: permit });
    await expect(d.deploy("bad")).rejects.toThrow("restored");
    expect(await (await fetch(url)).text()).toBe("good");
  } finally {
    await stop();
    await f.clean();
  }
}, 30000);
