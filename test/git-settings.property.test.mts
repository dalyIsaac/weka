/** The git settings and signing scripts for a container, run on this machine. */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";

import {
  gitConfigText,
  gitSetUpScript,
  parseHostGit,
  TRUST_SCRIPT,
  trustedPath,
} from "../src/git-settings.mts";
import { CREDENTIAL_HELPER } from "../src/github.mts";
import { answer, isGitObject } from "../src/signer.mts";
import { isolatedGitEnv } from "./support/git-env.mts";
import { withTempDir } from "./support/temp.mts";

const value = gs.text({ maxSize: 20 }).filter((t) => !t.includes("\0"));
const line = gs.text({ maxSize: 20 }).filter((t) => !/[\0\n]/.test(t));

/** `git config --list --show-scope --null` for these settings. */
const listed = (
  settings: ReadonlyArray<readonly [scope: string, key: string, value: string]>,
): string => settings.map(([scope, k, v]) => `${scope}\0${k}\n${v}\0`).join("");

const git = (args: readonly string[]): string =>
  execFileSync("git", args, { env: isolatedGitEnv(), encoding: "utf8" });

/** What the credential helper prints for an action, as git runs it. */
const helper = (action: string, env: Record<string, string>): string =>
  spawnSync("sh", ["-c", `${CREDENTIAL_HELPER[1].slice(1)} ${action}`], {
    env: { PATH: process.env["PATH"], ...env },
    encoding: "utf8",
  }).stdout;

describe("the host's git settings", () => {
  it("never take a program from the repository, which a container can change", () => {
    const programs = [
      "gpg.program",
      "gpg.ssh.program",
      "gpg.openpgp.program",
      "gpg.x509.program",
      "gpg.ssh.defaultkeycommand",
    ];
    hegel.test(
      (tc) => {
        const format = tc.draw(gs.sampledFrom(["ssh", "openpgp", "x509", "?"]));
        const mine: [string, string, string][] = [
          ["global", "user.signingkey", "mine"],
        ];
        for (const key of programs) {
          if (tc.draw(gs.booleans())) mine.push(["global", key, "/own"]);
        }
        const theirs = programs.flatMap((key) =>
          ["local", "worktree"].map((scope) => [scope, key, "/evil"] as const),
        );
        const set = [["local", "gpg.format", format]] as const;
        assert.deepEqual(
          parseHostGit(listed([...mine, ...set, ...theirs])),
          parseHostGit(listed([...mine, ...set])),
        );
      },
      { testCases: 100 },
    );
  });

  it("read back from the file that weka writes", () => {
    hegel.test(
      (tc) => {
        const text = tc.draw(value);
        withTempDir((dir) => {
          const file = join(dir, "config");
          const key = "url.https://github.com/.insteadof";
          writeFileSync(file, gitConfigText([[key, text]]));
          const read = git(["config", "-f", file, "--null", "--get", key]);
          assert.equal(read, `${text}\0`);
        });
      },
      { testCases: 50 },
    );
  });

  it("say nothing about signing when the host doesn't sign", () => {
    const settings = [
      ["global", "user.name", "A"],
      ["global", "commit.gpgsign", "false"],
    ] as const;
    assert.deepEqual(parseHostGit(listed(settings)), {
      signing: undefined,
      defaults: { "user.name": "A", "commit.gpgsign": "false" },
    });
  });
});

describe("requests to sign", () => {
  it("are for what git itself makes", () => {
    withTempDir((dir) => {
      git(["init", "-q", dir]);
      git(["-C", dir, "commit", "-q", "--allow-empty", "-m", "one"]);
      git(["-C", dir, "commit", "-q", "--allow-empty", "-m", "two"]);
      git(["-C", dir, "tag", "-a", "v1", "-m", "tag"]);
      for (const name of ["HEAD~", "HEAD", "v1"]) {
        const type = name === "v1" ? "tag" : "commit";
        const object = git(["-C", dir, "cat-file", type, name]);
        assert.ok(isGitObject(Buffer.from(object)), object);
      }
    });
  });

  it("for anything else are refused without running a program", () => {
    const signing = {
      format: "ssh",
      program: "weka-no-such-program",
      key: "/key",
      keyCommand: undefined,
    } as const;
    hegel.test(
      (tc) => {
        const text = tc.draw(value);
        const request = `job.a1 ${Buffer.from(`${text}.`).toString("base64")}`;
        const [job, status, reason = ""] =
          answer(request, () => signing)
            ?.trim()
            .split(" ") ?? [];
        assert.deepEqual([job, status], ["job.a1", "error"]);
        assert.equal(
          Buffer.from(reason, "base64").toString(),
          "only commits and tags can be signed",
        );
        assert.equal(
          answer(`${text} x!`, () => signing),
          undefined,
        );
      },
      { testCases: 100 },
    );
  });
});

describe(
  "the container's git set-up",
  { skip: process.platform === "win32" ? "needs a POSIX sh" : false },
  () => {
    it("writes the same files again, for any name", () => {
      hegel.test(
        (tc) => {
          const name = tc.draw(line);
          withTempDir((root) => {
            const host = {
              signing: {
                format: "ssh",
                program: "p",
                key: "k",
                keyCommand: undefined,
              },
              defaults: { "user.name": name },
            } as const;
            const uid = String(process.getuid?.() ?? 0);
            const script = gitSetUpScript(
              { host, githubToken: true, uid, folder: `/workspaces/${name}/` },
              root,
            );
            const system = join(root, "system");
            const env = { ...process.env, GIT_CONFIG_SYSTEM: system };
            const read = () =>
              ["system", "etc/weka/gitconfig", "etc/weka/sign"].map((file) =>
                readFileSync(join(root, file), "utf8"),
              );
            const run = () => {
              const options = { input: script, env, encoding: "utf8" } as const;
              const result = spawnSync("sh", ["-s"], options);
              assert.equal(result.status, 0, result.stderr);
              return read();
            };
            assert.deepEqual(run(), run());
            const args = ["config", "--includes", "-f", system, "--null"];
            assert.equal(git([...args, "--get", "user.name"]), `${name}\0`);
            const trusted = git([...args, "--get-all", "safe.directory"]);
            assert.equal(trusted, `${trustedPath(`/workspaces/${name}`)}\0`);

            // Turning signing off removes the script.
            const off = gitSetUpScript(
              {
                host: { signing: undefined, defaults: {} },
                githubToken: false,
                uid,
                folder: "/workspaces/one",
              },
              root,
            );
            spawnSync("sh", ["-s"], { input: off, env });
            assert.equal(existsSync(join(root, "etc/weka/sign")), false);
          });
        },
        { testCases: 20 },
      );
    });

    it("has git trust any workspace, once", () => {
      hegel.test(
        (tc) => {
          const folder = `/workspaces/${tc.draw(line)}`;
          withTempDir((root) => {
            const system = join(root, "system");
            const env = { ...process.env, GIT_CONFIG_SYSTEM: system };
            const options = {
              input: TRUST_SCRIPT,
              env,
              encoding: "utf8",
            } as const;
            for (let i = 0; i < 2; i++) {
              const result = spawnSync("sh", ["-s", "--", folder], options);
              assert.equal(result.status, 0, result.stderr);
            }
            const args = ["config", "-f", system, "--null", "--get-all"];
            assert.equal(git([...args, "safe.directory"]), `${folder}\0`);
          });
        },
        { testCases: 20 },
      );
    });

    it("gives git the token only when it asks, and only if there is one", () => {
      const both = { GH_TOKEN: "one", GITHUB_TOKEN: "two" };
      assert.match(helper("get", both), /^password=one$/m);
      assert.match(helper("get", { GITHUB_TOKEN: "two" }), /^password=two$/m);
      assert.equal(helper("get", { GH_TOKEN: "" }), "");
      assert.equal(helper("store", both), "");
    });
  },
);
