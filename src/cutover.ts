/** Host bridge to Recovery Cutover. The application never supplies an authority. */
export type RecoveryStep = {
  scope: string;
  operation: string;
  artifact: string;
  comparison: string;
  direction: "forward" | "rollback";
  revision: number;
  action: "switch" | "release";
  expires: number;
};
export type ReturnAuthority = {
  inspect: (
    scope: string,
    signal: AbortSignal,
  ) => Promise<
    RecoveryStep & { challenge: string; held: boolean; observedAt: number }
  >;
  authorize: (
    step: RecoveryStep,
    challenge: string,
    signal: AbortSignal,
  ) => Promise<boolean>;
  execute: (
    step: RecoveryStep,
    challenge: string,
    signal: AbortSignal,
  ) => Promise<void>;
  lookup: (
    step: RecoveryStep,
    challenge: string,
    signal: AbortSignal,
  ) => Promise<
    | { challenge: string; revision: number; state: "routed" | "active" }
    | undefined
  >;
};
const digest = (s: unknown) =>
  typeof s === "string" && /^[a-f0-9]{64}$/.test(s);
function validate(step: RecoveryStep, challenge: string) {
  if (
    ![
      step.scope,
      step.operation,
      step.artifact,
      step.comparison,
      challenge,
    ].every(digest) ||
    !["forward", "rollback"].includes(step.direction) ||
    !["switch", "release"].includes(step.action) ||
    !Number.isSafeInteger(step.revision) ||
    step.revision <= 0 ||
    !Number.isSafeInteger(step.expires) ||
    Object.keys(step).length !== 8
  )
    throw Error("Invalid recovery operation");
}
async function bounded<T>(fn: (signal: AbortSignal) => Promise<T>) {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(Error("Recovery authority timeout"));
        }, 10000);
      }),
      fn(controller.signal),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
export async function lookupRecoveryStep(
  host: ReturnAuthority,
  request: RecoveryStep,
  challenge: string,
) {
  const step = Object.freeze(structuredClone(request));
  validate(step, challenge);
  try {
    const r = await bounded((signal) => host.lookup(step, challenge, signal));
    if (
      r?.challenge === challenge &&
      r.revision === step.revision + 2 &&
      r.state === (step.action === "switch" ? "routed" : "active")
    )
      return r.state;
  } catch {
    /* No retry. The controller may have committed. */
  }
  return "review" as const;
}
export async function executeRecoveryStep(
  host: ReturnAuthority,
  request: RecoveryStep,
  challenge: string,
) {
  const step = Object.freeze(structuredClone(request));
  validate(step, challenge);
  const current = structuredClone(
    await bounded((s) => host.inspect(step.scope, s)),
  );
  if (
    current.challenge !== challenge ||
    current.held !== true ||
    !(Object.keys(step) as (keyof RecoveryStep)[]).every(
      (k) => current[k] === step[k],
    ) ||
    !Number.isSafeInteger(current.observedAt) ||
    current.observedAt > Date.now() ||
    Date.now() - current.observedAt > 30000 ||
    step.expires <= Date.now() ||
    step.expires - Date.now() > 600000 ||
    (await bounded((s) => host.authorize(step, challenge, s))) !== true ||
    Date.now() - current.observedAt > 30000 ||
    step.expires <= Date.now()
  )
    throw Error("Recovery step blocked");
  try {
    await bounded((s) => host.execute(step, challenge, s));
  } catch {
    /* lookup only */
  }
  return lookupRecoveryStep(host, step, challenge);
}
