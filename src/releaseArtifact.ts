import { mkdir, mkdtemp, rm, stat, rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const DEFAULT_MAX_BYTES = 2_147_483_648;
const ERROR_DETAIL_LIMIT = 500;
const SAFE_RELEASE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export type ReleaseArtifactMetadata = {
  bytes: number;
  releaseId: string;
  sha256: string;
};

export type CreatedReleaseArtifact = {
  dispose: () => Promise<void>;
  file: Bun.BunFile;
  metadata: ReleaseArtifactMetadata;
  path: string;
};

export class ReleaseArtifactError extends Error {}

const run = async (command: string[]) => {
  const process = Bun.spawn(command, { stderr: "pipe", stdout: "pipe" });
  const [exitCode, stderr, stdout] = await Promise.all([
    process.exited,
    new Response(process.stderr).text(),
    new Response(process.stdout).text(),
  ]);
  if (exitCode !== 0)
    throw new ReleaseArtifactError(
      `${command[0]} failed (${exitCode}): ${stderr.slice(0, ERROR_DETAIL_LIMIT)}`,
    );

  return stdout;
};

const MIN_COMPRESSION = 1;
const MAX_COMPRESSION = 9;

/* tar into gzip at a chosen level, through a pipe: BusyBox tar has no
 * `-I`, and both tars write an archive `tar -xzf` reads the same way. */
const packAtLevel = async (
  selection: string[],
  archivePath: string,
  level: number,
) => {
  const tar = Bun.spawn(["tar", "-cf", "-", ...selection], {
    stderr: "pipe",
    stdout: "pipe",
  });
  const gzip = Bun.spawn(["gzip", `-${level}`, "-c"], {
    stderr: "pipe",
    stdin: tar.stdout,
    stdout: Bun.file(archivePath),
  });
  const [tarExit, gzipExit, tarError, gzipError] = await Promise.all([
    tar.exited,
    gzip.exited,
    new Response(tar.stderr).text(),
    new Response(gzip.stderr).text(),
  ]);
  if (tarExit !== 0)
    throw new ReleaseArtifactError(
      `tar failed (${tarExit}): ${tarError.slice(0, ERROR_DETAIL_LIMIT)}`,
    );
  if (gzipExit !== 0)
    throw new ReleaseArtifactError(
      `gzip failed (${gzipExit}): ${gzipError.slice(0, ERROR_DETAIL_LIMIT)}`,
    );
};

export const assertReleaseId = (value: string) => {
  if (typeof value !== "string" || !SAFE_RELEASE_ID.test(value))
    throw new ReleaseArtifactError("Release id is invalid");

  return value;
};

const assertExclude = (value: string) => {
  if (
    value.length === 0 ||
    value.startsWith("-") ||
    value.startsWith("/") ||
    value.split("/").some((part) => part === "..") ||
    /[\0\r\n]/.test(value)
  )
    throw new ReleaseArtifactError(`Invalid release exclusion: ${value}`);

  return value.replace(/^\.\//, "");
};

/** A bare file name (glob allowed), matched at any depth by GNU and BusyBox tar. */
const assertExcludeName = (value: string) => {
  if (
    value.length === 0 ||
    value.startsWith("-") ||
    value.includes("/") ||
    /[\0\r\n]/.test(value)
  )
    throw new ReleaseArtifactError(`Invalid release exclusion name: ${value}`);

  return value;
};

export const sha256File = async (file: Blob) => {
  const hasher = new Bun.CryptoHasher("sha256");
  for await (const chunk of file.stream()) hasher.update(chunk);

  return hasher.digest("hex");
};

export const createReleaseArtifact = async (options: {
  /** Paths from the source root, e.g. `node_modules` or `apps/web/build`. */
  exclude?: string[];
  /**
   * File names excluded wherever they occur, e.g. `.env` or `.env.*`. Paths
   * in `exclude` are anchored to the root, and BusyBox tar's `*` does not
   * cross `/`, so a nested `apps/web/.env` could not be excluded that way.
   */
  excludeNames?: string[];
  /**
   * gzip's level, 1 (fastest) to 9 (smallest). Unset is tar's default (6).
   * An artifact copied straight to a nearby host is packed far more often
   * than it is stored: a lower level packs a third faster for a few percent
   * more bytes. Any level unpacks the same way.
   */
  compressionLevel?: number;
  releaseId?: string;
  sourceRoot: string;
  temporaryRoot?: string;
}): Promise<CreatedReleaseArtifact> => {
  const releaseId = assertReleaseId(options.releaseId ?? crypto.randomUUID());
  const source = path.resolve(options.sourceRoot);
  const sourceStats = await stat(source).catch(() => null);
  if (!sourceStats?.isDirectory())
    throw new ReleaseArtifactError("Release source root is not a directory");
  if (!(await Bun.file(path.join(source, "package.json")).exists()))
    throw new ReleaseArtifactError("Release source has no package.json");
  const level = options.compressionLevel;
  if (
    level !== undefined &&
    (!Number.isInteger(level) ||
      level < MIN_COMPRESSION ||
      level > MAX_COMPRESSION)
  )
    throw new ReleaseArtifactError("Compression level must be 1 to 9");
  const selection = [
    ...(options.exclude ?? []).map(
      (value) => `--exclude=./${assertExclude(value)}`,
    ),
    ...(options.excludeNames ?? []).map(
      (value) => `--exclude=${assertExcludeName(value)}`,
    ),
    "-C",
    source,
    ".",
  ];
  const temporary = await mkdtemp(
    path.join(options.temporaryRoot ?? tmpdir(), "absolutejs-release-"),
  );
  const archivePath = path.join(temporary, `${releaseId}.tgz`);
  try {
    if (level === undefined)
      await run(["tar", "-czf", archivePath, ...selection]);
    else await packAtLevel(selection, archivePath, level);
    const file = Bun.file(archivePath);

    return {
      dispose: () => rm(temporary, { force: true, recursive: true }),
      file,
      metadata: {
        bytes: file.size,
        releaseId,
        sha256: await sha256File(file),
      },
      path: archivePath,
    };
  } catch (error) {
    await rm(temporary, { force: true, recursive: true });
    throw error;
  }
};

export const receiveReleaseArtifact = async (options: {
  destination: string;
  expectedBytes: number;
  expectedSha256: string;
  maxBytes?: number;
  stream: ReadableStream<Uint8Array>;
}) => {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  if (
    !Number.isSafeInteger(maxBytes) ||
    maxBytes < 1 ||
    !Number.isSafeInteger(options.expectedBytes) ||
    options.expectedBytes < 1 ||
    options.expectedBytes > maxBytes ||
    !/^[a-f0-9]{64}$/.test(options.expectedSha256)
  )
    throw new ReleaseArtifactError("Release artifact metadata is invalid");
  await mkdir(path.dirname(options.destination), { recursive: true });
  const temporary = await mkdtemp(
    path.join(path.dirname(options.destination), ".receive-"),
  );
  const staged = path.join(temporary, "archive");
  let bytes = 0;
  try {
    const reader = options.stream.getReader();
    try {
      const writer = Bun.file(staged).writer();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          bytes += value.byteLength;
          if (bytes > options.expectedBytes)
            throw new ReleaseArtifactError(
              "Release artifact exceeds its declared size",
            );
          writer.write(value);
          await writer.flush();
        }
      } finally {
        await writer.end();
      }
    } catch (error) {
      await reader.cancel?.().catch(() => undefined);
      throw error;
    } finally {
      reader.releaseLock?.();
    }
    if (
      bytes !== options.expectedBytes ||
      (await stat(staged)).size !== bytes ||
      (await sha256File(Bun.file(staged))) !== options.expectedSha256
    )
      throw new ReleaseArtifactError(
        "Release artifact integrity verification failed",
      );
    await rename(staged, options.destination);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }

  return { bytes, sha256: options.expectedSha256 };
};

const MAX_ENTRY_DETAIL = 300;

/**
 * `--exclude` flags naming, by exact archive path, every directory whose name
 * is excluded. A bare name is not enough when reading an archive: BusyBox tar
 * (Alpine) honours it only while creating one, and matches the whole member
 * path on listing and extraction, so `node_modules` left
 * `./core/node_modules/...` in. An exact path is honoured, with everything
 * under it, by both BusyBox and GNU tar.
 */
const archiveExclusions = async (
  archivePath: string,
  excludeNames: string[],
) => {
  if (excludeNames.length === 0) return [];
  const globs = excludeNames.map((name) => new Bun.Glob(name));
  const roots = new Set<string>();
  const entries = (await run(["tar", "-tzf", archivePath]))
    .split("\n")
    .filter(Boolean);
  for (const entry of entries) {
    const parts = entry.replace(/\/+$/, "").split("/");
    const index = parts.findIndex((part) =>
      globs.some((glob) => glob.match(part)),
    );
    if (index >= 0) roots.add(parts.slice(0, index + 1).join("/"));
  }

  return [...roots].map((root) => `--exclude=${root}`);
};

export const extractReleaseArtifact = async (options: {
  archivePath: string;
  destination: string;
  /**
   * Bare names left out at any depth: neither extracted nor held to the
   * safety check. For archives that may carry disposable state the receiver
   * never wants, such as a dependency tree's symlinks, written by a producer
   * that did not leave it out itself.
   */
  excludeNames?: string[];
}) => {
  const excludes = await archiveExclusions(
    options.archivePath,
    (options.excludeNames ?? []).map(assertExcludeName),
  );
  // The check reads tar's own listing under the very flags the extraction
  // uses, so it covers exactly what is written, whichever tar this is.
  const [names, verbose] = await Promise.all([
    run(["tar", ...excludes, "-tzf", options.archivePath]),
    run(["tar", ...excludes, "-tvzf", options.archivePath]),
  ]);
  const unsafePath = names
    .split("\n")
    .filter(Boolean)
    .find(
      (entry) =>
        entry.startsWith("/") || entry.split("/").some((part) => part === ".."),
    );
  // `tar -tv` lines start with the entry type; the name is the last field.
  const unsafeType = verbose
    .split("\n")
    .filter(Boolean)
    .find((entry) => entry[0] !== "-" && entry[0] !== "d");
  const unsafe = unsafePath ?? unsafeType;
  if (unsafe !== undefined)
    throw new ReleaseArtifactError(
      `Release artifact contains an unsafe entry: ${unsafe.slice(0, MAX_ENTRY_DETAIL)}`,
    );
  const destination = path.resolve(options.destination);
  const parent = path.dirname(destination);
  if (destination === parent || destination === process.cwd())
    throw new ReleaseArtifactError("Invalid extraction destination");
  await mkdir(parent, { recursive: true });
  const temporary = await mkdtemp(path.join(parent, ".extract-"));
  const staged = path.join(temporary, "next"),
    previous = path.join(temporary, "previous");
  let preserve = false;
  try {
    await mkdir(staged);
    await run([
      "tar",
      ...excludes,
      "-xzf",
      options.archivePath,
      "--no-same-owner",
      "--no-same-permissions",
      "-C",
      staged,
    ]);
    if (
      !(
        await stat(path.join(staged, "package.json")).catch(() => null)
      )?.isFile()
    )
      throw new ReleaseArtifactError("Release artifact has no package.json");
    let replaced = false;
    try {
      await rename(destination, previous);
      replaced = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    try {
      await rename(staged, destination);
    } catch (error) {
      if (replaced) {
        preserve = true;
        await rename(previous, destination);
        preserve = false;
      }
      throw error;
    }
  } finally {
    if (!preserve) await rm(temporary, { recursive: true, force: true });
  }

  return { extracted: true } as const;
};
