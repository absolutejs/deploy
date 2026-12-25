export type RecoveryAuthority = {
  scope: string;
  inspect(target: string): Promise<{
    kind: string;
    package: string;
    contract: number;
    scope: string;
    healthy: boolean;
    observedAt: number;
    expiresAt: number;
    backupAt?: number;
    drillAt?: number;
    exerciseAt?: number;
    offlineAt?: number;
    offlineDue?: number;
    retentionAt?: number;
  }>;
};

/** The host supplies the pinned @absolutejs/recovery authority independently of candidate input. */
export async function inspectProtection(
  authority: RecoveryAuthority,
  target: string,
) {
  const unavailable = { healthy: false, expiresAt: 0, scope: undefined };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const scope = authority.scope;
    if (typeof scope !== "string" || !/^[a-f0-9]{64}$/.test(scope))
      return unavailable;
    const report = structuredClone(
      await Promise.race([
        authority.inspect(target),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(Error()), 6000);
        }),
      ]),
    );
    const {
      exerciseAt,
      offlineAt,
      offlineDue,
      retentionAt,
      backupAt,
      drillAt,
      expiresAt,
      observedAt,
    } = report;
    const now = Date.now();
    if (
      report.package !== "@absolutejs/recovery" ||
      report.kind !== "recovery-readiness" ||
      report.contract !== 2 ||
      report.scope !== scope ||
      report.healthy !== true ||
      typeof backupAt !== "number" ||
      typeof drillAt !== "number" ||
      ![backupAt, drillAt, observedAt, expiresAt].every(
        (t) => Number.isSafeInteger(t) && t > 0,
      ) ||
      Math.max(backupAt, drillAt) > observedAt ||
      observedAt > now ||
      now - observedAt > 60000 ||
      expiresAt <= now ||
      !(
        typeof exerciseAt === "number" &&
        typeof offlineAt === "number" &&
        typeof offlineDue === "number" &&
        typeof retentionAt === "number" &&
        [exerciseAt, offlineAt, offlineDue, retentionAt].every(
          (t) => Number.isSafeInteger(t) && t > 0,
        ) &&
        backupAt <= drillAt &&
        Math.max(drillAt, exerciseAt) <= retentionAt &&
        retentionAt <= observedAt &&
        offlineAt <= observedAt &&
        offlineDue > offlineAt &&
        offlineDue - offlineAt <= 90 * 86400000 &&
        expiresAt ===
          Math.min(
            backupAt + 93600000,
            exerciseAt + 691200000,
            offlineDue,
            retentionAt + 60000,
          )
      )
    )
      return unavailable;
    return {
      healthy: true,
      contract: 2,
      exerciseAt,
      offlineAt,
      offlineDue,
      retentionAt,
      expiresAt,
      backupAt,
      drillAt,
      observedAt,
      scope,
    };
  } catch {
    return unavailable;
  } finally {
    clearTimeout(timer);
  }
}
