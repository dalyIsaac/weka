/**
 * The real dev container CLI, run by weka for several worktrees at the same
 * moment. It runs only with WEKA_REAL_CONTAINERS=1 (see CONTRIBUTING.md).
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { describe, it } from "node:test";

import { exec } from "../../src/exec.mts";
import { makeTempDir, removeDir, writeText } from "../e2e/helpers.mts";

const ENABLED = process.env["WEKA_REAL_CONTAINERS"] === "1";
const SKIP_REASON =
  "needs a real container engine; set WEKA_REAL_CONTAINERS=1 to run";
const IMAGE = "mcr.microsoft.com/devcontainers/base:ubuntu";
const LABEL = "weka.test";

/** The CLI names folders after the time, so this makes every run start in the same millisecond. */
const SAME_TIME = "--import data:text/javascript,Date.now=()=>1700000000000";

/** Builds the dev container image of `cwd` in a process of its own, as weka up does. */
const BUILD = `
  import { runDevcontainer } from ${JSON.stringify(new URL("../../src/devcontainer-cli.mts", import.meta.url).href)};
  const args = ["build", "--workspace-folder", ".", "--image-name", process.argv[1]];
  const env = { ...process.env, NODE_OPTIONS: ${JSON.stringify(SAME_TIME)} };
  const result = runDevcontainer(args, { env });
  if (!result.ok) throw new Error(result.stderr);
`;

function build(cwd: string, image: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ["--input-type=module", "-e", BUILD, image],
      { cwd, stdio: ["ignore", "ignore", "pipe"], timeout: 300_000 },
    );
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (text) => (stderr += text));
    child.on("error", reject);
    child.on("close", (status) => resolve(status === 0 ? "" : stderr));
  });
}

describe(
  "the real dev container CLI",
  { skip: ENABLED ? false : SKIP_REASON },
  () => {
    it("builds each worktree's own Dockerfile, for builds that start together", async (t) => {
      const root = makeTempDir("weka-real-cli-");
      const token = randomBytes(6).toString("hex");
      const names = [1, 2, 3, 4].map((n) => `weka-it-${token}-${n}`);
      t.after(() => {
        for (const name of names) exec("docker", ["rmi", "-f", name]);
        removeDir(root);
      });
      // Pulled once, so that the builds run at the same time.
      if (!exec("docker", ["image", "inspect", IMAGE]).ok) {
        const pull = exec("docker", ["pull", "-q", IMAGE]);
        assert.ok(pull.ok, pull.stderr);
      }
      for (const name of names) {
        const config = join(root, name, ".devcontainer");
        writeText(
          join(config, "devcontainer.json"),
          JSON.stringify({ build: { dockerfile: "Dockerfile" } }),
        );
        writeText(
          join(config, "Dockerfile"),
          `FROM ${IMAGE}\nLABEL ${LABEL}=${name}\n`,
        );
      }
      const problems = await Promise.all(
        names.map((name) => build(join(root, name), name)),
      );
      assert.deepEqual(
        problems,
        names.map(() => ""),
      );
      const format = `{{index .Config.Labels "${LABEL}"}}`;
      const built = names.map(
        (name) =>
          exec("docker", ["image", "inspect", "--format", format, name]).stdout,
      );
      assert.deepEqual(built, names);
    });
  },
);
