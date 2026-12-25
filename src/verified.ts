export * from "./cutover";
export * from "./protection";
import { inspectProtection, type RecoveryAuthority } from "./protection";
export * from "./gate";
export * from "./backups";
import { inspectMigration, type MigrationAuthority } from "./gate";
import { createHash, createPublicKey, randomUUID } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  reviewReleaseReceipt,
  type ReleasePolicy,
  type ReleaseTarget,
  type VerificationReceipt,
} from "@absolutejs/attest/compliance";
import { completedRelease, inspectBuild } from "./readiness";
import { assertReleaseId, extractReleaseArtifact } from "./releaseArtifact";
import { localTarget, shellQuote, type Target } from "./targets";
import type { ProcessManager, ProcessManagerContext } from "./processManagers";

type Build = Parameters<typeof inspectBuild>[0];
export type VerifiedEvidence = Omit<Build, "observedAt" | "artifactPath"> & {
  archivePath: string;
  release: ReleaseTarget;
  policy: Exclude<ReleasePolicy, { kind: "image" }>;
  verification: VerificationReceipt;
  verifierPublicKey: string;
};
export type DeploymentAction =
  "deploy" | "migrate" | "rollback" | "standby" | "recover";
export type OperatorApproval = { operator: string; reason: string };
export type VerifiedOptions = {
  recoveryAuthority?: RecoveryAuthority;
  migrationAuthority?: MigrationAuthority;
  appName: string;
  rootPath: string;
  target: Target;
  organization: string;
  repository: string;
  environment: string;
  targetId: string;
  processManager: Required<Pick<ProcessManager, "reload" | "stop">>;
  /** Read trusted host state, including current migration status, at each call. */
  resolve: (
    releaseId: string,
    action: DeploymentAction,
  ) => Promise<VerifiedEvidence>;
  /** Return the release ID reported by the running, healthy application. */
  healthyRelease: (ctx: ProcessManagerContext) => Promise<string>;
};
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
function requireThat(value: unknown, reason: string): asserts value {
  if (!value) throw new Error("Verified deployment: " + reason);
}
function approval(value: OperatorApproval | undefined) {
  requireThat(
    value &&
      typeof value.operator === "string" &&
      value.operator.trim() &&
      value.operator.length <= 120 &&
      typeof value.reason === "string" &&
      value.reason.trim() &&
      value.reason.length <= 500,
    "operator and reason required",
  );
  return { operator: value.operator, reason: value.reason };
}
async function exec(target: Target, command: string) {
  const result = await target.exec(command, { timeoutMs: 300000 });
  requireThat(result.exitCode === 0, "target operation failed");
  return result.stdout.trim();
}
// Use the same bounded, streaming inventory locally and across SSH. Never import app code.
async function inventory(
  target: Target,
  dir: string,
  legacy: boolean,
  expected?: Build["expected"],
) {
  const script = `
 import {lstat,readdir} from 'node:fs/promises'
 import {createHash} from 'node:crypto'
 const root=${JSON.stringify(dir)}, legacy=${legacy}
 const tree=createHash("sha256")
 async function walk(name){
 const path=root+(name?"/"+name:"")
 const info=await lstat(path)
 if(info.mode&0o7002) throw Error("unsafe permissions")
 if(info.isDirectory()){
 tree.update(JSON.stringify(["dir",name]))
 for(const part of (await readdir(path)).sort())await walk(name?name+"/"+part:part)
 }else{
 if(!info.isFile()||info.nlink!==1)throw Error("unsupported entry")
 if(name===".deploy-meta.json"){if(legacy)return;throw Error("reserved metadata")}
 const file=createHash("sha256")
 for await (const chunk of Bun.file(path).stream()) file.update(chunk)
 tree.update(JSON.stringify(["file",name,info.mode&0o111,file.digest("hex")]))
 }
 }
 await walk("")
 console.log(JSON.stringify([tree.digest("hex"),process.platform,process.arch,Bun.version]))
 `;
  const value = JSON.parse(
    await exec(target, "cd / && bun --no-env-file -e " + shellQuote(script)),
  );
  requireThat(
    Array.isArray(value) &&
      typeof value[0] === "string" &&
      /^[a-f0-9]{64}$/.test(value[0]),
    "invalid inventory",
  );
  if (expected)
    requireThat(
      value[1] === expected.platform &&
        value[2] === expected.architecture &&
        value[3] === expected.bun,
      "target runtime changed",
    );
  return value[0] as string;
}
const keyId = (pem: string) => {
  requireThat(
    pem.startsWith("-----BEGIN PUBLIC KEY-----"),
    "public key required",
  );
  return createPublicKey(pem)
    .export({ type: "spki", format: "der" })
    .toString("hex");
};
export function createVerifiedDeployer(options: VerifiedOptions) {
  const {
    appName,
    rootPath: root,
    target,
    organization,
    repository,
    environment,
    targetId,
    processManager,
    resolve,
    healthyRelease,
  } = options;
  requireThat(
    typeof root === "string" && /^(\/[a-zA-Z0-9_][a-zA-Z0-9_.-]*)+$/.test(root),
    "dedicated absolute root required",
  );
  requireThat(
    [appName, organization, environment, targetId, repository].every(
      (v) => typeof v === "string" && v.trim(),
    ) &&
      typeof resolve === "function" &&
      typeof healthyRelease === "function" &&
      typeof processManager?.stop === "function" &&
      typeof processManager.reload === "function" &&
      typeof target?.exec === "function" &&
      typeof target.upload === "function",
    "invalid options",
  );
  requireThat(
    target.sshHostKeyPinned !== false,
    "pin the SSH host using knownHosts",
  );
  const releases = root + "/releases",
    current = root + "/current",
    state = root + "/.verified",
    lock = root + "/.verified-lock";
  const run = (command: string) => exec(target, command);
  const ctx = (id: string): ProcessManagerContext => ({
    appName,
    currentPath: current,
    releaseId: id,
    releasePath: releases + "/" + id,
    env: {},
  });
  const active = async () => {
    const path = await run(
      `if test -L ${current}; then readlink ${current}; else test ! -e ${current}; fi`,
    );
    if (!path) return null;
    requireThat(path.startsWith(releases + "/"), "unexpected active link");
    return assertReleaseId(path.slice(releases.length + 1));
  };
  const healthy = async (id: string) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("Health check timeout")),
          60000,
        );
      });
      const observed = await Promise.race([healthyRelease(ctx(id)), timeout]);
      requireThat(
        observed === id && (await active()) === id,
        "health check failed",
      );
    } finally {
      clearTimeout(timer);
    }
  };
  const write = async (path: string, value: unknown) => {
    const temp = lock + "/" + randomUUID();
    await run(
      `umask 077 && printf '%s' ${shellQuote(JSON.stringify(value))} > ${temp} && mv -Tf ${temp} ${path}`,
    );
  };
  const admit = async (
    id: string,
    action: DeploymentAction,
    stage?: string,
    existing?: string,
  ) => {
    const data = structuredClone(await resolve(id, action));
    const {
      release,
      expected,
      policy,
      verification,
      verifierPublicKey,
      archivePath,
    } = data;
    requireThat(
      release.id === id &&
        release.system === appName &&
        release.repository === repository &&
        release.organization === organization &&
        release.environment === environment &&
        expected.target === targetId &&
        expected.commit === release.commit &&
        expected.tree === release.tree &&
        data.receipt.signed.artifact.sha256 === release.binarySha256 &&
        ["file", "local", "historical"].includes(policy.kind),
      "target or artifact mismatch",
    );
    requireThat(
      keyId(verifierPublicKey) !== keyId(data.trustedPublicKey),
      "independent verifier required",
    );
    const receipt = reviewReleaseReceipt({
      target: release,
      policy,
      receipt: verification,
      verifierPublicKey,
    });
    const temp = await mkdtemp(join(tmpdir(), "verified-"));
    try {
      const archive = temp + "/artifact.tgz",
        source = temp + "/source";
      await copyFile(archivePath, archive);
      const report = await inspectBuild({
        ...data,
        candidateId: id,
        migrationAuthority: options.migrationAuthority,
        recoveryAuthority: options.recoveryAuthority,
        artifactPath: archive,
        observedAt: Date.now(),
      });
      requireThat(
        report.signature &&
          report.source &&
          report.runtime &&
          report.environment &&
          report.artifact &&
          report.diagnostics &&
          report.migration !== "blocked",
        "build, diagnostics or migration rejected",
      );
      if (report.protection?.healthy === false)
        console.warn(
          "Recovery protection is unavailable or overdue for this deployment.",
        );
      await extractReleaseArtifact({
        archivePath: archive,
        destination: source,
      });
      const tree = await inventory(
        localTarget({ root: temp }),
        source,
        false,
        undefined,
      );
      const record = state + "/" + id + ".json";
      let legacy = action === "migrate";
      const binding = hash(
        JSON.stringify([receipt.id, tree, data.receipt.signatureOfCompactJson]),
      );
      if (action !== "deploy" && !legacy) {
        const prior = JSON.parse(
          await run(`test ! -L ${record} && cat ${record}`),
        );
        requireThat(
          prior?.binding === binding &&
            prior.migrationAttempt === report.migrationSafety?.attempt &&
            prior.id === id &&
            prior.status === "completed" &&
            typeof prior.legacy === "boolean",
          "completed admission required",
        );
        legacy = prior.legacy;
      }
      if (legacy) {
        const meta = ctx(id).releasePath + "/.deploy-meta.json";
        requireThat(
          completedRelease(
            id,
            JSON.parse(
              await run(`test -f ${meta} && test ! -L ${meta} && cat ${meta}`),
            ),
          ),
          "completed legacy release required",
        );
      }
      if (stage) {
        await run("mkdir " + lock + "/upload");
        await target.upload(source, lock + "/upload");
      }
      const migrationAttempt = report.migrationSafety?.attempt;
      const check = async (path: string) => {
        if (migrationAttempt) {
          if (options.recoveryAuthority !== undefined) {
            const fresh = await inspectProtection(
              options.recoveryAuthority,
              targetId,
            );
            requireThat(
              fresh.healthy && fresh.scope === report.protection?.scope,
              "recovery evidence unavailable or changed",
            );
          }
          const proof = await inspectMigration(options.migrationAuthority, {
            release: id,
            target: targetId,
            artifact: release.binarySha256,
          });
          requireThat(
            proof.attempt === migrationAttempt,
            "migration authorization changed",
          );
        }
        requireThat(
          (await inventory(target, path, legacy, expected)) === tree,
          "target files changed",
        );
      };
      await check(existing ?? stage ?? ctx(id).releasePath);
      return {
        check,
        record,
        identity: {
          id,
          binding,
          legacy,
          migrationAttempt,
          receiptId: receipt.id,
          verifiedAt: receipt.verifiedAt,
          artifact: release.binarySha256,
        },
      };
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  };
  const inspectMigrationRecovery = async (
    attempt: string,
    failed: string,
    previous: string | null,
  ) => {
    requireThat(
      (await options.migrationAuthority?.holdAndVerifyRecovery({
        attempt,
        failed,
        previous,
        target: targetId,
      })) === true,
      "writer hold and rollback compatibility required",
    );
  };
  const switchTo = async (id: string, from: string | null) => {
    requireThat((await active()) === from, "active release changed");
    await run(
      `ln -s ${ctx(id).releasePath} ${lock}/next && mv -Tf ${lock}/next ${current}`,
    );
  };
  const pending = state + "/pending";
  async function recover(
    id: string,
    previous: string | null,
    attempt: string,
    moveFailed: boolean,
    retry = false,
  ) {
    const now = await active();
    requireThat(
      now === id || now === previous,
      "unexpected active release during recovery",
    );
    let outcome = "unchanged";
    if (now === id || retry) {
      if (previous) {
        const recovery = await admit(previous, "recover");
        if (now !== previous) await switchTo(previous, id);
        await processManager.reload(target, ctx(previous));
        await healthy(previous);
        await recovery.check(ctx(previous).releasePath);
        outcome = "restored";
      } else {
        try {
          await processManager.stop(target, ctx(id));
        } finally {
          if (now === id) {
            requireThat(
              (await active()) === id,
              "active release changed during cleanup",
            );
            await run(`unlink ${current}`);
          }
        }
        outcome = "stopped";
      }
    }
    if (moveFailed) {
      const path = ctx(id).releasePath;
      await run(
        `if test -d ${path}; then test ! -e ${state}/${id}.json && mv -T ${path} ${state}/failed-${attempt}; fi`,
      );
    }
    return outcome;
  }
  async function operate(
    action: "deploy" | "rollback" | "migrate" | "retry",
    id: string,
    permit?: OperatorApproval,
  ) {
    assertReleaseId(id);
    const ticket = permit === undefined ? undefined : approval(permit);
    const attempt = randomUUID(),
      event = state + "/events/" + attempt + ".json";
    const stage = lock + "/upload/source";
    await run(`mkdir -p ${root} && test ! -L ${root} && mkdir -m700 ${lock}`);
    try {
      await run(
        `mkdir -p ${releases} ${state}/events && test ! -L ${releases} && test ! -L ${state} && test ! -L ${state}/events`,
      );
      const previous = await active();
      const log = async (status: string, detail: object = {}) =>
        write(event, {
          action,
          attempt,
          id,
          previous,
          status,
          at: Date.now(),
          approval: ticket,
          ...detail,
        });
      const path = ctx(id).releasePath;
      if (action === "retry") {
        requireThat(ticket, "review required");
        const journal = JSON.parse(
          await run(`test ! -L ${pending} && cat ${pending}`),
        );
        requireThat(
          journal.attempt === id &&
            (journal.action === "deploy" || journal.action === "rollback"),
          "pending attempt mismatch",
        );
        const failed = assertReleaseId(journal.id);
        if (journal.migrationAttempt)
          await inspectMigrationRecovery(
            journal.migrationAttempt,
            failed,
            journal.previous,
          );
        const fallback =
          journal.previous === null ? null : assertReleaseId(journal.previous);
        requireThat(failed !== fallback, "invalid pending release");
        if (
          journal.action === "deploy" &&
          (await run(
            `if test -f ${state}/${failed}.json; then echo complete; fi`,
          )) === "complete"
        ) {
          requireThat(
            previous === failed,
            "completed release no longer active",
          );
          const complete = await admit(failed, "recover");
          await healthy(failed);
          await complete.check(ctx(failed).releasePath);
          await log("confirmed-complete", { failed, fallback });
          await run(`unlink ${pending}`);
          return { id, attempt, previous };
        }
        await log("reviewed-recovery", { failed, fallback });
        const outcome = await recover(
          failed,
          fallback,
          id,
          journal.action === "deploy",
          true,
        );
        await log("recovered", { failed, fallback, outcome });
        await run(`unlink ${pending}`);
        return { id, attempt, previous };
      }
      await run(`test ! -e ${pending} && test ! -L ${pending}`);
      if (action === "migrate") {
        requireThat(
          ticket && previous === id,
          "migration requires the active release and approval",
        );
        await run(
          `test ! -e ${state}/${id}.json && test ! -L ${state}/${id}.json`,
        );
        const candidate = await admit(id, "migrate");
        await healthy(id);
        await candidate.check(path);
        await log("migrated", candidate.identity);
        await write(candidate.record, {
          ...candidate.identity,
          status: "completed",
          at: Date.now(),
        });
        return { id, attempt, previous };
      }
      requireThat(previous !== id, "already active");
      if (previous) {
        requireThat(!ticket, "first deployment approval on nonempty target");
      } else {
        requireThat(
          ticket && action === "deploy",
          "explicit first deployment approval required",
        );
        await run(
          `files=$(find ${root} -mindepth 1 -maxdepth 1 ! -name releases ! -name .verified ! -name .verified-lock -print -quit) && test -z "$files" && retained=$(ls -A ${releases}) && test -z "$retained" && records=$(find ${state} -maxdepth 1 -name '*.json' -print -quit) && test -z "$records"`,
        );
      }
      if (action === "deploy") {
        await run(
          `test ! -e ${path} && test ! -L ${path} && test ! -e ${state}/${id}.json && test ! -L ${state}/${id}.json`,
        );
      }
      const candidate = await admit(
        id,
        action,
        action === "deploy" ? stage : undefined,
      );
      if (previous) {
        const standby = await admit(previous, "standby");
        await standby.check(ctx(previous).releasePath);
      }
      {
        const fresh = await admit(
          id,
          action,
          undefined,
          action === "deploy" ? stage : undefined,
        );
        requireThat(
          fresh.identity.binding === candidate.identity.binding &&
            fresh.identity.migrationAttempt ===
              candidate.identity.migrationAttempt,
          "evidence changed during transfer",
        );
      }
      await log("prepared", candidate.identity);
      await write(pending, {
        action,
        attempt,
        id,
        previous,
        migrationAttempt: candidate.identity.migrationAttempt,
      });
      if (action === "deploy") await run(`mv -T ${stage} ${path}`);
      try {
        await candidate.check(path);
        await switchTo(id, previous);
        await processManager.reload(target, ctx(id));
        await healthy(id);
        await candidate.check(path);
        await log("healthy", candidate.identity);
        if (action === "deploy")
          await write(candidate.record, {
            ...candidate.identity,
            status: "completed",
            at: Date.now(),
          });
      } catch (error) {
        let outcome = "unchanged";
        try {
          if (candidate.identity.migrationAttempt)
            await inspectMigrationRecovery(
              candidate.identity.migrationAttempt,
              id,
              previous,
            );
          outcome = await recover(id, previous, attempt, action === "deploy");
        } catch (recoveryError) {
          await log("recovery-failed", candidate.identity);
          throw new AggregateError(
            [error, recoveryError],
            `Recovery failed. Inspect attempt ${attempt} before retrying.`,
          );
        }
        await log("failed", { ...candidate.identity, outcome });
        await run(`unlink ${pending}`);
        throw new Error("Activation failed: " + outcome, { cause: error });
      }
      await run(`unlink ${pending}`);
      return { id, attempt, previous };
    } finally {
      await run(`rm -rf ${lock}`);
    }
  }
  return {
    deploy: (id: string, options?: { firstDeployment?: OperatorApproval }) =>
      operate("deploy", id, options?.firstDeployment),
    migrateCurrent: (id: string, permission: OperatorApproval) =>
      operate("migrate", id, permission),
    retryRecovery: (attempt: string, permission: OperatorApproval) =>
      operate("retry", attempt, permission),
    rollback: (id: string) => operate("rollback", id),
  };
}
