/**
 * A CLI made with weka/common, in a real dev container that is set up as
 * docs/custom-clis.md says. It runs only with WEKA_REAL_CONTAINERS=1 (see
 * CONTRIBUTING.md). The container carries a label of its own, and only that is
 * removed.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

import { worktreeColour } from "../../src/colour.mts";
import { LABEL_REPO } from "../../src/devcontainer-config.mts";
import { exec } from "../../src/exec.mts";
import { shortHash } from "../../src/names.mts";
import { canonicalPath } from "../../src/paths.mts";
import { readRegistry, registryPath } from "../../src/ports.mts";
import {
  DIST_CLI,
  FIXTURE_REPO,
  REPO_ROOT,
  ensureBuilt,
  git,
  makeTempDir,
  readText,
  removeDir,
  shell,
  writeText,
} from "../e2e/helpers.mts";
import { isolatedGitEnv } from "../support/git-env.mts";
import { createRepoTemplate } from "../support/repo-template.mts";

const ENABLED = process.env["WEKA_REAL_CONTAINERS"] === "1";
const SKIP_REASON =
  "needs a real container engine; set WEKA_REAL_CONTAINERS=1 to run";

/** Has Node.js and git. Podman needs the full name. */
const IMAGE = "docker.io/library/node:22-bookworm";
const PORT = 3000;

const KAKA = `#!/usr/bin/env node
import { exec, port, runCli, worktree, type CliInput } from "@dalyisaac/weka/common";

await runCli({
  name: "kaka",
  commands: [
    {
      name: "info",
      summary: "Show the worktree and the port",
      run: () => console.log(JSON.stringify({ ...worktree(), web: port("web") })),
    },
    {
      name: "fail",
      summary: "Show the folder and the arguments, then fail",
      passthrough: true,
      run: ({ rest }: CliInput) =>
        exec("sh", ["-c", 'pwd; printf "%s\\\\n" "$@"; exit 42', "sh", ...rest]),
    },
  ],
});
`;

/** Runs docker, fails when it does, and returns its output. */
function docker(...args: string[]): string {
  const result = exec("docker", args, { timeoutMs: 300_000 });
  assert.ok(result.ok, `docker ${args.join(" ")}: ${result.stderr}`);
  return result.stdout;
}

/** Runs npm, which is npm.cmd on Windows, and fails when it does. */
function npm(command: string, cwd: string): void {
  const result = shell(`npm ${command}`, cwd, 300_000);
  assert.equal(result.status, 0, result.stderr);
}

describe(
  "a custom CLI in a real dev container",
  { skip: ENABLED ? false : SKIP_REASON, timeout: 900_000 },
  () => {
    const slug = `it-${randomBytes(6).toString("hex")}`;
    let dir: string;
    let worktree: string;
    let repo: string;

    const weka = (...args: string[]) => {
      const { status, stdout, stderr } = spawnSync(
        process.execPath,
        [DIST_CLI, ...args],
        {
          cwd: worktree,
          env: { ...isolatedGitEnv(), WEKA_STATE_DIR: join(dir, "state") },
          encoding: "utf8",
          timeout: 480_000,
        },
      );
      return { status, stdout, stderr };
    };

    before(() => {
      // A missing engine fails the tests here; it never skips them.
      docker("info");
      ensureBuilt();
      dir = makeTempDir("weka-real-");
      const template = createRepoTemplate({ fixture: FIXTURE_REPO });
      const { clone } = template.cloneTemplate(dir);
      template.dispose();
      repo = canonicalPath(clone);
      worktree = join(`${clone}.worktrees`, slug);
      git(clone, ["worktree", "add", "-q", "-b", slug, worktree]);

      const config = {
        minimumVersion: "0.1.0",
        ports: { web: PORT },
        cli: { kaka: "tools/kaka.mts" },
        // The image has no iptables, which the allowlist needs.
        network: false,
        devcontainer: { image: IMAGE },
      };
      writeText(join(worktree, "weka.json"), JSON.stringify(config));
      // Not executable, as when it comes from Windows.
      writeText(join(worktree, "tools", "kaka.mts"), KAKA);

      const packed = join(dir, "packed");
      writeText(
        join(worktree, "package.json"),
        JSON.stringify({ private: true, type: "module" }),
      );
      mkdirSync(packed);
      npm(`pack --ignore-scripts --pack-destination "${packed}"`, REPO_ROOT);
      const tarball = readdirSync(packed).find((n) => n.endsWith(".tgz"));
      assert.ok(tarball);
      npm(
        `install --ignore-scripts --no-audit --no-fund "${join(packed, tarball)}"`,
        worktree,
      );

      const up = weka("up");
      assert.equal(up.status, 0, up.stderr);
    });

    after(() => {
      if (repo !== undefined) {
        const label = `label=${LABEL_REPO}=${shortHash(repo)}`;
        const ids = docker("ps", "-aq", "--filter", label);
        if (ids !== "") docker("rm", "-f", ...ids.split(/\r?\n/));
      }
      if (dir !== undefined) removeDir(dir);
    });

    it("knows its worktree and ports, and passes on arguments and exit codes", () => {
      // The name and the colour stay those of the first branch.
      git(worktree, ["switch", "-q", "-c", "another"]);
      const info = weka("exec", "--", "kaka", "info");
      assert.equal(info.status, 0, info.stderr);
      const reserved = readRegistry(registryPath(join(dir, "state")));
      assert.deepEqual(JSON.parse(info.stdout), {
        name: slug,
        branch: "another",
        path: `/workspaces/${slug}`,
        colour: worktreeColour(slug),
        web: { container: PORT, host: reserved[0]?.hostPort },
      });

      const script = 'cd src && kaka fail -- "$@"';
      const words = ["a b", "$HOME", "--help"];
      assert.deepEqual(weka("exec", "--", "sh", "-c", script, "sh", ...words), {
        status: 42,
        stdout: `/workspaces/${slug}\na b\n$HOME\n--help\n`,
        stderr: "kaka fail: sh failed with exit code 42\n",
      });
    });

    it("is renamed by weka up in the same container", () => {
      const file = join(worktree, "weka.json");
      const text = readText(file).replace('"kaka":', '"kuku":');
      writeText(file, text);
      const up = weka("up");
      assert.match(up.stdout, /already running/, up.stderr);
      assert.doesNotMatch(up.stderr, /warning:/);
      assert.equal(weka("exec", "--", "kuku", "info").status, 0);
      const old = weka("exec", "--", "sh", "-c", "command -v kaka");
      assert.deepEqual([old.status === 0, old.stdout], [false, ""]);
    });
  },
);
