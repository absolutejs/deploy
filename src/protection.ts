export type RecoveryAuthority = {
  scope: string;
  inspect(
    target: string,
  ): Promise<{
    kind: string;
    package: string;
    contract: number;
    scope: string;
    healthy: boolean;
    observedAt: number;
    expiresAt: number;
    backupAt?: number;
    drillAt?: number;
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
    const { backupAt, drillAt, expiresAt, observedAt } = report;
    const now = Date.now();
    if (
      report.package !== "@absolutejs/recovery" ||
      report.kind !== "recovery-readiness" ||
      report.contract !== 1 ||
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
      expiresAt !== Math.min(backupAt + 93600000, drillAt + 691200000)
    )
      return unavailable;
    return { healthy: true, expiresAt, backupAt, drillAt, observedAt, scope };
  } catch {
    return unavailable;
  } finally {
    clearTimeout(timer);
  }
}
