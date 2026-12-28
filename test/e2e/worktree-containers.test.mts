/** What `weka new`, `ls`, `rm` and `prune` do with dev containers. */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";

import { worktreeColour } from "../../src/colour.mts";
import { composeProjectName } from "../../src/devcontainer-config.mts";
import { canonicalPath } from "../../src/paths.mts";
import {
  readRegistry,
  registryPath,
  writeRegistry,
  type PortEntry,
} from "../../src/ports.mts";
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
  type CliResult,
} from "./helpers.mts";

const CONFIG = {
  minimumVersion: "0.1.0",
  ports: { web: 3000 },
  devcontainer: { image: "mcr.microsoft.com/devcontainers/base:ubuntu" },
};

const COMPOSE_CONFIG = {
  ...CONFIG,
  devcontainer: { dockerComposeFile: "../compose.json", service: "app" },
};

/** A project with a volume of its own, one with a fixed name, an external one and an anonymous one. */
const COMPOSE = {
  services: {
    app: { image: "app:1" },
    db: {
      image: "db:1",
      volumes: ["data:/data", "shared:/shared", "outside:/outside", "/anon"],
    },
  },
  volumes: {
    data: {},
    shared: { name: "shared-data" },
    outside: { external: true, name: "outside-data" },
  },
};

const DOWN = { WEKA_FAKE_DOCKER_DOWN: "1" };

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

function git(cwd: string, args: readonly string[]): string {
  return execFileSync("git", args, {
    cwd,
    env: isolatedGitEnv(),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

/** A repository with `files` committed, and a fake Docker and state folder of its own. */
function fixture(files: Record<string, unknown> = {}) {
  const dir = makeTempDir();
  temporary.push(dir);
  const { clone: primary } = template.cloneTemplate(dir);
  if (Object.keys(files).length > 0) {
    for (const [path, content] of Object.entries(files)) {
      writeText(join(primary, path), JSON.stringify(content));
    }
    git(primary, ["add", "-A"]);
    git(primary, ["commit", "-q", "-m", "Configure"]);
    git(primary, ["push", "-q", "origin", "main"]);
  }
  const fake = makeFakeDocker();
  fakes.push(fake);
  const stateDir = join(dir, "state");

  const weka = (
    args: readonly string[],
    options: { fake?: Record<string, string>; input?: string } = {},
  ): CliResult =>
    runCli(
      primary,
      args,
      fake.env(
        { ...isolatedGitEnv(), WEKA_STATE_DIR: stateDir },
        options.fake ?? {},
      ),
      options.input,
    );
  const ok = (...args: string[]): CliResult => {
    const result = weka(args);
    assert.equal(result.status, 0, `${args.join(" ")}: ${result.stderr}`);
    return result;
  };
  return {
    dir,
    primary,
    fake,
    stateDir,
    weka,
    ok,
    path: (slug: string) => join(`${primary}.worktrees`, slug),
    project: (slug: string) => composeProjectName(canonicalPath(primary), slug),
    ports: (): PortEntry[] => readRegistry(registryPath(stateDir)),
    /** Without the harnesses' volume, which outlives every worktree. */
    volumes: () =>
      Object.keys(fake.state().volumes).filter(
        (name) => !/^weka-[0-9a-f]+-harnesses$/.test(name),
      ),
    /** The `weka ls` line for a worktree. */
    row: (branch: string, fakeEnv: Record<string, string> = {}): string => {
      const result = weka(["ls"], { fake: fakeEnv });
      assert.equal(result.status, 0, result.stderr);
      const row = result.stdout
        .split(/\r?\n/)
        .find((line) => line.split(/\s+/)[1] === branch);
      assert.ok(row, result.stdout);
      return row;
    },
  };
}

const composeFixture = () =>
  fixture({ "weka.json": COMPOSE_CONFIG, "compose.json": COMPOSE });

/** The URL of a file in src, quoted for a script. */
const source = (name: string): string =>
  JSON.stringify(new URL(`../../src/${name}`, import.meta.url).href);

/** Docker calls that change something. */
function changes(fake: FakeDocker, from = 0): string[] {
  return fake
    .calls()
    .slice(from)
    .filter((c) => c.tool === "docker")
    .map((c) => c.args.join(" "))
    .filter((c) => /^(stop|rm|volume rm|network rm|image rm)\b/.test(c));
}

describe("weka new with a dev container", () => {
  it("records the name even when the container can't start", () => {
    const fx = fixture();
    assert.equal(fx.weka(["new", "feat/one"], { fake: DOWN }).status, 1);
    git(fx.path("feat-one"), ["switch", "-q", "-c", "other"]);
    fx.ok("up", "feat-one");
    const file = join(fx.path("feat-one"), ".devcontainer/devcontainer.json");
    const { background } = worktreeColour("feat/one");
    assert.ok(
      readText(file).includes(`"statusBar.background": "${background}"`),
    );
  });

  it("starts the container of the new worktree", () => {
    const fx = fixture();
    const result = fx.ok("new", "feat/one");
    assert.match(result.stdout, /^Created worktree .*\n {2}Branch feat\/one/);
    assert.match(
      result.stdout,
      /Created the dev container for feat\/one\.\n {2}web: localhost:\d+ -> 3000\n\nNext:\n {2}weka cd feat\/one +Go to its folder\n {2}weka shell feat\/one +Open/,
    );
    assert.match(result.stdout, /\n {2}weka exec feat\/one -- <command> /);
    // A name that a shell would read differently: its folder name is listed.
    const odd = fx.ok("new", "a$b&c", "--from", "feat/one").stdout;
    const listed = /^ {2}weka shell (\S+)/m.exec(odd)?.[1];
    assert.match(listed ?? "", /^[\w-]+$/);
    fx.ok("rm", listed ?? "", "--yes", "--force");
    assert.equal(fx.fake.state().containers.length, 1);
    assert.equal(fx.fake.state().containers[0]?.running, true);
  });

  it("creates the branch from the one that --from names", () => {
    const fx = fixture();
    const tip = (ref: string): string => git(fx.primary, ["rev-parse", ref]);
    const commit = (message: string): void => {
      git(fx.primary, ["commit", "-q", "--allow-empty", "-m", message]);
    };
    git(fx.primary, ["switch", "-q", "-c", "feature"]);
    commit("Pushed");
    git(fx.primary, ["push", "-q", "origin", "feature"]);
    git(fx.primary, ["branch", "remote-only"]);
    git(fx.primary, ["push", "-q", "origin", "remote-only"]);
    git(fx.primary, ["branch", "-D", "remote-only"]);
    commit("Local");
    git(fx.primary, ["switch", "-q", "main"]);

    const made = fx.ok("new", "a", "--from", "feature");
    assert.match(made.stdout, /Branch a: created from feature\./);
    assert.equal(tip("a"), tip("feature"));
    fx.ok("new", "b", "--from=origin/feature");
    assert.equal(tip("b"), tip("origin/feature"));
    assert.notEqual(tip("b"), tip("feature"));
    fx.ok("new", "c", "--from", "remote-only");
    assert.equal(tip("c"), tip("origin/remote-only"));

    for (const [args, pattern] of [
      [["d", "--from", "nope"], /there is no branch nope/],
      [["feature", "--from", "main"], /feature already exists/],
      [["remote-only", "--from", "main"], /remote-only already exists/],
      [["d", "--from"], /--from needs a value: --from <branch>/],
      [["d", "--from="], /--from needs a value/],
      [["--from", "--help-me", "d"], /--from needs a value/],
    ] as const) {
      const refused = fx.weka(["new", ...args]);
      assert.equal(refused.status, 1, args.join(" "));
      assert.match(refused.stderr, pattern);
    }
    assert.ok(!existsSync(fx.path("d")));
    assert.equal(git(fx.primary, ["branch", "--list", "d"]), "");
  });

  it("names the worktree what --name says", () => {
    const fx = fixture();
    const made = fx.ok("new", "feat/one", "--name", "short");
    assert.match(made.stdout, /Branch feat\/one: created from /);
    assert.ok(existsSync(fx.path("short")));
    assert.ok(!existsSync(fx.path("feat-one")));
    assert.equal(
      git(fx.path("short"), ["branch", "--show-current"]),
      "feat/one",
    );
    assert.match(made.stdout, /Created the dev container for short\./);
    assert.match(made.stdout, /\n {2}weka shell short +Open/);
    assert.match(fx.row("short"), /^ +short +feat\/one .* running/);
    const gitDir = git(fx.path("short"), ["rev-parse", "--absolute-git-dir"]);
    assert.equal(readText(join(gitDir, "weka-title")), "short\n");
    // An existing branch, and the other form of the option.
    git(fx.primary, ["branch", "existing"]);
    fx.ok("new", "existing", "--name=other");
    assert.ok(existsSync(fx.path("other")));

    for (const [name, pattern] of [
      ["short", /the name short is already taken/],
      ["SHORT", /the name SHORT is already taken/],
      ["existing", /the name existing is taken by the worktree /],
      ["a/b", /a\/b can't be used .* Try --name a-b/],
      ["..", /can't be used/],
      ["", /--name needs a value/],
    ] as const) {
      const refused = fx.weka(["new", "d", `--name=${name}`]);
      assert.equal(refused.status, 1, name);
      assert.match(refused.stderr, pattern);
    }
    assert.equal(git(fx.primary, ["branch", "--list", "d"]), "");

    fx.ok("rm", "short", "--yes", "--force");
    assert.ok(!existsSync(fx.path("short")));
    assert.equal(fx.fake.state().containers.length, 1);
  });

  it("keeps the worktree when the container can't start", () => {
    const noSection = fixture({ "weka.json": { minimumVersion: "0.1.0" } });
    const missing = noSection.weka(["new", "a"]);
    assert.equal(missing.status, 1);
    assert.match(missing.stdout, /^Created worktree /);
    assert.match(missing.stderr, /weka new: .* no "devcontainer" section/);
    assert.match(missing.stderr, /worktree was kept.*'weka up a'/);
    assert.ok(existsSync(noSection.path("a")));

    const fx = fixture();
    for (const [index, fake] of [
      DOWN,
      { WEKA_FAKE_FAIL: "devcontainer:up" },
    ].entries()) {
      const branch = `b${index}`;
      const failed = fx.weka(["new", branch], { fake });
      assert.equal(failed.status, 1);
      assert.match(failed.stdout, /^Created worktree /);
      assert.match(failed.stderr, /weka new: /);
      assert.ok(existsSync(fx.path(branch)));
      fx.ok("up", branch);
    }
  });
});

describe("weka ls with dev containers", () => {
  it("shows each container's state and ports", () => {
    const fx = fixture();
    fx.ok("new", "a");
    fx.ok("new", "b");
    fx.ok("down", "b");
    git(fx.primary, ["worktree", "add", "-q", "-b", "c", fx.path("c")]);
    const port = (slug: string) =>
      fx.ports().find((e) => e.worktree === slug)?.hostPort;

    assert.match(
      fx.row("a"),
      new RegExp(` running +web: ${port("a")} -> 3000$`),
    );
    assert.match(
      fx.row("b"),
      new RegExp(` stopped +web: ${port("b")} -> 3000$`),
    );
    assert.match(fx.row("c"), / none$/);
    assert.match(fx.row("(primary)"), / none$/);

    // An invalid config and a missing folder still get a row.
    writeText(join(fx.path("a"), "weka.json"), "{");
    removeDir(fx.path("b"));
    assert.match(fx.row("a"), / running +web: \d+ -> \?$/);
    assert.match(fx.row("b"), / stopped +web: \d+ -> \?$/);
  });

  it("still lists worktrees when Docker or the port registry can't be read", () => {
    const fx = fixture();
    fx.ok("new", "a");
    for (const fake of [DOWN, { WEKA_FAKE_FAIL: "docker:inspect" }]) {
      const result = fx.weka(["ls"], { fake });
      assert.equal(result.status, 0);
      assert.match(result.stderr, /warning: couldn't read container state: /);
      assert.match(fx.row("a", fake), / unknown +web: \d+ -> 3000$/);
    }
    writeText(registryPath(fx.stateDir), "not json");
    const result = fx.ok("ls");
    assert.match(result.stderr, /warning: couldn't read the reserved ports: /);
    assert.match(fx.row("a"), / running$/);
  });
});

describe("weka rm with a dev container", () => {
  it("removes the container and its ports, after asking", () => {
    const fx = fixture();
    fx.ok("new", "a");
    fx.ok("new", "b");
    const start = fx.fake.calls().length;

    const declined = fx.weka(["rm", "a"], { input: "n\n" });
    assert.equal(declined.status, 1);
    assert.match(
      declined.stderr,
      /^Worktree to remove:\n {2}a: .*\n {4}dev container \(running\)\nRemove the worktree\? /,
    );
    assert.deepEqual(changes(fx.fake, start), []);
    assert.equal(fx.fake.state().containers.length, 2);

    const removed = fx.ok("rm", "a", "--yes");
    assert.match(removed.stdout, /^Removed worktree .*\n {2}dev container\n/);
    assert.ok(!existsSync(fx.path("a")));
    assert.equal(fx.fake.state().containers.length, 1);
    assert.deepEqual(
      fx.ports().map((e) => e.worktree),
      ["b"],
    );
    // Not a Compose container, so its anonymous volumes aren't touched.
    assert.ok(changes(fx.fake).every((c) => !c.includes("-v")));
  });

  it("removes the dev container CLI's temporary folder, unless a container is left", () => {
    const fx = fixture();
    const temp = join(fx.dir, "tmp");
    mkdirSync(temp);
    const env = { TMPDIR: temp, TEMP: temp, TMP: temp };
    const run = (args: string[], fake: Record<string, string> = {}): void => {
      const result = fx.weka(args, { fake: { ...env, ...fake } });
      assert.equal(result.status, 0, result.stderr);
    };
    const folders = (): string[] =>
      readdirSync(temp).filter((name) => name.startsWith("weka-devcontainer-"));

    for (const name of ["a", "b", "c"]) run(["new", name]);
    assert.equal(folders().length, 3);
    run(["rm", "a", "--yes"]);
    assert.equal(folders().length, 2);
    run(["rm", "b", "--yes", "--force"], DOWN);
    assert.equal(folders().length, 2, "b's container is left behind");
    run(["prune", "--all", "--yes"]);
    assert.equal(folders().length, 1);

    if (process.platform === "win32") return;
    // As when git can't delete a file, after which it may forget the worktree.
    run(["new", "d"]);
    assert.equal(folders().length, 2);
    const real = execFileSync("sh", ["-c", "command -v git"], {
      encoding: "utf8",
    }).trim();
    const stub = join(fx.fake.binDir, "git");
    writeText(
      stub,
      `#!/bin/sh\ncase "$*" in *"worktree remove"*) echo stub >&2; exit 1;; esac\nexec "${real}" "$@"\n`,
    );
    chmodSync(stub, 0o755);
    const kept = fx.weka(["rm", "d", "--yes"], { fake: env });
    assert.equal(kept.status, 1);
    assert.match(kept.stderr, /weka rm: stub/);
    assert.equal(folders().length, 1);
  });

  it("deletes the project's own volumes and network, and keeps shared ones", () => {
    const fx = composeFixture();
    fx.ok("new", "a");
    fx.ok("new", "b");
    const own = `${fx.project("a")}_data`;
    assert.equal(fx.volumes().length, 5);

    const declined = fx.weka(["rm", "a"], { input: "n\n" });
    assert.ok(declined.stderr.includes(`  volume ${own}\n`), declined.stderr);
    assert.match(declined.stderr, / {2}2 containers \(2 running\)\n/);
    assert.match(declined.stderr, / {2}1 anonymous volume\n/);
    assert.match(declined.stderr, /can't be recovered/);
    assert.doesNotMatch(declined.stderr, /shared-data|outside-data/);
    assert.equal(fx.volumes().length, 5);

    const removed = fx.ok("rm", "a", "--yes");
    assert.ok(removed.stdout.includes(`  volume ${own}\n`), removed.stdout);
    const state = fx.fake.state();
    assert.equal(state.containers.length, 2);
    assert.deepEqual(Object.keys(state.networks), [
      `${fx.project("b")}_default`,
    ]);
    assert.deepEqual(
      fx
        .volumes()
        .filter((name) => name.length !== 64)
        .toSorted(),
      ["shared-data", `${fx.project("b")}_data`].toSorted(),
    );
    assert.equal(fx.volumes().length, 3);
  });

  it("deletes an anonymous volume that Compose carried over", () => {
    const fx = composeFixture();
    fx.ok("new", "a");
    const db = { ...COMPOSE.services.db, environment: { CHANGED: "yes" } };
    writeText(
      join(fx.path("a"), "compose.json"),
      JSON.stringify({ ...COMPOSE, services: { ...COMPOSE.services, db } }),
    );
    fx.ok("up", "a", "--yes");
    fx.ok("rm", "a", "--yes", "--force");
    assert.deepEqual(fx.volumes(), ["shared-data"]);
  });

  it("keeps the worktree when Docker fails, and finishes on the next try", () => {
    const fx = composeFixture();
    fx.ok("new", "a");
    const failures: Record<string, string>[] = [
      DOWN,
      ...["ps", "volume ls", "network ls", "stop", "rm"].map((command) => ({
        WEKA_FAKE_FAIL: `docker:${command}`,
      })),
      { WEKA_FAKE_FAIL: "docker:volume rm" },
    ];
    for (const fake of failures) {
      const result = fx.weka(["rm", "a", "--yes"], { fake });
      assert.equal(result.status, 1, JSON.stringify(fake));
      assert.match(result.stderr, /^weka rm: .*dev container/);
      assert.match(result.stderr, /fake failure|Cannot connect/);
      assert.ok(existsSync(fx.path("a")));
      assert.equal(fx.ports().length, 1);
    }
    // The containers are gone by now, and the volume isn't.
    assert.deepEqual(fx.fake.state().containers, []);
    assert.ok(fx.volumes().includes(`${fx.project("a")}_data`));
    const removed = fx.ok("rm", "a", "--yes");
    assert.match(removed.stdout, /_data\n/);
    assert.ok(!fx.volumes().includes(`${fx.project("a")}_data`));
  });

  it("removes the worktree anyway with --force, and warns", () => {
    const fx = fixture();
    for (const [index, fake] of [
      DOWN,
      { WEKA_FAKE_FAIL: "docker:rm" },
    ].entries()) {
      const branch = `f${index}`;
      fx.ok("new", branch);
      const result = fx.weka(["rm", branch, "--yes", "--force"], { fake });
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stderr, /^warning: .* may be left behind: /);
      assert.ok(!existsSync(fx.path(branch)));
      assert.deepEqual(fx.ports(), []);
    }
  });

  it("needs no Docker for a worktree that never had a container", () => {
    const fx = fixture();
    git(fx.primary, ["worktree", "add", "-q", "-b", "a", fx.path("a")]);
    const result = fx.weka(["rm", "a", "--yes"], { fake: DOWN });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
  });

  it("removes a worktree with initialised submodules only with --force", () => {
    const fx = fixture();
    fx.ok("new", "a");
    fx.ok("new", "b");
    for (const name of ["a", "b"]) {
      const path = fx.path(name);
      writeText(
        join(path, ".gitmodules"),
        '[submodule "sub"]\n\tpath = sub\n\turl = ../sub\n',
      );
      // As git leaves a submodule that isn't initialised.
      mkdirSync(join(path, "sub"));
      const head = git(path, ["rev-parse", "HEAD"]);
      git(path, ["add", ".gitmodules"]);
      git(path, ["update-index", "--add", "--cacheinfo", `160000,${head},sub`]);
      git(path, ["commit", "-q", "-m", "Add a submodule"]);
    }
    git(fx.path("a"), ["push", "-q", "origin", "HEAD:main"]);
    git(fx.path("b"), ["reset", "-q", "--hard", "a"]);
    // git refuses even an empty modules folder.
    const gitDir = git(fx.path("a"), ["rev-parse", "--absolute-git-dir"]);
    mkdirSync(join(gitDir, "modules"));

    const refused = fx.weka(["rm", "a", "--yes"]);
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /can't remove a: it has submodules/);
    assert.deepEqual(changes(fx.fake), []);
    fx.ok("rm", "a", "--yes", "--force");
    fx.ok("rm", "b", "--yes");
    assert.deepEqual(fx.fake.state().containers, []);
  });

  it("keeps containers that only inherited a project label from their image", () => {
    const fx = fixture();
    fx.ok("new", "a");
    // Compose labels the images it builds, and their containers get the label.
    const label = "com.docker.compose.project";
    const state = fx.fake.state();
    state.containers[0]!.labels[label] = "other";
    const add = (id: string, labels: Record<string, string>): void => {
      state.containers.push({
        id,
        name: id,
        labels,
        running: true,
        image: "x",
        ports: [],
        config: {},
      });
    };
    add("db", { [label]: "other", "com.docker.compose.config-hash": "1" });
    add("plain", { [label]: fx.project("a") });
    writeText(join(fx.fake.dataDir, "state.json"), JSON.stringify(state));

    const removed = fx.ok("rm", "a", "--yes");
    assert.match(removed.stdout, /\n {2}dev container\n/);
    assert.deepEqual(
      fx.fake.state().containers.map((c) => [c.id, c.running]),
      [
        ["db", true],
        ["plain", true],
      ],
    );
  });

  it("keeps the container when git would refuse a worktree that looks clean", () => {
    const fx = fixture();
    fx.ok("new", "a");
    const path = fx.path("a");
    const refused = (pattern: RegExp, ...flags: string[]): void => {
      for (const args of [
        ["rm", "a", "--yes", ...flags],
        ["prune", "--all", "--yes", ...flags],
      ]) {
        const result = fx.weka(args);
        assert.equal(result.status, 1, args.join(" "));
        assert.match(result.stderr, pattern);
      }
      assert.deepEqual(changes(fx.fake), []);
      assert.ok(existsSync(path));
    };

    // Left by a submodule of a branch that isn't checked out any more.
    const gitDir = git(path, ["rev-parse", "--absolute-git-dir"]);
    mkdirSync(join(gitDir, "modules", "sub"), { recursive: true });
    refused(/can't remove a: it has submodules/);
    removeDir(join(gitDir, "modules"));

    const gitfile = readText(join(path, ".git"));
    // Removed first: git hides the file on Windows, and a hidden one can't be overwritten.
    rmSync(join(path, ".git"));
    writeText(join(path, ".git"), "gitdir: /nowhere\n");
    refused(/can't remove a: its \.git file is missing or broken/);
    refused(/can't remove a: its \.git file is missing or broken/, "--force");
    writeText(join(path, ".git"), gitfile);
    fx.ok("rm", "a", "--yes");
  });

  it("finds a moved worktree's container, and keeps it from the worktree that took its folder", () => {
    const fx = composeFixture();
    fx.ok("new", "a");
    const kept = fx.volumes();
    git(fx.primary, ["worktree", "move", fx.path("a"), fx.path("moved")]);
    // The same path that the container was made for.
    git(fx.primary, ["worktree", "add", "-q", "-b", "other", fx.path("a")]);
    assert.match(fx.row("other"), / unknown$/);
    for (const args of [
      ["up", "other"],
      ["down", "other"],
      ["shell", "other"],
      ["code", "other"],
      ["exec", "other", "--", "true"],
    ]) {
      const refused = fx.weka(args);
      assert.equal(refused.status, 1, args.join(" "));
      assert.match(refused.stderr, /belongs to .*moved/);
    }
    fx.ok("rm", "other", "--yes");
    assert.ok(!existsSync(fx.path("a")));
    assert.deepEqual(changes(fx.fake), []);
    assert.deepEqual(fx.volumes(), kept);
    assert.equal(fx.ports().length, 1);

    // The name is still taken, so a new worktree gets another one.
    fx.ok("new", "A");
    fx.ok("rm", "A", "--yes");
    assert.deepEqual(fx.volumes(), kept);

    fx.ok("rm", "a", "--yes");
    assert.deepEqual(fx.fake.state().containers, []);
    assert.deepEqual(fx.volumes(), ["shared-data"]);
    assert.deepEqual(fx.ports(), []);
  });

  it("treats folder names that give one Compose project as the same", () => {
    const fx = composeFixture();
    fx.ok("new", "my-feature");
    const kept = fx.volumes();
    const twin = fx.path("my feature");
    git(fx.primary, ["worktree", "add", "-q", "-b", "twin", twin]);
    assert.match(fx.weka(["up", "twin"]).stderr, /same folder name/);
    fx.ok("rm", "twin", "--yes");
    assert.deepEqual(changes(fx.fake), []);
    assert.deepEqual(fx.volumes(), kept);
  });

  it("refuses containers that no worktree is known to have made", () => {
    const fx = composeFixture();
    fx.ok("new", "a");
    const kept = fx.volumes();
    // Without weka, so the containers stay.
    git(fx.primary, ["worktree", "remove", "--force", fx.path("a")]);
    git(fx.primary, ["worktree", "add", "-q", fx.path("a"), "a"]);
    const refused = fx.weka(["rm", "a", "--yes"]);
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /can't tell whether they belong/);
    const forced = fx.ok("rm", "a", "--yes", "--force");
    assert.match(forced.stderr, /^warning: keeping the dev container/);
    assert.deepEqual(changes(fx.fake), []);
    assert.deepEqual(fx.volumes(), kept);
  });

  it("keeps track of other worktrees whose folder is missing", () => {
    const fx = composeFixture();
    fx.ok("new", "a");
    fx.ok("new", "b");
    removeDir(fx.path("b"));
    fx.ok("rm", "a", "--yes");
    fx.ok("rm", "b", "--yes", "--force");
    assert.deepEqual(fx.fake.state().containers, []);
    assert.deepEqual(fx.volumes(), ["shared-data"]);
    assert.deepEqual(fx.ports(), []);
  });

  it("removes anonymous volumes even when a network can't be removed", () => {
    const fx = composeFixture();
    fx.ok("new", "a");
    const failed = fx.weka(["rm", "a", "--yes"], {
      fake: { WEKA_FAKE_FAIL: "docker:network rm" },
    });
    assert.equal(failed.status, 1);
    assert.deepEqual(fx.volumes(), ["shared-data"]);
    fx.ok("rm", "a", "--yes");
    assert.ok(!existsSync(fx.path("a")));
  });

  it("checks again after asking, before it removes the container", () => {
    const fx = composeFixture();
    fx.ok("new", "a");
    for (const [command, positionals, flags] of [
      ["removeWorktreeCommand", ["a"], []],
      ["pruneWorktrees", [], ["--all"]],
    ] as const) {
      const file = join(fx.path("a"), "late.txt");
      // The change comes while the question is open.
      const script = `
        import { writeFileSync } from "node:fs";
        import { ${command} } from ${source("worktree-commands.mts")};
        const result = await ${command}(
          ${JSON.stringify({ positionals, flags, rest: [] })},
          {
            cwd: ${JSON.stringify(fx.primary)},
            version: "0.1.0",
            confirm: () => {
              writeFileSync(${JSON.stringify(file)}, "");
              return true;
            },
          },
        );
        process.stderr.write(result.stderr);
        process.exitCode = result.exitCode;`;
      const result = spawnSync(
        process.execPath,
        ["--input-type=module", "-e", script],
        {
          env: fx.fake.env({
            ...isolatedGitEnv(),
            WEKA_STATE_DIR: fx.stateDir,
          }),
          encoding: "utf8",
        },
      );
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /can't remove a: it now has uncommitted/);
      assert.deepEqual(changes(fx.fake), []);
      rmSync(file);
    }
  });

  it("keeps the container when git would refuse, or another worktree shares the folder name", () => {
    const fx = fixture();
    fx.ok("new", "a");
    git(fx.primary, ["worktree", "lock", fx.path("a")]);
    const locked = fx.weka(["rm", "a", "--yes", "--force"]);
    assert.equal(locked.status, 1);
    assert.match(locked.stderr, /can't remove a: it is locked/);
    assert.deepEqual(changes(fx.fake), []);
    git(fx.primary, ["worktree", "unlock", fx.path("a")]);

    const twin = join(fx.dir, "elsewhere", "a");
    git(fx.primary, ["worktree", "add", "-q", "-b", "twin", twin]);
    assert.match(fx.row("a"), / unknown$/);
    const kept = fx.ok("rm", "twin", "--yes");
    assert.equal(kept.stderr, "");
    assert.deepEqual(changes(fx.fake), []);
    assert.equal(fx.fake.state().containers.length, 1);
    assert.equal(fx.ports().length, 1);
  });
});

const images = (fx: ReturnType<typeof fixture>): string[] =>
  Object.keys(fx.fake.state().images).toSorted();

describe("removing the images of a worktree", () => {
  /** A Compose project that builds one image under its own name, and one under a name of its choice. */
  const builds = {
    services: {
      app: { build: { context: "." } },
      side: { build: { context: "." }, image: "shared-build" },
      db: { image: "db:1" },
    },
  };
  const buildFixture = () => {
    const fx = fixture({ "weka.json": COMPOSE_CONFIG, "compose.json": builds });
    writeText(join(fx.primary, "Dockerfile"), "FROM base:1\n");
    git(fx.primary, ["add", "-A"]);
    git(fx.primary, ["commit", "-q", "-m", "Add a Dockerfile"]);
    git(fx.primary, ["push", "-q", "origin", "main"]);
    return fx;
  };

  it("removes only those built for it, and none with --keep-images", () => {
    const fx = buildFixture();
    for (const name of ["a", "a-b", "c", "d"]) fx.ok("new", name);
    const own = (slug: string): string => `${fx.project(slug)}-app`;
    const shared = ["base:1", "db:1", "shared-build"];
    assert.deepEqual(
      images(fx),
      [...["a", "a-b", "c", "d"].map(own), ...shared].toSorted(),
    );

    const declined = fx.weka(["rm", "a"], { input: "n\n" });
    assert.ok(declined.stderr.includes(`  image ${own("a")}\n`));
    const removed = fx.ok("rm", "a", "--yes");
    assert.ok(removed.stdout.includes(`  image ${own("a")}\n`));
    const left = [...["a-b", "c", "d"].map(own), ...shared].toSorted();
    assert.deepEqual(images(fx), left);

    const kept = fx.ok("rm", "a-b", "--yes", "--keep-images");
    assert.doesNotMatch(kept.stdout, /image/);
    assert.deepEqual(images(fx), left);
    // The image left behind doesn't get in the way of the same name again.
    fx.ok("new", "a-b");
    fx.ok("rm", "a-b", "--yes");
    assert.ok(!images(fx).includes(own("a-b")));

    const dry = fx.ok("prune", "--all", "--dry-run", "--keep-images");
    assert.doesNotMatch(dry.stdout, /image/);
    // An image that can't be removed is only a warning.
    const failed = fx.weka(["rm", "c", "--yes"], {
      fake: { WEKA_FAKE_FAIL: "docker:image rm" },
    });
    assert.equal(failed.status, 0, failed.stderr);
    assert.match(failed.stderr, /warning: couldn't remove the image .*-app: /);
    assert.doesNotMatch(failed.stdout, /image/);

    fx.ok("prune", "--all", "--yes");
    assert.deepEqual(images(fx), [own("c"), ...shared].toSorted());
  });

  it("lists them again when an image goes meanwhile, but not forever", () => {
    const fx = buildFixture();
    const listings = (): number =>
      fx.fake
        .calls()
        .filter(({ args }) => args[0] === "image" && args[1] === "ls").length;
    const rm = (fake: Record<string, string>) =>
      fx.weka(["rm", "a", "--yes"], { fake });
    fx.ok("new", "a");
    const image = `${fx.project("a")}-app`;
    assert.equal(listings(), 0);

    const other = rm({ WEKA_FAKE_FAIL: "docker:image ls" });
    assert.equal(other.status, 1);
    assert.match(other.stderr, /docker image ls failed:\nfake failure/);
    assert.equal(listings(), 1, "another error isn't tried again");

    const forever = rm({ WEKA_FAKE_IMAGE_WENT: "100" });
    assert.equal(forever.status, 1);
    assert.match(forever.stderr, /content digest sha256:0+: not found/);
    assert.equal(listings(), 6);
    assert.ok(images(fx).includes(image));

    // The first two of these fail.
    const removed = rm({ WEKA_FAKE_IMAGE_WENT: "8" });
    assert.equal(removed.status, 0, removed.stderr);
    assert.ok(!images(fx).includes(image));
  });
});

describe("shell history", () => {
  it("is in one folder for a repository's worktrees, which weka rm keeps", () => {
    const folders = [CONFIG, COMPOSE_CONFIG].map((config) => {
      const fx = fixture({ "weka.json": config, "compose.json": COMPOSE });
      const sources = ["a", "b"].map((slug) => {
        fx.ok("new", slug);
        const file = join(fx.path(slug), ".devcontainer", "devcontainer.json");
        const { mounts } = JSON.parse(readText(file));
        const pattern = /^source=(.*),target=\/weka\/history,type=bind$/;
        return [mounts].flat().flatMap((m) => pattern.exec(m)?.[1] ?? []);
      });
      assert.equal(sources[0]?.length, 1);
      assert.deepEqual(sources[0], sources[1]);
      const folder = sources[0][0]!;
      assert.equal(dirname(folder), join(fx.stateDir, "history"));

      writeText(join(folder, ".bash_history"), "kept\n");
      fx.ok("rm", "a", "--yes");
      fx.ok("rm", "b", "--yes");
      assert.equal(readText(join(folder, ".bash_history")), "kept\n");
      return basename(folder);
    });
    assert.notEqual(folders[0], folders[1]);
  });
});

describe("Podman", () => {
  it("prints other keys and image names, and weka still finds everything", () => {
    const fake = { WEKA_FAKE_PODMAN: "1" };
    const fx = fixture({
      "weka.json": COMPOSE_CONFIG,
      "compose.json": {
        ...COMPOSE,
        services: { ...COMPOSE.services, app: { build: { context: "." } } },
      },
    });
    writeText(join(fx.primary, "Dockerfile"), "FROM base:1\n");
    git(fx.primary, ["add", "-A"]);
    git(fx.primary, ["commit", "-q", "-m", "Add a Dockerfile"]);
    git(fx.primary, ["push", "-q", "origin", "main"]);
    const ok = (...args: string[]): CliResult => {
      const result = fx.weka(args, { fake });
      assert.equal(result.status, 0, `${args.join(" ")}: ${result.stderr}`);
      return result;
    };

    ok("new", "a");
    assert.match(ok("up", "a").stdout, /already running/);
    assert.match(fx.row("a", fake), /running/);
    ok("down", "a");
    assert.match(ok("up", "a").stdout, /^Started/);

    const project = fx.project("a");
    const { stdout } = ok("rm", "a", "--yes");
    for (const line of [
      "2 containers",
      `network ${project}_default`,
      `volume ${project}_data`,
      "1 anonymous volume",
      `image localhost/${project}-app`,
    ]) {
      assert.ok(stdout.includes(`  ${line}\n`), stdout);
    }
    const state = fx.fake.state();
    assert.deepEqual(state.containers, []);
    assert.deepEqual(state.networks, {});
    assert.deepEqual(fx.volumes(), ["shared-data"]);
    assert.deepEqual(images(fx), ["base:1", "db:1"]);
  });

  it("is detected when it calls itself docker, and maps the container user's ids", () => {
    const fx = fixture({
      "weka.json": {
        ...COMPOSE_CONFIG,
        devcontainer: { ...COMPOSE_CONFIG.devcontainer, remoteUser: "node" },
      },
      "compose.json": COMPOSE,
    });
    const result = fx.weka(["new", "a"], { fake: { WEKA_FAKE_PODMAN: "1" } });
    assert.equal(result.status, 0, result.stderr);
    const override = join(
      fx.path("a"),
      ".devcontainer",
      "weka.compose.override.yml",
    );
    const mapped =
      process.platform === "win32" ? "keep-id:uid=1000,gid=1000" : "keep-id";
    const text = readText(override);
    // Podman's SELinux option shows that it was detected on Linux as root too,
    // which maps no ids. macOS needs nothing from weka.
    assert.equal(
      text.includes('"label=disable"'),
      process.platform !== "darwin",
      text,
    );
    // macOS maps nothing, and on Linux root has no Podman without root.
    const expected =
      process.platform === "win32" ||
      (process.platform === "linux" && process.getuid?.() !== 0);
    assert.equal(text.includes(`userns_mode: "${mapped}"`), expected, text);
  });

  it("gives the container's user the files on a Windows drive, unless Podman runs as root", () => {
    const windows = process.platform === "win32";
    const mapped = "keep-id:uid=1001,gid=1001";
    for (const config of [CONFIG, COMPOSE_CONFIG]) {
      const compose = config === COMPOSE_CONFIG;
      const fx = fixture({
        "weka.json": {
          ...config,
          podman: { uid: 1001 },
          devcontainer: { ...config.devcontainer, remoteUser: "node" },
        },
        "compose.json": COMPOSE,
      });
      for (const rootful of ["0", "1"]) {
        const slug = `rootful-${rootful}`;
        const result = fx.weka(["new", slug], {
          fake: { WEKA_FAKE_PODMAN: "1", WEKA_FAKE_ROOTFUL: rootful },
        });
        assert.equal(result.status, 0, result.stderr);
        const file = compose
          ? "weka.compose.override.yml"
          : "devcontainer.json";
        const text = readText(join(fx.path(slug), ".devcontainer", file));
        assert.equal(
          text.includes(
            compose ? `userns_mode: "${mapped}"` : `"--userns=${mapped}"`,
          ),
          windows && rootful === "0",
          text,
        );
      }
    }
  });
});

/** Runs a command with `answers`, by what a question ends with. The first question gets yes, and others their fallback. */
const runAnswering = (
  fx: ReturnType<typeof fixture>,
  command: "removeWorktreeCommand" | "pruneWorktrees",
  parsed: { positionals: string[]; flags: string[] },
  answers: Record<string, boolean>,
  interactive = true,
  /** A file to make while the first question waits. */
  meanwhile?: string,
) => {
  const script = `
    import { writeFileSync } from "node:fs";
    import { ${command} } from ${source("worktree-commands.mts")};
    const answers = ${JSON.stringify(answers)};
    const asked = [];
    const result = await ${command}(
      ${JSON.stringify({ ...parsed, rest: [] })},
      {
        cwd: ${JSON.stringify(fx.primary)},
        version: "0.1.0",
        interactive: ${interactive},
        confirm: (question, fallback) => {
          asked.push(question);
          const about = Object.keys(answers).find((word) =>
            question.endsWith("Remove " + word + "?"));
          // The first question, which Enter would answer with no.
          if (/Remove (the|\\d+) worktree/.test(question)) {
            const file = ${JSON.stringify(meanwhile ?? "")};
            if (file) writeFileSync(file, "");
            return true;
          }
          return about === undefined ? fallback : answers[about];
        },
      },
    );
    process.stdout.write(JSON.stringify({ asked, ...result }));`;
  const result = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", script],
    {
      env: fx.fake.env({ ...isolatedGitEnv(), WEKA_STATE_DIR: fx.stateDir }),
      encoding: "utf8",
    },
  );
  assert.equal(result.status, 0, result.stderr);
  const answered: {
    asked: string[];
    exitCode: number;
    stdout: string;
    stderr: string;
  } = JSON.parse(result.stdout);
  assert.equal(answered.exitCode, meanwhile ? 1 : 0, answered.stderr);
  return answered;
};
const imageFixture = () => {
  const fx = fixture({
    "weka.json": COMPOSE_CONFIG,
    "compose.json": { services: { app: { build: { context: "." } } } },
  });
  writeText(join(fx.primary, "Dockerfile"), "FROM base:1\n");
  git(fx.primary, ["add", "-A"]);
  git(fx.primary, ["commit", "-q", "-m", "Add a Dockerfile"]);
  git(fx.primary, ["push", "-q", "origin", "main"]);
  const image = (slug: string): string => `${fx.project(slug)}-app`;
  return {
    ...fx,
    image,
    hasImage: (slug: string) => images(fx).includes(image(slug)),
    hasBranch: (name: string) =>
      git(fx.primary, ["branch", "--list", name]) !== "",
  };
};
const rmOf = (name: string, ...flags: string[]) => ({
  positionals: [name],
  flags,
});

describe("asking what to remove", () => {
  it("asks weka rm's questions first, and does what the answers say", () => {
    const fx = imageFixture();
    for (const name of ["a", "b", "c"]) fx.ok("new", name);

    const enter = runAnswering(fx, "removeWorktreeCommand", rmOf("a"), {});
    assert.equal(enter.asked.length, 3);
    const [first = "", ...others] = enter.asked;
    assert.ok(first.includes(`    image ${fx.image("a")}\n`), first);
    assert.match(first, /\nRemove the worktree\?$/);
    assert.deepEqual(others, ["Remove its branch?", "Remove its image?"]);
    assert.deepEqual([fx.hasBranch("a"), fx.hasImage("a")], [true, false]);

    const other = runAnswering(fx, "removeWorktreeCommand", rmOf("b"), {
      "its branch": true,
      "its image": false,
    });
    assert.equal(other.asked.length, 3);
    assert.deepEqual([fx.hasBranch("b"), fx.hasImage("b")], [false, true]);

    // A no to the first question ends it. The options already answer the others.
    const declined = fx.weka(["rm", "c", "--delete-branch"], { input: "n\n" });
    assert.match(
      declined.stderr,
      /Remove the worktree, its branch and its image\? \[y\/N\] Aborted/,
    );
    assert.deepEqual([fx.hasBranch("c"), fx.hasImage("c")], [true, true]);
    const flags = rmOf("c", "--delete-branch", "--keep-images");
    const decided = runAnswering(fx, "removeWorktreeCommand", flags, {});
    assert.equal(decided.asked.length, 1);
    assert.match(
      decided.asked[0] ?? "",
      /\nRemove the worktree and its branch\?$/,
    );
    assert.deepEqual([fx.hasBranch("c"), fx.hasImage("c")], [false, true]);
  });

  it("keeps a never-pushed branch that gets work while weka prune asks", () => {
    const fx = imageFixture();
    fx.ok("new", "a");
    const file = join(fx.path("a"), "new.txt");
    const forced = { positionals: [], flags: ["--force"] };

    const result = runAnswering(fx, "pruneWorktrees", forced, {}, true, file);

    assert.match(result.stderr, /it now has work that was never pushed/);
    assert.deepEqual([fx.hasBranch("a"), fx.hasImage("a")], [true, true]);
  });

  it("asks weka prune's questions once for all worktrees", () => {
    const fx = imageFixture();
    const all = { positionals: [], flags: ["--all"] };
    for (const name of ["a", "b"]) fx.ok("new", name);
    git(fx.primary, ["worktree", "add", "-q", "-b", "c", fx.path("c")]);
    writeText(join(fx.path("c"), "new.txt"), "");
    const kept = runAnswering(fx, "pruneWorktrees", all, {
      "their branches": false,
      "their images": false,
    });
    assert.equal(kept.asked.length, 3);
    // Everything is listed once, before the first question.
    const [first = "", ...others] = kept.asked;
    assert.match(first, /^Worktrees to remove:\n {2}a \(not on remote\)/);
    for (const name of ["a", "b"]) {
      assert.ok(first.includes(`    image ${fx.image(name)}\n`), first);
    }
    assert.match(first, /^ {2}c \(.*\): uncommitted changes/m);
    assert.match(first, /\nRemove 2 worktrees\?$/);
    assert.deepEqual(others, [
      "Remove their branches?",
      "Remove their images?",
    ]);
    assert.doesNotMatch(kept.stdout, /Skipped/);
    assert.match(kept.stdout, /^ {2}Kept branch a$/m);
    for (const name of ["a", "b"]) {
      assert.deepEqual([fx.hasBranch(name), fx.hasImage(name)], [true, true]);
      fx.ok("new", name);
    }

    // Without a terminal, the one question names all that goes.
    const piped = fx.weka(["prune", "--all"], { input: "n\n" });
    assert.equal(piped.status, 1);
    assert.match(
      piped.stderr,
      /\nRemove 2 worktrees, their branches and their images\? \[y\/N\] Aborted/,
    );
    runAnswering(fx, "pruneWorktrees", all, {});
    for (const name of ["a", "b"]) {
      assert.deepEqual([fx.hasBranch(name), fx.hasImage(name)], [false, false]);
    }
  });

  it("asks neither without a terminal, and nothing with --yes", () => {
    const fx = imageFixture();
    for (const name of ["a", "b"]) fx.ok("new", name);
    const piped = runAnswering(
      fx,
      "removeWorktreeCommand",
      rmOf("a"),
      {},
      false,
    );
    assert.equal(piped.asked.length, 1);
    assert.match(
      piped.asked[0] ?? "",
      /\nRemove the worktree and its image\?$/,
    );
    assert.deepEqual([fx.hasBranch("a"), fx.hasImage("a")], [true, false]);
    const yes = runAnswering(
      fx,
      "removeWorktreeCommand",
      rmOf("b", "--yes"),
      {},
    );
    assert.deepEqual(yes.asked, []);
    assert.deepEqual([fx.hasBranch("b"), fx.hasImage("b")], [true, false]);
  });

  it("takes the fallback for anything but a clear answer", () => {
    for (const fallback of [true, false]) {
      for (const [input, expected] of [
        ["y\n", true],
        ["YES\r\n", true],
        ["n\n", false],
        ["No\r\n", false],
        ["\n", fallback],
        ["what\n", fallback],
        ["", fallback],
      ] as const) {
        const script = `
          import { askYesNo } from ${source("confirm.mts")};
          process.stdout.write(String(await askYesNo({}, "", "Remove it?", ${fallback})));`;
        const result = spawnSync(
          process.execPath,
          ["--input-type=module", "-e", script],
          { input, encoding: "utf8" },
        );
        assert.equal(result.stdout, String(expected), JSON.stringify(input));
        assert.equal(
          result.stderr,
          `Remove it? ${fallback ? "[Y/n]" : "[y/N]"} `,
        );
      }
    }
  });
});

describe("weka prune with dev containers", () => {
  it("lists containers with --dry-run, asks once, and removes them", () => {
    const fx = composeFixture();
    fx.ok("new", "a");
    fx.ok("new", "b");
    const planned = [
      `    2 containers (2 running)\n    network ${fx.project("a")}_default\n    volume ${fx.project("a")}_data\n`,
      `    volume ${fx.project("b")}_data\n`,
      "can't be recovered",
    ];
    const dry = fx.ok("prune", "--all", "--dry-run");
    const declined = fx.weka(["prune", "--all"], { input: "n\n" });
    assert.equal(declined.status, 1);
    for (const text of planned) {
      assert.ok(dry.stdout.includes(text), dry.stdout);
      assert.ok(declined.stderr.includes(text), declined.stderr);
    }
    assert.deepEqual(changes(fx.fake), []);

    const pruned = fx.ok("prune", "--all", "--yes");
    assert.match(pruned.stdout, /Pruned 2 of 2 worktrees/);
    assert.deepEqual(fx.fake.state().containers, []);
    assert.deepEqual(fx.volumes(), ["shared-data"]);
    assert.deepEqual(fx.ports(), []);
  });

  it("carries on with the others when one container can't be checked or removed", () => {
    const fx = fixture();
    fx.ok("new", "a");
    git(fx.primary, ["worktree", "add", "-q", "-b", "plain", fx.path("plain")]);

    const dry = fx.weka(["prune", "--all", "--dry-run"], { fake: DOWN });
    assert.equal(dry.status, 0);
    assert.doesNotMatch(dry.stdout, / a \(/);
    assert.match(dry.stderr, /can't remove a: .*couldn't be checked/);

    const failed = fx.weka(["prune", "--all", "--yes"], { fake: DOWN });
    assert.equal(failed.status, 1);
    assert.match(failed.stderr, /can't remove a: .*couldn't be checked/);
    assert.match(failed.stdout, /Pruned 1 of 2 worktrees/);
    assert.ok(existsSync(fx.path("a")));
    assert.ok(!existsSync(fx.path("plain")));

    fx.ok("new", "c");
    const broken = fx.weka(["prune", "--all", "--yes"], {
      fake: { WEKA_FAKE_FAIL: "docker:rm" },
    });
    assert.equal(broken.status, 1);
    assert.match(broken.stdout, /Pruned 0 of 2 worktrees/);
    assert.ok(existsSync(fx.path("a")) && existsSync(fx.path("c")));

    const forced = fx.weka(["prune", "--all", "--yes", "--force"], {
      fake: DOWN,
    });
    assert.equal(forced.status, 0, forced.stderr);
    assert.match(forced.stderr, /may be left behind/);
    assert.deepEqual(fx.ports(), []);
  });

  it("releases nothing that belongs to another repository", () => {
    const fx = fixture();
    fx.ok("new", "a");
    const other = {
      repo: canonicalPath(fx.dir),
      worktree: "a",
      name: "web",
      hostPort: 31999,
    };
    writeRegistry(registryPath(fx.stateDir), [...fx.ports(), other]);
    fx.ok("prune", "--all", "--yes");
    assert.deepEqual(fx.ports(), [other]);
  });
});
