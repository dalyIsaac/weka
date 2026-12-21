import type { TestContext } from "node:test";

/** True on CI runners, where GitHub Actions sets CI. */
export const IN_CI = Boolean(process.env.CI);

/**
 * Skips the running test when `reason` is set, and returns true. In CI the
 * test fails instead, so a missing tool or precondition can't hide a check.
 * Returns false, and does nothing, when `reason` is undefined.
 */
export function skipUnlessCi(
  t: TestContext,
  reason: string | undefined,
): boolean {
  if (reason === undefined) return false;
  if (IN_CI) throw new Error(`this test can't be skipped in CI: ${reason}`);
  t.skip(reason);
  return true;
}
