import { restoreMigrationBackup } from "../src/verified";
import { SQL } from "bun";
import { mkdtemp, rm } from "node:fs/promises";
import { strict as assert } from "node:assert";
const pg = !!process.env.DEPLOY_PG_DRILL;
const url = new URL(
  (pg ? process.env.DEPLOY_PG_DRILL : process.env.DEPLOY_MYSQL_DRILL)!,
);
if (url.hostname !== "127.0.0.1") throw Error("loopback only");
const db = new SQL(url.href, pg ? {} : { tls: { rejectUnauthorized: false } });
const directory = await mkdtemp("/tmp/drill-");
try {
  await db.unsafe(
    "create table check_records(id int primary key, value_text text)",
  );
  await db.unsafe("insert into check_records values (1,'verified')");
  if (pg) {
    process.env.PGSERVICEFILE = directory + "/service";
    await Bun.write(
      process.env.PGSERVICEFILE,
      ["fixture", "scratch"]
        .map(
          (s) =>
            "[" +
            s +
            "]\nhost=" +
            url.hostname +
            "\nport=" +
            url.port +
            "\nuser=postgres\ndbname=postgres\npassword=" +
            url.password +
            "\n",
        )
        .join("\n"),
    );
  }
  const copy = await restoreMigrationBackup({
    engine: pg ? "postgres" : "mysql",
    directory,
    source: "fixture",
    sandbox: "scratch",
    run: pg
      ? undefined
      : async (command, args, input, output) => {
          const proc = Bun.spawn(
            [
              "docker",
              "exec",
              "-i",
              "-e",
              "MYSQL_PWD",
              process.env.CONTAINER!,
              command,
              "-uroot",
              ...args.slice(1),
            ],
            {
              env: { ...process.env, MYSQL_PWD: url.password },
              stdin: input ? Bun.file(input) : "ignore",
              stdout: output ? Bun.file(output) : "ignore",
              stderr: "inherit",
            },
          );
          assert.equal(await proc.exited, 0);
        },
  });
  url.pathname = "/" + copy.isolatedDatabase;
  const restored = new SQL(
    url.href,
    pg ? {} : { tls: { rejectUnauthorized: false } },
  );
  try {
    const [row] = await restored.unsafe("select * from check_records");
    assert.equal(row.value_text, "verified");
    console.log("Verified isolated restore", url.protocol);
  } finally {
    await restored.close();
  }
} finally {
  await db.close();
  await rm(directory, { recursive: true, force: true });
}
