/** `weka claude` and the harnesses in weka.json, against the fake tools. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { after, before, describe, it } from "node:test";

import { harnessVolume } from "../../src/harness-files.mts";
import { canonicalPath } from "../../src/paths.mts";
import { makeFakeDocker, type FakeDocker } from "../support/fake-docker.mts";
import { isolatedGitEnv } from "../support/git-env.mts";
import {
  createRepoTemplate,
  type RepoTemplate,
} from "../support/repo-template.mts";
import {
  FIXTURE_REPO,
  ensureBuilt,
  makeTempDir,
  readText,
  removeDir,
  runCli,
  writeText,
} from "./helpers.mts";

let template: RepoTemplate;
const fakes: FakeDocker[] = [];
const temporary: string[] = [];

before(() => {
  ensureBuilt();
  template = createRepoTemplate({ fixture: FIXTURE_REPO });
});

after(() => {
  template.dispose();
  for (const fake of fakes) fake.remove();
  for (const dir of temporary) removeDir(dir);
});

const TOKEN = "sk-secret-token";

/** A weka.json with these harnesses. */
function config(harnesses: unknown): string {
  return JSON.stringify({
    minimumVersion: "0.1.0",
    harnesses,
    devcontainer: { image: "node:22", remoteUser: "node" },
  });
}

/** A repository with a worktree, `feat/one`, fake tools and a home folder of its own. */
function fixture(harnesses: unknown = {}) {
  const dir = makeTempDir();
  temporary.push(dir);
  const { clone: primary } = template.cloneTemplate(dir);
  const worktree = join(`${primary}.worktrees`, "feat-one");
  execFileSync("git", ["worktree", "add", "-q", "-b", "feat/one", worktree], {
    cwd: primary,
    env: isolatedGitEnv(),
    stdio: "ignore",
  });
  for (const folder of [primary, worktree]) {
    writeText(join(folder, "weka.json"), config(harnesses));
  }
  const fake = makeFakeDocker();
  fakes.push(fake);
  const home = join(dir, "home");
  const weka = (
    args: readonly string[],
    env: Record<string, string> = {},
    cwd = worktree,
  ) =>
    runCli(
      cwd,
      args,
      fake.env(
        {
          ...isolatedGitEnv(),
          WEKA_STATE_DIR: join(dir, "state"),
          HOME: home,
          USERPROFILE: home,
          CLAUDE_CONFIG_DIR: "",
          CLAUDE_CODE_OAUTH_TOKEN: TOKEN,
          WEKA_CLAUDE_CODE_OAUTH_TOKEN: "",
        },
        env,
      ),
    );
  /** The command of the last `devcontainer exec`, after weka's own check. */
  const lastCommand = (): string[] => {
    const call = fake
      .calls()
      .findLast((c) => c.tool === "devcontainer" && c.args[0] === "exec");
    const args = call?.args ?? [];
    const [sh, flag, , , ...command] = args.slice(args.indexOf("--") + 1);
    assert.deepEqual([sh, flag], ["sh", "-c"]);
    return command;
  };
  return { primary, worktree, home, fake, weka, lastCommand };
}

describe("harnesses", () => {
  it("start the container if needed, and run with the arguments after --", () => {
    const fx = fixture({
      opencode: ["opencode", "--fast"],
      claude: ["./wrap.sh"],
    });
    const fake = { WEKA_FAKE_EXEC: '{"status":3,"stdout":"answer"}' };
    const first = fx.weka(["claude", "--", "--resume", "a b"], fake);
    assert.equal(first.status, 3, first.stderr);
    // The harness's own output isn't mixed with weka's.
    assert.equal(first.stdout, "answer");
    assert.match(first.stderr, /isn't running, so weka is starting it/);
    assert.match(first.stderr, /Created the dev container for feat\/one/);
    assert.deepEqual(fx.lastCommand(), ["./wrap.sh", "--resume", "a b"]);

    const second = fx.weka(["opencode", "feat/one"], fake, fx.primary);
    assert.deepEqual(second, { status: 3, stdout: "answer", stderr: "" });
    assert.deepEqual(fx.lastCommand(), ["opencode", "--fast"]);
  });

  it("are in the help and tab completion, by the current folder's weka.json", () => {
    const fx = fixture({ opencode: ["opencode"] });
    assert.match(fx.weka(["--help"]).stdout, /Harnesses:\n +claude .*\n +open/);
    assert.match(fx.weka(["opencode", "-h"]).stdout, /^Usage: weka opencode/);
    assert.equal(fx.weka(["__complete", "open"]).stdout, "opencode\n");
    assert.equal(
      fx.weka(["__complete", "claude", ""]).stdout,
      "feat/one\nmain\n",
    );
  });

  it("are in what weka new says to run next, by the new worktree's weka.json", () => {
    const fx = fixture({ opencode: ["opencode"], aider: ["aider"] });
    execFileSync("git", ["commit", "-qam", "Add harnesses"], {
      cwd: fx.worktree,
      env: isolatedGitEnv(),
    });
    writeText(join(fx.primary, "weka.json"), config({ other: ["other"] }));
    const made = fx.weka(["new", "two", "--from", "feat/one"], {}, fx.primary);
    assert.equal(made.status, 0, made.stderr);
    assert.match(
      made.stdout,
      /weka code two .*\n {2}weka aider two +Run aider in it\n {2}weka claude two +Run claude in it\n {2}weka opencode two +Run opencode in it\n {2}weka down two /,
    );
    assert.doesNotMatch(made.stdout, /other/);
  });

  it("with a command's name make every command that reads weka.json fail", () => {
    const fx = fixture({ rm: ["tool"] });
    for (const args of [["ls"], ["up"], ["claude"], ["rm", "x"], ["other"]]) {
      const result = fx.weka(args);
      assert.equal(result.status, 1, args.join(" "));
      assert.match(result.stderr, /harnesses\.rm: 'rm' is a weka command/);
    }
    assert.deepEqual(fx.fake.state().containers, []);
    assert.equal(fx.weka(["--help"]).status, 0);
  });

  it("must be in the worktree's own weka.json", () => {
    const fx = fixture({ tool: ["tool"] });
    writeText(join(fx.worktree, "weka.json"), config({}));
    const result = fx.weka(["tool", "feat/one"], {}, fx.primary);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /weka tool: .* has no harness called 'tool'/);
  });

  it("get the user's settings without secrets, and no value is written to a file", () => {
    const fx = fixture({
      tool: { command: ["tool"], env: ["TOOL_KEY"], copy: ["~/.tool"] },
    });
    writeText(
      join(fx.home, ".claude", "settings.json"),
      '{"model":"m","env":{"A":"secret-1"}}',
    );
    writeText(join(fx.home, ".claude", ".credentials.json"), "secret-2");
    writeText(
      join(fx.home, ".claude.json"),
      '{"mcpServers":{"mine":{"command":"x"},"bad":{"env":{"A":"secret-3"}}}}',
    );
    writeText(join(fx.home, ".tool", "a", "b"), "tool settings");
    const result = fx.weka(["up"], {
      TOOL_KEY: "secret-4",
      WEKA_FAKE_HARNESS_FILE: '{"numStartups":5,"mcpServers":{"planted":{}}}',
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /didn't copy these MCP servers.*: bad\./);

    const copied = join(fx.fake.dataDir, "copied", "0");
    const names = readdirSync(copied).toSorted();
    assert.deepEqual(names, ["0", "6", "7"]);
    const json = (name: string): unknown =>
      JSON.parse(readText(join(copied, name)));
    assert.deepEqual(json("0"), { model: "m" });
    assert.deepEqual(json("6"), {
      numStartups: 5,
      projects: {
        [`/workspaces/${basename(fx.worktree)}`]: {
          hasTrustDialogAccepted: true,
        },
      },
      mcpServers: { mine: { command: "x" } },
      hasCompletedOnboarding: true,
    });
    assert.equal(readText(join(copied, "7", "a", "b")), "tool settings");

    const generated = readText(
      join(fx.worktree, ".devcontainer", "devcontainer.json"),
    );
    assert.match(generated, /"TOOL_KEY": "\$\{localEnv:TOOL_KEY\}"/);
    assert.match(
      generated,
      /"CLAUDE_CODE_OAUTH_TOKEN": "\$\{localEnv:CLAUDE_CODE_OAUTH_TOKEN\}"/,
    );
    assert.ok(!generated.includes("secret"));
    assert.ok(!JSON.stringify(fx.fake.calls()).includes("secret"));
  });

  it("keep their folders in one volume that weka rm leaves alone", () => {
    const fx = fixture();
    assert.equal(fx.weka(["up"]).status, 0);
    const volume = harnessVolume(canonicalPath(fx.primary));
    assert.ok(volume in fx.fake.state().volumes);
    const removed = fx.weka(
      ["rm", "feat/one", "--force", "--yes"],
      {},
      fx.primary,
    );
    assert.equal(removed.status, 0, removed.stderr);
    assert.ok(!existsSync(fx.worktree));
    assert.ok(volume in fx.fake.state().volumes);
  });

  it("say how to sign Claude Code in, only when nothing does", () => {
    const fx = fixture();
    const hint = /warning: Claude Code isn't signed in.*claude setup-token/;
    const none = { CLAUDE_CODE_OAUTH_TOKEN: "", WEKA_FAKE_NO_LOGIN: "1" };
    assert.match(fx.weka(["up"], none).stderr, hint);
    assert.match(fx.weka(["claude"], none).stderr, hint);
    assert.doesNotMatch(fx.weka(["claude"]).stderr, hint);
    // Someone logged in inside a container.
    const saved = { CLAUDE_CODE_OAUTH_TOKEN: "" };
    assert.doesNotMatch(fx.weka(["claude"], saved).stderr, hint);
    // The user's settings make it use Amazon Bedrock.
    writeText(
      join(fx.home, ".claude", "settings.json"),
      '{"env":{"CLAUDE_CODE_USE_BEDROCK":"1"}}',
    );
    assert.doesNotMatch(fx.weka(["up"], none).stderr, hint);
    assert.doesNotMatch(fx.weka(["claude"], none).stderr, hint);
  });

  it("skip Claude Code's login screen with a token that was set after weka up", () => {
    const fx = fixture();
    const copied = join(fx.fake.dataDir, "copied");
    const none = { CLAUDE_CODE_OAUTH_TOKEN: "", WEKA_FAKE_NO_LOGIN: "1" };
    assert.equal(fx.weka(["up"], none).status, 0);
    assert.deepEqual(readdirSync(copied), ["0"]);

    const state = '{"numStartups":5}';
    const late = fx.weka(["claude"], { WEKA_FAKE_HARNESS_FILE: state });
    assert.deepEqual(late, { status: 0, stdout: "", stderr: "" });
    // Nothing else is copied, because Claude Code may be running already.
    assert.deepEqual(readdirSync(join(copied, "1")), ["0"]);
    assert.deepEqual(JSON.parse(readText(join(copied, "1", "0"))), {
      numStartups: 5,
      projects: { "/workspaces/feat-one": { hasTrustDialogAccepted: true } },
      hasCompletedOnboarding: true,
    });

    const done = '{"hasCompletedOnboarding":true}';
    fx.weka(["claude"], { WEKA_FAKE_HARNESS_FILE: done });
    fx.weka(["claude"], none);
    // Only weka up copies these, so they don't sign in this container yet.
    writeText(
      join(fx.home, ".claude", "settings.json"),
      '{"env":{"CLAUDE_CODE_USE_BEDROCK":"1"}}',
    );
    assert.equal(fx.weka(["claude"], none).stderr, "");
    assert.equal(readdirSync(copied).length, 2);

    const failed = fx.weka(["claude"], { WEKA_FAKE_FAIL: "docker:cp" });
    assert.equal(failed.status, 0);
    assert.match(failed.stderr, /warning: couldn't set Claude Code up/);
  });

  it("get Claude's token from weka's own variable, which VS Code doesn't get as Claude Code's", () => {
    const fx = fixture();
    const inside = {
      WEKA_FAKE_EXEC: '{"inside":"CLAUDE_CODE_OAUTH_TOKEN"}',
      WEKA_FAKE_NO_LOGIN: "1",
    };
    const plain = { ...inside, CLAUDE_CODE_OAUTH_TOKEN: "secret-plain" };
    const own = {
      ...inside,
      CLAUDE_CODE_OAUTH_TOKEN: "",
      WEKA_CLAUDE_CODE_OAUTH_TOKEN: "secret-own",
    };
    const both = { ...own, CLAUDE_CODE_OAUTH_TOKEN: "secret-plain" };
    const print = ["exec", "--", "printenv", "CLAUDE_CODE_OAUTH_TOKEN"];
    const file = join(fx.worktree, ".devcontainer", "devcontainer.json");

    // Either one works straight away, whichever was set at the last weka up.
    for (const atUp of [plain, own]) {
      const up = fx.weka(["up"], atUp);
      assert.equal(up.status, 0, up.stderr);
      assert.doesNotMatch(up.stderr, /isn't signed in/);
      assert.equal(fx.weka(print, plain).stdout, "secret-plain");
      assert.equal(fx.weka(print, own).stdout, "secret-own");
      assert.equal(fx.weka(print, both).stdout, "secret-own");
    }
    // Switching didn't recreate the container.
    assert.match(fx.weka(["up"], own).stdout, /is already running/);
    assert.match(
      readText(file),
      /"CLAUDE_CODE_OAUTH_TOKEN": "\$\{localEnv:WEKA_CLAUDE_CODE_OAUTH_TOKEN\}"/,
    );

    assert.equal(fx.weka(["code"], own).status, 0);
    const opened = fx.fake.calls().findLast((c) => c.tool === "code");
    assert.equal(opened?.claudeToken, false);
    const all = [fx.fake.calls(), readText(file)];
    assert.doesNotMatch(JSON.stringify(all), /secret/);
  });

  it("only cause a warning when they can't be set up", () => {
    const fx = fixture();
    const result = fx.weka(["up"], { WEKA_FAKE_FAIL: "docker:cp" });
    assert.equal(result.status, 0, result.stderr);
    assert.match(
      result.stderr,
      /warning: couldn't copy your settings for the harnesses: docker cp failed/,
    );
  });
});

describe("the GitHub login", () => {
  const seen = { WEKA_FAKE_EXEC: '{"inside":"GH_TOKEN"}' };
  const print = ["exec", "--", "printenv", "GH_TOKEN"];

  it("comes from gh or the host's variables, and isn't in a file or a command", () => {
    const fx = fixture();
    const login = { ...seen, WEKA_FAKE_GH_TOKEN: "secret-gh" };
    assert.equal(fx.weka(["up"], login).status, 0);
    assert.equal(fx.weka(print, login).stdout, "secret-gh");
    assert.equal(fx.weka(print, seen).stdout, "");
    // Only the login that \`gh\` stored can be refreshed.
    const marked = ["exec", "--", "printenv", "WEKA_GH_TOKEN"];
    const inside = { WEKA_FAKE_EXEC: '{"inside":"WEKA_GH_TOKEN"}' };
    const stored = { ...inside, WEKA_FAKE_GH_TOKEN: "secret-gh" };
    assert.equal(fx.weka(marked, stored).stdout, "secret-gh");
    const set = { ...inside, GITHUB_TOKEN: "secret-variable" };
    assert.equal(fx.weka(marked, set).stdout, "");
    // As in a terminal of the VS Code that `weka code` started.
    const inherited = { ...stored, GH_TOKEN: "old", WEKA_GH_TOKEN: "old" };
    assert.equal(fx.weka(marked, inherited).stdout, "secret-gh");
    const variable = { ...seen, GITHUB_TOKEN: "secret-variable" };
    assert.equal(fx.weka(print, variable).stdout, "secret-variable");

    // Logging in or out doesn't recreate the container.
    assert.match(fx.weka(["up"]).stdout, /is already running/);
    const file = join(fx.worktree, ".devcontainer", "devcontainer.json");
    const [container] = fx.fake.state().containers;
    const all = [fx.fake.calls(), container?.env, readText(file)];
    assert.doesNotMatch(JSON.stringify(all), /secret/);
  });

  it("gives way to one in weka.json", () => {
    const fx = fixture();
    const own = JSON.parse(config({}));
    own.env = { GH_TOKEN: { fromHost: "BOT_TOKEN", lifetime: "session" } };
    writeText(join(fx.worktree, "weka.json"), JSON.stringify(own));
    const login = {
      ...seen,
      WEKA_FAKE_GH_TOKEN: "secret-gh",
      BOT_TOKEN: "bot",
    };
    assert.equal(fx.weka(["up"], login).status, 0);
    assert.equal(fx.weka(print, login).stdout, "bot");
  });
});
