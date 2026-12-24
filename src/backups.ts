import { randomUUID } from "node:crypto";
import { mkdir, stat } from "node:fs/promises";
import { join, isAbsolute } from "node:path";
import { spawn } from "node:child_process";
import { openSync, closeSync } from "node:fs";
import { sha256File } from "./releaseArtifact";

/** Trusted, private backup directory. Never replace a database or delete a backup.
 * The destination service must be isolated, disposable and separately credentialed. */
export async function restoreMigrationBackup(options: {
  engine: "postgres" | "mysql" | "sqlite";
  directory: string;
  source: string;
  sandbox: string;
  run?: (
    command: string,
    args: string[],
    input: string | undefined,
    output: string | undefined,
  ) => Promise<void>;
}) {
  const { engine, directory, source, sandbox } = options;
  if (!isAbsolute(directory) || !source || !sandbox || source === sandbox)
    throw Error("Isolated restore required");
  const name = "restore_" + randomUUID().replaceAll("-", "");
  const dir = join(directory, name);
  await mkdir(dir, { mode: 0o700 });
  const file = join(dir, "backup");
  const run =
    options.run ??
    (async (command, args, input, output) => {
      const fd = input
        ? openSync(input, "r")
        : output
          ? openSync(output, "wx", 0o600)
          : undefined;
      try {
        await new Promise<void>((ok, fail) => {
          const proc = spawn(command, args, {
            stdio: [input ? fd! : "ignore", output ? fd! : "ignore", "ignore"],
            timeout: 300000,
            killSignal: "SIGKILL",
          });
          proc.once("error", fail);
          proc.once("close", (code) =>
            code === 0 ? ok() : fail(Error("Backup or restore command failed")),
          );
        });
      } finally {
        if (fd !== undefined) closeSync(fd);
      }
    });
  let target = name;
  let restore: () => Promise<void>;
  if (engine === "sqlite") {
    const { Database } = await import("bun:sqlite");
    if (!isAbsolute(source) || !isAbsolute(sandbox))
      throw Error("Absolute database paths required");
    const db = new Database(source, { readonly: true });
    try {
      db.query("VACUUM INTO ?").run(file);
    } finally {
      db.close();
    }
    target = join(sandbox, name + ".sqlite");
    restore = async () => {
      const copy = new Database(file, { readonly: true });
      try {
        copy.query("VACUUM INTO ?").run(target);
      } finally {
        copy.close();
      }
    };
  } else {
    if (![source, sandbox].every((s) => /^[a-zA-Z0-9_]+$/.test(s)))
      throw Error("Named database profiles required");
    if (engine === "postgres") {
      await run(
        "pg_dump",
        ["--format=custom", "--no-password", "--dbname=service=" + source],
        undefined,
        file,
      );
      restore = async () => {
        await run(
          "createdb",
          ["--no-password", "--maintenance-db=service=" + sandbox, name],
          undefined,
          undefined,
        );
        await run(
          "pg_restore",
          [
            "--exit-on-error",
            "--no-owner",
            "--no-privileges",
            "--no-password",
            "--dbname=service=" + sandbox + " dbname=" + name,
          ],
          file,
          undefined,
        );
      };
    } else if (engine === "mysql") {
      await run(
        "mysqldump",
        [
          "--login-path=" + source,
          "--single-transaction",
          "--skip-lock-tables",
          "--no-tablespaces",
          "--hex-blob",
          "--routines",
          "--events",
          "--triggers",
          "--set-gtid-purged=OFF",
          source,
        ],
        undefined,
        file,
      );
      restore = async () => {
        await run(
          "mysql",
          ["--login-path=" + sandbox, "-e", "CREATE DATABASE " + name],
          undefined,
          undefined,
        );
        await run(
          "mysql",
          ["--login-path=" + sandbox, "--binary-mode", name],
          file,
          undefined,
        );
      };
    } else throw Error("Unsupported database");
  }
  if (!(await stat(file)).size) throw Error("Empty backup");
  const digest = await sha256File(Bun.file(file));
  await restore();
  if ((await sha256File(Bun.file(file))) !== digest)
    throw Error("Backup changed");
  return { backup: file, digest, isolatedDatabase: target };
}

/** Create a private point-in-time branch. The operator owns retention and cleanup. */
export async function restoreNeonMigration(input: {
  project: string;
  parent: string;
  apiKey: string;
  at: Date;
  name?: string;
}) {
  const { project, parent, apiKey, at } = input;
  const name = input.name ?? "restore-" + randomUUID();
  if (
    ![project, parent, name].every((v) => /^[a-zA-Z0-9_-]+$/.test(v)) ||
    !apiKey ||
    !(at.getTime() <= Date.now())
  )
    throw Error("Invalid restore target");
  const response = await fetch(
    "https://console.neon.tech/api/v2/projects/" + project + "/branches",
    {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(30000),
      headers: {
        authorization: "Bearer " + apiKey,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        branch: { name, parent_id: parent, parent_timestamp: at.toISOString() },
        endpoints: [{ type: "read_write" }],
      }),
    },
  );
  if (!response.ok) throw Error("Check Neon restore state before retrying");
  const { branch } = (await response.json()) as {
    branch: { id: string; name: string; parent_id: string };
  };
  if (
    !branch.id ||
    branch.id === parent ||
    branch.name !== name ||
    branch.parent_id !== parent
  )
    throw Error("Unverified restore target");
  return { backup: branch.id, isolatedDatabase: branch.id, name };
}
