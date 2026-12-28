/**
 * Loaded into the dev container CLI's process (see devcontainer-temp.mts). Stops
 * `weka up` hanging with Podman, which can happen when the CLI misses the start
 * of the container and waits for it forever.
 *
 * The CLI starts `podman events` and then the container, without waiting for
 * the first to listen: https://github.com/devcontainers/cli/issues/1236. With
 * `--since`, Podman replays what it would otherwise leave out.
 *
 * With the `file` events logger, a `podman events` that is listening can also
 * skip events when Podman rotates the log. So weka reads the log again while the
 * CLI waits, and passes it what it finds.
 *
 * Once the CLI is fixed, only the reading again is needed, which still needs
 * `--since`. Once Podman is fixed, it can go.
 */
import childProcess from "node:child_process";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";

/** How long to wait after one reading of the log before the next. */
const REREAD_MS = 1000;
/** How long one reading may take, so that one that hangs doesn't end them all. */
const REREAD_TIMEOUT_MS = 30_000;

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

/**
 * Adds to the output of `follower` the lines that `read` finds and it hasn't
 * printed, until it ends. `read` starts a `podman events` that doesn't wait.
 */
function reread(
  follower: childProcess.ChildProcess,
  read: () => childProcess.ChildProcess,
): void {
  const source = follower.stdout;
  if (!source) return;
  const output = new PassThrough();
  follower.stdout = output;

  const passed = new Set<string>();
  const pass = (line: string): void => {
    if (!line || passed.has(line) || output.writableEnded) return;
    passed.add(line);
    output.write(`${line}\n`);
  };
  // Whole lines only, so that those of the two don't get mixed.
  createInterface({ input: source })
    .on("line", pass)
    .on("close", () => output.end());

  let reader: childProcess.ChildProcess | undefined;
  let timer: NodeJS.Timeout;
  let done = false;
  const schedule = (): void => {
    timer = setTimeout(() => {
      reader = read();
      let found = "";
      reader.stdout?.setEncoding("utf8").on("data", (text: string) => {
        found += text;
      });
      reader.on("error", () => {});
      reader.on("close", () => {
        if (done) return;
        // Without what follows the last newline, which is cut off.
        found.split("\n").slice(0, -1).forEach(pass);
        schedule();
      });
    }, REREAD_MS);
  };
  const stop = (): void => {
    done = true;
    clearTimeout(timer);
    reader?.kill("SIGKILL");
  };
  follower.on("exit", stop).on("error", stop);
  schedule();
}

/** Changes how the CLI's `podman events` runs from now on. */
export function replayPodmanEvents(): void {
  const { spawn } = childProcess;
  childProcess.spawn = ((command: string, ...rest: unknown[]) => {
    const start = (args: unknown[]) =>
      Reflect.apply(spawn, childProcess, [command, ...args]);
    const [args, ...options] = rest;
    if (!Array.isArray(args)) return start(rest);
    // Only the CLI's call for Podman has this format: Docker's is a template.
    const at = args.findIndex(
      (arg, i) =>
        arg === "events" &&
        args[i + 1] === "--format" &&
        args[i + 2] === "json",
    );
    // Taken first, as asking about the clock takes a moment.
    const since = new Date().toISOString();
    if (at === -1 || !sharesClock(command)) return start(rest);
    const replayed = args.toSpliced(at + 1, 0, "--since", since);
    const follower = start([replayed, ...options]);
    reread(follower, () =>
      start([
        replayed.toSpliced(at + 1, 0, "--stream=false"),
        Object.assign({}, ...options, {
          // Nothing reads its errors, which would fill a pipe and stop it.
          stdio: ["ignore", "pipe", "ignore"],
          timeout: REREAD_TIMEOUT_MS,
          killSignal: "SIGKILL",
        }),
      ]),
    );
    return follower;
  }) as typeof spawn;
}
