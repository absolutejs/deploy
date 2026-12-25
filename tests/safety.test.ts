import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  restoreMigrationBackup,
  runVerifiedMigration,
  inspectMigration,
  type MigrationHost,
  type MigrationAuthority,
  type MigrationProof,
} from "../src/verified";
const d = "a".repeat(64);
const plan = {
  artifact: d,
  release: "candidate",
  database: "db",
  target: "prod",
  operator: "ops",
  schema: "v1",
  plan: d,
  expiresAt: Date.now() + 60000,
};
function fixture() {
  let claimed = false,
    held = false,
    review = false,
    proof: MigrationProof | undefined,
    calls = 0;
  const host: MigrationHost<number> = {
    claim: async () => {
      if (claimed) return false;
      claimed = true;
      return true;
    },
    restore: async () => ({
      isolatedDatabase: "copy",
      backup: "snap",
      source: d,
      restored: d,
    }),
    rehearse: async () => ({
      result: d,
      replayVerified: true,
      interruptionVerified: true,
    }),
    hold: async () => (held = true),
    transaction: async (fn) => fn(1),
    baseline: async () => ({ digest: d, mode: "frozen", revision: "r1" }),
    authorized: async () => held,
    apply: async () => {
      calls++;
    },
    snapshot: async () => d,
    canary: async (_tx, _p, _k, c) => c,
    record: async (_tx, p) => {
      proof = p;
    },
    review: async () => {
      review = true;
    },
  };
  const authority: MigrationAuthority = {
    current: async () => proof!,
    verify: async (p) => held && p.attempt === proof?.attempt,
    holdAndVerifyRecovery: async () => false,
  };
  return { host, authority, state: () => ({ calls, review, held }) };
}
test("verified release requires fresh exact target, protected evidence and current authorization", async () => {
  const { host, authority } = fixture();
  const p = await runVerifiedMigration(plan, host);
  expect(await inspectMigration(authority, plan)).toEqual(p);
  await expect(
    inspectMigration(authority, { ...plan, target: "other" }),
  ).rejects.toThrow();
  for (const change of [
    { write: "" },
    { expiresAt: 1 },
    { result: "b".repeat(64) },
  ])
    await expect(
      inspectMigration(
        { ...authority, current: async () => ({ ...p, ...change }) },
        plan,
      ),
    ).rejects.toThrow();
  await expect(
    inspectMigration({ ...authority, verify: async () => false }, plan),
  ).rejects.toThrow();
});
test("lost commit, failed canary, data loss and stale restore remain held without replay", async () => {
  for (const step of ["restore", "canary", "commit", "loss"]) {
    const { host, state } = fixture();
    if (step === "restore")
      host.restore = async () => ({
        isolatedDatabase: "db",
        backup: "snap",
        source: d,
        restored: d,
      });
    if (step === "canary") host.canary = async () => "wrong";
    if (step === "commit")
      host.transaction = async (fn) => {
        await fn(1);
        throw Error("lost ack");
      };
    if (step === "loss") host.snapshot = async () => "b".repeat(64);
    await expect(runVerifiedMigration(plan, host)).rejects.toThrow();
    await expect(runVerifiedMigration(plan, host)).rejects.toThrow();
    expect(state()).toEqual({
      calls: step === "restore" ? 0 : 1,
      held: step !== "restore",
      review: true,
    });
  }
});
test("SQLite backup is independently readable after a later write", async () => {
  const directory = await mkdtemp(join(tmpdir(), "drill-"));
  const db = new Database(join(directory, "live"));
  try {
    db.run("CREATE TABLE records(id INTEGER PRIMARY KEY, data TEXT)");
    db.run("INSERT INTO records VALUES (1,'original')");
    const proof = await restoreMigrationBackup({
      engine: "sqlite",
      source: join(directory, "live"),
      sandbox: directory,
      directory,
    });
    db.run("DELETE FROM records");
    const copy = new Database(proof.isolatedDatabase, { readonly: true });
    try {
      expect(copy.query("SELECT data FROM records").get()).toEqual({
        data: "original",
      });
    } finally {
      copy.close();
    }
  } finally {
    db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("enrolled migration rechecks protection under the writer fence", async () => {
  for (const failAt of [1, 2, 3, 4]) {
    const { host, state } = fixture();
    let count = 0;
    host.recoveryAuthority = {
      scope: d,
      inspect: async (target) => {
        expect(target).toBe(plan.target);
        const now = Date.now();
        return {
          package: "@absolutejs/recovery",
          contract: 2,
          kind: "recovery-readiness",
          exerciseAt: now,
          offlineAt: now,
          offlineDue: now + 86400000,
          retentionAt: now,
          healthy: ++count !== failAt,
          scope: d,
          observedAt: now,
          backupAt: now,
          drillAt: now,
          expiresAt: now + 60000,
        };
      },
    };
    if (failAt === 4) await runVerifiedMigration(plan, host);
    else await expect(runVerifiedMigration(plan, host)).rejects.toThrow();
    expect(state().calls).toBe(failAt >= 3 ? 1 : 0);
    expect(state().review).toBe(failAt === 2 || failAt === 3);
  }
});
