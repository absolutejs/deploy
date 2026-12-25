import { expect, test } from "bun:test";
import {
  executeRecoveryStep,
  lookupRecoveryStep,
  type ReturnAuthority,
  type RecoveryStep,
} from "../src/verified";
test("recheck exact cutover and recover a lost response without repeating", async () => {
  const h = "a".repeat(64);
  const step: RecoveryStep = {
    scope: h,
    artifact: h,
    operation: h,
    comparison: h,
    direction: "forward",
    revision: 2,
    action: "switch",
    expires: Date.now() + 60000,
  };
  let sends = 0,
    complete = false,
    held = true;
  const host: ReturnAuthority = {
    inspect: async () => ({
      ...step,
      challenge: h,
      observedAt: Date.now(),
      held,
    }),
    authorize: async () => true,
    execute: async () => {
      sends++;
      throw Error("lost");
    },
    lookup: async () =>
      complete ? { challenge: h, revision: 4, state: "routed" } : undefined,
  };
  expect(await executeRecoveryStep(host, step, h)).toBe("review");
  complete = true;
  expect(await lookupRecoveryStep(host, step, h)).toBe("routed");
  for (const change of [
    { direction: "rollback" as const },
    { action: "release" as const },
    { revision: 1 },
    { artifact: "b".repeat(64) },
  ])
    await expect(
      executeRecoveryStep(host, { ...step, ...change }, h),
    ).rejects.toThrow();
  held = false;
  await expect(executeRecoveryStep(host, step, h)).rejects.toThrow();
  expect(sends).toBe(1);
});
