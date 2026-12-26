/**
 * `weka exec` and `weka shell` against the real `docker` and `devcontainer`.
 * They run only with WEKA_REAL_CONTAINERS=1 (see CONTRIBUTING.md). The
 * container they create carries a label of its own, and only that is removed.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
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
import { screenAfter } from "../support/screen.mts";
import { inTerminal } from "../support/terminal.mts";
import { createRepoTemplate } from "../support/repo-template.mts";

const ENABLED = process.env["WEKA_REAL_CONTAINERS"] === "1";
const SKIP_REASON =
  "needs a real container engine; set WEKA_REAL_CONTAINERS=1 to run";

const IMAGE = "mcr.microsoft.com/devcontainers/base:ubuntu";

/**
 * A command that prints the arguments put after it, each followed by a NUL. It
 * uses sh's own printf, because the uutils one drops a `--`.
 */
const PRINT_WORDS = ["sh", "-c", 'printf "%s\\0" "$@"', "sh"];

/** The host's variables when the container is made. */
const HOST = { T_KEPT: "two\nlines $HOME 'x'", T_ONCE: "once" };

/** Runs docker, fails when it does, and returns its output. */
function docker(...args: string[]): string {
  const result = exec("docker", args, { timeoutMs: 300_000 });
  assert.ok(result.ok, `docker ${args.join(" ")}: ${result.stderr}`);
  return result.stdout;
}

describe(
  "weka exec and shell with real containers",
  { skip: ENABLED ? false : SKIP_REASON, timeout: 900_000 },
  () => {
    const slug = `it-${randomBytes(6).toString("hex")}`;
    let dir: string;
    let worktree: string;
    let repoLabel: string;

    const environment = (): NodeJS.ProcessEnv => ({
      ...isolatedGitEnv(),
      WEKA_STATE_DIR: join(dir, "state"),
    });

    const weka = (
      args: readonly string[],
      input = "",
      env: Record<string, string> = {},
    ) => {
      const result = spawnSync(process.execPath, [DIST_CLI, ...args], {
        cwd: worktree,
        env: { ...environment(), ...env },
        encoding: "utf8",
        input,
        timeout: 480_000,
      });
      return {
        status: result.status,
        stdout: result.stdout,
        stderr: result.stderr,
      };
    };

    before(() => {
      // A missing engine fails the tests here; it never skips them.
      docker("info");
      ensureBuilt();
      dir = makeTempDir("weka-real-");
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
      const config = {
        minimumVersion: "0.1.0",
        env: {
          KEPT: { fromHost: "T_KEPT" },
          LATER: { fromHost: "T_LATER", lifetime: "session" },
          LEVEL: { fromHost: "T_LEVEL", value: "a:b", lifetime: "session" },
          ONCE: { fromHost: "T_ONCE", lifetime: "setup" },
        },
        devcontainer: {
          image: IMAGE,
          remoteUser: "vscode",
          postCreateCommand:
            'printf "%s|%s|%s" "$KEPT" "$LEVEL" "$ONCE" > /tmp/setup',
        },
      };
      writeText(join(worktree, "weka.json"), JSON.stringify(config));
      const up = weka(["up"], "", HOST);
      assert.equal(up.status, 0, up.stderr);
    });

    after(() => {
      if (repoLabel !== undefined) {
        const ids = docker("ps", "-aq", "--filter", `label=${repoLabel}`);
        if (ids !== "") docker("rm", "-f", ...ids.split(/\r?\n/));
      }
      if (dir !== undefined) removeDir(dir);
    });

    const inside = (script: string, env: Record<string, string> = {}) => {
      const result = weka(["exec", "--", "sh", "-c", script], "", env);
      assert.equal(result.status, 0, result.stderr);
      return result.stdout;
    };

    it("gives variables from the host their lifetimes", () => {
      assert.equal(inside("cat /tmp/setup"), `${HOST.T_KEPT}|a:b|once`);
      const print =
        'printf "%s|%s|%s|%s|%s" "$KEPT" "${LATER-unset}" "$LEVEL" "${ONCE-unset}" "$WEKA_DEVCONTAINER"';
      assert.equal(inside(print, HOST), `${HOST.T_KEPT}|unset|a:b|unset|1`);
      assert.equal(
        inside(print, { T_LATER: "=now", T_LEVEL: "high" }),
        `${HOST.T_KEPT}|=now|high|unset|1`,
      );
    });

    it("exec runs as the remote user in the workspace, with stdin and streams", () => {
      assert.deepEqual(
        weka(
          ["exec", "--", "sh", "-c", "id -un; pwd; cat; echo err >&2; exit 42"],
          "input",
        ),
        {
          status: 42,
          stdout: `vscode\n/workspaces/${slug}\ninput`,
          stderr: "err\n",
        },
      );
    });

    it("exec passes hard arguments unchanged", () => {
      for (const args of [
        ["", "a b", 'a"&b', "%PATH%", "^x", "$HOME", "x\\", "é 😀", "'"],
        ["--", "-h", "--help", "--container-id", "007", "1e3", "help"],
        ["one\ntwo\n", "\r\n", "$1", "it's\n"],
      ]) {
        const result = weka(["exec", "--", ...PRINT_WORDS, ...args]);
        assert.equal(result.status, 0, result.stderr);
        assert.deepEqual(result.stdout.split("\0").slice(0, -1), args);
      }
      // The CLI has commands with these names too.
      assert.notEqual(weka(["exec", "--", "up", "help"]).status, 0);
    });

    it("shell history outlives the shell and the container", () => {
      const env = environment();
      const type = (shell: string, ...input: string[]): string =>
        inTerminal(`"${process.execPath}" "${DIST_CLI}" exec -- ${shell} -i`, {
          cwd: worktree,
          env,
          input: `${input.join("\n")}\n`,
        }).stdout;
      const shells = { bash: "history", zsh: "fc -l 1" };
      for (const shell of Object.keys(shells)) {
        type(shell, `echo kept-by-${shell}`, "kill -9 $$");
      }
      const rebuilt = weka(["up", "--rebuild", "--yes"]);
      assert.equal(rebuilt.status, 0, rebuilt.stderr);
      assert.doesNotMatch(rebuilt.stderr, /^warning:.*history/m);
      for (const [shell, list] of Object.entries(shells)) {
        assert.match(
          type(shell, list, "exit"),
          new RegExp(String.raw`\d\*? +echo kept-by-${shell}\r`),
        );
      }
    });

    it("shell runs the user's login shell", async () => {
      const id = docker("ps", "-q", "--filter", `label=${repoLabel}`);
      const setShell = (path: string): string =>
        docker("exec", "-u", "root", id, "usermod", "-s", path, "vscode");
      const script = 'echo "$0"; shopt -q login_shell && echo login; exit 3\n';
      const bash = weka(["shell"], script);
      assert.equal(bash.status, 3, bash.stderr);
      assert.match(bash.stdout, /bash\nlogin\n$/);

      const colours = inTerminal(
        `"${process.execPath}" "${DIST_CLI}" exec -- sh -c 'echo "$TERM $COLORTERM"'`,
        { cwd: worktree, env: { ...environment(), COLORTERM: "truecolor" } },
      );
      assert.match(colours.stdout, /xterm-256color truecolor/);

      // In a terminal, the title stays in the top row.
      const terminal = inTerminal(`"${process.execPath}" "${DIST_CLI}" shell`, {
        cwd: worktree,
        env: environment(),
        input: "exit\n",
      });
      assert.equal(terminal.status, 0, terminal.stdout);
      // script gives its terminal this size when it has none to copy. The
      // shell takes the title off the screen as it exits.
      const erased = "\x1b7\x1b[r\x1b[H\x1b[2K\x1b8";
      const atExit = await screenAfter(terminal.stdout, 24, 80);
      assert.ok(!atExit.screen.includes(` ${slug}`), atExit.screen.join("\n"));
      const [drawn = ""] = terminal.stdout.split(erased);
      const { screen } = await screenAfter(drawn, 24, 80);
      assert.equal(screen[0], ` ${slug}`, screen.join("\n"));
      const bars = screen.filter((line) => line === ` ${slug}`);
      assert.equal(bars.length, 1, screen.join("\n"));

      setShell("/bin/zsh");
      const zsh = weka(["shell"], 'echo "zsh $ZSH_VERSION"\n');
      assert.equal(zsh.status, 0, zsh.stderr);
      assert.match(zsh.stdout, /zsh \d/);

      // An account without a shell gets bash.
      setShell("/usr/sbin/nologin");
      const none = weka(["shell"], 'echo "$BASH_VERSION"\n');
      assert.equal(none.status, 0, none.stderr);
      assert.match(none.stdout, /^\d/m);
    });
  },
);
