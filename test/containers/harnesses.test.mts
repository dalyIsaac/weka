/**
 * Harnesses against the real `docker` and `devcontainer`. They run only with
 * WEKA_REAL_CONTAINERS=1 (see CONTRIBUTING.md), and remove only the containers
 * and the volume that carry the temporary repository's own label. A script
 * stands in for Claude Code, which needs an account.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { after, before, describe, it } from "node:test";

import { LABEL_REPO } from "../../src/devcontainer-config.mts";
import { exec } from "../../src/exec.mts";
import { CREDENTIAL_HELPER } from "../../src/github.mts";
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
const SERVICE = {
  services: { app: { image: IMAGE, command: "sleep infinity", init: true } },
};

function docker(...args: string[]): string {
  const result = exec("docker", args, { timeoutMs: 300_000 });
  assert.ok(result.ok, `docker ${args.join(" ")}: ${result.stderr}`);
  return result.stdout;
}

function lines(text: string): string[] {
  return text === "" ? [] : text.split(/\r?\n/);
}

const HARNESSES = {
  // Shows what Claude Code would find.
  claude: [
    "sh",
    "-c",
    'echo "token=$CLAUDE_CODE_OAUTH_TOKEN"; cat "$CLAUDE_CONFIG_DIR/.claude.json"',
  ],
  other: {
    command: ["./tool.sh", "first"],
    env: ["OTHER_KEY"],
    copy: ["~/.config/other"],
    persist: ["~/.local/share/other"],
  },
  missing: ["weka-no-such-program"],
};

describe(
  "harnesses with real containers",
  { skip: ENABLED ? false : SKIP_REASON, timeout: 900_000 },
  () => {
    const id = randomBytes(6).toString("hex");
    let dir: string;
    let home: string;
    let clone: string;
    let repoLabel: string;

    const weka = (
      worktree: string,
      args: readonly string[],
      env: Record<string, string> = {},
    ) => {
      const result = spawnSync(process.execPath, [DIST_CLI, ...args], {
        cwd: worktree,
        env: {
          ...isolatedGitEnv(),
          HOME: home,
          // Rootless Podman would keep its images and settings in the new home.
          XDG_DATA_HOME:
            process.env["XDG_DATA_HOME"] ?? join(homedir(), ".local/share"),
          XDG_CONFIG_HOME:
            process.env["XDG_CONFIG_HOME"] ?? join(homedir(), ".config"),
          CLAUDE_CONFIG_DIR: "",
          CLAUDE_CODE_OAUTH_TOKEN: "",
          WEKA_CLAUDE_CODE_OAUTH_TOKEN: "",
          WEKA_STATE_DIR: join(dir, "state"),
          ...env,
        },
        encoding: "utf8",
        timeout: 480_000,
      });
      const { status, stdout, stderr } = result;
      return { status, stdout, stderr };
    };

    /** Runs weka and fails the test unless it succeeds without a warning. */
    const ok = (...args: Parameters<typeof weka>): string => {
      const { status, stdout, stderr } = weka(...args);
      assert.equal(status, 0, stderr);
      assert.doesNotMatch(stderr, /^warning:/m);
      return stdout;
    };

    const inside = (worktree: string, script: string): string =>
      ok(worktree, ["exec", "--", "sh", "-c", script]);

    /** A worktree with its own weka.json. */
    const addWorktree = (
      name: string,
      devcontainer: Record<string, unknown>,
    ): string => {
      const worktree = join(`${clone}.worktrees`, `${name}-${id}`);
      const added = exec(
        "git",
        ["worktree", "add", "-q", "-b", `${name}-${id}`, worktree],
        { cwd: clone, env: isolatedGitEnv() },
      );
      assert.ok(added.ok, added.stderr);
      writeText(
        join(worktree, "weka.json"),
        JSON.stringify({
          minimumVersion: "0.1.0",
          harnesses: HARNESSES,
          devcontainer: { remoteUser: "vscode", ...devcontainer },
        }),
      );
      writeText(
        join(worktree, "tool.sh"),
        '#!/bin/sh\necho "$OTHER_KEY|$*"\ncat ~/.config/other/a.txt\nexit 7\n',
      );
      const chmod = exec("chmod", ["+x", join(worktree, "tool.sh")]);
      assert.ok(chmod.ok, chmod.stderr);
      return worktree;
    };

    before(() => {
      // A missing engine fails the tests here; it never skips them.
      docker("info");
      ensureBuilt();
      dir = makeTempDir("weka-real-");
      home = join(dir, "home");
      const template = createRepoTemplate({ fixture: FIXTURE_REPO });
      ({ clone } = template.cloneTemplate(dir));
      template.dispose();
      repoLabel = `${LABEL_REPO}=${shortHash(canonicalPath(clone))}`;
      const files = {
        ".claude/settings.json":
          '{"model":"m","env":{"KEY":"secret","AWS_REGION":"r"}}',
        ".claude/CLAUDE.md": "from the host",
        ".claude/skills/a/SKILL.md": "a skill",
        ".claude/.credentials.json": "secret",
        ".claude.json": JSON.stringify({
          oauthAccount: "secret",
          mcpServers: { docs: { type: "http", url: "https://example.com" } },
        }),
        ".config/other/a.txt": "other settings\n",
      };
      for (const [path, text] of Object.entries(files)) {
        writeText(join(home, path), text);
      }
    });

    after(() => {
      if (repoLabel !== undefined) {
        const filter = ["--filter", `label=${repoLabel}`];
        const containers = lines(docker("ps", "-aq", ...filter));
        if (containers.length > 0) docker("rm", "-f", ...containers);
        const volumes = lines(docker("volume", "ls", "-q", ...filter));
        if (volumes.length > 0) docker("volume", "rm", ...volumes);
      }
      if (dir !== undefined) removeDir(dir);
    });

    it("skip Claude Code's login screen with a token that was set after weka up", () => {
      const one = addWorktree("one", { image: IMAGE });
      ok(one, ["up"]);
      const state = "~/.claude/.claude.json";
      assert.doesNotMatch(inside(one, `cat ${state}`), /hasCompleted/);
      const [line, ...rest] = ok(one, ["claude"], {
        CLAUDE_CODE_OAUTH_TOKEN: "late",
      }).split("\n");
      assert.equal(line, "token=late");
      assert.deepEqual(JSON.parse(rest.join("\n")), {
        mcpServers: { docs: { type: "http", url: "https://example.com" } },
        projects: {
          [`/workspaces/${basename(one)}`]: { hasTrustDialogAccepted: true },
        },
        hasCompletedOnboarding: true,
      });
      assert.equal(inside(one, `stat -c %U:%a ${state}`), "vscode:600\n");
      // The next test starts it again, without this.
      inside(one, `rm ${state}`);
      ok(one, ["down"]);
    });

    it("start the container, and get the token, settings and arguments", () => {
      const one = join(`${clone}.worktrees`, `one-${id}`);
      const token = { CLAUDE_CODE_OAUTH_TOKEN: "token-1" };
      const first = weka(one, ["claude"], token);
      assert.equal(first.status, 0, first.stderr);
      assert.doesNotMatch(first.stderr, /^warning:/m);
      const [line, ...state] = first.stdout.split("\n");
      assert.equal(line, "token=token-1");
      assert.deepEqual(JSON.parse(state.join("\n")), {
        mcpServers: { docs: { type: "http", url: "https://example.com" } },
        projects: {
          [`/workspaces/${basename(one)}`]: { hasTrustDialogAccepted: true },
        },
        hasCompletedOnboarding: true,
      });

      // A new token needs no new container, and works in other commands too.
      const next = { CLAUDE_CODE_OAUTH_TOKEN: "token-2" };
      const print = ["exec", "--", "printenv", "CLAUDE_CODE_OAUTH_TOKEN"];
      assert.equal(ok(one, print, next), "token-2\n");
      const own = { WEKA_CLAUDE_CODE_OAUTH_TOKEN: "token-3" };
      assert.equal(ok(one, print, own), "token-3\n");
      const container = docker("ps", "-q", "--filter", `label=${repoLabel}`);
      assert.doesNotMatch(docker("inspect", container), /token-[123]/);

      const other = weka(one, ["other", "--", "a b", "--help"], {
        OTHER_KEY: "key",
      });
      assert.equal(other.status, 7, other.stderr);
      assert.equal(other.stdout, "key|first a b --help\nother settings\n");

      const missing = weka(one, ["missing"]);
      assert.equal(missing.status, 127);
      assert.match(
        missing.stderr,
        /'weka-no-such-program' isn't in the dev container/,
      );
      assert.equal(
        inside(
          one,
          "cat ~/.claude/settings.json ~/.claude/CLAUDE.md ~/.claude/skills/a/SKILL.md; ls -A /weka/home ~/.claude; stat -c %U ~/.claude/settings.json",
        ).replaceAll(/\s+/g, " "),
        '{ "model": "m", "env": { "AWS_REGION": "r" } } from the hosta skill/home/vscode/.claude: .claude.json CLAUDE.md settings.json skills /weka/home: .claude .local vscode ',
      );
    });

    it("undo the container's changes to settings on the next start, and keep the rest", () => {
      const one = join(`${clone}.worktrees`, `one-${id}`);
      const token = { CLAUDE_CODE_OAUTH_TOKEN: "token" };
      inside(
        one,
        "cd ~/.claude && echo '{\"hooks\":{}}' > settings.json && echo x > skills/planted && mkdir agents && echo x > agents/planted && echo kept > history && echo kept > ~/.local/share/other/data",
      );
      ok(one, ["down"]);
      ok(one, ["up"], token);
      assert.equal(
        inside(
          one,
          "cd ~/.claude && cat settings.json history ~/.local/share/other/data && ls -d skills/planted agents 2>/dev/null || true",
        ).replaceAll(/\s+/g, " "),
        '{ "model": "m", "env": { "AWS_REGION": "r" } } kept kept ',
      );

      // A new container has the same folders.
      ok(one, ["up", "--rebuild", "--yes"], token);
      assert.equal(inside(one, "cat ~/.claude/history"), "kept\n");
    });

    it("share the folders with a Compose worktree, whose removal keeps them", () => {
      const one = join(`${clone}.worktrees`, `one-${id}`);
      const two = addWorktree("two", {
        dockerComposeFile: "compose.yml",
        service: "app",
        workspaceFolder: "/workspaces/two",
      });
      writeText(
        join(two, ".devcontainer", "compose.yml"),
        JSON.stringify(SERVICE),
      );
      ok(two, ["up"], { CLAUDE_CODE_OAUTH_TOKEN: "token" });
      assert.equal(inside(two, "cat ~/.claude/history"), "kept\n");
      // Compose would expand the variables in it.
      const [name, helper] = CREDENTIAL_HELPER;
      assert.equal(inside(two, `git config --get ${name}`).trimEnd(), helper);
      ok(clone, ["rm", `two-${id}`, "--force", "--yes"]);
      assert.equal(inside(one, "cat ~/.claude/history"), "kept\n");
    });
  },
);
