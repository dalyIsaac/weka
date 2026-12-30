/** The git settings and signing scripts for a container, run on this machine. */
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { once } from "node:events";
import { text as readAll } from "node:stream/consumers";
import { setTimeout } from "node:timers/promises";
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
import { withTempDir, withTempDirAsync } from "./support/temp.mts";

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

describe("requests for the GitHub token", () => {
  const request = `job.a1 ${Buffer.from("weka github-token\n").toString("base64")}`;
  const reply = (token?: () => string) => {
    const [, status, body = ""] =
      answer(request, () => undefined, token)
        ?.trim()
        .split(" ") ?? [];
    return [status, Buffer.from(body, "base64").toString()];
  };

  it("get the current one, only when the login is forwarded", () => {
    assert.deepEqual(
      reply(() => "new"),
      ["ok", "new"],
    );
    assert.equal(reply(() => "")[0], "error");
    assert.equal(reply()[0], "error");
  });
});

/** Runs the container's scripts on this machine, with a `gh` that prints its token. */
async function withContainerGh(
  test: (
    gh: (env: Record<string, string>, args?: string[]) => Promise<string>,
    root: string,
  ) => Promise<void>,
): Promise<void> {
  await withTempDirAsync(async (root) => {
    const bin = join(root, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "gh"), '#!/bin/sh\nprintf %s "$GH_TOKEN"\n');
    chmodSync(join(bin, "gh"), 0o755);
    const env = {
      PATH: `${bin}:${process.env["PATH"]}`,
      GIT_CONFIG_SYSTEM: join(root, "system"),
      // So that no login of this machine's user counts.
      HOME: root,
    };
    const script = gitSetUpScript(
      {
        host: { signing: undefined, defaults: {} },
        githubToken: true,
        githubLogin: true,
        uid: String(process.getuid?.() ?? 0),
        folder: "/workspaces/one",
      },
      root,
    );
    // Twice, which must not take weka's own script for the real `gh`.
    for (let i = 0; i < 2; i++) {
      const set = spawnSync("sh", ["-s"], { input: script, env });
      assert.equal(set.status, 0, String(set.stderr));
    }
    symlinkSync(join(bin, "gh"), join(root, "gh"));
    const relay = spawn("sh", [join(root, "etc/weka/sign-relay"), "replace"]);
    relay.stdout.setEncoding("latin1").on("data", (chunk: string) => {
      for (const request of chunk.split("\n").filter(Boolean)) {
        const reply = answer(
          request,
          () => undefined,
          () => "new",
        );
        if (reply !== undefined) relay.stdin.write(reply);
      }
    });
    try {
      const pid = join(root, "etc/weka/signing/pid");
      for (
        let i = 0;
        !existsSync(pid) || readFileSync(pid, "utf8") === "";
        i++
      ) {
        assert.ok(i < 500, "the relay didn't start");
        // oxlint-disable-next-line no-await-in-loop -- it polls until the relay is up
        await setTimeout(20);
      }
      await test(async (extra, args = []) => {
        // Through a link, as some PATHs have it.
        const child = spawn(join(root, "gh"), args, {
          env: { ...env, ...extra },
          timeout: 10_000,
        });
        return await readAll(child.stdout);
      }, root);
    } finally {
      const closed = once(relay, "close");
      relay.stdin.end();
      await closed;
    }
  });
}

describe(
  "the container's gh",
  {
    skip: process.platform === "linux" ? false : "needs /proc",
    timeout: 60_000,
  },
  () => {
    it("gets a fresh token in place of the forwarded one, and keeps any other", () =>
      withContainerGh(async (gh) => {
        const forwarded = { GH_TOKEN: "old", WEKA_GH_TOKEN: "old" };
        assert.equal(await gh(forwarded), "new");
        assert.equal(await gh({ ...forwarded, GH_TOKEN: "own" }), "own");
        assert.equal(await gh({ GH_TOKEN: "own" }), "own");
        // Left unset, so that nothing under it takes it for the forwarded one.
        assert.equal(await gh({ GITHUB_TOKEN: "own" }), "");
      }));

    it("gets the token without one, as in a VS Code that got none", () =>
      withContainerGh(async (gh) => {
        assert.equal(await gh({}), "new");
        // As `${localEnv:...}` leaves them.
        assert.equal(await gh({ GH_TOKEN: "", WEKA_GH_TOKEN: "" }), "new");
        assert.equal(await gh({}, ["auth", "login"]), "");
        const flagged = ["auth", "--hostname", "github.com", "login"];
        assert.equal(await gh({}, flagged), "");
        assert.equal(await gh({}, ["auth", "status"]), "new");
      }));

    it("gets the token with settings, or a login for another host", () =>
      withContainerGh(async (gh, root) => {
        const folder = join(root, ".config/gh");
        mkdirSync(folder, { recursive: true });
        for (const hosts of [
          "github.com:\n    git_protocol: ssh\n",
          "ghe.example.com:\n    oauth_token: own\n",
          "github.com:\n    git_protocol: ssh\nghe.example.com:\n    user: me\n",
        ]) {
          writeFileSync(join(folder, "hosts.yml"), hosts);
          // oxlint-disable-next-line no-await-in-loop -- one relay serves them in turn
          assert.equal(await gh({}), "new", hosts);
        }
      }));

    it("leaves a login that was made in the container", () =>
      withContainerGh(async (gh, root) => {
        for (const [folder, env] of [
          [join(root, ".config/gh"), {}],
          [join(root, "xdg/gh"), { XDG_CONFIG_HOME: join(root, "xdg") }],
          [join(root, "own"), { GH_CONFIG_DIR: join(root, "own") }],
        ] as const) {
          mkdirSync(folder, { recursive: true });
          // With the token in the file, and in a keyring.
          for (const login of ["oauth_token: own", "user: me"]) {
            const hosts = `github.com:\n    ${login}\n`;
            writeFileSync(join(folder, "hosts.yml"), hosts);
            // oxlint-disable-next-line no-await-in-loop -- one relay serves them in turn
            assert.equal(await gh(env), "");
          }
          for (const hosts of [
            // `gh` would send the token to it too.
            "acme.ghe.com:\n    user: me\n",
            // As edited by hand.
            '"github.com":\n    "user": me\n',
            "'github.com':\n    user: me\n",
            "github.com:\n# mine\n    user: me\n",
            "github.com:\r\n\r\n    user: me\r\n",
            "github.com: {git_protocol: ssh, user: me}\n",
          ]) {
            writeFileSync(join(folder, "hosts.yml"), hosts);
            // oxlint-disable-next-line no-await-in-loop -- one relay serves them in turn
            assert.equal(await gh(env), "", hosts);
          }
          rmSync(join(folder, "hosts.yml"));
        }
      }));

    it(
      "leaves a login in a file that it can't read",
      { skip: process.getuid?.() === 0 ? "root can read any file" : false },
      () =>
        withContainerGh(async (gh, root) => {
          mkdirSync(join(root, ".config/gh"), { recursive: true });
          writeFileSync(join(root, ".config/gh/hosts.yml"), "", { mode: 0 });
          assert.equal(await gh({}), "");
        }),
    );

    it("leaves a login that it can't check for, without awk", () =>
      withContainerGh(async (gh, root) => {
        // As a shell exits when it finds no such program.
        writeFileSync(join(root, "bin/awk"), "#!/bin/sh\nexit 127\n", {
          mode: 0o755,
        });
        // Without a file, there is no login to check for.
        assert.equal(await gh({}), "new");
        mkdirSync(join(root, ".config/gh"), { recursive: true });
        writeFileSync(
          join(root, ".config/gh/hosts.yml"),
          "github.com:\n    user: me\n",
        );
        assert.equal(await gh({}), "");
      }));

    it("still runs after a set-up without the login", () =>
      withContainerGh(async (gh, root) => {
        rmSync(join(root, "etc/weka/github-token"));
        assert.equal(
          await gh({ GH_TOKEN: "old", WEKA_GH_TOKEN: "old" }),
          "old",
        );
      }));
  },
);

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
              {
                host,
                githubToken: true,
                githubLogin: false,
                uid,
                folder: `/workspaces/${name}/`,
              },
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
                githubLogin: false,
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

    it("has git ask weka's helper first, and the others without a token", () => {
      hegel.test(
        (tc) => {
          // As VS Code writes them: for every host, and before or after the set-up.
          const places = gs.sampledFrom(["before", "after"] as const);
          const place = tc.draw(places);
          const times = tc.draw(gs.integers({ minValue: 1, maxValue: 3 }));
          const token = tc.draw(gs.booleans());
          const bom = tc.draw(gs.booleans());
          const linked = process.platform !== "win32" && tc.draw(gs.booleans());
          withTempDir((root) => {
            const system = join(root, "system");
            const real = linked ? join(root, "real") : system;
            writeFileSync(
              real,
              `${bom ? "\uFEFF" : ""}[user]\n\tname = kept\n`,
            );
            chmodSync(real, 0o640);
            if (linked) symlinkSync(real, system);
            const env = {
              ...isolatedGitEnv(),
              GIT_CONFIG_SYSTEM: system,
              GIT_CONFIG_NOSYSTEM: "0",
            };
            const addOther = () =>
              execFileSync(
                "git",
                [
                  "config",
                  "--system",
                  "credential.helper",
                  "!f() { echo username=other; echo password=other; }; f",
                ],
                { env },
              );
            if (place === "before") addOther();
            const script = gitSetUpScript(
              {
                host: { signing: undefined, defaults: {} },
                githubToken: true,
                githubLogin: false,
                uid: String(process.getuid?.() ?? 0),
                folder: "/workspaces/one",
              },
              root,
            );
            for (let i = 0; i < times; i++) {
              const set = spawnSync("sh", ["-s"], { input: script, env });
              assert.equal(set.status, 0, String(set.stderr));
              // As another tool might, which puts weka's include second.
              const written = readFileSync(system, "utf8");
              writeFileSync(system, `# mine\n${written}`);
            }
            if (place === "after") addOther();
            const filled = execFileSync("git", ["credential", "fill"], {
              env: { ...env, ...(token && { GH_TOKEN: "weka" }) },
              input: "protocol=https\nhost=github.com\n\n",
              encoding: "utf8",
            });
            assert.match(
              filled,
              token ? /^password=weka$/m : /^password=other$/m,
            );
            const written = readFileSync(system, "utf8");
            assert.equal(written.split("gitconfig-login").length, 2, written);
            const name = ["config", "--system", "user.name"];
            const kept = execFileSync("git", name, { env, encoding: "utf8" });
            assert.equal(kept, "kept\n");
            assert.equal(statSync(real).mode & 0o777, 0o640);
            assert.equal(lstatSync(system).isSymbolicLink(), linked);
            assert.equal(existsSync(`${real}.lock`), false);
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
