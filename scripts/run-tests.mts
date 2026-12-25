// Runs `node --test` with the given arguments, in a temporary folder that is
// removed afterwards. Tests remove what they make, but can't when they are
// stopped early, and weka leaves folders of its own. A run that is killed can't
// remove its folder either, so the next run does.
import { spawn } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { constants, tmpdir } from "node:os";
import { join } from "node:path";

/** Then the process id of the run, and random characters. */
const PREFIX = "weka-run-";

/** Holds the process id of `node --test`, which goes on when only this script is killed. */
const RUNNER_PID = "runner.pid";

/** Whether a process has this id. One of another user counts, though it can't be signalled. */
function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error instanceof Error && Reflect.get(error, "code") === "EPERM";
  }
}

/** Whether the tests that use `folder`, made by the process `pid`, may still run. */
function inUse(folder: string, pid: number): boolean {
  if (isRunning(pid)) return true;
  try {
    return isRunning(Number(readFileSync(join(folder, RUNNER_PID), "utf8")));
  } catch {
    // It was killed before it started them.
    return false;
  }
}

/** Never fails, because that would hide the tests' result. The next run tries again. */
function remove(folder: string, maxRetries: number): void {
  try {
    rmSync(folder, { recursive: true, force: true, maxRetries });
  } catch (error) {
    console.error(`run-tests: couldn't remove ${folder}: ${String(error)}`);
  }
}

const parent = tmpdir();
for (const name of readdirSync(parent)) {
  const pid = /^weka-run-(\d+)-[A-Za-z0-9]{6}$/.exec(name)?.[1];
  if (pid === undefined || inUse(join(parent, name), Number(pid))) continue;
  // Without retries, so that one that can't be removed doesn't slow every run.
  remove(join(parent, name), 0);
}

const folder = mkdtempSync(join(parent, `${PREFIX}${process.pid}-`));
const child = spawn(process.execPath, ["--test", ...process.argv.slice(2)], {
  stdio: "inherit",
  // Windows reads TEMP and TMP, and the others TMPDIR.
  env: { ...process.env, TMPDIR: folder, TEMP: folder, TMP: folder },
});
if (child.pid !== undefined) {
  writeFileSync(join(folder, RUNNER_PID), String(child.pid));
}
// The tests have to end before their folder can go. `node --test` doesn't stop
// them on SIGHUP.
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.on(signal, () =>
    child.kill(signal === "SIGHUP" ? "SIGTERM" : signal),
  );
}
child.on("error", (error) => {
  console.error(`run-tests: ${error.message}`);
  remove(folder, 5);
  process.exitCode = 1;
});
child.on("exit", (code, signal) => {
  remove(folder, 5);
  process.exitCode =
    code ?? (signal === null ? 1 : 128 + constants.signals[signal]);
});
