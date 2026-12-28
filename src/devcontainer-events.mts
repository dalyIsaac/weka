/**
 * Loaded into the dev container CLI's process (see devcontainer-temp.mts). Stops
 * `weka up` hanging with Podman: https://github.com/devcontainers/cli/issues/1236
 *
 * The CLI starts `podman events` and then the container, without waiting for
 * the first to listen. Without `--since`, Podman leaves out what happened before
 * that, so the CLI can miss the start and wait for it forever.
 *
 * Remove this once the CLI is fixed.
 */
import childProcess from "node:child_process";

/**
 * Whether the events of `podman` are timed by this machine's clock. Those of a
 * remote Podman, such as one in a virtual machine, are timed by its own. If that
 * clock is behind, `--since` would leave out the start itself.
 */
function sharesClock(podman: string): boolean {
  if (process.platform !== "linux") return false;
  const info = childProcess.spawnSync(
    podman,
    ["info", "--format", "{{.Host.ServiceIsRemote}}"],
    // The CLI gives Podman the same variables as this process has.
    { encoding: "utf8", timeout: 30_000 },
  );
  return info.stdout?.trim() === "false";
}

/** Adds `--since` to the CLI's `podman events` from now on. */
export function replayPodmanEvents(): void {
  const { spawn } = childProcess;
  childProcess.spawn = ((command: string, ...rest: unknown[]) => {
    const [args, ...options] = rest;
    if (Array.isArray(args)) {
      // Only the CLI's call for Podman has this format: Docker's is a template.
      const at = args.findIndex(
        (arg, i) =>
          arg === "events" &&
          args[i + 1] === "--format" &&
          args[i + 2] === "json",
      );
      // Taken first, as asking about the clock takes a moment.
      const since = new Date().toISOString();
      if (at !== -1 && sharesClock(command)) {
        rest = [args.toSpliced(at + 1, 0, "--since", since), ...options];
      }
    }
    return Reflect.apply(spawn, childProcess, [command, ...rest]);
  }) as typeof spawn;
}
