/** The script that adds the commands of the `cli` section, run in this machine's sh. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";

import * as hegel from "@hegeldev/hegel";

import { installClisScript } from "../src/cli-commands.mts";
import { drawCliSection, drawCommandArgument } from "./support/generators.mts";
import { withTempDir } from "./support/temp.mts";

const SLOW = {
  testCases: 40,
  suppressHealthCheck: [hegel.HealthCheck.TooSlow],
};

/** Runs the script in a `root` of its own, as weka up does with a longer one after it. */
function install(
  root: string,
  clis: Record<string, string>,
  workspace: string,
): string {
  const { status, stdout, stderr } = spawnSync("sh", ["-s"], {
    cwd: root,
    encoding: "utf8",
    input: `${installClisScript(clis, workspace, root)}echo "next $#"\n`,
  });
  assert.equal(status, 0, stderr);
  assert.equal(stderr, "");
  assert.ok(stdout.endsWith("next 0\n"), "what follows still runs");
  return stdout.slice(0, -"next 0\n".length);
}

const commandsIn = (root: string): string[] =>
  readdirSync(join(root, "usr/local/bin")).toSorted();

describe(
  "the commands of the cli section",
  { skip: process.platform === "win32" && "it runs in Linux containers" },
  () => {
    it("run their file with node, with the arguments as they are", () =>
      hegel.test((tc) => {
        withTempDir((root) => {
          const clis = drawCliSection(tc);
          const workspace = join(root, "work $(touch pwned) 'space");
          for (const [name, path] of Object.entries(clis)) {
            const file = join(workspace, path);
            mkdirSync(dirname(file), { recursive: true });
            const shown = `[${JSON.stringify(name)}, ...process.argv.slice(2)]`;
            // Not executable, as a file from Windows can be.
            writeFileSync(file, `console.log(JSON.stringify(${shown}));`);
          }
          assert.equal(install(root, clis, workspace), "");
          for (const name of Object.keys(clis)) {
            const args = [drawCommandArgument(tc), drawCommandArgument(tc)];
            const command = join(root, "usr/local/bin", name);
            const ran = spawnSync(command, args, { encoding: "utf8" });
            assert.equal(ran.status, 0, ran.stderr);
            assert.deepEqual(JSON.parse(ran.stdout), [name, ...args]);
          }
          assert.ok(!existsSync(join(root, "pwned")));
        });
      }, SLOW));

    it("are the ones in the section now, and running it again changes nothing", () =>
      hegel.test((tc) => {
        withTempDir((root) => {
          const bin = join(root, "usr/local/bin");
          mkdirSync(bin, { recursive: true });
          writeFileSync(join(bin, "zz-own"), "own");
          assert.equal(install(root, drawCliSection(tc), "/w"), "");
          const clis = drawCliSection(tc);
          assert.equal(install(root, clis, "/w"), "");
          const expected = [...Object.keys(clis), "zz-own"].toSorted();
          assert.deepEqual(commandsIn(root), expected);
          const read = () =>
            commandsIn(root).map((name) =>
              readFileSync(join(bin, name), "utf8"),
            );
          const before = read();
          assert.equal(install(root, clis, "/w"), "");
          assert.deepEqual(read(), before);
          assert.equal(install(root, {}, "/w"), "");
          assert.deepEqual(commandsIn(root), ["zz-own"]);
        });
      }, SLOW));

    it("never replace a command that weka didn't make", () =>
      withTempDir((root) => {
        const bin = join(root, "usr/local/bin");
        mkdirSync(bin, { recursive: true });
        writeFileSync(join(bin, "git"), "own");
        symlinkSync("/nowhere", join(bin, "link"));
        const left = install(
          root,
          { git: "a.mjs", link: "a.mjs", ok: "a.mjs" },
          "/w",
        );
        assert.equal(
          left,
          ["git", "link"]
            .map(
              (n) =>
                `left /usr/local/bin/${n} alone, because weka didn't make it\n`,
            )
            .join(""),
        );
        assert.equal(readFileSync(join(bin, "git"), "utf8"), "own");
        install(root, {}, "/w");
        assert.deepEqual(commandsIn(root), ["git", "link"]);
      }));
  },
);
