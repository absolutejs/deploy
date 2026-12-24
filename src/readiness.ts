import { inspectProtection, type RecoveryAuthority } from "./protection";
import { inspectMigration, type MigrationAuthority } from "./gate";
import { createPublicKey, verify } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { stat } from "node:fs/promises";
import { sha256File, assertReleaseId } from "./releaseArtifact";
import type { ReleaseRecord } from "./deployer";

type Binding = {
  commit: string;
  tree: string;
  target: string;
  environment: Record<string, string | number | boolean>;
  platform: string;
  architecture: string;
  bun: string;
};
type Receipt = {
  algorithm: "Ed25519";
  signed: Binding & {
    artifact: { bytes: number; sha256: string };
    logsSha256: string;
  };
  signatureOfCompactJson: string;
};
type MigrationState =
  | "not-required"
  | { pending: number; failed: number; rollbackCompatible: boolean };
const digest = /^[a-f0-9]{64}$/;
const gitId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
async function matches(file: string, hash: string, bytes?: number) {
  try {
    const info = await stat(file);
    return (
      info.isFile() &&
      info.size > 0 &&
      (bytes === undefined || info.size === bytes) &&
      digest.test(hash) &&
      (await sha256File(Bun.file(file))) === hash
    );
  } catch {
    return false;
  }
}

/** Read local inputs only. Obtain the public key and expected binding
 * independently of the candidate. Do not put secrets into a receipt. */
type ReadinessInput = {
  receipt: Receipt;
  trustedPublicKey: string;
  expected: Binding;
  artifactPath: string;
  diagnosticsPath: string;
  observedAt: number;
  migrations: MigrationState;
  recoveryAuthority?: RecoveryAuthority;
  migrationAuthority?: MigrationAuthority;
  candidateId?: string;
  rollback: { releaseId: string; record: ReleaseRecord | null };
};
export async function inspectDeploymentReadiness(input: ReadinessInput) {
  const recovery = completedRelease(
    input.rollback.releaseId,
    input.rollback.record,
  );
  return { ...(await inspectBuild(input)), recovery } as const;
}
export async function inspectBuild(input: Omit<ReadinessInput, "rollback">) {
  const { receipt, expected, observedAt, migrations } = input;
  if (!Number.isSafeInteger(observedAt) || observedAt <= 0)
    throw new Error("Invalid observation time");
  // Verify and consume the same immutable JSON snapshot.
  const payload = JSON.stringify(receipt.signed);
  const signed: Receipt["signed"] = JSON.parse(payload);
  let signature = false;
  try {
    const key = createPublicKey(input.trustedPublicKey);
    signature =
      receipt.algorithm === "Ed25519" &&
      key.asymmetricKeyType === "ed25519" &&
      verify(
        null,
        Buffer.from(payload),
        key,
        Buffer.from(receipt.signatureOfCompactJson, "base64"),
      );
  } catch {
    signature = false;
  }
  const source =
    !!signed &&
    gitId.test(signed.commit) &&
    gitId.test(signed.tree) &&
    signed.commit === expected.commit &&
    signed.tree === expected.tree;
  const environment =
    !!signed &&
    typeof signed.target === "string" &&
    !!signed.target.trim() &&
    signed.target === expected.target &&
    !!signed.environment &&
    typeof signed.environment === "object" &&
    !Array.isArray(signed.environment) &&
    Object.values(signed.environment).every((v) =>
      ["string", "number", "boolean"].includes(typeof v),
    ) &&
    isDeepStrictEqual(signed.environment, expected.environment);
  const runtime =
    !!signed &&
    (["platform", "architecture", "bun"] as const).every(
      (key) =>
        typeof signed[key] === "string" &&
        !!signed[key].trim() &&
        signed[key] === expected[key],
    );
  let proof;
  if (migrations !== "not-required" && input.candidateId && signed?.artifact) {
    try {
      proof = await inspectMigration(input.migrationAuthority, {
        release: input.candidateId,
        target: expected.target,
        artifact: signed.artifact.sha256,
      });
    } catch {}
  }
  const protection =
    input.recoveryAuthority === undefined
      ? undefined
      : await inspectProtection(input.recoveryAuthority, expected.target);
  const migration =
    migrations === "not-required"
      ? "not-required"
      : migrations?.failed === 0 &&
          migrations.pending === 0 &&
          migrations.rollbackCompatible === true &&
          proof &&
          protection?.healthy !== false
        ? "ready"
        : "blocked";
  const artifact =
    !!signed?.artifact &&
    Number.isSafeInteger(signed.artifact.bytes) &&
    (await matches(
      input.artifactPath,
      signed.artifact.sha256,
      signed.artifact.bytes,
    ));
  const diagnostics =
    !!signed && (await matches(input.diagnosticsPath, signed.logsSha256));
  return {
    contract: 1,
    kind: "deployment-readiness",
    package: "@absolutejs/deploy",
    observedAt,
    signature,
    source,
    environment,
    runtime,
    artifact,
    diagnostics,
    migration,
    ...(protection ? { protection } : {}),
    ...(migration === "ready" && proof
      ? {
          migrationSafety: {
            backup: true,
            restored: true,
            reconciled: true,
            read: true,
            write: true,
            revision: true,
            checkedAt: proof.checkedAt,
            expiresAt: proof.expiresAt,
            attempt: proof.attempt,
          },
        }
      : {}),
  } as const;
}

export function completedRelease(
  id: string,
  record: ReleaseRecord | null,
): boolean {
  try {
    assertReleaseId(id);
  } catch {
    return false;
  }
  return (
    record?.releaseId === id &&
    record.status === "completed" &&
    Array.isArray(record.completedSteps) &&
    record.completedSteps.length > 0 &&
    record.completedSteps.every((s) => typeof s === "string" && !!s.trim()) &&
    Number.isSafeInteger(record.startedAt) &&
    record.startedAt >= 0 &&
    typeof record.endedAt === "number" &&
    Number.isSafeInteger(record.endedAt) &&
    record.endedAt >= record.startedAt
  );
}
