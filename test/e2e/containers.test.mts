import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import { createServer, type Server } from "node:net";
import { basename, delimiter, dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";

import { z } from "zod";

import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";

import { VSCODE_AREAS, worktreeColour } from "../../src/colour.mts";
import {
  composeProjectName,
  configHash,
} from "../../src/devcontainer-config.mts";
import { exec } from "../../src/exec.mts";
import { TRUST_SCRIPT } from "../../src/git-settings.mts";
import { canonicalPath } from "../../src/paths.mts";
import { readRegistry, registryPath, writeRegistry } from "../../src/ports.mts";
import { makeFakeDocker, type FakeDocker } from "../support/fake-docker.mts";
import { isolatedGitEnv } from "../support/git-env.mts";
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
  writeText,
  type CliResult,
} from "./helpers.mts";

const IMAGE = "mcr.microsoft.com/devcontainers/base:ubuntu";
const CONFIG = {
  minimumVersion: "0.1.0",
  ports: { web: 3000 },
  devcontainer: { image: IMAGE },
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

function git(cwd: string, args: readonly string[]): string {
  return execFileSync("git", args, {
    cwd,
    env: isolatedGitEnv(),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

interface RunOptions {
  cwd?: string;
  /** WEKA_FAKE_* variables. */
  fake?: Record<string, string>;
  input?: string;
  env?: NodeJS.ProcessEnv;
}

/**
 * A repository with one worktree, `feat/one`, and a fake Docker and state
 * folder of its own, so tests can run at the same time.
 */
function fixture() {
  const dir = tempDir();
  const { clone: primary } = template.cloneTemplate(dir);
  const worktree = join(`${primary}.worktrees`, "feat-one");
  git(primary, ["worktree", "add", "-q", "-b", "feat/one", worktree]);
  const fake = makeFakeDocker();
  fakes.push(fake);
  const stateDir = join(dir, "state");

  const environment = (
    overrides: Record<string, string> = {},
    base: NodeJS.ProcessEnv = isolatedGitEnv(),
  ): NodeJS.ProcessEnv =>
    fake.env({ ...base, WEKA_STATE_DIR: stateDir }, overrides);

  /** Runs the built CLI without blocking, so other tests carry on. */
  const weka = (
    args: readonly string[],
    options: RunOptions = {},
  ): Promise<CliResult> =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [DIST_CLI, ...args], {
        cwd: options.cwd ?? worktree,
        env: options.env ?? environment(options.fake),
      });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8").on("data", (text) => (stdout += text));
      child.stderr.setEncoding("utf8").on("data", (text) => (stderr += text));
      child.on("error", reject);
      child.on("close", (status) =>
        resolve({ status: status ?? 1, stdout, stderr }),
      );
      child.stdin.end(options.input ?? "");
    });

  /** Runs weka and fails the test unless it succeeds. */
  const ok = async (
    args: readonly string[],
    options: RunOptions = {},
  ): Promise<CliResult> => {
    const result = await weka(args, options);
    assert.equal(result.status, 0, `${args.join(" ")}: ${result.stderr}`);
    return result;
  };

  const config = (value: unknown, root = worktree): void =>
    writeText(join(root, "weka.json"), JSON.stringify(value));

  const registry = () => readRegistry(registryPath(stateDir));

  /** The one container, or the Compose service's. */
  const container = (service?: string) => {
    const all = fake.state().containers;
    const found =
      service === undefined
        ? all[0]
        : all.find((c) => c.labels["com.docker.compose.service"] === service);
    assert.ok(found, "a container");
    if (service === undefined) assert.equal(all.length, 1);
    return found;
  };

  /** The devcontainer.json subcommands run since `from`, such as `build`. */
  const cliCalls = (from = 0): string[] =>
    fake
      .calls()
      .slice(from)
      .filter((call) => call.tool === "devcontainer")
      .map((call) => call.args[0]!)
      // The second always follows `up`, and one test of its own checks it.
      .filter((name) => !["--version", "run-user-commands"].includes(name));

  return {
    dir,
    primary,
    worktree,
    fake,
    stateDir,
    environment,
    weka,
    ok,
    config,
    registry,
    container,
    cliCalls,
  };
}

const generatedPath = (worktree: string): string =>
  join(worktree, ".devcontainer", "devcontainer.json");

const generatedSchema = z.looseObject({
  image: z.string().optional(),
  appPort: z.array(z.string()).optional(),
  workspaceFolder: z.string(),
  containerEnv: z.record(z.string(), z.string()),
  runArgs: z.array(z.string()).optional(),
  build: z.looseObject({ options: z.unknown().optional() }).optional(),
});

/** What weka adds to workbench.colorCustomizations for a worktree called `name`. */
function coloursOf(name: string): Record<string, string> {
  const { background, foreground } = worktreeColour(name);
  const colours: Record<string, string> = {};
  for (const area of VSCODE_AREAS) {
    colours[area.background] = background;
    for (const key of area.foregrounds) colours[key] = foreground;
  }
  return colours;
}

/** The VS Code settings that keep it off the worktree's host ports, which `file` publishes. */
function portSettings(file: { appPort: string[] }): Record<string, unknown> {
  return {
    "remote.forwardOnOpen": false,
    "remote.portsAttributes": Object.fromEntries(
      file.appPort.map((spec) => [
        spec.split(":")[1],
        { onAutoForward: "ignore" },
      ]),
    ),
  };
}

/** The customizations of a worktree called `name`, for a user with the others and a status bar of their own. */
function withOwnStatusBar(
  name: string,
  ports: Record<string, unknown>,
): unknown {
  const { "statusBar.foreground": _, ...rest } = coloursOf(name);
  return {
    vscode: {
      extensions: ["a.b"],
      settings: {
        "editor.tabSize": 2,
        ...ports,
        "workbench.colorCustomizations": {
          ...rest,
          "statusBar.background": "#010203",
        },
      },
    },
  };
}

function generated(worktree: string) {
  return generatedSchema.parse(JSON.parse(readText(generatedPath(worktree))));
}

/** A Compose config that runs `initializeCommand`. */
function withInitialize(initializeCommand: unknown) {
  return {
    ...CONFIG,
    devcontainer: {
      dockerComposeFile: "../compose.json",
      service: "app",
      initializeCommand,
    },
  };
}

/** Listens on `port` until closed, as another program would. */
function listen(port: number): Promise<Server> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen({ port, host: "0.0.0.0" }, () => resolve(server));
  });
}

/** Runs `weka up` before and after losing the build cache, then with a changed file. */
const checkLostCache = async (
  devcontainer: Record<string, unknown>,
  fake: Record<string, string>,
  recreates: boolean,
): Promise<void> => {
  const fx = fixture();
  const folder = join(fx.worktree, ".devcontainer");
  writeText(join(folder, "Dockerfile"), "FROM base:1\nCOPY src /src\n");
  writeText(
    join(folder, "compose.json"),
    JSON.stringify({
      services: {
        app: {
          build: { context: "..", dockerfile: ".devcontainer/Dockerfile" },
        },
      },
    }),
  );
  fx.config({ ...CONFIG, devcontainer });
  const up = async (time: string): Promise<string> =>
    (
      await fx.ok(["up", "--yes"], {
        fake: { ...fake, WEKA_FAKE_BUILD_TIME: time },
      })
    ).stdout;

  await up("1");
  assert.match(await up("1"), /already running/);
  assert.match(
    await up("2"),
    recreates ? /because the image changed/ : /already running/,
  );
  writeText(join(fx.worktree, "src", "hello.txt"), "changed\n");
  assert.match(await up("2"), /because the image changed/);
};

describe("weka up and down", { concurrency: 4 }, () => {
  it("creates, leaves alone, stops and starts a container", async () => {
    const fx = fixture();

    const created = await fx.ok(["up"]);
    const [entry] = fx.registry();
    assert.ok(entry);
    assert.equal(entry.repo, canonicalPath(fx.primary));
    assert.equal(entry.worktree, "feat-one");
    assert.equal(
      created.stdout,
      `Created the dev container for feat/one.\n  web: localhost:${entry.hostPort} -> 3000\n`,
    );
    const first = fx.container();
    assert.deepEqual(first.ports, [entry.hostPort]);
    assert.ok(existsSync(join(fx.worktree, ".weka", "schema.json")));
    assert.ok(!existsSync(join(fx.primary, ".weka", "schema.json")));

    const file = readText(generatedPath(fx.worktree));
    const json = generated(fx.worktree);
    assert.equal(json.image, IMAGE);
    assert.deepEqual(json.appPort, [`127.0.0.1:${entry.hostPort}:3000`]);
    assert.equal(json.workspaceFolder, "/workspaces/feat-one");
    assert.equal(
      json.containerEnv["WEKA_HOST_PORT_WEB"],
      String(entry.hostPort),
    );
    assert.match(first.labels["weka.config"]!, /^[0-9a-f]{16}\.[0-9a-f]{16}$/);
    assert.ok(
      json.runArgs?.includes(`weka.config=${first.labels["weka.config"]}`),
    );
    const gitDir = git(fx.worktree, ["rev-parse", "--absolute-git-dir"]);
    assert.match(readText(join(gitDir, "weka-gitfile")), /^gitdir: \//);
    assert.equal(
      readText(join(gitDir, "weka-gitdir")),
      "/workspaces/feat-one/.git\n",
    );

    writeText(generatedPath(fx.worktree), "edited by hand\n");
    let from = fx.fake.calls().length;
    const again = await fx.ok(["up"]);
    assert.match(again.stdout, /is already running/);
    assert.deepEqual(fx.cliCalls(from), ["up"]);
    assert.equal(fx.container().id, first.id);
    assert.equal(readText(generatedPath(fx.worktree)), file);

    assert.match((await fx.ok(["down"])).stdout, /^Stopped/);
    assert.equal(fx.container().running, false);
    assert.equal(fx.registry().length, 1);
    assert.match((await fx.ok(["down"])).stdout, /already stopped/);

    from = fx.fake.calls().length;
    assert.match((await fx.ok(["up"])).stdout, /^Started/);
    assert.deepEqual(fx.cliCalls(from), ["up"]);
    assert.equal(fx.container().id, first.id);
    assert.equal(fx.container().running, true);
  });

  it("colours VS Code by the name that the worktree was first known by", async () => {
    const fx = fixture();
    fx.config({
      ...CONFIG,
      devcontainer: {
        image: IMAGE,
        customizations: {
          vscode: {
            extensions: ["a.b"],
            settings: {
              "editor.tabSize": 2,
              "workbench.colorCustomizations": {
                "statusBar.background": "#010203",
              },
            },
          },
        },
      },
    });
    const file = () => JSON.parse(readText(generatedPath(fx.worktree)));
    const colours = (): unknown => file().customizations;
    const expected = (name: string): unknown =>
      withOwnStatusBar(name, portSettings(file()));
    // Not the folder's name, feat-one. A plain `weka up` is enough.
    await fx.ok(["up"]);
    assert.deepEqual(colours(), expected("feat/one"));
    const { id } = fx.container();

    for (const args of [
      ["switch", "-q", "-c", "other"],
      ["branch", "-m", "renamed"],
      ["switch", "-q", "--detach"],
    ]) {
      git(fx.worktree, args);
      // Each step starts from the one before.
      // oxlint-disable-next-line no-await-in-loop
      assert.match((await fx.ok(["up"])).stdout, /already running/);
      assert.deepEqual(colours(), expected("feat/one"));
      const calls = fx.fake.calls().filter((c) => c.args[0] === "exec");
      const last = calls.findLast((c) => c.args.includes("feat/one"));
      assert.equal(last?.tool, "docker");
      assert.deepEqual(last.args.slice(0, 9), [
        "exec",
        "-i",
        "-u",
        "0",
        id,
        "sh",
        "-s",
        "--",
        "feat/one",
      ]);
      // On Windows, a docker.cmd can't take line breaks. The script is on stdin.
      const all = calls.flatMap((call) => call.args);
      assert.ok(all.every((arg) => !arg.includes("\n")));
    }

    // Even another colour is no reason to recreate the container.
    const gitDir = git(fx.worktree, ["rev-parse", "--absolute-git-dir"]);
    writeText(join(gitDir, "weka-title"), "another\n");
    assert.match((await fx.ok(["up"])).stdout, /already running/);
    assert.deepEqual(colours(), expected("another"));
    assert.equal(fx.container().id, id);
    assert.ok(!existsSync(join(fx.worktree, ".vscode", "settings.json")));
  });

  it("labels the container as a weka without colours does", async () => {
    const fx = fixture();
    fx.config(CONFIG);
    await fx.ok(["up"]);
    const label = fx.container().labels["weka.config"]!;
    const file = JSON.parse(readText(generatedPath(fx.worktree)));
    assert.deepEqual(file.customizations, {
      vscode: {
        settings: {
          ...portSettings(file),
          "workbench.colorCustomizations": coloursOf("feat/one"),
        },
      },
    });
    // What weka hashes: no colours, no label yet, and no host values here.
    delete file.customizations.vscode.settings["workbench.colorCustomizations"];
    assert.deepEqual(file.runArgs.splice(-2), [
      "--label",
      `weka.config=${label}`,
    ]);
    const text = `${JSON.stringify(file, null, 2)}\n`;
    assert.equal(label.split(".")[0], configHash([text, "", "", "[]"]));
  });

  it("only warns when it can't set up shell history", async () => {
    const fx = fixture();
    fx.config(CONFIG);
    const result = await fx.ok(["up"], {
      fake: { WEKA_FAKE_FAIL: "docker:exec" },
    });
    assert.match(
      result.stderr,
      /warning: couldn't set up shared shell history, so it is lost with the container/,
    );
  });

  it("only warns when it can't add the title to the container's terminals", async () => {
    const fx = fixture();
    const failed = await fx.ok(["up"], {
      fake: { WEKA_FAKE_FAIL: "docker:exec" },
    });
    assert.match(failed.stdout, /^Created/);
    assert.match(failed.stderr, /warning: couldn't add the worktree's name/);
    const partly = await fx.ok(["up"], {
      fake: { WEKA_FAKE_EXEC: JSON.stringify({ stdout: "can't write x\n" }) },
    });
    assert.match(partly.stderr, /warning: in the dev container: can't write x/);
    await fx.ok(["down"]);
    const started = await fx.ok(["up"]);
    assert.match(started.stdout, /^Started/);
    assert.equal(started.stderr, "");
  });

  it("adds the commands of the cli section, without recreating the container", async () => {
    const fx = fixture();
    fx.config(CONFIG);
    await fx.ok(["up"]);
    const { id } = fx.container();
    fx.config({ ...CONFIG, cli: { kaka: "tools/kaka.mts" } });
    // The container shows the script that it gets, which weka passes on.
    const fake = { WEKA_FAKE_EXEC: JSON.stringify({ stdin: true }) };
    const missing = await fx.ok(["up"], { fake });
    assert.match(missing.stdout, /already running/);
    assert.equal(fx.container().id, id);
    assert.match(
      missing.stderr,
      /^warning: tools\/kaka\.mts doesn't exist, so kaka won't work/m,
    );
    assert.match(
      missing.stderr,
      /exec node .*\/workspaces\/.*\/tools\/kaka\.mts/,
    );
    writeText(join(fx.worktree, "tools", "kaka.mts"), "");
    assert.equal((await fx.ok(["up"])).stderr, "");
  });

  it("recreates for a changed config, asking first when running", async () => {
    const fx = fixture();
    fx.config(CONFIG);
    assert.match((await fx.ok(["down"])).stdout, /has no dev container/);
    await fx.ok(["up"]);
    await fx.ok(["down"]);
    let id = fx.container().id;
    const changed = (remoteUser: string): void =>
      fx.config({ ...CONFIG, devcontainer: { image: IMAGE, remoteUser } });

    changed("a");
    const stopped = await fx.ok(["up"]);
    assert.match(stopped.stdout, /Recreated .* the configuration changed/);
    assert.doesNotMatch(stopped.stderr, /\[y\/N\]/);
    assert.notEqual(fx.container().id, id);
    id = fx.container().id;

    changed("b");
    const declined = await fx.ok(["up"], { input: "n\n" });
    assert.match(
      declined.stderr,
      /because the configuration changed\? Everything running in it will stop\. \[y\/N\]/,
    );
    assert.match(declined.stderr, /warning: .* is out of date/);
    assert.equal(declined.stdout, "");
    assert.equal(fx.container().id, id);
    assert.equal(fx.container().running, true);

    assert.match((await fx.ok(["up"], { input: "y\n" })).stdout, /^Recreated/);
    assert.notEqual(fx.container().id, id);
    id = fx.container().id;

    changed("c");
    const yes = await fx.ok(["up", "--yes"]);
    assert.doesNotMatch(yes.stderr, /\[y\/N\]/);
    assert.notEqual(fx.container().id, id);
    id = fx.container().id;

    const kept = await fx.ok(["up", "--rebuild"]);
    assert.match(kept.stderr, /wasn't rebuilt/);
    assert.equal(fx.container().id, id);

    const layers = fx.fake.state().images[IMAGE]!.layers;
    const rebuilt = await fx.ok(["up", "--rebuild", "--yes"], {
      fake: { WEKA_FAKE_IMAGE_VERSION: "2" },
    });
    assert.match(rebuilt.stdout, /because --rebuild was given/);
    assert.notEqual(fx.container().id, id);
    assert.notDeepEqual(fx.fake.state().images[IMAGE]!.layers, layers);

    const local = await fx.ok(["up", "--rebuild", "--yes"], {
      fake: { WEKA_FAKE_FAIL: "docker:pull" },
    });
    assert.match(local.stderr, /warning: couldn't pull a newer/);
  });

  it("builds every time and recreates when the image changes", async () => {
    const fx = fixture();
    fx.config({
      ...CONFIG,
      devcontainer: { build: { dockerfile: "Dockerfile", context: ".." } },
    });
    writeText(
      join(fx.worktree, ".devcontainer", "Dockerfile"),
      "FROM base:1\nCOPY src /src\n",
    );
    await fx.ok(["up"]);
    const id = fx.container().id;

    const from = fx.fake.calls().length;
    assert.match((await fx.ok(["up"])).stdout, /already running/);
    assert.deepEqual(fx.cliCalls(from), ["build", "up"]);

    writeText(join(fx.worktree, "src", "hello.txt"), "changed\n");
    const failed = await fx.weka(["up", "--yes"], {
      fake: { WEKA_FAKE_FAIL: "devcontainer:build" },
    });
    assert.equal(failed.status, 1);
    assert.match(failed.stderr, /weka up: devcontainer build failed/);
    assert.equal(fx.container().id, id);
    assert.equal(fx.container().running, true);

    const changed = await fx.ok(["up", "--yes"]);
    assert.match(changed.stdout, /because the image changed/);
    assert.notEqual(fx.container().id, id);

    const base = fx.fake.state().images["base:1"]!.layers;
    await fx.ok(["up", "--rebuild", "--yes"], {
      fake: { WEKA_FAKE_IMAGE_VERSION: "2" },
    });
    assert.notDeepEqual(fx.fake.state().images["base:1"]!.layers, base);
    assert.equal(generated(fx.worktree).build?.options, undefined);

    await fx.ok(["down"]);
    writeText(join(fx.worktree, "src", "hello.txt"), "again\n");
    const upFailed = await fx.weka(["up"], {
      fake: { WEKA_FAKE_FAIL: "devcontainer:up" },
    });
    assert.equal(upFailed.status, 1);
    assert.match(upFailed.stderr, /fake failure/);
    assert.match(upFailed.stderr, /weka up: devcontainer up failed/);
    assert.match(upFailed.stderr, /partly set up.*run 'weka up' again/);
    assert.equal(fx.registry().length, 1);
  });

  it("keeps the container when a lost build cache makes the same image again", async () => {
    const single = { build: { dockerfile: "Dockerfile", context: ".." } };
    const compose = { dockerComposeFile: "compose.json", service: "app" };
    const classic = { WEKA_FAKE_CLASSIC_STORE: "1" };
    await Promise.all([
      checkLostCache(single, {}, false),
      checkLostCache(compose, {}, false),
      // Without support for fixed times, weka still works.
      checkLostCache(single, classic, true),
      checkLostCache(compose, classic, true),
      checkLostCache(compose, { WEKA_FAKE_FAIL: "docker:buildx bake" }, true),
    ]);
  });

  it("recreates a container whose setup didn't finish", async () => {
    const fx = fixture();
    fx.config({
      ...CONFIG,
      devcontainer: { ...CONFIG.devcontainer, postCreateCommand: "exit 1" },
    });
    const failed = await fx.weka(["up"]);
    assert.equal(failed.status, 1);
    assert.match(failed.stderr, /postCreateCommand failed/);
    const { id } = fx.container();

    const declined = await fx.ok(["up"], { input: "n\n" });
    assert.match(declined.stderr, /may be only partly set up/);
    assert.equal(fx.container().id, id);

    // It fails again, rather than reporting that the container is running.
    const again = await fx.weka(["up", "--yes"]);
    assert.equal(again.status, 1);
    const second = fx.container().id;
    assert.notEqual(second, id);

    fx.config(CONFIG);
    await fx.ok(["up", "--yes"]);
    const fixed = fx.container().id;
    assert.notEqual(fixed, second);
    assert.match((await fx.ok(["up"])).stdout, /already running/);
    assert.equal(fx.container().id, fixed);
  });

  it("limits the network before the config's commands run, unless weka.json says not to", async () => {
    const fx = fixture();
    /** The scripts that weka ran with the right to change the network, and the CLI's commands. */
    const steps = (from: number): string[] =>
      fx.fake
        .calls()
        .slice(from)
        .flatMap(({ tool, args }) =>
          tool === "devcontainer"
            ? [args[0]!]
            : args.includes("--privileged")
              ? [args.slice(args.indexOf("sh") + 1).join(" ")]
              : [],
        );
    fx.config({ ...CONFIG, network: { allow: ["pypi.org"] } });
    await fx.ok(["up"]);
    const [up, rules = "", commands] = steps(0);
    assert.deepEqual([up, commands], ["up", "run-user-commands"]);
    assert.match(
      rules,
      /^-s -- github\.com .*registry\.npmjs\.org .* pypi\.org$/,
    );
    assert.match(readText(generatedPath(fx.worktree)), /--cap-drop=NET_RAW/);

    let from = fx.fake.calls().length;
    await fx.ok(["exec", "--", "true"]);
    assert.match(steps(from)[0]!, /^-c .*iptables -w -C/);

    fx.config({ ...CONFIG, network: false });
    from = fx.fake.calls().length;
    await fx.ok(["up", "--yes"]);
    assert.deepEqual(steps(from), ["up", "-s", "run-user-commands"]);
    assert.doesNotMatch(readText(generatedPath(fx.worktree)), /NET_RAW/);
  });

  it("has git trust the workspace as root, before and after the config's commands", async () => {
    const fx = fixture();
    fx.config(CONFIG);
    await fx.ok(["up"]);
    const root = ["-i", "-u", "0", fx.container().id, "sh", "-s", "--"];
    const scripts = readText(join(fx.fake.dataDir, "scripts.jsonl"))
      .trim()
      .split("\n")
      .map((line) =>
        z
          .object({ args: z.array(z.string()), input: z.string() })
          .parse(JSON.parse(line)),
      );
    const [first] = scripts;
    assert.deepEqual(first?.args, [...root, "/workspaces/feat-one"]);
    assert.equal(first.input, TRUST_SCRIPT);
    assert.ok(
      scripts.some(
        ({ args, input }) =>
          args.join(" ") === root.join(" ") &&
          input.includes("safe.directory '/workspaces/feat-one'"),
      ),
    );
    const calls = fx.fake.calls().map(({ args }) => args);
    const trusted = calls.findIndex(
      (args) => args.at(-1) === "/workspaces/feat-one",
    );
    const commands = calls.findIndex((args) => args[0] === "run-user-commands");
    assert.ok(trusted !== -1 && trusted < commands);
  });

  it("warns about unknown hosts in weka.json, but not about default ones", async () => {
    const fx = fixture();
    const unknown = async (hosts: string): Promise<string> => {
      const fake = { WEKA_FAKE_UNKNOWN_HOSTS: hosts };
      return (await fx.ok(["up"], { fake })).stderr;
    };
    fx.config({ ...CONFIG, network: { allow: ["a.test", "b.test"] } });
    assert.match(
      await unknown("github.com\nb.test"),
      /warning: couldn't look up these allowed hosts, .* to them: b\.test\n/,
    );
    assert.doesNotMatch(await unknown("github.com"), /look up/);
    fx.config({ ...CONFIG, network: { allow: ["a.test"], defaults: false } });
    assert.match(
      await unknown("a.test"),
      /couldn't look up any of the allowed/,
    );
  });

  it("stops a container whose network it can't limit, and runs nothing in it", async () => {
    const fx = fixture();
    fx.config(CONFIG);
    const fake = { WEKA_FAKE_NO_IPTABLES: "1" };
    const failed = await fx.weka(["up"], { fake });
    assert.equal(failed.status, 1);
    assert.match(
      failed.stderr,
      /couldn't limit the dev container's network: no/,
    );
    assert.equal(fx.container().running, false);
    const ran = fx.fake.calls().map(({ args }) => args[0]);
    assert.equal(ran.includes("run-user-commands"), false);

    await fx.ok(["up", "--yes"]);
    const refused = await fx.weka(["exec", "--", "true"], { fake });
    assert.equal(refused.status, 1);
    assert.equal(fx.cliCalls().includes("exec"), false);
  });

  it("moves only a taken port, and only for a container that isn't running", async () => {
    const fx = fixture();
    fx.config({ ...CONFIG, ports: { web: 3000, api: 4000 } });
    await fx.ok(["up"]);
    const port = (name: string): number =>
      fx.registry().find((e) => e.name === name)!.hostPort;
    const web = port("web");
    const api = port("api");

    const server = await listen(web);
    try {
      const running = await fx.ok(["up"]);
      assert.match(running.stdout, /already running/);
      assert.equal(port("web"), web);

      await fx.ok(["down"]);
      const moved = await fx.ok(["up"]);
      assert.match(moved.stdout, /because the configuration changed/);
      assert.notEqual(port("web"), web);
      assert.equal(port("api"), api);
      assert.ok(
        moved.stderr.includes(`web: ${web} is in use, now ${port("web")}\n`),
        moved.stderr,
      );
      assert.deepEqual(
        fx.container().ports.toSorted((a, b) => a - b),
        [port("web"), api].toSorted((a, b) => a - b),
      );
    } finally {
      server.close();
    }
  });

  it("handles a Compose project, then a config that stops using Compose", async () => {
    const fx = fixture();
    const composeFile = join(
      fx.worktree,
      ".devcontainer",
      "docker-compose.yml",
    );
    const services = (tag: string): void =>
      writeText(
        composeFile,
        JSON.stringify({
          services: {
            app: { build: { context: "..", dockerfile: "Dockerfile" } },
            db: { image: `postgres:${tag}` },
          },
        }),
      );
    services("1");
    writeText(join(fx.worktree, "Dockerfile"), "FROM base:1\n");
    fx.config({
      ...CONFIG,
      devcontainer: {
        dockerComposeFile: "docker-compose.yml",
        service: "app",
        workspaceFolder: "/code",
      },
    });
    const ids = (): string[] => fx.fake.state().containers.map((c) => c.id);
    const running = (): boolean[] =>
      fx.fake.state().containers.map((c) => c.running);

    await fx.ok(["up"]);
    const created = ids();
    assert.equal(created.length, 2);
    assert.equal(fx.container("app").ports.length, 1);
    const override = join(
      fx.worktree,
      ".devcontainer",
      "weka.compose.override.yml",
    );
    assert.match(readText(override), /weka\.config/);
    assert.match((await fx.ok(["up"])).stdout, /already running/);

    await fx.ok(["down"]);
    assert.deepEqual(running(), [false, false]);
    assert.match((await fx.ok(["up"])).stdout, /^Started/);
    assert.deepEqual(ids(), created);

    const db = fx.container("db").id;
    const app = fx.container("app").id;
    fx.config({
      ...CONFIG,
      devcontainer: {
        dockerComposeFile: "docker-compose.yml",
        service: "app",
        workspaceFolder: "/code",
        remoteUser: "a",
      },
    });
    assert.match((await fx.ok(["up", "--yes"])).stdout, /^Recreated/);
    assert.notEqual(fx.container("app").id, app);
    assert.equal(fx.container("db").id, db, "an unchanged service is kept");

    services("2");
    assert.match((await fx.ok(["up", "--yes"])).stdout, /image changed/);
    assert.notEqual(fx.container("db").id, db);

    const rebuilt = await fx.ok(["up", "--rebuild", "--yes"], {
      fake: { WEKA_FAKE_IMAGE_VERSION: "2" },
    });
    assert.match(rebuilt.stdout, /--rebuild/);
    const pulls = new Set(
      fx.fake
        .calls()
        .filter((c) => c.args[0] === "pull")
        .map((c) => c.args.at(-1)),
    );
    assert.ok(pulls.has("base:1") && pulls.has("postgres:2"));

    fx.config(CONFIG);
    const switched = await fx.ok(["up"], { input: "y\n" });
    assert.match(switched.stderr, /Everything running in it will stop\./);
    assert.ok(!existsSync(override));
    const containers = fx.fake.state().containers;
    assert.deepEqual(
      containers.map((c) => [
        c.labels["com.docker.compose.service"],
        c.running,
      ]),
      [
        ["db", false],
        [undefined, true],
      ],
    );
    assert.ok(
      !fx.fake.calls().some((c) => c.args[0] === "rm" && c.args.includes("-v")),
    );
  });

  it("keeps each worktree in its own Compose project, and handles side services alone", async () => {
    const fx = fixture();
    writeText(
      join(fx.worktree, "compose.json"),
      JSON.stringify({
        name: "shared",
        services: {
          app: { build: { context: ".", dockerfile_inline: "FROM base:1" } },
          db: { image: "postgres:1" },
        },
      }),
    );
    const devcontainer = {
      dockerComposeFile: "../compose.json",
      service: "app",
    };
    fx.config({ ...CONFIG, devcontainer });
    const env = { ...isolatedGitEnv(), COMPOSE_PROJECT_NAME: "hostile" };
    const hostile = { env: fx.environment({}, env) };

    await fx.ok(["up"], hostile);
    const project = composeProjectName(canonicalPath(fx.primary), "feat-one");
    for (const c of fx.fake.state().containers) {
      assert.equal(c.labels["com.docker.compose.project"], project);
    }
    assert.ok(
      !Object.keys(fx.fake.state().images).some((i) => i.includes("hostile")),
    );
    const db = fx.container("db").id;

    // weka's container goes, as if removed by hand; the side service stays up.
    const removeMain = (): void => {
      const id = fx.container("app").id;
      const options = { env: fx.environment() };
      assert.ok(exec("docker", ["rm", "-f", id], options).ok);
    };
    removeMain();
    assert.match((await fx.ok(["down"])).stdout, /^Stopped/);
    assert.equal(fx.container("db").running, false);
    await fx.ok(["up"]);
    assert.equal(fx.container("db").id, db);

    // Only a side service runs, and recreating still asks.
    const stopMain = (): void => {
      const id = fx.container("app").id;
      assert.ok(exec("docker", ["stop", id], { env: fx.environment() }).ok);
    };
    stopMain();
    fx.config({
      ...CONFIG,
      devcontainer: { ...devcontainer, remoteUser: "a" },
    });
    const declined = await fx.ok(["up"], { input: "n\n" });
    assert.match(declined.stderr, /Compose recreates the other services/);
    assert.match(declined.stderr, /is out of date/);
    assert.equal(fx.container("app").running, false);
  });

  it("rejects Compose ports and bad Compose files before writing anything", async () => {
    const fx = fixture();
    const composeFile = join(fx.worktree, "compose.json");
    fx.config({
      ...CONFIG,
      devcontainer: {
        dockerComposeFile: "../compose.json",
        service: "app",
      },
    });
    writeText(
      composeFile,
      JSON.stringify({
        services: {
          app: { image: "a" },
          db: { image: "b", ports: ["5432:5432"], profiles: ["x"] },
        },
      }),
    );
    const ports = await fx.weka(["up"]);
    assert.equal(ports.status, 1);
    assert.match(ports.stderr, /services declare ports: db\./);
    assert.match(ports.stderr, /"ports" section/);

    writeText(composeFile, "not a compose file");
    const invalid = await fx.weka(["up"]);
    assert.equal(invalid.status, 1);
    assert.match(invalid.stderr, /docker compose config failed:\n.*parse/);

    assert.deepEqual(fx.registry(), []);
    assert.ok(!existsSync(generatedPath(fx.worktree)));
    assert.deepEqual(fx.fake.state().containers, []);
  });

  it("targets a named worktree, using its weka.json", async () => {
    const fx = fixture();
    const other = join(`${fx.primary}.worktrees`, "other");
    git(fx.primary, ["worktree", "add", "-q", "-b", "other", other]);
    fx.config({ ...CONFIG, ports: { target: 5000 } });

    const byBranch = await fx.ok(["up", "feat/one"], { cwd: other });
    assert.match(byBranch.stdout, /target: localhost:\d+ -> 5000/);
    assert.ok(existsSync(generatedPath(fx.worktree)));
    assert.ok(!existsSync(generatedPath(other)));

    const bySlug = await fx.ok(["down", "feat-one"], { cwd: fx.primary });
    assert.match(bySlug.stdout, /^Stopped/);
  });

  it("runs the primary clone's dev container when it is named", async () => {
    const fx = fixture();

    const up = await fx.ok(["up"], { cwd: fx.primary });
    assert.match(up.stdout, /web: localhost:\d+ -> 3000/);
    // Its `.git` is the common directory, so nothing is mounted over it.
    assert.doesNotMatch(
      readText(generatedPath(fx.primary)),
      /weka-git(file|dir)/,
    );
    assert.ok(!existsSync(join(fx.primary, ".git", "weka-gitfile")));

    const down = await fx.ok(["down", basename(fx.primary)]);
    assert.match(down.stdout, /^Stopped/);
    const again = await fx.ok(["up", "main"]);
    assert.match(again.stdout, /web: localhost:\d+ -> 3000/);
  });

  it("keeps a worktree named like the primary clone's folder apart from it", async () => {
    const fx = fixture();
    const name = basename(fx.primary);
    const twin = join(`${fx.primary}.worktrees`, name);
    git(fx.primary, ["worktree", "add", "-q", "-b", "twin", twin]);

    await fx.ok(["up", "main"]);
    const refused = await fx.weka(["up", "twin"]);
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /used this folder name first/);
  });

  it("keeps the primary clone's name and files safe", async () => {
    const fx = fixture();
    const inPrimary = { cwd: fx.primary };

    const completed = await fx.ok(["__complete", "up", ""]);
    assert.match(completed.stdout, /^main$/m);
    const removable = await fx.ok(["__complete", "rm", ""]);
    assert.doesNotMatch(removable.stdout, /^main$/m);

    const none = await fx.weka(["exec", "--", "x"], inPrimary);
    assert.match(none.stderr, /Create it with 'weka up' in the primary clone/);

    const own = generatedPath(fx.primary);
    writeText(own, '{ "name": "mine" }\n');
    const refused = await fx.weka(["up"], inPrimary);
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /weka won't overwrite it/);
    assert.equal(readText(own), '{ "name": "mine" }\n');

    await fx.weka(["new", basename(fx.primary)], inPrimary);
    const worktrees = `${fx.primary}.worktrees`;
    assert.ok(!existsSync(join(worktrees, basename(fx.primary))));
  });

  it("completes the primary clone's folder name when a worktree has its branch's name", async () => {
    const fx = fixture();
    const twin = join(`${fx.primary}.worktrees`, "main");
    git(fx.primary, ["worktree", "add", "-q", "-b", "twin", twin]);

    const name = basename(fx.primary);
    const completed = await fx.ok(["__complete", "up", name]);
    assert.equal(completed.stdout, `${name}\n`);
  });

  it("refuses targets and configs it can't use", async () => {
    const fx = fixture();
    const refused = async (
      args: string[],
      message: RegExp,
      cwd?: string,
    ): Promise<void> => {
      const result = await fx.weka(args, cwd === undefined ? {} : { cwd });
      assert.equal(result.status, 1, args.join(" "));
      assert.match(result.stderr, message);
    };
    await refused(["up", "nope"], /weka up: no worktree named nope/);

    fx.config({ minimumVersion: "0.1.0" });
    await refused(["up"], /has no "devcontainer" section/);
    fx.config({ minimumVersion: "99.0.0" });
    await refused(["up", "feat/one"], /is older than/, fx.primary);
    fx.config({ minimumVersion: "0.1.0", nope: 1 });
    await refused(["up", "feat/one"], /is invalid/, fx.primary);
    unlinkSync(join(fx.worktree, "weka.json"));
    await refused(["up", "feat/one"], /has no weka\.json/, fx.primary);
    fx.config({
      ...CONFIG,
      devcontainer: {
        dockerComposeFile: "c.json",
        service: "app",
        workspaceFolder: "/w/${localWorkspaceFolderBasename}",
      },
    });
    await refused(["up"], /workspaceFolder can't use variables/);

    fx.config(CONFIG);
    writeText(generatedPath(fx.worktree), "{}\n");
    git(fx.worktree, ["add", "-f", ".devcontainer/devcontainer.json"]);
    await refused(
      ["up"],
      /git tracks .*devcontainer\.json.*remove it from git/,
    );
    assert.equal(readText(generatedPath(fx.worktree)), "{}\n");
    assert.deepEqual(fx.registry(), []);
  });

  it("reports a missing docker and a stopped engine", async () => {
    const fx = fixture();
    /** An environment whose PATH has git, and the fake docker when asked. */
    const only = (docker: boolean): NodeJS.ProcessEnv => {
      const bin = tempDir();
      const name = process.platform === "win32" ? "docker.cmd" : "docker";
      if (docker) copyFileSync(join(fx.fake.binDir, name), join(bin, name));
      const found = spawnSync(
        process.platform === "win32" ? "where.exe" : "which",
        ["git"],
        { encoding: "utf8" },
      ).stdout.split(/\r?\n/)[0]!;
      let path = bin;
      if (process.platform === "win32") {
        path += `${delimiter}${dirname(found)}`;
      } else {
        if (docker) chmodSync(join(bin, name), 0o755);
        symlinkSync(found, join(bin, "git"));
      }
      const env = fx.environment();
      for (const key of Object.keys(env)) {
        if (key.toUpperCase() === "PATH") delete env[key];
      }
      return { ...env, PATH: path };
    };

    const noDocker = await fx.weka(["up"], { env: only(false) });
    assert.equal(noDocker.status, 1);
    assert.match(
      noDocker.stderr,
      /weka up: missing prerequisites:\n {2}- docker/,
    );
    // No dev container CLI on PATH, because weka brings its own.
    const up = await fx.weka(["up"], { env: only(true) });
    assert.equal(up.status, 0, up.stderr);

    for (const command of ["up", "down"]) {
      // oxlint-disable-next-line no-await-in-loop
      const result = await fx.weka([command], {
        fake: { WEKA_FAKE_DOCKER_DOWN: "1" },
      });
      assert.equal(result.status, 1);
      assert.match(result.stderr, /container engine isn't running/);
    }
  });

  it("releases a removed worktree's ports in rm and prune", async () => {
    const fx = fixture();
    await fx.ok(["up"]);
    assert.equal(fx.registry().length, 1);
    await fx.ok(["rm", "feat/one", "--force", "--yes"], { cwd: fx.primary });
    assert.deepEqual(fx.registry(), []);

    const add = (branch: string): string => {
      const path = join(`${fx.primary}.worktrees`, branch);
      git(fx.primary, ["worktree", "add", "-q", "-b", branch, path]);
      return path;
    };
    add("pruned");
    await fx.ok(["up", "pruned"], { cwd: fx.primary });
    assert.equal(fx.registry().length, 1);
    await fx.ok(["prune", "--all", "--force", "--yes"], { cwd: fx.primary });
    assert.deepEqual(fx.registry(), []);

    add("broken");
    writeText(registryPath(fx.stateDir), "not json");
    const warned = await fx.ok(["rm", "broken", "--yes"], { cwd: fx.primary });
    assert.match(
      warned.stderr,
      /warning: couldn't release the ports of broken/,
    );
  });

  it("refuses worktrees that share a folder name, and keeps their ports", async () => {
    const fx = fixture();
    const add = (parent: string): string => {
      const path = join(fx.dir, parent, "review");
      git(fx.primary, ["worktree", "add", "-q", "-b", parent, path]);
      return path;
    };
    const first = add("a");
    const second = add("b");
    const repo = canonicalPath(fx.primary);
    const entry = { repo, worktree: "review", name: "web", hostPort: 25000 };
    writeRegistry(registryPath(fx.stateDir), [entry]);

    for (const command of ["up", "down"]) {
      // oxlint-disable-next-line no-await-in-loop
      const result = await fx.weka([command, "a"]);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /have the same folder name/);
      const stderr = result.stderr.replaceAll("\\", "/");
      assert.match(stderr, /a\/review and .*b\/review/i);
    }
    assert.deepEqual(fx.fake.calls(), []);
    assert.ok(!existsSync(generatedPath(first)));

    await fx.ok(["rm", "a", "--force", "--yes"], { cwd: fx.primary });
    assert.deepEqual(fx.registry(), [entry]);
    await fx.ok(["rm", "b", "--force", "--yes"], { cwd: fx.primary });
    assert.deepEqual(fx.registry(), []);
    assert.ok(!existsSync(second));
  });

  it("fetches bases and images when rebuilding, and notices images that changed", async () => {
    const fx = fixture();
    writeText(
      join(fx.worktree, ".devcontainer", "Dockerfile"),
      "ARG TAG\nFROM base:${TAG} AS one\nFROM one\n",
    );
    fx.config({
      ...CONFIG,
      devcontainer: {
        build: { dockerfile: "Dockerfile", args: { TAG: "7" } },
      },
    });
    await fx.ok(["up"]);
    const layers = (ref: string) => fx.fake.state().images[ref]?.layers;
    const base = layers("base:7");
    await fx.ok(["up", "--rebuild", "--yes"], {
      fake: { WEKA_FAKE_IMAGE_VERSION: "2" },
    });
    assert.notDeepEqual(layers("base:7"), base);
    // The newer base is what a plain up then builds on.
    assert.match((await fx.ok(["up"])).stdout, /already running/);

    fx.config({ ...CONFIG, devcontainer: { image: IMAGE } });
    await fx.ok(["up", "--yes"]);
    const env = fx.environment({ WEKA_FAKE_IMAGE_VERSION: "3" });
    assert.ok(exec("docker", ["pull", IMAGE], { env }).ok);
    assert.match((await fx.ok(["up", "--yes"])).stdout, /the image changed/);

    const id = fx.container().id;
    fx.config({
      ...CONFIG,
      devcontainer: { image: "missing:${localEnv:WEKA_TEST_TAG:1}" },
    });
    const failed = await fx.weka(["up", "--yes"], {
      fake: { WEKA_FAKE_FAIL: "docker:pull" },
    });
    assert.equal(failed.status, 1);
    assert.match(failed.stderr, /couldn't pull the image missing:1/);
    assert.equal(fx.container().id, id);
    assert.equal(fx.container().running, true);
  });

  it("runs initializeCommand before anything that may need its files", async () => {
    const fx = fixture();
    writeText(
      join(fx.worktree, "init.js"),
      `const fs = require("fs");
fs.writeFileSync(process.argv[2], JSON.stringify({ services: { app: { image: "a" } } }));
fs.appendFileSync("ran.txt", process.argv.slice(3).join(" ") + "\\n");
console.log("initialising");
`,
    );
    fx.config(
      withInitialize({
        nothing: "",
        empty: [],
        shell: "node init.js compose.json ${localWorkspaceFolderBasename}",
        list: ["node", "init.js", "compose.json", "${localEnv:NOPE:dflt}"],
      }),
    );
    const created = await fx.ok(["up"]);
    assert.match(created.stderr, /initialising/);
    assert.equal(readText(join(fx.worktree, "ran.txt")), "feat-one\ndflt\n");

    await fx.ok(["down"]);
    const calls = fx.fake.calls().length;
    fx.config(withInitialize("exit 3"));
    const failed = await fx.weka(["up"]);
    assert.equal(failed.status, 1);
    assert.match(failed.stderr, /initializeCommand failed: exit code 3/);
    assert.deepEqual(
      fx.fake
        .calls()
        .slice(calls)
        .filter((c) => !["--version", "info"].includes(c.args[0]!)),
      [],
    );
  });

  it("refuses a worktree path with a comma", async () => {
    const fx = fixture();
    const path = join(fx.dir, "a,b");
    git(fx.primary, ["worktree", "add", "-q", "-b", "comma", path]);
    const result = await fx.weka(["up", "comma"]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /has a comma in it/);
    assert.deepEqual(fx.registry(), []);
  });

  it("never throws, whatever the flags and whichever call fails", async () => {
    const fx = fixture();
    const failures = [
      "",
      "docker:--version",
      "docker:info",
      "docker:ps",
      "docker:inspect",
      "docker:image inspect",
      "docker:pull",
      "docker:stop",
      "docker:rm",
      "devcontainer:up",
    ];
    await hegel.testAsync(
      async (tc) => {
        const command = tc.draw(gs.sampledFrom(["up", "down"]));
        const flags = tc.draw(
          gs.arrays(gs.sampledFrom(["--rebuild", "--yes", "--nope"]), {
            maxSize: 2,
          }),
        );
        const failure = tc.draw(gs.sampledFrom(failures));
        const result = await fx.weka([command, ...flags], {
          fake: { WEKA_FAKE_FAIL: failure },
          input: "y\n",
        });
        const label = `${command} ${flags.join(" ")} ${failure}: ${result.stderr}`;
        assert.ok(result.status === 0 || result.status === 1, label);
        if (result.status === 1) {
          assert.match(result.stderr, /weka (up|down): /, label);
        }
        assert.doesNotMatch(result.stderr, /\n\s+at /, label);
      },
      {
        testCases: 12,
        // Each case starts many processes.
        suppressHealthCheck: [hegel.HealthCheck.TooSlow],
      },
    );
  });
});
