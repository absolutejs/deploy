import {
  chmod,
  mkdtemp,
  mkdir,
  readFile,
  rm,
  stat,
  symlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import {
  createReleaseArtifact,
  extractReleaseArtifact,
  receiveReleaseArtifact,
  ReleaseArtifactError,
} from "../src/releaseArtifact";

const roots: string[] = [];
const temporary = async () => {
  const root = await mkdtemp(path.join(tmpdir(), "absolutejs-artifact-test-"));
  roots.push(root);

  return root;
};

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { force: true, recursive: true })),
  );
});

describe("release artifacts", () => {
  test("leaves out credential files by name at any depth, even unreadable ones", async () => {
    const root = await temporary();
    const source = path.join(root, "source");
    await mkdir(path.join(source, "apps", "web"), { recursive: true });
    await Bun.write(path.join(source, "package.json"), '{"name":"site"}');
    await Bun.write(path.join(source, "apps", "web", "page.ts"), "export {};");
    const secrets = [".env", ".env.local", path.join("apps", "web", ".env")];
    for (const secret of secrets)
      await Bun.write(path.join(source, secret), "TOKEN=secret");
    // Owner-only files another user cannot read: tar fails if it opens one.
    await Promise.all(
      secrets.map((secret) => chmod(path.join(source, secret), 0o000)),
    );
    const created = await createReleaseArtifact({
      excludeNames: [".env", ".env.*"],
      sourceRoot: source,
      temporaryRoot: root,
    });
    const extracted = path.join(root, "extracted");
    await extractReleaseArtifact({
      archivePath: created.path,
      destination: extracted,
    });

    expect(
      await Bun.file(path.join(extracted, "apps", "web", "page.ts")).exists(),
    ).toBe(true);
    for (const secret of secrets)
      expect(await Bun.file(path.join(extracted, secret)).exists()).toBe(false);
    await created.dispose();
  });

  test("refuses an exclusion name that is a path or an option", async () => {
    const root = await temporary();
    const source = path.join(root, "source");
    await mkdir(source, { recursive: true });
    await Bun.write(path.join(source, "package.json"), '{"name":"site"}');
    for (const name of ["apps/.env", "--to-command=sh", ""])
      await expect(
        createReleaseArtifact({ excludeNames: [name], sourceRoot: source }),
      ).rejects.toBeInstanceOf(ReleaseArtifactError);
  });

  test("packages, verifies, and extracts an immutable project stream", async () => {
    const root = await temporary();
    const source = path.join(root, "source");
    await mkdir(path.join(source, "node_modules"), { recursive: true });
    await Bun.write(path.join(source, "package.json"), '{"name":"site"}');
    await Bun.write(path.join(source, "index.ts"), "export const site = true;");
    await Bun.write(path.join(source, "node_modules", "ignored"), "no");
    const created = await createReleaseArtifact({
      exclude: ["node_modules"],
      releaseId: "release-1",
      sourceRoot: source,
      temporaryRoot: root,
    });
    const received = path.join(root, "received.tgz");
    await receiveReleaseArtifact({
      destination: received,
      expectedBytes: created.metadata.bytes,
      expectedSha256: created.metadata.sha256,
      stream: created.file.stream(),
    });
    const extracted = path.join(root, "extracted");
    await extractReleaseArtifact({
      archivePath: received,
      destination: extracted,
    });

    expect(await readFile(path.join(extracted, "index.ts"), "utf8")).toContain(
      "site = true",
    );
    expect(
      await Bun.file(path.join(extracted, "node_modules", "ignored")).exists(),
    ).toBe(false);
    await created.dispose();
    expect(await stat(created.path).catch(() => null)).toBeNull();
  });

  test("removes a partial upload when integrity verification fails", async () => {
    const root = await temporary();
    const destination = path.join(root, "bad.tgz");
    await expect(
      receiveReleaseArtifact({
        destination,
        expectedBytes: 4,
        expectedSha256: "0".repeat(64),
        stream: new Blob(["bad"]).stream(),
      }),
    ).rejects.toBeInstanceOf(ReleaseArtifactError);
    expect(await Bun.file(destination).exists()).toBe(false);
  });

  test("receives a reader-only request body stream", async () => {
    const root = await temporary();
    const destination = path.join(root, "reader-only.tgz");
    const contents = "reader-only";
    const stream = new Blob([contents]).stream();
    const reader = stream.getReader();
    const readerOnly = {
      getReader: () => ({ read: () => reader.read() }),
    } as unknown as ReadableStream<Uint8Array>;

    await receiveReleaseArtifact({
      destination,
      expectedBytes: Buffer.byteLength(contents),
      expectedSha256: new Bun.CryptoHasher("sha256")
        .update(contents)
        .digest("hex"),
      stream: readerOnly,
    });

    expect(await readFile(destination, "utf8")).toBe(contents);
  });

  test("rejects link entries before extraction", async () => {
    const root = await temporary();
    const source = path.join(root, "source");
    await mkdir(source, { recursive: true });
    await Bun.write(path.join(source, "package.json"), "{}");
    await symlink("/etc/passwd", path.join(source, "escape"));
    const archive = path.join(root, "unsafe.tgz");
    const process = Bun.spawn(["tar", "-czf", archive, "-C", source, "."], {
      stderr: "pipe",
    });
    expect(await process.exited).toBe(0);

    await expect(
      extractReleaseArtifact({
        archivePath: archive,
        destination: path.join(root, "extracted"),
      }),
    ).rejects.toBeInstanceOf(ReleaseArtifactError);
  });

  test("leaves excluded names out of the safety check and the extraction", async () => {
    const root = await temporary();
    const source = path.join(root, "source");
    await mkdir(path.join(source, "web/node_modules/.bin"), {
      recursive: true,
    });
    await Bun.write(path.join(source, "package.json"), "{}");
    await Bun.write(path.join(source, "web/index.ts"), "export {};");
    await symlink(
      "../cross-env/bin/cross-env.js",
      path.join(source, "web/node_modules/.bin/cross-env"),
    );
    const archive = path.join(root, "workspace.tgz");
    const process = Bun.spawn(["tar", "-czf", archive, "-C", source, "."], {
      stderr: "pipe",
    });
    expect(await process.exited).toBe(0);
    const destination = path.join(root, "extracted");

    await expect(
      extractReleaseArtifact({ archivePath: archive, destination }),
    ).rejects.toBeInstanceOf(ReleaseArtifactError);
    await extractReleaseArtifact({
      archivePath: archive,
      destination,
      excludeNames: ["node_modules"],
    });
    expect(
      await Bun.file(path.join(destination, "web/index.ts")).exists(),
    ).toBe(true);
    await expect(
      readFile(path.join(destination, "web/node_modules/.bin/cross-env")),
    ).rejects.toThrow();
  });

  test("still rejects an unsafe entry outside the excluded names", async () => {
    const root = await temporary();
    const source = path.join(root, "source");
    await mkdir(source, { recursive: true });
    await Bun.write(path.join(source, "package.json"), "{}");
    await symlink("/etc/passwd", path.join(source, "escape"));
    const archive = path.join(root, "unsafe.tgz");
    const process = Bun.spawn(["tar", "-czf", archive, "-C", source, "."], {
      stderr: "pipe",
    });
    expect(await process.exited).toBe(0);

    await expect(
      extractReleaseArtifact({
        archivePath: archive,
        destination: path.join(root, "extracted"),
        excludeNames: ["node_modules"],
      }),
    ).rejects.toThrow(/unsafe entry: l.*escape -> \/etc\/passwd/);
  });
});

describe("a chosen compression level", () => {
  test("packs at that level, round-trips like the default, and keeps exclusions", async () => {
    const root = await temporary();
    const source = path.join(root, "source");
    await mkdir(path.join(source, "src"), { recursive: true });
    await Bun.write(path.join(source, "package.json"), '{"name":"site"}');
    await Bun.write(
      path.join(source, "src", "page.ts"),
      "export const a = 1;\n".repeat(5_000),
    );
    await Bun.write(path.join(source, ".env"), "TOKEN=secret");
    const fast = await createReleaseArtifact({
      compressionLevel: 1,
      excludeNames: [".env"],
      sourceRoot: source,
      temporaryRoot: root,
    });
    const extracted = path.join(root, "fast");
    await extractReleaseArtifact({
      archivePath: fast.path,
      destination: extracted,
    });
    expect(await Bun.file(path.join(extracted, "src", "page.ts")).text()).toBe(
      "export const a = 1;\n".repeat(5_000),
    );
    expect(await Bun.file(path.join(extracted, ".env")).exists()).toBe(false);
    expect(fast.metadata.bytes).toBeGreaterThan(0);
    await fast.dispose();
  });

  test("refuses a level outside 1 to 9", async () => {
    const root = await temporary();
    const source = path.join(root, "source");
    await mkdir(source, { recursive: true });
    await Bun.write(path.join(source, "package.json"), '{"name":"site"}');
    for (const compressionLevel of [0, 10, 1.5])
      await expect(
        createReleaseArtifact({ compressionLevel, sourceRoot: source }),
      ).rejects.toBeInstanceOf(ReleaseArtifactError);
  });
});

test("failed uploads and invalid extractions leave existing releases intact", async () => {
  const root = await temporary();
  const destination = path.join(root, "current.tgz");
  await Bun.write(destination, "verified");
  await expect(
    receiveReleaseArtifact({
      destination,
      expectedBytes: 3,
      expectedSha256: "0".repeat(64),
      stream: new Blob(["bad"]).stream(),
    }),
  ).rejects.toThrow();
  expect(await readFile(destination, "utf8")).toBe("verified");
  const old = path.join(root, "release");
  await mkdir(old);
  await Bun.write(path.join(old, "package.json"), "original");
  const archivePath = path.join(root, "missing.tgz");
  expect(
    Bun.spawnSync(["tar", "-czf", archivePath, "-C", root, "current.tgz"])
      .exitCode,
  ).toBe(0);
  await expect(
    extractReleaseArtifact({ destination: old, archivePath }),
  ).rejects.toThrow(/package.json/);
  expect(await readFile(path.join(old, "package.json"), "utf8")).toBe(
    "original",
  );
});
