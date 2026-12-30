/**
 * Commit signing and the GitHub login against the real `docker` and
 * `devcontainer`. They run only with WEKA_REAL_CONTAINERS=1 (see
 * CONTRIBUTING.md), and remove only the containers that carry the temporary
 * repository's own label. The keys and the token are made for the test.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";

import { LABEL_REPO } from "../../src/devcontainer-config.mts";
import { exec } from "../../src/exec.mts";
import { shortHash } from "../../src/names.mts";
import { canonicalPath } from "../../src/paths.mts";
import {
  DIST_CLI,
  FIXTURE_REPO,
  ensureBuilt,
  makeTempDir,
  removeDir,
  writeText,
} from "../e2e/helpers.mts";
import { isolatedGitEnv } from "../support/git-env.mts";
import { createRepoTemplate } from "../support/repo-template.mts";

const ENABLED = process.env["WEKA_REAL_CONTAINERS"] === "1";
const SKIP_REASON =
  "needs a real container engine; set WEKA_REAL_CONTAINERS=1 to run";

const IMAGE = "mcr.microsoft.com/devcontainers/base:ubuntu";
const EMAIL = "weka-tests@example.invalid";
const TOKEN = "weka-test-token";

describe(
  "git with real containers",
  { skip: ENABLED ? false : SKIP_REASON, timeout: 900_000 },
  () => {
    const slug = `it-${randomBytes(6).toString("hex")}`;
    let dir: string;
    let worktree: string;
    let repoLabel: string;

    const environment = (): NodeJS.ProcessEnv => ({
      ...isolatedGitEnv(),
      GIT_CONFIG_GLOBAL: join(dir, "gitconfig"),
      GIT_CONFIG_COUNT: "0",
      GNUPGHOME: join(dir, "gpg"),
      PATH: `${join(dir, "bin")}:${process.env["PATH"]}`,
      WEKA_STATE_DIR: join(dir, "state"),
    });

    /** Runs a program on the host, and fails the test unless it succeeds. */
    const run = (command: string, args: readonly string[]): string => {
      const options = { cwd: worktree, env: environment(), timeoutMs: 480_000 };
      const result = exec(command, args, options);
      assert.ok(result.ok, `${command} ${args.join(" ")}: ${result.stderr}`);
      return result.stdout;
    };

    const weka = (...args: string[]) => {
      const { status, stdout, stderr } = spawnSync(
        process.execPath,
        [DIST_CLI, ...args],
        {
          cwd: worktree,
          env: environment(),
          encoding: "utf8",
          timeout: 480_000,
        },
      );
      return { status, stdout, stderr };
    };

    const up = (): void => {
      const { status, stderr } = weka("up");
      assert.equal(status, 0, stderr);
      assert.doesNotMatch(stderr, /warning:.*git/);
    };

    const inside = (script: string): string => {
      const { status, stdout, stderr } = weka("exec", "--", "sh", "-c", script);
      assert.equal(status, 0, stderr);
      return stdout;
    };

    /** Host settings that sign everything. */
    const hostConfig = (signing: string): void => {
      const user = `[user]\n\tname = Host User\n\temail = ${EMAIL}\n`;
      const always = "[commit]\n\tgpgSign = true\n[tag]\n\tgpgSign = true\n";
      writeText(join(dir, "gitconfig"), `${user}${always}${signing}`);
    };

    before(() => {
      ensureBuilt();
      dir = makeTempDir("weka-real-");
      // The host's login, which a test changes as a refresh would.
      writeText(join(dir, "token"), TOKEN);
      const gh = join(dir, "bin", "gh");
      writeText(gh, `#!/bin/sh\ncat '${join(dir, "token")}'\n`);
      chmodSync(gh, 0o755);
      const template = createRepoTemplate({ fixture: FIXTURE_REPO });
      const { clone } = template.cloneTemplate(dir);
      template.dispose();
      repoLabel = `${LABEL_REPO}=${shortHash(canonicalPath(clone))}`;
      worktree = join(`${clone}.worktrees`, slug);
      const added = exec(
        "git",
        ["worktree", "add", "-q", "-b", slug, worktree],
        { cwd: clone, env: isolatedGitEnv() },
      );
      assert.ok(added.ok, added.stderr);
      writeText(
        join(worktree, "weka.json"),
        JSON.stringify({
          minimumVersion: "0.1.0",
          devcontainer: { image: IMAGE, remoteUser: "vscode" },
        }),
      );

      const key = join(dir, "key");
      run("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", key]);
      const allowed = join(dir, "allowed");
      const publicKey = readFileSync(`${key}.pub`, "utf8");
      writeText(allowed, `${EMAIL} ${publicKey}`);
      hostConfig(
        `[user]\n\tsigningKey = ${key}\n[gpg]\n\tformat = ssh\n[gpg "ssh"]\n\tallowedSignersFile = ${allowed}\n`,
      );
      // The container's user can only have the host user's id when that isn't root.
      if (process.getuid?.() === 0)
        run("chmod", ["-R", "a+rwX", dirname(clone)]);
      run("chmod", ["600", key]);
      up();
    });

    after(() => {
      const filter = ["ps", "-aq", "--filter", `label=${repoLabel}`];
      const ids = exec("docker", filter).stdout;
      if (ids !== "") exec("docker", ["rm", "-f", ...ids.split(/\r?\n/)]);
      if (dir !== undefined) {
        exec("gpgconf", ["--kill", "all"], { env: environment() });
        removeDir(dir);
      }
    });

    it("signs with the host's SSH key, as the host's user", () => {
      inside(
        "git commit -q --allow-empty -m one && git tag -a signed -m signed",
      );
      run("git", ["verify-commit", "HEAD"]);
      run("git", ["verify-tag", "signed"]);
      const log = run("git", ["log", "-1", "--format=%an <%ae> %G?"]);
      assert.equal(log, `Host User <${EMAIL}> G`);
    });

    it("signs commits made at the same time", () => {
      inside(
        'tree=$(git write-tree); for i in 1 2 3 4 5; do (git commit-tree -S "$tree" -m "$i" > "/tmp/c$i") & done; wait',
      );
      const commits = inside("cat /tmp/c[1-5]").trim().split("\n");
      assert.equal(new Set(commits).size, 5);
      for (const commit of commits) run("git", ["verify-commit", commit]);
    });

    it("signs for no user but the dev container's", () => {
      const filter = ["ps", "-q", "--filter", `label=${repoLabel}`];
      const id = run("docker", filter);
      const commit = ["git", "commit", "--allow-empty", "-m", "as root"];
      const args = ["exec", "-u", "0", "-w", `/workspaces/${slug}`, id];
      // Without the check, the script would wait for an answer for good.
      const options = { cwd: worktree, timeoutMs: 60_000 };
      const result = exec("docker", [...args, ...commit], options);
      assert.equal(result.ok, false);
      assert.match(result.stderr, /only the dev container's user can sign/);
    });

    it("signs nothing but commits and tags", () => {
      const { status, stderr } = weka(
        "exec",
        "--",
        "sh",
        "-c",
        "echo text > /tmp/text; /etc/weka/sign -Y sign -n git -f key /tmp/text",
      );
      assert.notEqual(status, 0);
      assert.match(stderr, /couldn't sign: only commits and tags/);
      assert.equal(inside("ls /etc/weka/signing").includes("job."), false);
    });

    it("signs again after the background process stopped", () => {
      inside('kill "$(cat /etc/weka/signing/pid)"');
      const commit = "git commit -q --allow-empty -m again";
      // The first command starts it, which can take longer than the command.
      weka("exec", "true");
      const { status, stderr } = weka("exec", "--", "sh", "-c", commit);
      assert.equal(status, 0, stderr);
      run("git", ["verify-commit", "HEAD"]);
    });

    it("signs with the host's GPG key after its settings change", () => {
      mkdirSync(join(dir, "gpg"), { mode: 0o700 });
      const make = [
        "--batch",
        "--passphrase",
        "",
        "--quick-gen-key",
        `Host User <${EMAIL}>`,
      ];
      run("gpg", make);
      hostConfig("");
      up();
      inside("git commit -q --allow-empty -m gpg");
      run("git", ["verify-commit", "HEAD"]);
    });

    it("gives a running process the token that the host has now", () => {
      const root = [
        "exec",
        "-u",
        "0",
        run("docker", ["ps", "-q", "--filter", `label=${repoLabel}`]),
      ];
      const fake = `printf '#!/bin/sh\\nprintf %%s "$GH_TOKEN"\\n' > /usr/local/bin/gh; chmod 755 /usr/local/bin/gh`;
      run("docker", [...root, "sh", "-c", fake]);
      // As VS Code does, with a helper that only has the old token.
      const stale = "!f() { echo username=vscode; echo password=stale; }; f";
      const system = ["git", "config", "--system", "credential.helper", stale];
      run("docker", [...root, ...system]);
      up();
      writeText(join(dir, "token"), "weka-new-token");
      // As in a shell that started before the refresh.
      const old = `export GH_TOKEN=${TOKEN} WEKA_GH_TOKEN=${TOKEN};`;
      assert.equal(inside(`${old} gh`), "weka-new-token");
      const filled = inside(
        `${old} printf 'protocol=https\\nhost=github.com\\n\\n' | GIT_TERMINAL_PROMPT=0 git credential fill`,
      );
      assert.match(filled, /^password=weka-new-token$/m);
      // As in a VS Code that got no token.
      const none = "export GH_TOKEN= WEKA_GH_TOKEN=;";
      assert.equal(inside(`${none} gh`), "weka-new-token");
      const unforwarded = inside(
        `${none} printf 'protocol=https\\nhost=github.com\\n\\n' | GIT_TERMINAL_PROMPT=0 git credential fill`,
      );
      assert.match(unforwarded, /^password=weka-new-token$/m);
      const variables = [`GH_TOKEN=${TOKEN}`, `WEKA_GH_TOKEN=${TOKEN}`];
      const asRoot = variables.flatMap((variable) => ["-e", variable]);
      const args = ["exec", ...asRoot, "-u", "0", root.at(-1)!, "gh"];
      // Root isn't this container's user, so it keeps the token that it has.
      assert.equal(run("docker", args), TOKEN);
      writeText(join(dir, "token"), TOKEN);
    });

    it("gives gh and git the GitHub login, and keeps it out of files", () => {
      assert.equal(inside("printenv GH_TOKEN").trim(), TOKEN);
      const filled = inside(
        "printf 'protocol=https\\nhost=github.com\\n\\n' | GIT_TERMINAL_PROMPT=0 git credential fill",
      );
      assert.match(filled, new RegExp(`^password=${TOKEN}$`, "m"));
      assert.equal(
        inside("git ls-remote --get-url git@github.com:a/b.git").trim(),
        "https://github.com/a/b.git",
      );
      const id = exec("docker", ["ps", "-q", "--filter", `label=${repoLabel}`]);
      assert.equal(
        run("docker", ["inspect", id.stdout]).includes(TOKEN),
        false,
      );
      const written = readFileSync(
        join(worktree, ".devcontainer", "devcontainer.json"),
        "utf8",
      );
      assert.equal(written.includes(TOKEN), false);
    });
  },
);
