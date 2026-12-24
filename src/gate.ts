import { inspectProtection, type RecoveryAuthority } from "./protection";
import { createHash, randomUUID } from "node:crypto";

export type MigrationTarget = {
  release: string;
  target: string;
  artifact: string;
};
export type MigrationPlan = MigrationTarget & {
  database: string;
  schema: string;
  plan: string;
  operator: string;
  expiresAt: number;
  expectedDifference?: string;
};
export type MigrationProof = MigrationPlan & {
  attempt: string;
  backup: string;
  baseline: string;
  result: string;
  difference: string;
  checkedAt: number;
  read: string;
  write: string;
  revision: string;
};
export type MigrationAuthority = {
  holdAndVerifyRecovery: (input: {
    attempt: string;
    failed: string;
    previous: string | null;
    target: string;
  }) => Promise<boolean>;
  // Re-read the protected approval, current schema, fence and receipt for this exact binding.
  current: (target: MigrationTarget) => Promise<MigrationProof>;
  verify: (proof: MigrationProof) => Promise<boolean>;
};
function requireEvidence(condition: unknown): asserts condition {
  if (!condition) throw Error("Migration safety check failed");
}
const id = (v: unknown) =>
  typeof v === "string" && v.trim().length > 0 && v.length <= 512;
const digest = (v: unknown) =>
  typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
function validate(p: MigrationPlan) {
  requireEvidence(
    [p.operator, p.database, p.target, p.release, p.schema].every(id) &&
      [p.plan, p.artifact].every(digest) &&
      Number.isSafeInteger(p.expiresAt) &&
      p.expiresAt > Date.now() &&
      (p.expectedDifference === undefined || digest(p.expectedDifference)),
  );
}
export function migrationDelta(before: string, after: string) {
  requireEvidence(digest(before) && digest(after));
  return createHash("sha256")
    .update(JSON.stringify([before, after]))
    .digest("hex");
}
export async function inspectMigration(
  authority: MigrationAuthority | undefined,
  target: MigrationTarget,
) {
  requireEvidence(authority);
  const p = structuredClone(await authority.current({ ...target }));
  validate(p);
  requireEvidence(
    p.target === target.target &&
      p.release === target.release &&
      p.artifact === target.artifact &&
      [p.attempt, p.backup, p.revision].every(id) &&
      Number.isSafeInteger(p.checkedAt) &&
      p.checkedAt <= Date.now() &&
      p.difference === migrationDelta(p.baseline, p.result) &&
      (p.expectedDifference
        ? p.difference === p.expectedDifference
        : p.baseline === p.result) &&
      p.read === migrationProbe(p, "read") &&
      p.write === migrationProbe(p, "write") &&
      (await authority.verify(structuredClone(p))) === true,
  );
  validate(p);
  return p;
}
export function migrationProbe(
  p: MigrationPlan & { attempt: string; result: string; revision: string },
  kind: "read" | "write",
) {
  return createHash("sha256")
    .update(
      JSON.stringify([
        p.release,
        p.target,
        p.artifact,
        p.database,
        p.schema,
        p.plan,
        p.attempt,
        p.result,
        p.revision,
        kind,
      ]),
    )
    .digest("hex");
}
export type MigrationAttempt = MigrationPlan & { attempt: string };
export type MigrationHost<T> = {
  recoveryAuthority?: RecoveryAuthority;
  // CAS before external work. An abandoned claim must block new attempts until reviewed.
  claim: (p: MigrationAttempt) => Promise<boolean>;
  restore: (p: MigrationAttempt) => Promise<{
    backup: string;
    isolatedDatabase: string;
    source: string;
    restored: string;
  }>;
  rehearse: (
    p: MigrationAttempt,
    backup: string,
  ) => Promise<{
    result: string;
    replayVerified: boolean;
    interruptionVerified: boolean;
  }>;
  // Hold survives crashes. Return only after pre-existing writers have drained.
  hold: (p: MigrationAttempt) => Promise<boolean>;
  transaction: <R>(run: (tx: T) => Promise<R>) => Promise<R>;
  // Reconcile via Sync journal under the final lock or compare the frozen source directly.
  baseline: (
    tx: T,
    p: MigrationAttempt,
    source: string,
  ) => Promise<{
    digest: string;
    mode: "frozen" | "journal";
    revision: string;
  }>;
  authorized: (
    tx: T,
    p: MigrationAttempt,
    revision: string,
  ) => Promise<boolean>;
  apply: (tx: T, p: MigrationAttempt) => Promise<void>;
  snapshot: (tx: T, p: MigrationAttempt) => Promise<string>;
  canary: (
    tx: T,
    p: MigrationAttempt,
    kind: "read" | "write",
    challenge: string,
  ) => Promise<string>;
  // Persist under the same fence. Opening writes is a separate guarded activation.
  record: (tx: T, proof: MigrationProof) => Promise<void>;
  review: (p: MigrationAttempt) => Promise<void>;
};
export async function runVerifiedMigration<T>(
  plan: MigrationPlan,
  host: MigrationHost<T>,
) {
  const p = Object.freeze({ ...structuredClone(plan), attempt: randomUUID() });
  validate(p);
  const authority = host.recoveryAuthority;
  const scope = authority?.scope;
  const checkRecovery = async () => {
    if (authority !== undefined) {
      const result = await inspectProtection(authority, p.target);
      requireEvidence(result.healthy && result.scope === scope);
    }
  };
  await checkRecovery();
  requireEvidence((await host.claim(p)) === true);
  try {
    const { backup, isolatedDatabase, source, restored } =
      await host.restore(p);
    requireEvidence(
      id(backup) &&
        id(isolatedDatabase) &&
        isolatedDatabase !== p.database &&
        digest(source) &&
        source === restored,
    );
    const drill = await host.rehearse(p, backup);
    requireEvidence(
      drill.replayVerified === true &&
        drill.interruptionVerified === true &&
        migrationDelta(source, drill.result) ===
          (p.expectedDifference ?? migrationDelta(source, source)),
    );
    validate(p);
    requireEvidence((await host.hold(p)) === true);
    return await host.transaction(async (tx) => {
      const {
        digest: baseline,
        mode,
        revision,
      } = await host.baseline(tx, p, source);
      requireEvidence(
        id(revision) &&
          digest(baseline) &&
          (mode === "journal" || (mode === "frozen" && baseline === source)),
      );
      requireEvidence((await host.authorized(tx, p, revision)) === true);
      await checkRecovery();
      validate(p);
      await host.apply(tx, p);
      const result = await host.snapshot(tx, p);
      const difference = migrationDelta(baseline, result);
      requireEvidence(
        p.expectedDifference
          ? difference === p.expectedDifference
          : baseline === result,
      );
      const identity = { ...p, revision, result };
      const probe = async (kind: "read" | "write") => {
        const expected = migrationProbe(identity, kind);
        requireEvidence(
          (await host.canary(tx, p, kind, expected)) === expected,
        );
        return expected;
      };
      const read = await probe("read"),
        write = await probe("write");
      requireEvidence(
        (await host.snapshot(tx, p)) === result &&
          (await host.authorized(tx, p, revision)) === true,
      );
      await checkRecovery();
      validate(p);
      const proof = {
        ...identity,
        backup,
        baseline,
        difference,
        read,
        write,
        checkedAt: Date.now(),
      };
      await host.record(tx, structuredClone(proof));
      return proof;
    });
  } catch {
    await host.review(p);
    throw Error(
      "Migration blocked. Keep the claim and any writer hold until reviewed.",
    );
  }
}
