import { spawnSync } from "node:child_process";

/** Why inTerminal can't run here, or false when it can. For a test's `skip`. */
export const NO_TERMINAL =
  process.platform === "linux" ? false : "needs script from util-linux";

/** Runs a shell command in a terminal of its own, with util-linux's `script`. Its output has CRLF line endings. */
export function inTerminal(
  command: string,
  options: { cwd: string; env: NodeJS.ProcessEnv; input?: string },
): { status: number | null; stdout: string } {
  const { input, ...rest } = options;
  const { status, stdout, error } = spawnSync(
    "script",
    ["-qec", command, "/dev/null"],
    {
      ...rest,
      encoding: "utf8",
      timeout: 120_000,
      ...(input === undefined
        ? { stdio: ["ignore", "pipe", "pipe"] }
        : { input }),
    },
  );
  if (error !== undefined) throw error;
  return { status, stdout };
}
