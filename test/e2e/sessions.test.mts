/** `weka shell`, `weka exec` and `weka code`, against the fake tools. */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  writeFileSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { createRequire } from "node:module";
import { delimiter, dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";

import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";

import { ansiRgb, worktreeColour } from "../../src/colour.mts";
import { composeProjectName } from "../../src/devcontainer-config.mts";
import { canonicalPath } from "../../src/paths.mts";
import { makeFakeDocker, type FakeDocker } from "../support/fake-docker.mts";
import { drawCommandArgument } from "../support/generators.mts";
import { isolatedGitEnv } from "../support/git-env.mts";
import { NO_TERMINAL, inTerminal } from "../support/terminal.mts";
import {
  createRepoTemplate,
  type RepoTemplate,
} from "../support/repo-template.mts";
import {
  DIST_CLI,
  FIXTURE_REPO,
  ensureBuilt,
  makeTempDir,
  readText,
  removeDir,
  runCli,
  writeText,
  type CliResult,
} from "./helpers.mts";

const WINDOWS = process.platform === "win32";
const CONFIG = {
  minimumVersion: "0.1.0",
  devcontainer: { image: "mcr.microsoft.com/devcontainers/base:ubuntu" },
};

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

function tempDir(): string {
  const dir = makeTempDir();
  temporary.push(dir);
  return dir;
}

interface RunOptions {
  cwd?: string;
  /** WEKA_FAKE_* variables. */
  fake?: Record<string, string>;
  input?: string;
  env?: NodeJS.ProcessEnv;
}

/** A repository with one worktree, `feat/one`, and fake tools of its own. */
function fixture() {
  const dir = tempDir();
  const { clone: primary } = template.cloneTemplate(dir);
  const worktree = join(`${primary}.worktrees`, "feat-one");
  execFileSync("git", ["worktree", "add", "-q", "-b", "feat/one", worktree], {
    cwd: primary,
    env: isolatedGitEnv(),
    stdio: "ignore",
  });
  writeText(join(worktree, "weka.json"), JSON.stringify(CONFIG));
  const fake = makeFakeDocker();
  fakes.push(fake);
  const environment = (
    overrides: Record<string, string> = {},
  ): NodeJS.ProcessEnv =>
    fake.env(
      { ...isolatedGitEnv(), WEKA_STATE_DIR: join(dir, "state") },
      overrides,
    );

  const weka = (args: readonly string[], options: RunOptions = {}): CliResult =>
    runCli(
      options.cwd ?? worktree,
      args,
      options.env ?? environment(options.fake),
      options.input ?? "",
    );

  /** Runs weka and fails the test unless it succeeds. */
  const ok = (args: readonly string[], options: RunOptions = {}): CliResult => {
    const result = weka(args, options);
    assert.equal(result.status, 0, `${args.join(" ")}: ${result.stderr}`);
    return result;
  };

  /** The arguments of each call of `tool`, without the version checks. */
  const calls = (tool: string): string[][] =>
    fake
      .calls()
      .filter((call) => call.tool === tool && call.args[0] !== "--version")
      .map((call) => call.args);

  /** What the last `devcontainer exec` was told to run. */
  const lastCommand = (): string[] => {
    const args = calls("devcontainer").findLast((call) => call[0] === "exec");
    assert.ok(args, "devcontainer exec was called");
    return args.slice(args.indexOf("--") + 1);
  };

  return { primary, worktree, fake, environment, weka, ok, calls, lastCommand };
}

/** The value of WEKA_FAKE_EXEC. */
const behaviour = (value: {
  status?: number;
  stdout?: string;
  stderr?: string;
  stdin?: boolean;
  env?: string;
  inside?: string;
  kill?: boolean;
}): Record<string, string> => ({ WEKA_FAKE_EXEC: JSON.stringify(value) });

const ENV_CONFIG = {
  ...CONFIG,
  ports: { web: 3000 },
  env: {
    KEPT: { fromHost: "T_KEPT" },
    LATER: { fromHost: "T_LATER", lifetime: "session" },
    LEVEL: { fromHost: "T_LEVEL", value: "a:b", lifetime: "session" },
    ONCE: { fromHost: "T_ONCE", lifetime: "setup" },
  },
};

/** What `weka env` prints for ENV_CONFIG when only T_KEPT is set. */
const envLines = (kept: string): string =>
  [
    `KEPT=${kept} (host T_KEPT, container)`,
    "LATER isn't set (host T_LATER, session)",
    "LEVEL=a:b (weka.json, session)",
    "ONCE isn't set (host T_ONCE, setup)",
    "WEKA_DEVCONTAINER=1 (weka, container)",
    "WEKA_HOST_PORT_WEB isn't reserved yet (weka, container)",
    "WEKA_PORT_WEB=3000 (weka, container)",
    "",
  ].join("\n");

describe("the env section of weka.json", () => {
  it("gives each variable its lifetime, and keeps host values out of files", () => {
    const fx = fixture();
    writeText(join(fx.worktree, "weka.json"), JSON.stringify(ENV_CONFIG));
    const inside = (
      name: string,
      env: Record<string, string> = {},
      command = ["exec", "--", "x"],
    ): string =>
      fx.ok(command, { fake: { ...behaviour({ inside: name }), ...env } })
        .stdout;

    const host = { T_KEPT: "secret\nkept", T_ONCE: "secret-once" };
    const up = fx.ok(["up"], { fake: host });
    assert.match(up.stderr, /warning: T_LATER isn't set on the host, so LATER/);
    assert.doesNotMatch(up.stderr, /LEVEL|ONCE|KEPT/);
    const [container] = fx.fake.state().containers;
    assert.ok(container);
    assert.equal(container.env?.["KEPT"], "secret\nkept");
    assert.equal(container.env?.["WEKA_DEVCONTAINER"], "1");
    assert.equal(container.lifecycleEnv?.["ONCE"], "secret-once");
    assert.equal(container.lifecycleEnv?.["LEVEL"], "a:b");
    const file = join(fx.worktree, ".devcontainer", "devcontainer.json");
    assert.doesNotMatch(readText(file), /secret/);

    assert.equal(inside("ONCE", host), "unset");
    assert.equal(inside("KEPT"), "secret\nkept");
    assert.equal(inside("LATER"), "unset");
    assert.equal(inside("LATER", { T_LATER: "=now" }), "=now");
    assert.equal(inside("LEVEL"), "a:b");
    assert.equal(inside("LEVEL", { T_LEVEL: "" }, ["shell"]), "");

    // Only a container variable makes the container out of date.
    const again = fx.ok(["up"], {
      fake: { ...host, T_ONCE: "2", T_LATER: "3", T_LEVEL: "4" },
    });
    assert.match(again.stdout, /already running/);
    const changed = fx.ok(["up", "--yes"], {
      fake: { ...host, T_KEPT: "other" },
    });
    assert.match(changed.stdout, /because the configuration changed/);
    assert.equal(inside("KEPT"), "other");
  });

  it("is listed by weka env, without a container engine", () => {
    const fx = fixture();
    writeText(join(fx.worktree, "weka.json"), JSON.stringify(ENV_CONFIG));
    const host = { T_KEPT: "secret", WEKA_FAKE_DOCKER_DOWN: "1" };
    assert.equal(fx.ok(["env"], { fake: host }).stdout, envLines("********"));
    assert.equal(
      fx.ok(["env", "feat/one", "--reveal"], { fake: host }).stdout,
      envLines("secret"),
    );
    fx.ok(["up"]);
    assert.match(fx.ok(["env"]).stdout, /^WEKA_HOST_PORT_WEB=\d+ \(weka/m);

    writeText(
      join(fx.worktree, "weka.json"),
      JSON.stringify({ minimumVersion: "0.1.0" }),
    );
    assert.match(fx.ok(["env"]).stdout, /no variables are set/);
  });
});

describe("weka exec and shell", () => {
  it("run in the worktree's own container, by name or by current folder", () => {
    const fx = fixture();
    fx.ok(["up"]);
    const id = fx.fake.state().containers[0]!.id;
    for (const [args, cwd] of [
      [["exec", "--", "pwd"], fx.worktree],
      [["exec", "feat/one", "--", "pwd"], fx.primary],
      [["shell"], fx.worktree],
      [["shell", "feat-one"], fx.primary],
    ] as const) {
      fx.ok(args, { cwd });
      const call = fx.fake
        .calls()
        .findLast((c) => c.tool === "devcontainer" && c.args[0] === "exec");
      assert.deepEqual(call?.args.slice(0, 6), [
        "exec",
        "--container-id",
        id,
        "--workspace-folder",
        ".",
        "--",
      ]);
      assert.equal(canonicalPath(call.cwd), canonicalPath(fx.worktree));
    }
    const [sh, flag, script] = fx.lastCommand();
    assert.deepEqual([sh, flag], ["sh", "-c"]);
    assert.match(script ?? "", /\/etc\/passwd/);
  });

  // With it, a checkout's terminals would differ from an installed weka's.
  it("leaves the dev container CLI without node-pty, as when installed", () => {
    const cli = createRequire(import.meta.url).resolve(
      "@devcontainers/cli/package.json",
    );
    assert.throws(() => createRequire(cli).resolve("node-pty"), {
      code: "MODULE_NOT_FOUND",
    });
  });

  it("shell passes the title and the colours apart from its script", () => {
    const fx = fixture();
    fx.ok(["up"]);
    fx.ok(["shell"]);
    const [, , script, name, ...rest] = fx.lastCommand();
    // Not a terminal, so no colours.
    assert.deepEqual([name, ...rest], ["sh", "feat/one", "", ""]);
    assert.ok(!script?.includes("feat/one"));

    fx.ok(["exec", "--", "true"]);
    assert.deepEqual(fx.lastCommand(), ["true"]);
  });

  it(
    "exec passes on the terminal's colours, unless weka.json sets them",
    { skip: NO_TERMINAL },
    () => {
      const fx = fixture();
      fx.ok(["up"]);
      const command = `"${process.execPath}" "${DIST_CLI}" exec -- true`;
      const options = (): string[] => {
        const result = inTerminal(command, {
          cwd: fx.worktree,
          env: {
            ...fx.environment(),
            TERM: "xterm-kitty",
            COLORTERM: "truecolor",
          },
        });
        assert.equal(result.status, 0, result.stdout);
        const call = fx.fake
          .calls()
          .findLast((c) => c.tool === "devcontainer" && c.args[0] === "exec");
        return (call?.args ?? []).filter((a) => /TERM=/.test(a));
      };
      assert.deepEqual(options(), [
        "--remote-env=TERM=xterm-256color",
        "--remote-env=COLORTERM=truecolor",
      ]);
      const own = {
        ...CONFIG,
        env: { COLORTERM: { value: "own" } },
        devcontainer: { ...CONFIG.devcontainer, remoteEnv: { TERM: "own" } },
      };
      writeText(join(fx.worktree, "weka.json"), JSON.stringify(own));
      fx.ok(["up", "--yes"]);
      assert.deepEqual(options(), []);
    },
  );

  it(
    "shell passes the colours in a terminal, unless NO_COLOR is set",
    { skip: NO_TERMINAL },
    () => {
      const fx = fixture();
      const odd = "it's$(touch${IFS}pwned)";
      execFileSync("git", ["switch", "-q", "-c", odd], { cwd: fx.worktree });
      fx.ok(["up"]);
      const { background, foreground } = worktreeColour(odd);
      const colours = [ansiRgb(background), ansiRgb(foreground)];
      for (const [NO_COLOR, expected] of [
        [undefined, colours],
        ["1", ["", ""]],
      ] as const) {
        const result = inTerminal(`"${process.execPath}" "${DIST_CLI}" shell`, {
          cwd: fx.worktree,
          env: { ...fx.environment(), NO_COLOR },
        });
        assert.equal(result.status, 0, result.stdout);
        const [, , script, , ...rest] = fx.lastCommand();
        assert.deepEqual(rest, [odd, ...expected]);
        assert.ok(!script?.includes("touch"));
      }
      assert.ok(!existsSync(join(fx.worktree, "pwned")));
    },
  );

  it("pass on the exit code, and keep the streams apart and untouched", () => {
    const fx = fixture();
    fx.ok(["up"]);
    for (const args of [["exec", "--", "x"], ["shell"]]) {
      for (const status of [0, 42, 255]) {
        const result = fx.weka(args, {
          fake: behaviour({ status, stdout: " out\n\n", stderr: "err" }),
        });
        assert.deepEqual(result, { status, stdout: " out\n\n", stderr: "err" });
      }
    }
  });

  it("pass on stdin", () => {
    const fx = fixture();
    fx.ok(["up"]);
    for (const args of [["exec", "--", "cat"], ["shell"]]) {
      const input = "line one\nline two";
      const result = fx.ok(args, { fake: behaviour({ stdin: true }), input });
      assert.equal(result.stdout, input);
    }
  });

  it("turn off Docker's tips, unless the user set them", () => {
    const fx = fixture();
    fx.ok(["up"]);
    for (const env of ["DOCKER_CLI_HINTS", "DOCKER_CLI_HOOKS"]) {
      const fake = behaviour({ env });
      assert.equal(fx.ok(["exec", "--", "x"], { fake }).stdout, "false");
      const set = fx.ok(["shell"], { fake: { ...fake, [env]: "true" } });
      assert.equal(set.stdout, "true");
    }
  });

  it("say so when there is no running container", () => {
    const fx = fixture();
    const execs = (): number =>
      fx.calls("devcontainer").filter((args) => args[0] === "exec").length;
    const refused = (pattern: RegExp, fake = {}): void => {
      const execsBefore = execs();
      const result = fx.weka(["exec", "--", "x"], { fake });
      assert.equal(result.status, 1);
      assert.equal(result.stdout, "");
      assert.ok(result.stderr.startsWith("weka exec: "));
      assert.match(result.stderr, pattern);
      assert.equal(execs(), execsBefore);
    };
    refused(/feat\/one has no dev container.*'weka up feat\/one'/);
    fx.ok(["up"]);
    fx.ok(["down"]);
    refused(/feat\/one isn't running.*'weka up feat\/one'/);
    refused(/container engine isn't running/, { WEKA_FAKE_DOCKER_DOWN: "1" });
  });

  it("leave exec to refuse, and shell to start, when nothing is running", () => {
    const fx = fixture();
    const created = fx.ok(["shell"], {
      fake: behaviour({ stdout: "in the shell\n" }),
    });
    assert.equal(created.stdout, "in the shell\n");
    assert.match(created.stderr, /isn't running, so weka is starting it/);
    assert.match(created.stderr, /Created the dev container for feat\/one\./);
  });

  it("shell and code recreate a stale stopped container", () => {
    for (const command of ["shell", "code"]) {
      const fx = fixture();
      fx.ok(["up"]);
      fx.ok(["down"]);
      const id = fx.fake.state().containers[0]?.id;
      writeText(
        join(fx.worktree, "weka.json"),
        JSON.stringify({
          ...CONFIG,
          devcontainer: { ...CONFIG.devcontainer, remoteUser: "a" },
        }),
      );
      const result = fx.ok([command]);
      assert.match(
        result.stdout + result.stderr,
        /Recreated .* because the configuration changed\./,
      );
      assert.notEqual(fx.fake.state().containers[0]?.id, id);
    }
  });

  it("shell and code keep a stale running container when no one can answer", () => {
    const fx = fixture();
    fx.ok(["up"]);
    const file = join(fx.worktree, ".devcontainer", "devcontainer.json");
    const made = readText(file);
    const id = fx.fake.state().containers[0]?.id;
    writeText(
      join(fx.worktree, "weka.json"),
      JSON.stringify({
        ...CONFIG,
        devcontainer: { ...CONFIG.devcontainer, remoteUser: "a" },
      }),
    );
    for (const command of ["shell", "code"]) {
      // The input is the shell's, so it can't answer.
      const result = fx.ok([command], { input: "y\n" });
      assert.match(result.stderr, /is out of date, and was left running/);
      assert.doesNotMatch(result.stderr, /\[y\/N\]/);
      assert.equal(fx.fake.state().containers[0]?.id, id);
      assert.equal(readText(file), made);
    }
  });

  it("shell and code take --rebuild and --yes", () => {
    for (const command of ["shell", "code"]) {
      const fx = fixture();
      fx.ok(["up"]);
      const id = (): string | undefined => fx.fake.state().containers[0]?.id;
      const made = id();
      const kept = fx.ok([command, "--rebuild"]);
      assert.match(kept.stderr, /wasn't rebuilt, and was left running/);
      assert.equal(id(), made);
      const result = fx.ok([command, "--rebuild", "--yes"]);
      assert.match(
        result.stdout + result.stderr,
        /Recreated .* because --rebuild was given\./,
      );
      assert.notEqual(id(), made);
    }
  });

  it("shell and code open the running container when the check fails", () => {
    const fx = fixture();
    writeText(
      join(fx.worktree, "weka.json"),
      JSON.stringify({
        ...CONFIG,
        devcontainer: { build: { dockerfile: "../Dockerfile" } },
      }),
    );
    writeText(join(fx.worktree, "Dockerfile"), "FROM a:1\n");
    fx.ok(["up"]);
    const file = join(fx.worktree, ".devcontainer", "devcontainer.json");
    const made = readText(file);
    const id = fx.fake.state().containers[0]?.id;
    const fake = { WEKA_FAKE_FAIL: "devcontainer:build" };
    for (const command of ["shell", "code"]) {
      const result = fx.ok([command], { fake });
      assert.match(
        result.stderr,
        /warning: couldn't check whether .*feat\/one/,
      );
      assert.equal(readText(file), made);
      const forced = fx.weka([command, "--rebuild"], { fake });
      assert.equal(forced.status, 1);
    }
    assert.equal(fx.fake.state().containers[0]?.id, id);
    fx.ok(["down"]);
    assert.equal(fx.weka(["shell"], { fake }).status, 1);
  });

  it("shell warns about an unfinished setup, and doesn't recreate", () => {
    const fx = fixture();
    const failed = fx.weka(["up"], {
      fake: { WEKA_FAKE_FAIL: "devcontainer:run-user-commands" },
    });
    assert.equal(failed.status, 1);
    const id = fx.fake.state().containers[0]?.id;
    const result = fx.ok(["shell", "--yes"]);
    assert.match(result.stderr, /may be only partly set up\. If nothing/);
    assert.equal(fx.fake.state().containers[0]?.id, id);
  });

  it("shell fails when recreating fails after the old container is gone", () => {
    const fx = fixture();
    fx.ok(["up"]);
    const result = fx.weka(["shell", "--yes", "--rebuild"], {
      fake: { WEKA_FAKE_FAIL: "devcontainer:up" },
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /weka shell: devcontainer up/);
    writeText(
      join(fx.worktree, "weka.json"),
      JSON.stringify({
        ...CONFIG,
        devcontainer: { ...CONFIG.devcontainer, remoteUser: "a" },
      }),
    );
    fx.ok(["up", "--yes"]);
    writeText(join(fx.worktree, "weka.json"), JSON.stringify(CONFIG));
    const stale = fx.weka(["shell", "--yes"], {
      fake: { WEKA_FAKE_FAIL: "devcontainer:up" },
    });
    assert.equal(stale.status, 1);
    assert.doesNotMatch(stale.stderr, /couldn't check/);
  });

  it("exec passes everything after -- to the container unchanged", () => {
    const fx = fixture();
    fx.ok(["up"]);
    const check = (args: string[]): void => {
      fx.ok(["exec", "--", ...args]);
      assert.deepEqual(fx.lastCommand(), args);
    };
    // Known hard ones, so they run every time.
    check(["", "a b", 'a"&b', "%PATH%", "^", "$HOME", "x\\", "é 😀"]);
    check(["--", "-h", "--help", "--container-id", "007", "1e3", "help"]);
    check(["one\ntwo\n", "\r\n", "'"]);
    hegel.test(
      (tc) => {
        const count = tc.draw(gs.integers({ minValue: 1, maxValue: 4 }));
        check(Array.from({ length: count }, () => drawCommandArgument(tc)));
      },
      { testCases: 10, suppressHealthCheck: [hegel.HealthCheck.TooSlow] },
    );
  });
});

/** The URI for the worktree `feat-one` at this path. */
const uriOf = (worktree: string): string =>
  `vscode-remote://dev-container+${Buffer.from(worktree).toString("hex")}/workspaces/feat-one`;

describe("weka code", () => {
  for (const [name, codeAt, windows] of [
    ["VS Code on Windows", "C:\\VS Code\\bin\\code", true],
    ["a Linux VS Code", "\\\\wsl.localhost\\Test\\usr\\bin\\code", false],
  ] as const) {
    it(
      `in WSL, gives ${name} a path that it can read`,
      { skip: process.platform === "win32" && "WSL paths are Linux ones" },
      () => {
        const fx = fixture();
        // Says where Windows finds `code`, and puts other paths in the distro.
        const wslpath = join(fx.fake.binDir, "wslpath");
        writeFileSync(
          wslpath,
          `#!/bin/sh
if [ "$1" = -u ]; then printf '%s\\n' "$HOME_AT"; exit; fi
case "$2" in
  */code) printf '%s\\n' "$CODE_AT" ;;
  *) printf '%s%s\\n' '\\\\wsl.localhost\\Test' "$2" ;;
esac
`,
          { mode: 0o755 },
        );
        // The Windows user's folder, with an empty known_hosts.
        const home = join(fx.fake.dataDir, "home");
        writeText(join(home, ".ssh", "known_hosts"), "");
        writeFileSync(
          join(fx.fake.binDir, "cmd.exe"),
          `#!/bin/sh\nprintf '%s\\n' 'C:\\Users\\me'\n`,
          { mode: 0o755 },
        );
        const fake = {
          WSL_DISTRO_NAME: "Test",
          CODE_AT: codeAt,
          HOME_AT: home,
        };
        const added = (): number =>
          fx
            .calls("devcontainer")
            .filter((args) => args.at(-1)?.includes("known_hosts")).length;
        fx.ok(["up"], { fake });
        assert.equal(added(), windows ? 1 : 0);
        // Once more, for a container that was already running.
        fx.ok(["code"], { fake });
        assert.equal(added(), windows ? 2 : 0);
        const uri = fx.calls("code")[0]?.[1] ?? "";
        const hex = /\+([0-9a-f]+)\//.exec(uri)?.[1] ?? "";
        const host = Buffer.from(hex, "hex").toString("utf8");
        const prefix = "\\\\wsl.localhost\\Test";
        assert.equal(host.startsWith(prefix), windows, host);
        assert.equal(
          canonicalPath(windows ? host.slice(prefix.length) : host),
          canonicalPath(fx.worktree),
        );
      },
    );
  }

  it("opens a running container without starting it again", () => {
    const fx = fixture();
    fx.ok(["up"]);
    const ups = (): number =>
      fx.calls("devcontainer").filter((args) => args[0] === "up").length;
    const upsBefore = ups();
    for (const [args, cwd] of [
      [["code"], fx.worktree],
      [["code", "feat/one"], fx.primary],
    ] as const) {
      const result = fx.ok(args, { cwd });
      assert.equal(result.stdout, "Opened feat/one in VS Code.\n");
      assert.equal(result.stderr, "");
    }
    assert.equal(ups(), upsBefore);
    const opened = fx.calls("code");
    assert.equal(opened.length, 2);
    for (const [flag, uri] of opened) {
      assert.equal(flag, "--folder-uri");
      const hex = /\+([0-9a-f]+)\//.exec(uri ?? "")?.[1] ?? "";
      const host = Buffer.from(hex, "hex").toString("utf8");
      assert.equal(canonicalPath(host), canonicalPath(fx.worktree));
      assert.equal(uri, uriOf(host));
    }
    // Else VS Code could look for the container in another Compose project.
    const project = composeProjectName(canonicalPath(fx.primary), "feat-one");
    const launches = fx.fake
      .calls()
      .filter((c) => c.tool === "code" && c.args[0] !== "--version");
    for (const call of launches) assert.equal(call.project, project);
  });

  it("says so and starts the container when it isn't running", () => {
    const fx = fixture();
    const created = fx.ok(["code"]);
    assert.match(
      created.stderr,
      /feat\/one isn't running, so weka is starting/,
    );
    assert.match(created.stdout, /^Created .*\n(.*\n)*Opened feat\/one/);
    fx.ok(["down"]);
    assert.match(
      fx.ok(["code"]).stdout,
      /^Started .*\n(.*\n)*Opened feat\/one/,
    );
    assert.equal(fx.fake.state().containers[0]?.running, true);
    assert.equal(fx.calls("code").length, 2);
  });

  it("doesn't open VS Code when the container can't start", () => {
    const fx = fixture();
    const refused = (fake: Record<string, string>, pattern: RegExp): void => {
      const result = fx.weka(["code"], { fake });
      assert.equal(result.status, 1);
      assert.match(result.stderr, pattern);
      assert.deepEqual(fx.calls("code"), []);
    };
    refused(
      { WEKA_FAKE_FAIL: "devcontainer:up" },
      /weka code: devcontainer up/,
    );
    refused({ WEKA_FAKE_DOCKER_DOWN: "1" }, /container engine isn't running/);
  });

  it("starts the current worktree's container and opens it with weka up --code", () => {
    const fx = fixture();
    const ups = (): number =>
      fx.calls("devcontainer").filter((args) => args[0] === "up").length;
    const created = fx.ok(["up", "--code"]);
    assert.match(
      created.stdout,
      /^Created the dev container for feat\/one\.\n(.*\n)*Opened feat\/one in VS Code\.\n$/,
    );
    const [flag, uri] = fx.calls("code")[0] ?? [];
    assert.equal(flag, "--folder-uri");
    const hex = /\+([0-9a-f]+)\//.exec(uri ?? "")?.[1] ?? "";
    const host = Buffer.from(hex, "hex").toString("utf8");
    assert.equal(canonicalPath(host), canonicalPath(fx.worktree));

    const upsBefore = ups();
    const again = fx.ok(["up", "feat/one", "--code"], { cwd: fx.primary });
    assert.match(
      again.stdout,
      /^The dev container for feat\/one is already running\.\n(.*\n)*Opened feat\/one in VS Code\.\n$/,
    );
    assert.equal(ups(), upsBefore + 1);
    assert.equal(fx.calls("code").length, 2);
  });

  it("keeps the container when weka up --code can't open it", () => {
    const fx = fixture();
    const result = fx.weka(["up", "--code"], {
      fake: { WEKA_FAKE_FAIL: "code:--folder-uri" },
    });
    assert.equal(result.status, 1);
    assert.match(result.stdout, /^Created the dev container for feat\/one/);
    assert.match(result.stderr, /weka code: code failed: exit code 1/);
    assert.match(result.stderr, /kept\. .*'weka code'/);
    assert.equal(fx.fake.state().containers[0]?.running, true);
  });

  it("doesn't open VS Code when weka up --code can't start the container", () => {
    const fx = fixture();
    const result = fx.weka(["up", "--code"], {
      fake: { WEKA_FAKE_FAIL: "devcontainer:up" },
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /weka up: devcontainer up/);
    assert.deepEqual(fx.calls("code"), []);
  });

  it("passes --rebuild and --yes on to up with weka up --code", () => {
    const fx = fixture();
    fx.ok(["up"]);
    const result = fx.ok(["up", "--rebuild", "--yes", "--code"]);
    assert.match(result.stdout, /because --rebuild was given\./);
    assert.match(result.stdout, /\nOpened feat\/one in VS Code\.\n$/);
  });

  it("opens a shell with weka up --shell, and exits as the shell does", () => {
    const fx = fixture();
    const result = fx.weka(["up", "--shell"], {
      fake: behaviour({ status: 3, stdout: "in the shell\n" }),
    });
    assert.equal(result.status, 3, result.stderr);
    assert.match(
      result.stdout,
      /^Created the dev container for feat\/one\.\n(.*\n)*in the shell\n$/,
    );
    assert.doesNotMatch(result.stderr, /kept/);
    assert.deepEqual(fx.lastCommand().slice(0, 2), ["sh", "-c"]);
    assert.deepEqual(fx.calls("code"), []);
  });

  it("opens VS Code and then a shell with weka up --code --shell", () => {
    const fx = fixture();
    const result = fx.ok(["up", "feat/one", "--code", "--shell"], {
      cwd: fx.primary,
      fake: behaviour({ stdout: "in the shell\n" }),
    });
    assert.match(
      result.stdout,
      /\nOpened feat\/one in VS Code\.\nin the shell\n$/,
    );
    assert.equal(fx.calls("code").length, 1);
  });

  it("opens no shell when weka up --code --shell can't open VS Code", () => {
    const fx = fixture();
    const result = fx.weka(["up", "--code", "--shell"], {
      fake: {
        WEKA_FAKE_FAIL: "code:--folder-uri",
        ...behaviour({ stdout: "in the shell\n" }),
      },
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /kept\. .*'weka code'/);
    assert.doesNotMatch(result.stdout, /in the shell/);
  });

  it("opens no shell when weka up --shell can't start the container", () => {
    const fx = fixture();
    const result = fx.weka(["up", "--shell"], {
      fake: { WEKA_FAKE_FAIL: "devcontainer:up" },
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /weka up: devcontainer up/);
    assert.equal(
      fx.calls("devcontainer").filter((args) => args[0] === "exec").length,
      0,
    );
  });

  it("opens the kept container after a no to recreating it", () => {
    const fx = fixture();
    fx.ok(["up"]);
    const result = fx.ok(["up", "--rebuild", "--code"]);
    assert.match(result.stderr, /wasn't rebuilt, and was left running/);
    assert.match(result.stdout, /^Opened feat\/one in VS Code\.\n$/);
  });

  it("opens a shell in the kept container after a no to recreating it", () => {
    const fx = fixture();
    fx.ok(["up"]);
    const result = fx.weka(["up", "--rebuild", "--shell"], {
      fake: behaviour({ status: 3, stdout: "in the shell\n" }),
    });
    assert.equal(result.status, 3, result.stderr);
    assert.match(result.stderr, /wasn't rebuilt, and was left running/);
    assert.equal(result.stdout, "in the shell\n");
  });

  // Windows has no signals, so there the fake would just exit.
  it(
    "points to weka shell when weka up --shell can't run one",
    {
      skip: WINDOWS,
    },
    () => {
      const fx = fixture();
      const result = fx.weka(["up", "feat/one", "--shell"], {
        cwd: fx.primary,
        fake: behaviour({ kill: true }),
      });
      assert.equal(result.status, 1);
      assert.match(result.stdout, /^Created the dev container for feat\/one/);
      assert.match(result.stderr, /weka shell: devcontainer exec failed/);
      assert.match(result.stderr, /kept\. .*'weka shell feat\/one'/);
    },
  );

  it("asks once, and opens nothing, when the kept container is stopped", () => {
    const fx = fixture();
    const compose = (tag: string): void =>
      writeText(
        join(fx.worktree, "compose.json"),
        JSON.stringify({
          services: { app: { image: `a:${tag}` }, db: { image: "b:1" } },
        }),
      );
    compose("1");
    writeText(
      join(fx.worktree, "weka.json"),
      JSON.stringify({
        minimumVersion: "0.1.0",
        devcontainer: {
          dockerComposeFile: "../compose.json",
          service: "app",
          workspaceFolder: "/w",
        },
      }),
    );
    fx.ok(["up"]);
    const app = fx.fake
      .state()
      .containers.find((c) => c.labels["com.docker.compose.service"] === "app");
    assert.ok(app);
    execFileSync("docker", ["stop", app.id], {
      cwd: fx.worktree,
      env: fx.environment(),
      shell: WINDOWS,
    });
    compose("2");
    const result = fx.weka(["up", "--code"]);
    assert.equal(result.status, 1);
    assert.equal(result.stderr.match(/is out of date, and/g)?.length, 1);
    assert.match(result.stderr, /didn't open VS Code, because/);
    assert.deepEqual(fx.calls("code"), []);
    const shell = fx.weka(["up", "--shell"]);
    assert.equal(shell.status, 1);
    assert.match(shell.stderr, /didn't open a shell, because/);
    const both = fx.weka(["up", "--code", "--shell"]);
    assert.match(both.stderr, /didn't open VS Code or a shell, because/);
  });

  it("opens a new worktree with weka new --code", () => {
    const fx = fixture();
    const result = fx.weka(["new", "two", "--code"], { cwd: fx.primary });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /\nOpened two in VS Code\.\n\nNext:\n/);
    const opens = fx.calls("code");
    assert.equal(opens.length, 1);
    assert.equal(opens[0]?.[0], "--folder-uri");
    assert.doesNotMatch(result.stdout, /weka code two/);
  });

  it("opens a shell in a new worktree with weka new --shell", () => {
    const fx = fixture();
    const result = fx.weka(["new", "two", "--code", "--shell"], {
      cwd: fx.primary,
      fake: behaviour({ status: 3, stdout: "in the shell\n" }),
    });
    assert.equal(result.status, 3, result.stderr);
    assert.match(result.stdout, /\nOpened two in VS Code\.\n/);
    assert.match(result.stdout, /\nin the shell\n$/);
    assert.doesNotMatch(result.stdout, /weka (shell|code) two/);
    assert.equal(fx.calls("code").length, 1);
  });

  it("keeps the new worktree when weka new --code can't open it", () => {
    const fx = fixture();
    const result = fx.weka(["new", "two", "--code"], {
      cwd: fx.primary,
      fake: { WEKA_FAKE_FAIL: "code:--folder-uri" },
    });
    assert.equal(result.status, 1);
    assert.match(result.stdout, /^Created worktree /);
    assert.match(result.stderr, /weka code: code failed: exit code 1/);
    assert.match(result.stderr, /kept\. .*'weka code two'/);
    assert.match(result.stdout, /\n {2}weka code two /);
    assert.ok(existsSync(join(`${fx.primary}.worktrees`, "two")));
    assert.equal(fx.fake.state().containers[0]?.running, true);
  });

  it("points to weka code when weka new --code can't start the container", () => {
    const fx = fixture();
    const result = fx.weka(["new", "two", "--code"], {
      cwd: fx.primary,
      fake: { WEKA_FAKE_FAIL: "devcontainer:up" },
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /kept\. .*'weka code two'/);
    assert.ok(existsSync(join(`${fx.primary}.worktrees`, "two")));
    assert.deepEqual(fx.calls("code"), []);
  });

  it("explains a missing code command, a failing one and a missing config", () => {
    const fx = fixture();
    // A PATH with git and the fake Docker tools, and nothing else.
    const bin = tempDir();
    for (const tool of ["docker", "devcontainer"]) {
      const name = WINDOWS ? `${tool}.cmd` : tool;
      copyFileSync(join(fx.fake.binDir, name), join(bin, name));
      if (!WINDOWS) chmodSync(join(bin, name), 0o755);
    }
    const found = spawnSync(WINDOWS ? "where.exe" : "which", ["git"], {
      encoding: "utf8",
    }).stdout.split(/\r?\n/)[0]!;
    if (!WINDOWS) symlinkSync(found, join(bin, "git"));
    const path = WINDOWS ? `${bin}${delimiter}${dirname(found)}` : bin;
    const others = Object.entries(fx.environment()).filter(
      ([key]) => key.toUpperCase() !== "PATH",
    );
    const missing = fx.weka(["code"], {
      env: { ...Object.fromEntries(others), PATH: path },
    });
    assert.equal(missing.status, 1);
    assert.match(
      missing.stderr,
      /weka code: VS Code's 'code' command isn't on/,
    );
    assert.deepEqual(fx.fake.state().containers, [], "nothing was started");

    const upped = fx.weka(["up", "--code"], {
      env: { ...Object.fromEntries(others), PATH: path },
    });
    assert.equal(upped.status, 1);
    assert.match(upped.stderr, /weka up: VS Code's 'code' command isn't on/);
    assert.deepEqual(fx.fake.state().containers, [], "nothing was started");

    const made = fx.weka(["new", "two", "--code"], {
      cwd: fx.primary,
      env: { ...Object.fromEntries(others), PATH: path },
    });
    assert.equal(made.status, 1);
    assert.match(made.stderr, /weka new: VS Code's 'code' command isn't on/);
    assert.ok(!existsSync(join(`${fx.primary}.worktrees`, "two")));
    assert.equal(
      execFileSync("git", ["branch", "--list", "two"], {
        cwd: fx.primary,
        env: isolatedGitEnv(),
        encoding: "utf8",
      }),
      "",
    );

    fx.ok(["up"]);
    const failed = fx.weka(["code"], {
      fake: { WEKA_FAKE_FAIL: "code:--folder-uri" },
    });
    assert.equal(failed.status, 1);
    assert.match(failed.stderr, /weka code: code failed: exit code 1/);

    rmSync(join(fx.worktree, ".devcontainer", "devcontainer.json"));
    // The check writes it again.
    fx.ok(["code"]);
  });
});
