/** scripts/run-tests.mts, with a stub test, in a temporary folder of its own. */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { REPO_ROOT } from "./e2e/helpers.mts";
import { withTempDirAsync } from "./support/temp.mts";

const RUNNER = join(REPO_ROOT, "scripts", "run-tests.mts");

/** Leaves a folder behind, then passes, fails or hangs. */
const STUB = `
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
it("stub", async () => {
  const left = mkdtempSync(join(tmpdir(), "weka-test-"));
  writeFileSync(process.env.STUB_LOG, left);
  if (process.env.STUB === "fail") throw new Error("stub");
  if (process.env.STUB === "hang") {
    setInterval(() => writeFileSync(process.env.STUB_LOG, left), 20);
    await new Promise((r) => setTimeout(r, 60_000));
  }
});
`;

/** Runs `fn` with an empty temporary folder, and what starts the runner in it. */
function withRunner(
  fn: (
    temp: string,
    log: string,
    start: (stub: string) => [string, string[], { env: NodeJS.ProcessEnv }],
  ) => Promise<void>,
): Promise<void> {
  return withTempDirAsync(async (root) => {
    const temp = join(root, "tmp");
    mkdirSync(temp);
    const file = join(root, "stub.test.mjs");
    writeFileSync(file, STUB);
    const log = join(root, "log");
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      TMPDIR: temp,
      TEMP: temp,
      TMP: temp,
    };
    // Set by the test runner that runs this file.
    delete env["NODE_TEST_CONTEXT"];
    await fn(temp, log, (stub) => [
      process.execPath,
      [RUNNER, file],
      { env: { ...env, STUB: stub, STUB_LOG: log } },
    ]);
  });
}

/** An id that no process has any more. */
function endedPid(): number {
  return spawnSync(process.execPath, ["-e", ""]).pid;
}

describe("run-tests", () => {
  it("removes what the tests leave behind, and keeps their exit code", () =>
    withRunner(async (temp, log, start) => {
      for (const [stub, status] of [
        ["pass", 0],
        ["fail", 1],
      ] as const) {
        assert.equal(spawnSync(...start(stub)).status, status);
        const left = readFileSync(log, "utf8");
        assert.ok(left.startsWith(join(temp, "weka-run-")), left);
        assert.deepEqual(readdirSync(temp), []);
      }
    }));

  it("removes the folders of runs that were killed, and nothing else", () =>
    withRunner(async (temp, _log, start) => {
      // Only its wrapper was killed, so its tests still run.
      const orphaned = `weka-run-${endedPid()}-orphan`;
      const kept = [
        orphaned,
        `weka-run-${process.pid}-abcdef`,
        "weka-run-notes",
        "weka-test-abcdef",
      ];
      const killed = `weka-run-${endedPid()}-abcdef`;
      for (const name of [...kept, killed]) {
        mkdirSync(join(temp, name, "clone", ".git"), { recursive: true });
      }
      writeFileSync(join(temp, orphaned, "runner.pid"), String(process.pid));
      assert.equal(spawnSync(...start("pass")).status, 0);
      assert.deepEqual(readdirSync(temp).toSorted(), kept.toSorted());
    }));

  it(
    "removes its folder when it is stopped",
    {
      skip:
        process.platform === "win32"
          ? "Windows ends the runner without a signal to handle"
          : false,
    },
    () =>
      withRunner(async (temp, log, start) => {
        const stop = async (signal: NodeJS.Signals): Promise<void> => {
          rmSync(log, { force: true });
          const [command, args, options] = start("hang");
          const child = spawn(command, args, { ...options, stdio: "ignore" });
          const exited = once(child, "exit");
          while (!existsSync(log) && child.exitCode === null) {
            // oxlint-disable-next-line no-await-in-loop
            await sleep(50);
          }
          const [run] = readdirSync(temp);
          const pid = readFileSync(join(temp, run!, "runner.pid"), "utf8");
          assert.ok(process.kill(Number(pid), 0));
          child.kill(signal);
          const [code] = await exited;
          assert.notEqual(code, 0);
          assert.deepEqual(readdirSync(temp), []);
          // The stub has ended too, or it would write its log again.
          rmSync(log, { force: true });
          await sleep(300);
          assert.ok(!existsSync(log), signal);
        };
        await stop("SIGINT");
        await stop("SIGTERM");
        await stop("SIGHUP");
      }),
  );
});
