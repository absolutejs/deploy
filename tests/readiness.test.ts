import { expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, stat, readFile, readlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateKeyPairSync, sign, createHash } from "node:crypto";
import {
  sshTarget,
  createDeployer,
  defaultBunPipeline,
  localTarget,
  inspectDeploymentReadiness,
} from "../src";
test("only the pinned source, environment, runtime, artifact and diagnostics match", async () => {
  const root = await mkdtemp(join(tmpdir(), "deploy-evidence-"));
  try {
    const sha = (value: string) =>
      createHash("sha256").update(value).digest("hex");
    const expected = {
      commit: "a".repeat(40),
      tree: "b".repeat(40),
      target: "prod",
      environment: { FLAG: "PRIVATE_MARKER" },
      platform: "linux",
      architecture: "x64",
      bun: Bun.version,
    };
    const signed = {
      ...expected,
      artifact: { sha256: sha("build"), bytes: 5 },
      logsSha256: sha("logs"),
    };
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const input = {
      receipt: {
        algorithm: "Ed25519" as const,
        signed,
        signatureOfCompactJson: sign(
          null,
          Buffer.from(JSON.stringify(signed)),
          privateKey,
        ).toString("base64"),
      },
      expected,
      trustedPublicKey: publicKey
        .export({ format: "pem", type: "spki" })
        .toString(),
      observedAt: Date.now(),
      artifactPath: join(root, "build"),
      diagnosticsPath: join(root, "logs"),
      migrations: { failed: 0, pending: 0, rollbackCompatible: true },
      rollback: {
        releaseId: "older",
        record: {
          annotations: {},
          status: "completed" as const,
          completedSteps: ["build"],
          releaseId: "older",
          startedAt: 1,
          endedAt: 2,
        },
      },
    };
    await Bun.write(input.artifactPath, "build");
    await Bun.write(input.diagnosticsPath, "logs");
    const warning = await inspectDeploymentReadiness({
      ...input,
      migrations: "not-required",
      recoveryAuthority: {
        scope: "a".repeat(64),
        inspect: async () => {
          throw Error("sensitive");
        },
      },
    });
    expect(warning.migration).toBe("not-required");
    expect(warning.protection?.healthy).toBe(false);
    const valid = await inspectDeploymentReadiness(input);
    expect(valid).toMatchObject({
      signature: true,
      source: true,
      environment: true,
      runtime: true,
      diagnostics: true,
      artifact: true,
      migration: "blocked",
      recovery: true,
    });
    expect(JSON.stringify(valid)).not.toContain("PRIVATE_MARKER");
    await Bun.write(input.artifactPath, "wrong");
    await Bun.write(input.diagnosticsPath, "oops");
    const bad = await inspectDeploymentReadiness({
      ...input,
      expected: {
        ...expected,
        target: "staging",
        tree: "c".repeat(40),
        bun: "other",
      },
      trustedPublicKey: "bad",
      migrations: { ...input.migrations, rollbackCompatible: false },
      rollback: { ...input.rollback, record: null },
    });
    expect(bad).toMatchObject({
      signature: false,
      environment: false,
      source: false,
      runtime: false,
      artifact: false,
      diagnostics: false,
      migration: "blocked",
      recovery: false,
    });
    expect(
      (
        await inspectDeploymentReadiness({
          ...input,
          receipt: {
            ...input.receipt,
            signed: { ...signed, target: "elsewhere" },
          },
        })
      ).signature,
    ).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
test("dry runs do not touch the target and pruning retains the active rollback", async () => {
  const root = await mkdtemp(join(tmpdir(), "deploy-retain-"));
  try {
    const source = join(root, "source"),
      rootPath = join(root, "app");
    await mkdir(source);
    await Bun.write(join(source, "package.json"), "{}");
    await Bun.write(join(source, ".env.production"), "PRIVATE_MARKER");
    let now = 0;
    const deployer = createDeployer({
      appName: "demo",
      target: localTarget({ root }),
      rootPath,
      source: { kind: "directory", root: source },
      clock: () => now,
      processManager: { reload: async () => {} },
      steps: defaultBunPipeline().filter(
        (s) => !["install", "build"].includes(s.name),
      ),
    });
    await deployer.deploy({ dryRun: true });
    await expect(stat(rootPath)).rejects.toThrow();
    await expect(deployer.rollback("../unsafe")).rejects.toThrow();
    const first = await deployer.deploy();
    const meta = join(first.releasePath, ".deploy-meta.json");
    const original = await readFile(meta, "utf8");
    expect(
      await Bun.file(join(first.releasePath, ".env.production")).exists(),
    ).toBe(false);
    await expect(deployer.deploy()).rejects.toThrow();
    expect(await readFile(meta, "utf8")).toBe(original);
    now += 1000;
    const second = await deployer.deploy();
    now += 1000;
    await deployer.deploy();
    await deployer.rollback(first.releaseId);
    expect(await readlink(first.currentPath)).toBe(first.releasePath);
    expect((await deployer.prune({ keep: 1 })).removed).toEqual([
      second.releaseId,
    ]);
    expect(await readFile(meta, "utf8")).toBe(original);
    await Bun.write(
      meta,
      JSON.stringify({ ...JSON.parse(original), status: "failed" }),
    );
    await expect(deployer.rollback(first.releaseId)).rejects.toThrow(
      /completed/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("scp refuses filtered uploads before starting a process", async () => {
  await expect(
    sshTarget({ host: "example.invalid", rsync: false }).upload(
      "source",
      "destination",
      { exclude: [".env"] },
    ),
  ).rejects.toThrow(/cannot honor/);
});
