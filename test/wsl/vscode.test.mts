/**
 * `weka up` and `weka up --code` on weka's own dev container, from WSL, with Windows'
 * VS Code. It runs only with WEKA_WSL_TESTS=1 (see CONTRIBUTING.md).
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import {
  DIST_CLI,
  ensureBuilt,
  makeTempDir,
  removeDir,
} from "../e2e/helpers.mts";
import { worktreeOfCheckout } from "../support/checkout.mts";
import { isolatedGitEnv } from "../support/git-env.mts";

const ENABLED = process.env["WEKA_WSL_TESTS"] === "1";
const SKIP_REASON =
  "needs WSL and Windows' VS Code; set WEKA_WSL_TESTS=1 to run";

/**
 * VS Code runs this when it opens the folder, in the terminal of whatever it
 * attached to. So the file has the dev container's host name only when VS Code
 * is in that container.
 */
const TASKS = {
  version: "2.0.0",
  tasks: [
    {
      label: "weka-test",
      type: "shell",
      command: "hostname > vscode-attached",
      runOptions: { runOn: "folderOpen" },
    },
  ],
};

describe(
  "weka's own dev container, from WSL",
  { skip: ENABLED ? false : SKIP_REASON, timeout: 1_800_000 },
  () => {
    const slug = `wsl-${randomBytes(6).toString("hex")}`;
    let dir: string | undefined;
    let clone: string | undefined;
    let worktree = "";

    const weka = (cwd: string, ...args: string[]) => {
      const { status, stdout, stderr } = spawnSync(
        process.execPath,
        [DIST_CLI, ...args],
        {
          cwd,
          env: {
            ...isolatedGitEnv(),
            WEKA_STATE_DIR: join(dir!, "state"),
          },
          encoding: "utf8",
          timeout: 900_000,
        },
      );
      console.log(`weka ${args.join(" ")}:\n${stdout}${stderr}`);
      return { status, stdout, stderr };
    };

    after(() => {
      if (dir === undefined) return;
      if (clone) weka(clone, "rm", slug, "--yes", "--force");
      removeDir(dir);
    });

    it("starts with weka up", () => {
      ensureBuilt();
      dir = makeTempDir("weka-wsl-");
      ({ primary: clone, worktree } = worktreeOfCheckout(dir, slug));
      const up = weka(worktree, "up");
      assert.equal(up.status, 0, up.stderr);
    });

    it("has VS Code attach to it with weka up --code", async () => {
      const host = weka(worktree, "exec", "--", "hostname");
      assert.equal(host.status, 0, host.stderr);
      mkdirSync(join(worktree, ".vscode"), { recursive: true });
      writeFileSync(
        join(worktree, ".vscode", "tasks.json"),
        JSON.stringify(TASKS),
      );
      const code = weka(worktree, "up", "--code");
      assert.equal(code.status, 0, code.stderr);

      const marker = join(worktree, "vscode-attached");
      // VS Code installs its server in the container first.
      const end = Date.now() + 600_000;
      while (!existsSync(marker) || readFileSync(marker, "utf8") === "") {
        assert.ok(Date.now() < end, "VS Code never ran the task");
        // oxlint-disable-next-line no-await-in-loop
        await sleep(2000);
      }
      assert.equal(readFileSync(marker, "utf8").trim(), host.stdout.trim());
    });
  },
);
