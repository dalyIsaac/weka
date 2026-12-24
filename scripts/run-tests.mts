// Runs `node --test` with the given arguments, in a temporary folder that is
// removed afterwards. Tests remove what they make, but can't when they are
// stopped early, and weka leaves folders of its own. A run that is killed can't
// remove its folder either, so the next run does.
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { constants, tmpdir } from "node:os";
import { join } from "node:path";

/** Then the process id of the run, and random characters. */
const PREFIX = "weka-run-";

/** Whether a process has this id. One of another user counts, though it can't be signalled. */
function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error instanceof Error && Reflect.get(error, "code") === "EPERM";
  }
}

/** Never fails, because that would hide the tests' result. The next run tries again. */
function remove(folder: string): void {
  try {
    rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
  } catch (error) {
    console.error(`run-tests: couldn't remove ${folder}: ${String(error)}`);
  }
}

const parent = tmpdir();
for (const name of readdirSync(parent)) {
  const pid = /^weka-run-(\d+)-[A-Za-z0-9]{6}$/.exec(name)?.[1];
  if (pid !== undefined && !isRunning(Number(pid))) remove(join(parent, name));
}

const folder = mkdtempSync(join(parent, `${PREFIX}${process.pid}-`));
const child = spawn(process.execPath, ["--test", ...process.argv.slice(2)], {
  stdio: "inherit",
  // Windows reads TEMP and TMP, and the others TMPDIR.
  env: { ...process.env, TMPDIR: folder, TEMP: folder, TMP: folder },
});
// The tests have to end before their folder can go.
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.on(signal, () => child.kill(signal));
}
child.on("error", (error) => {
  console.error(`run-tests: ${error.message}`);
  remove(folder);
  process.exitCode = 1;
});
child.on("exit", (code, signal) => {
  remove(folder);
  process.exitCode =
    code ?? (signal === null ? 1 : 128 + constants.signals[signal]);
});
