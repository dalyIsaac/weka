import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, realpathSync } from "node:fs";
import { delimiter, join } from "node:path";
import { after, before, describe, it } from "node:test";

import { makeFakeDocker } from "../support/fake-docker.mts";
import { isolatedGitEnv } from "../support/git-env.mts";
import {
  createRepoTemplate,
  type RepoTemplate,
} from "../support/repo-template.mts";
import { KEYS, openTerminal, type Terminal } from "../support/terminal.mts";
import {
  DIST_CLI,
  FIXTURE_REPO,
  ensureBuilt,
  makeTempDir,
  readText,
  removeDir,
  runCli,
  writeText,
} from "./helpers.mts";

const fake = makeFakeDocker();
const env = (): NodeJS.ProcessEnv => fake.env(isolatedGitEnv());

const created: string[] = [];
let template: RepoTemplate;

interface Fixture {
  primary: string;
  /** The folder of the worktree called `name`. */
  path(name: string): string;
}

/** A primary clone with a worktree for each of `names`. */
function repoWith(...names: string[]): Fixture {
  const dir = makeTempDir();
  created.push(dir);
  const { clone: primary } = template.cloneTemplate(dir);
  const path = (name: string): string =>
    join(`${primary}.worktrees`, name.replaceAll("/", "-"));
  for (const name of names) {
    execFileSync(
      "git",
      ["worktree", "add", "-q", "-b", name, path(name), "main"],
      { cwd: primary, env: env(), stdio: "pipe" },
    );
  }
  return { primary, path };
}

const open = (cwd: string, ...args: string[]): Terminal =>
  openTerminal(cwd, args, env());

const branches = (cwd: string): string =>
  execFileSync("git", ["branch", "--format=%(refname:short)"], {
    cwd,
    env: env(),
    encoding: "utf8",
  });
const hasImage = (slug: string): boolean =>
  Object.keys(fake.state().images).some((name) => name.includes(`${slug}-`));

/** A repository whose worktrees `one-<id>` and `two-<id>` each have an image that was built for them. */
function repoWithImages(id: string): Fixture & { names: string[] } {
  const fx = repoWith();
  const run = (...args: string[]): void => {
    execFileSync("git", args, { cwd: fx.primary, env: env(), stdio: "pipe" });
  };
  writeText(
    join(fx.primary, "weka.json"),
    JSON.stringify({
      minimumVersion: "0.1.0",
      devcontainer: {
        dockerComposeFile: "../compose.json",
        service: "app",
        workspaceFolder: "/workspace",
      },
    }),
  );
  writeText(
    join(fx.primary, "compose.json"),
    JSON.stringify({ services: { app: { build: { context: "." } } } }),
  );
  writeText(join(fx.primary, "Dockerfile"), "FROM base:1\n");
  run("add", "-A");
  run("commit", "-q", "-m", "Add a Dockerfile");
  run("push", "-q", "origin", "main");
  const names = [`one-${id}`, `two-${id}`];
  for (const name of names) {
    const result = runCli(fx.primary, ["new", name], env());
    assert.equal(result.status, 0, result.stderr);
    assert.ok(hasImage(name), name);
  }
  return { ...fx, names };
}

before(() => {
  ensureBuilt();
  template = createRepoTemplate({ fixture: FIXTURE_REPO });
});

after(() => {
  for (const dir of created) removeDir(dir);
  template.dispose();
  fake.remove();
});

describe("a missing <branch or name> without a terminal", () => {
  it("fails and names the argument, for every command that needs it", () => {
    const fx = repoWith("feat/one");
    for (const args of [["new"], ["rm"]]) {
      const result = runCli(fx.primary, args, env());
      assert.equal(result.status, 1, args[0]);
      assert.equal(result.stdout, "");
      assert.match(
        result.stderr,
        new RegExp(`^weka ${args[0]}.*branch or name`),
      );
    }
    assert.ok(existsSync(fx.path("feat/one")));
  });
});

describe("a missing <branch or name> in a terminal", () => {
  it("weka up and weka down in the primary clone use its container without asking", async () => {
    const fx = repoWith("feat/one");
    const up = await open(fx.primary, "up").exit();
    assert.equal(up.status, 0, up.output);
    const down = await open(fx.primary, "down").exit();
    assert.equal(down.status, 0, down.output);
    assert.match(down.output, /Stopped the dev container for/);
  });

  it("lists a worktree under the name from weka new --name, with its status", async () => {
    const fx = repoWith();
    runCli(fx.primary, ["new", "feat/one", "--name", "short"], env());
    const rm = open(fx.primary, "rm");
    await rm.waitFor(/short +running/);
    rm.type(KEYS.ctrlD);
    const result = await rm.exit();
    assert.equal(result.status, 1, result.output);
  });

  it("weka rm filters the list, then still asks before it removes the worktree", async () => {
    const fx = repoWith("feat/one", "feat/two", "fix/three");
    const rm = open(fx.primary, "rm");
    await rm.waitFor(/fix\/three/);
    rm.type("zzz");
    await rm.waitFor(/No matches found/);
    rm.type(KEYS.enter);
    await rm.waitFor(/Choose a worktree/);
    rm.type("\u007F\u007F\u007F");
    rm.type("two");
    await rm.waitFor(/1 match/);
    rm.type(KEYS.enter);
    await rm.waitFor(/Remove the worktree\?/);
    await rm.waitFor(/○ Yes \/ ● No/);
    assert.ok(existsSync(fx.path("feat/two")));
    rm.type("y");
    await rm.waitFor(/What else should be removed\?/);
    await rm.waitFor(/◻ Its branch/);
    rm.type(KEYS.enter);

    const result = await rm.exit();
    assert.equal(result.status, 0, result.output);
    assert.ok(!existsSync(fx.path("feat/two")));
    assert.ok(existsSync(fx.path("feat/one")));
    assert.ok(existsSync(fx.path("fix/three")));
  });

  it("weka rm leaves out the worktree the current folder is in", async () => {
    const fx = repoWith("feat/one", "feat/two");
    const rm = open(fx.path("feat/one"), "rm");
    await rm.waitFor(/feat\/two/);
    rm.type(KEYS.ctrlC);
    const result = await rm.exit();
    assert.equal(result.status, 1);
    assert.match(result.output, /Aborted/);
    assert.doesNotMatch(result.output, /feat\/one +no container/);
    assert.ok(existsSync(fx.path("feat/two")));
  });

  it("weka rm --yes asks nothing, so it fails", async () => {
    const fx = repoWith("feat/one");
    const result = await open(fx.primary, "rm", "--yes").exit();
    assert.equal(result.status, 1);
    assert.match(result.output, /weka rm needs a branch or name/);
    assert.ok(existsSync(fx.path("feat/one")));
  });

  it("removes the chosen worktree, not another whose branch has its folder's name", async () => {
    const fx = repoWith("feat/one");
    execFileSync("git", ["checkout", "-q", "--detach"], {
      cwd: fx.path("feat/one"),
      env: env(),
    });
    const other = `${fx.path("feat/one")}-other`;
    execFileSync("git", ["worktree", "add", "-q", "-b", "feat-one", other], {
      cwd: fx.primary,
      env: env(),
      stdio: "pipe",
    });
    const rm = open(fx.primary, "rm");
    await rm.waitFor(/feat-one \(detached\)/);
    // git sorts worktrees by path, so the detached one comes first.
    await rm.waitFor(/to search/);
    rm.type(KEYS.enter);
    await rm.waitFor(/○ Yes \/ ● No/);
    rm.type("y");
    const result = await rm.exit();
    assert.equal(result.status, 0, result.output);
    assert.ok(!existsSync(fx.path("feat/one")));
    assert.ok(existsSync(other));
  });

  it("weka new asks for a name until it is valid, then creates the worktree", async () => {
    const fx = repoWith();
    const prompt = open(fx.primary, "new");
    await prompt.waitFor(/Branch or name for the new worktree/);
    prompt.type(KEYS.enter);
    await prompt.waitFor(/Type a branch or worktree name/);
    prompt.type("a b");
    prompt.type(KEYS.enter);
    await prompt.waitFor(/isn't a valid git branch name/);
    prompt.type("\u007F\u007F\u007F");
    prompt.type("feat/typed");
    prompt.type(KEYS.enter);
    const result = await prompt.exit();
    assert.equal(result.status, 0, result.output);
    assert.ok(existsSync(fx.path("feat/typed")));
  });

  it("aborts on Ctrl+D at the name and worktree prompts", async () => {
    const fx = repoWith("feat/one");
    for (const [command, prompt] of [
      ["new", /Branch or name for the new worktree/],
      ["rm", /feat\/one {2}no container/],
    ] as const) {
      const asked = open(fx.primary, command);
      // oxlint-disable-next-line no-await-in-loop -- One terminal at a time.
      await asked.waitFor(prompt);
      asked.type(KEYS.ctrlD);
      // oxlint-disable-next-line no-await-in-loop
      const result = await asked.exit();
      assert.equal(result.status, 1, result.output);
      assert.match(result.output, /Aborted/);
    }
  });

  it("says so when there are no worktrees to choose from", async () => {
    const result = await open(repoWith().primary, "rm").exit();
    assert.equal(result.status, 1);
    assert.match(result.output, /weka rm: there are no worktrees.*weka new/);
  });

  it("doesn't ask in a worktree, with a name, or for tab completion", async () => {
    const fx = repoWith("feat/one");
    const inside = await open(fx.path("feat/one"), "down").exit();
    assert.match(inside.output, /feat\/one has no dev container/);
    const named = await open(fx.primary, "down", "feat/one").exit();
    assert.match(named.output, /feat\/one has no dev container/);
    const completed = await open(fx.primary, "__complete", "rm", "").exit();
    assert.equal(completed.output.trim(), "feat/one");
    // These go to the primary clone.
    const path = await open(fx.path("feat/one"), "path").exit();
    assert.equal(path.status, 0, path.output);
    const cd = await open(fx.primary, "cd").exit();
    assert.match(cd.output, /needs weka's shell function/);
  });
});

describe("questions in a terminal", () => {
  it("weka rm keeps everything on Enter, and on Ctrl+C or Ctrl+D at the checkboxes", async () => {
    const fx = repoWithImages("keep");
    const [name = ""] = fx.names;

    const enter = open(fx.primary, "rm", name);
    // What goes is listed before the question.
    await enter.waitFor(/Worktree to remove:/);
    await enter.waitFor(/○ Yes \/ ● No/);
    enter.type(KEYS.enter);
    const declined = await enter.exit();
    assert.equal(declined.status, 1);
    assert.match(declined.output, /Aborted/);

    const cancel = open(fx.primary, "rm", name);
    await cancel.waitFor(/○ Yes \/ ● No/);
    cancel.type("y");
    await cancel.waitFor(/◼ Its image/);
    cancel.type(KEYS.ctrlC);
    const cancelled = await cancel.exit();
    assert.equal(cancelled.status, 1);
    assert.match(cancelled.output, /Aborted/);

    const ended = open(fx.primary, "rm", name);
    await ended.waitFor(/○ Yes \/ ● No/);
    ended.type("y");
    await ended.waitFor(/◼ Its image/);
    ended.type(KEYS.ctrlD);
    const closed = await ended.exit();
    assert.equal(closed.status, 1, closed.output);
    assert.match(closed.output, /Aborted/);
    assert.ok(existsSync(fx.path(name)));
    assert.ok(hasImage(name));
  });

  it("weka rm removes what is checked", async () => {
    const fx = repoWithImages("rm");
    const [name = ""] = fx.names;
    const rm = open(fx.primary, "rm", name);
    await rm.waitFor(/○ Yes \/ ● No/);
    rm.type("y");
    // The branch starts unchecked and the image checked. Swap them.
    await rm.waitFor(/◻ Its branch/);
    await rm.waitFor(/◼ Its image/);
    // Windows may redraw only the box itself.
    rm.type(" ");
    await rm.waitFor(/◼/);
    rm.type(KEYS.down);
    rm.type(" ");
    await rm.waitFor(/◻/);
    rm.type(KEYS.enter);
    const result = await rm.exit();
    assert.equal(result.status, 0, result.output);
    assert.ok(!existsSync(fx.path(name)));
    assert.ok(!branches(fx.primary).includes(name));
    assert.ok(hasImage(name));
  });

  it("weka prune asks once for all the worktrees, with everything checked", async () => {
    const fx = repoWithImages("prune");
    const prune = open(fx.primary, "prune", "--all");
    await prune.waitFor(/Remove 2 worktrees\?/);
    await prune.waitFor(/○ Yes \/ ● No/);
    prune.type("y");
    await prune.waitFor(/◼ Their branches/);
    await prune.waitFor(/◼ Their images/);
    prune.type(KEYS.enter);
    const result = await prune.exit();
    assert.equal(result.status, 0, result.output);
    for (const name of fx.names) {
      assert.ok(!existsSync(fx.path(name)));
      assert.ok(!branches(fx.primary).includes(name));
      assert.ok(!hasImage(name));
    }
  });

  it("weka up asks before it recreates a running container", async () => {
    const fx = repoWith("feat/again");
    const first = runCli(fx.primary, ["up", "feat/again"], env());
    assert.equal(first.status, 0, first.stderr);

    const no = open(fx.primary, "up", "feat/again", "--rebuild");
    await no.waitFor(/Recreate the dev container for feat\/again/);
    await no.waitFor(/○ Yes \/ ● No/);
    no.type(KEYS.enter);
    assert.match((await no.exit()).output, /was left running/);

    const yes = open(fx.primary, "up", "feat/again", "--rebuild");
    await yes.waitFor(/○ Yes \/ ● No/);
    yes.type("y");
    const result = await yes.exit();
    assert.equal(result.status, 0, result.output);
    assert.match(result.output, /Recreated/);
  });
});

describe("weka setup in a terminal", () => {
  /** Each shell, with a startup file that it already has and a command that says whether it completes weka, then runs `weka cd`. */
  const SHELLS = [
    {
      shell: "bash",
      file: process.platform === "darwin" ? ".bash_profile" : ".bashrc",
      before: "# mine\n",
      check: [
        "--noprofile",
        "--norc",
        "-c",
        `. ~/${process.platform === "darwin" ? ".bash_profile" : ".bashrc"}; complete -p weka; weka cd; pwd -P`,
      ],
      expected: /-F _weka weka/,
    },
    {
      shell: "zsh",
      file: ".zshrc",
      // -u, because the folders of a CI machine can have permissions that compinit asks about.
      before: "autoload -Uz compinit && compinit -D -u\n",
      check: ["-i", "-c", "print -r -- $_comps[weka]; weka cd; pwd -P"],
      expected: /^_weka$/m,
    },
    {
      shell: "fish",
      file: ".config/fish/config.fish",
      before: "# mine\n",
      check: ["-c", "complete -C 'weka prun'; weka cd; pwd -P"],
      expected: /^prune$/m,
    },
  ];

  for (const { shell, file, before: text, check, expected } of SHELLS) {
    it(`sets up tab completion for ${shell}, once`, async (t) => {
      const found = spawnSync(shell, ["-c", "exit 0"]).status === 0;
      if (process.platform === "win32" || !found) {
        t.skip(`needs ${shell} on macOS or Linux`);
        return;
      }
      const fx = repoWith();
      const home = makeTempDir();
      created.push(home);
      writeText(join(home, file), text);
      const weka = join(home, "bin", "weka");
      writeText(
        weka,
        `#!/bin/sh\nexec "${process.execPath}" "${DIST_CLI}" "$@"\n`,
      );
      chmodSync(weka, 0o755);
      const base = env();
      const shellEnv: NodeJS.ProcessEnv = {
        ...base,
        PATH: `${join(home, "bin")}${delimiter}${base["PATH"]}`,
        HOME: home,
        SHELL: shell,
        WEKA_STATE_DIR: join(home, "state"),
      };
      delete shellEnv["XDG_CONFIG_HOME"];
      delete shellEnv["ZDOTDIR"];
      const setup = (): Terminal =>
        openTerminal(fx.primary, ["setup"], shellEnv);

      const no = setup();
      await no.waitFor(new RegExp(`Set up tab completion for ${shell}\\?`));
      await no.waitFor(/● Yes \/ ○ No/);
      no.type("n");
      assert.equal((await no.exit()).status, 0);
      assert.equal(readText(join(home, file)), text);

      const ended = setup();
      await ended.waitFor(/● Yes \/ ○ No/);
      ended.type(KEYS.ctrlD);
      const cancelled = await ended.exit();
      assert.equal(cancelled.status, 0, cancelled.output);
      assert.equal(readText(join(home, file)), text);

      const yes = setup();
      await yes.waitFor(/● Yes \/ ○ No/);
      yes.type(KEYS.enter);
      const result = await yes.exit();
      assert.equal(result.status, 0, result.output);
      assert.match(result.output, /Open a new terminal to use it/);
      assert.ok(readText(join(home, file)).startsWith(text));

      const started = spawnSync(shell, check, {
        cwd: join(fx.primary, "src"),
        env: shellEnv,
        encoding: "utf8",
      });
      assert.match(started.stdout, expected, started.stderr);
      assert.equal(
        started.stdout.trim().split("\n").at(-1),
        realpathSync.native(fx.primary),
        started.stderr,
      );

      const again = await setup().exit();
      assert.equal(again.status, 0);
      assert.doesNotMatch(again.output, /tab completion/);
    });
  }
});

describe("weka shell with a stale running container, in a terminal", () => {
  it("asks, and opens the kept container after a no", async () => {
    const fx = repoWith("feat/one");
    const cwd = fx.path("feat/one");
    const config = (remoteUser: string): void =>
      writeText(
        join(cwd, "weka.json"),
        JSON.stringify({
          minimumVersion: "0.1.0",
          devcontainer: { image: "a:1", remoteUser },
        }),
      );
    config("a");
    assert.equal((await open(cwd, "up").exit()).status, 0);
    config("b");
    const answer = async (key: string, pattern: RegExp): Promise<void> => {
      const shell = open(cwd, "shell");
      await shell.waitFor(/Recreate the dev container/);
      shell.type(key);
      const result = await shell.exit();
      assert.equal(result.status, 0, result.output);
      assert.match(result.output, pattern);
    };
    await answer("n", /is out of date, and was left running/);
    await answer("y", /Recreated the dev container for feat\/one/);
  });
});
