/**
 * `weka up`, `weka down` and `weka rm` against the real `docker` and `devcontainer`.
 * They run only with WEKA_REAL_CONTAINERS=1 (see CONTRIBUTING.md). Everything
 * they create carries a name or label of their own, and only that is removed.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { after, before, describe, it, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import {
  composeProjectName,
  LABEL_REPO,
} from "../../src/devcontainer-config.mts";
import { exec } from "../../src/exec.mts";
import { shortHash } from "../../src/names.mts";
import { canonicalPath } from "../../src/paths.mts";
import { readRegistry, registryPath } from "../../src/ports.mts";
import {
  DIST_CLI,
  FIXTURE_REPO,
  ensureBuilt,
  makeTempDir,
  readText,
  removeDir,
  writeText,
  type CliResult,
} from "../e2e/helpers.mts";
import { isolatedGitEnv } from "../support/git-env.mts";
import {
  createRepoTemplate,
  type RepoTemplate,
} from "../support/repo-template.mts";

const ENABLED = process.env["WEKA_REAL_CONTAINERS"] === "1";
const SKIP_REASON =
  "needs a real container engine; set WEKA_REAL_CONTAINERS=1 to run";

const IMAGE = "mcr.microsoft.com/devcontainers/base:ubuntu";
/** The port every dev container here listens on. weka picks the host port. */
const PORT = 3000;
/** The label the test Dockerfiles put on their images, so those can be found again. */
const LABEL_TEST = "weka.test";
/** A registry of the test's own, so that it can move a tag. Podman needs the full name. */
const REGISTRY_IMAGE = "docker.io/library/registry:2";

/**
 * Prints what a server on the port in its argument sends, trying for 15 seconds.
 * It runs in a process of its own: the tests run at the same time and call
 * `exec`, which blocks this process. That can be for longer than the timeouts
 * here, which would then end a connection before its answer is read.
 */
const READ_PORT = `
  const deadline = Date.now() + 15_000;
  const read = () => {
    let text = "";
    let problem = "the connection closed without an answer";
    const socket = require("node:net").connect({ host: "127.0.0.1", port: Number(process.argv[1]) });
    socket.setTimeout(2000, () => socket.destroy(new Error("no answer in 2 seconds")));
    socket.setEncoding("utf8").on("data", (chunk) => (text += chunk));
    socket.on("error", (error) => (problem = error.message));
    socket.on("close", () => {
      if (text !== "") process.stdout.write(text);
      else if (Date.now() < deadline) setTimeout(read, 200);
      else process.stderr.write(problem);
    });
  };
  read();
`;

/** Runs docker, fails when it does, and returns its output. */
function docker(...args: string[]): string {
  const result = exec("docker", args, { timeoutMs: 300_000 });
  assert.ok(result.ok, `docker ${args.join(" ")}: ${result.stderr}`);
  return result.stdout;
}

/**
 * What Docker says when an image goes while it lists them all, as another test's
 * can: the tests run at the same time.
 */
const IMAGE_WENT = /content digest sha256:[0-9a-f]{64}: not found/;

/** The lines that `docker images` prints. Lists them again when an image went meanwhile. */
async function listImages(...args: string[]): Promise<string[]> {
  for (let retries = 4; ; retries--) {
    const { ok, stdout, stderr } = exec("docker", ["images", ...args], {
      timeoutMs: 300_000,
    });
    if (ok) return lines(stdout);
    const retry = retries > 0 && IMAGE_WENT.test(stderr);
    assert.ok(retry, `docker images ${args.join(" ")}: ${stderr}`);
    // oxlint-disable-next-line no-await-in-loop
    await sleep(500);
  }
}

/** Whether `docker` runs Podman, or only the given major version of it. */
const isPodman = (major = ""): boolean =>
  docker("--version").includes(`podman version ${major}`);

/** What docker prints, whether or not it succeeds, to explain a failure. */
function dockerOutput(...args: string[]): string {
  const { stdout, stderr } = exec("docker", args, { timeoutMs: 30_000 });
  return `${stdout}${stderr}` || "nothing";
}

const lines = (text: string): string[] =>
  text.split(/\r?\n/).filter((line) => line !== "");

function git(cwd: string, args: readonly string[]): string {
  const result = exec("git", args, { cwd, env: isolatedGitEnv() });
  assert.ok(result.ok, `git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout;
}

/** The block of `git worktree list --porcelain` output whose path passes `matches`. */
function worktreeBlock(
  list: string,
  matches: (path: string) => boolean,
): string {
  const block = list
    .split(/\r?\n\r?\n/)
    .find((entry) => matches(/^worktree (.*)$/m.exec(entry)?.[1] ?? ""));
  assert.ok(block, `the worktree is listed in:\n${list}`);
  return block;
}

const isRunning = (id: string): boolean =>
  docker("inspect", "--format", "{{.State.Running}}", id) === "true";

/** Builds `tag`, and any `more` tags, from the lines of a Dockerfile. */
function buildImage(
  dockerfile: string[],
  tag: string,
  ...more: string[]
): void {
  const dir = makeTempDir("weka-real-image-");
  try {
    writeText(join(dir, "Dockerfile"), `${dockerfile.join("\n")}\n`);
    const tags = [tag, ...more].flatMap((ref) => ["-t", ref]);
    docker("build", "-q", ...tags, dir);
  } finally {
    removeDir(dir);
  }
}

/**
 * Removes the images that carry `token` in their name or their test label. An
 * image can't go before those built on it, so it takes a few passes.
 */
async function removeImages(token: string): Promise<void> {
  const remaining = async (): Promise<string[]> => [
    ...new Set([
      ...(await listImages("--format", "{{.Repository}}:{{.Tag}}")).filter(
        (ref) => ref.includes(token) && !ref.endsWith(":<none>"),
      ),
      ...(await listImages("-aq", "--filter", `label=${LABEL_TEST}=${token}`)),
    ]),
  ];
  for (let pass = 0; pass < 4; pass++) {
    // oxlint-disable-next-line no-await-in-loop
    for (const ref of await remaining()) exec("docker", ["rmi", "-f", ref]);
  }
  assert.deepEqual(await remaining(), [], "the test's images are removed");
}

/** A host port that nothing is using now. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      assert.ok(address !== null && typeof address === "object");
      server.close(() => resolve(address.port));
    });
  });
}

let template: RepoTemplate;
let stateDir: string;

interface FixtureOptions {
  /** The `devcontainer` section of weka.json. */
  devcontainer: Record<string, unknown>;
  /** More files to commit, by path, given the token that marks this test's images. */
  files?: (token: string) => Record<string, string>;
}

/**
 * A repository with one worktree, committed with the given config. Its names
 * are unique, and everything Docker made for it is removed after the test.
 */
function fixture(t: TestContext, options: FixtureOptions) {
  const token = randomBytes(6).toString("hex");
  const slug = `it-${token}`;
  const dir = makeTempDir("weka-real-");
  const { clone: primary } = template.cloneTemplate(dir);
  const config = {
    minimumVersion: "0.1.0",
    ports: { web: PORT },
    devcontainer: options.devcontainer,
  };
  const files = {
    ...options.files?.(token),
    "weka.json": JSON.stringify(config),
  };
  for (const [path, content] of Object.entries(files)) {
    writeText(join(primary, path), content);
  }
  git(primary, ["add", "-A"]);
  git(primary, ["commit", "-q", "-m", "Configure the dev container"]);
  const worktree = join(`${primary}.worktrees`, slug);
  git(primary, ["worktree", "add", "-q", "-b", slug, worktree]);

  const repo = canonicalPath(primary);
  const project = composeProjectName(repo, slug);
  const repoLabel = `${LABEL_REPO}=${shortHash(repo)}`;
  const projectLabel = `com.docker.compose.project=${project}`;

  /** Every container of this test, stopped ones too. */
  const containers = (): string[] => [
    ...new Set(
      [repoLabel, projectLabel].flatMap((label) =>
        lines(docker("ps", "-aq", "--no-trunc", "--filter", `label=${label}`)),
      ),
    ),
  ];

  t.after(async () => {
    const found = containers();
    if (found.length > 0) {
      // `rm -v` leaves an anonymous volume that Compose carried over to a new
      // container, so they are listed first.
      const volumes = lines(
        docker(
          "inspect",
          "--format",
          '{{range .Mounts}}{{if eq .Type "volume"}}{{println .Name}}{{end}}{{end}}',
          ...found,
        ),
      );
      docker("rm", "-f", ...found);
      if (volumes.length > 0) docker("volume", "rm", ...new Set(volumes));
    }
    const networks = lines(
      docker("network", "ls", "-q", "--filter", `label=${projectLabel}`),
    );
    if (networks.length > 0) docker("network", "rm", ...networks);
    // Images are named after the worktree or the Compose project, and
    // untagged ones (left by a rebuild) carry the Dockerfile's label.
    await removeImages(token);
    removeDir(dir);
  });

  /** More environment variables for weka. */
  const env: NodeJS.ProcessEnv = {};

  /** Runs the built CLI in the worktree, or `cwd`, without blocking the other tests. */
  const weka = (
    args: readonly string[],
    cwd: string = worktree,
  ): Promise<CliResult> =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [DIST_CLI, ...args], {
        cwd,
        env: { ...isolatedGitEnv(), ...env, WEKA_STATE_DIR: stateDir },
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 480_000,
      });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8").on("data", (text) => (stdout += text));
      child.stderr.setEncoding("utf8").on("data", (text) => (stderr += text));
      child.on("error", reject);
      child.on("close", (status) =>
        resolve({ status: status ?? 1, stdout, stderr }),
      );
    });

  /** Runs weka and fails the test unless it succeeds. */
  const ok = async (...args: string[]): Promise<CliResult> => {
    const started = Date.now();
    const result = await weka(args);
    t.diagnostic(`weka ${args.join(" ")}: ${Date.now() - started} ms`);
    assert.equal(
      result.status,
      0,
      `weka ${args.join(" ")}:\n${result.stdout}${result.stderr}`,
    );
    return result;
  };

  const hostPort = (): number => {
    const entry = readRegistry(registryPath(stateDir)).find(
      (e) => e.repo === repo && e.worktree === slug,
    );
    assert.ok(entry, "a reserved port");
    return entry.hostPort;
  };

  /** The dev container: the only one, or the Compose service `service`. */
  const container = (service?: string): string => {
    const found = lines(
      docker(
        "ps",
        "-aq",
        "--no-trunc",
        "--filter",
        // Only the dev container has weka's labels.
        ...(service === undefined
          ? [`label=${repoLabel}`]
          : [
              `label=${projectLabel}`,
              "--filter",
              `label=com.docker.compose.service=${service}`,
            ]),
      ),
    );
    assert.equal(found.length, 1, `one container, not ${found.length}`);
    return found[0]!;
  };

  const workspace = `/workspaces/${slug}`;

  /** Runs a shell command in the container, as the remote user, in the workspace. */
  const inside = (id: string, command: string): string =>
    docker("exec", "-u", "vscode", "-w", workspace, id, "sh", "-ec", command);

  /** Checks git, weka's variables and the published port in a running container. */
  const checkContainer = (id: string): void => {
    const status = lines(inside(id, "git status --porcelain"));
    assert.deepEqual(
      status.filter((line) => !line.startsWith("?? ")),
      [],
      "no tracked file looks changed",
    );

    const message = `Commit in the container ${randomBytes(4).toString("hex")}`;
    inside(
      id,
      `echo "${message}" > inside.txt && git add inside.txt && ` +
        `git -c user.name=weka -c user.email=weka@example.invalid -c commit.gpgsign=false commit -q -m "${message}"`,
    );
    assert.equal(git(worktree, ["log", "-1", "--format=%s"]), message);

    const own = worktreeBlock(
      inside(id, "git worktree list --porcelain"),
      (path) => path === workspace,
    );
    assert.doesNotMatch(own, /^prunable/m);
    checkHostWorktree();

    assert.equal(
      inside(id, "printenv WEKA_PORT_WEB WEKA_HOST_PORT_WEB"),
      `${PORT}\n${hostPort()}`,
    );
    checkPort(id);
  };

  /** The host's git still has the worktree, at its own path. */
  const checkHostWorktree = (): void => {
    const own = worktreeBlock(
      git(primary, ["worktree", "list", "--porcelain"]),
      (path) => path !== "" && canonicalPath(path) === canonicalPath(worktree),
    );
    assert.doesNotMatch(own, /^prunable/m);
    assert.match(readText(join(worktree, ".git")), /^gitdir: (?!\/c\/)/);
  };

  /** Listens in the container and reads the answer from the host, on the reserved port. */
  const checkPort = (id: string): void => {
    const server =
      `use IO::Socket::INET; my $s = IO::Socket::INET->new(LocalPort => ${PORT}, Listen => 5, ReuseAddr => 1) or die $!; ` +
      `while (my $c = $s->accept) { print $c "${token}"; close $c }`;
    const log = "/tmp/weka-check-port.log";
    const start = `exec perl -e "$1" >>${log} 2>&1`;
    docker("exec", "-d", "-u", "vscode", id, "sh", "-c", start, "sh", server);
    const port = hostPort();
    const client = exec(process.execPath, ["-e", READ_PORT, String(port)], {
      timeoutMs: 30_000,
    });
    if (client.stdout === token) return;

    // Tells a server that didn't start from a port that isn't forwarded.
    const direct = `use IO::Socket::INET; my $s = IO::Socket::INET->new(PeerAddr => "127.0.0.1:${PORT}", Timeout => 2) or die $!; print <$s>`;
    assert.equal(
      client.stdout,
      token,
      [
        `localhost:${port} reaches the container`,
        `the client's last error: ${client.stderr || "none"}`,
        `published ports: ${dockerOutput("port", id)}`,
        `the server's output: ${dockerOutput("exec", id, "cat", log)}`,
        `the answer inside the container: ${dockerOutput("exec", id, "perl", "-e", direct)}`,
      ].join("\n"),
    );
  };

  return {
    token,
    env,
    slug,
    primary,
    worktree,
    project,
    weka,
    ok,
    containers,
    container,
    inside,
    checkContainer,
    checkHostWorktree,
  };
}

describe(
  "weka up and down with real containers",
  {
    concurrency: 4,
    skip: ENABLED ? false : SKIP_REASON,
    timeout: 900_000,
  },
  () => {
    before(() => {
      // A missing engine fails the tests here; it never skips them.
      docker("info");
      // Fetched once, rather than by several tests at once.
      if (!exec("docker", ["image", "inspect", IMAGE]).ok) {
        docker("pull", "-q", IMAGE);
      }
      ensureBuilt();
      template = createRepoTemplate({ fixture: FIXTURE_REPO });
      stateDir = makeTempDir("weka-real-state-");
    });

    after(() => {
      template?.dispose();
      if (stateDir !== undefined) removeDir(stateDir);
    });

    it("creates, uses, stops and starts an image container", async (t) => {
      // A local image of the test's own, so that it can be changed.
      const name = randomBytes(6).toString("hex");
      const image = `weka-it-image-${name}:latest`;
      const build = (version: string): void =>
        buildImage(
          [
            `FROM ${IMAGE}`,
            `LABEL ${LABEL_TEST}=${name}`,
            `RUN echo ${version} > /opt/version`,
          ],
          image,
        );
      const devcontainer = {
        image,
        remoteUser: "vscode",
        postCreateCommand: "touch /tmp/weka-post-create",
      };
      const fx = fixture(t, { devcontainer });
      // After the fixture's cleanup, which removes the containers.
      t.after(() => removeImages(name));
      build("one");

      assert.match((await fx.ok("up")).stdout, /^Created/);
      const id = fx.container();
      fx.inside(id, "test -f /tmp/weka-post-create");
      fx.checkContainer(id);

      // The base image has bash and zsh, but no fish.
      const startupFiles = (): string =>
        fx.inside(
          id,
          "stat -c '%n %a %U %Y' /etc/weka/* /etc/bash.bashrc /etc/zsh/zshrc",
        );
      const files = startupFiles();
      assert.equal(fx.inside(id, "stat -c '%a %U' /etc/weka"), "755 root");
      assert.match(files, /^\/etc\/weka\/title 644 root/);
      const title = `${fx.slug}\x1b[K\x1b[0m`;
      const checkTitle = (): void => {
        for (const shell of ["bash", "zsh"]) {
          const shown = fx.inside(
            id,
            `TERM_PROGRAM=vscode TERM=xterm script -qec '${shell} -ic "echo rc=\\$MINE"' /dev/null`,
          );
          assert.equal(shown.split(title).length, 2, shell);
          assert.ok(shown.includes(`rc=${mine}`), shown);
        }
      };
      let mine = "";
      checkTitle();
      assert.equal(
        fx.inside(id, "grep -rl WEKA ~ 2>/dev/null || true"),
        "",
        "nothing in the home folder",
      );
      // As dotfiles do, which VS Code installs after `weka up`.
      mine = "dotfiles";
      fx.inside(
        id,
        "for f in ~/.bashrc ~/.zshrc; do rm -f $f; echo MINE=dotfiles > $f; done",
      );
      checkTitle();

      const again = await fx.ok("up");
      assert.match(again.stdout, /already running/);
      assert.doesNotMatch(again.stderr, /warning/);
      assert.equal(fx.container(), id);
      assert.equal(startupFiles(), files);

      assert.match((await fx.ok("down")).stdout, /^Stopped/);
      assert.equal(isRunning(id), false);
      assert.match((await fx.ok("up")).stdout, /^Started/);
      assert.equal(fx.container(), id);
      assert.equal(isRunning(id), true);
      fx.checkHostWorktree();

      build("two");
      assert.match(
        (await fx.ok("up", "--yes")).stdout,
        /^Recreated .* because the image changed/,
      );
      const second = fx.container();
      assert.notEqual(second, id);
      assert.equal(fx.inside(second, "cat /opt/version"), "two");

      // Nothing listens on port 1, so this can't be pulled.
      writeText(
        join(fx.worktree, "weka.json"),
        JSON.stringify({
          minimumVersion: "0.1.0",
          ports: { web: PORT },
          devcontainer: {
            ...devcontainer,
            image: `localhost:1/weka-it-missing-${name}`,
          },
        }),
      );
      const failed = await fx.weka(["up", "--yes"]);
      assert.equal(failed.status, 1, failed.stdout);
      assert.match(failed.stderr, /couldn't pull the image localhost:1/);
      assert.equal(fx.container(), second);
      assert.equal(isRunning(second), true);
    });

    it("reports a failed postCreateCommand", async (t) => {
      const fx = fixture(t, {
        devcontainer: {
          image: IMAGE,
          remoteUser: "vscode",
          postCreateCommand: "echo ran >> /tmp/weka-post-create; exit 1",
        },
      });

      const failed = await fx.weka(["up"]);
      assert.equal(failed.status, 1, failed.stdout);
      assert.match(failed.stderr, /may be only partly set up/);
      const id = fx.container();

      // The dev container CLI wouldn't run the command again in this container.
      const again = await fx.weka(["up", "--yes"]);
      assert.equal(again.status, 1, again.stdout);
      const second = fx.container();
      assert.notEqual(second, id, again.stderr);
      assert.equal(fx.inside(second, "cat /tmp/weka-post-create"), "ran");
    });

    it("recreates a Dockerfile container only when the image changes", async (t) => {
      const fx = fixture(t, {
        devcontainer: {
          build: { dockerfile: "Dockerfile", context: ".." },
          remoteUser: "vscode",
        },
        files: (token) => ({
          ".devcontainer/Dockerfile": `FROM ${IMAGE}\nLABEL ${LABEL_TEST}=${token}\nCOPY copied.txt /opt/copied.txt\n`,
          "copied.txt": "one\n",
        }),
      });
      /** The Id of the image `weka up` builds to compare. */
      const imageId = (): string =>
        docker("image", "inspect", "--format", "{{.Id}}", fx.project);
      /** What weka compares: the image's layers and configuration. */
      const contents = (): string =>
        docker(
          "image",
          "inspect",
          "--format",
          "{{json .RootFS.Layers}} {{json .Config}}",
          fx.project,
        );

      await fx.ok("up");
      const first = fx.container();
      const original = imageId();
      const oldContents = contents();

      const again = await fx.ok("up");
      assert.match(
        again.stdout,
        /already running/,
        `${again.stderr}\nbefore: ${oldContents}\nafter: ${contents()}`,
      );
      assert.equal(fx.container(), first);
      // Depends on the engine's image store, so it is reported, not asserted.
      t.diagnostic(
        `the image Id ${imageId() === original ? "stayed the same" : "changed"} with nothing changed`,
      );

      // Runs the steps again, as after losing the build cache. Later builds
      // then reuse the new layers, whose folders have other modified times.
      // weka can't see past those with Podman (see docs/commands.md).
      if (!isPodman()) {
        docker(
          "build",
          "-q",
          "--no-cache",
          "-t",
          `${fx.project}-uncached`,
          "-f",
          join(fx.worktree, ".devcontainer", "Dockerfile"),
          fx.worktree,
        );
        assert.match((await fx.ok("up")).stdout, /already running/);
        assert.equal(fx.container(), first);
      }

      writeText(join(fx.worktree, "copied.txt"), "two\n");
      assert.match(
        (await fx.ok("up", "--yes")).stdout,
        /^Recreated .* because the image changed/,
      );
      const second = fx.container();
      assert.notEqual(second, first);
      assert.equal(fx.inside(second, "cat /opt/copied.txt"), "two");

      // The image goes with the worktree, and its base image stays.
      imageId();
      const removed = await fx.weka(
        ["rm", fx.slug, "--yes", "--force"],
        fx.primary,
      );
      assert.equal(removed.status, 0, removed.stderr);
      assert.equal(removed.stderr, "");
      const image = `${isPodman() ? "localhost/" : ""}${fx.project}`;
      assert.ok(removed.stdout.includes(`  image ${image}\n`), removed.stdout);
      const names = await listImages("--format", "{{.Repository}}");
      assert.deepEqual(
        names.filter((name) => name.includes(fx.slug)),
        [],
      );
      docker("image", "inspect", IMAGE);
    });

    it("uses a newer base image only with --rebuild", async (t) => {
      const name = randomBytes(6).toString("hex");
      const registry = `weka-it-registry-${name}`;
      if (!exec("docker", ["image", "inspect", REGISTRY_IMAGE]).ok) {
        docker("pull", "-q", REGISTRY_IMAGE);
      }
      // Registered first, in case `docker run` leaves a container behind.
      t.after(() => {
        exec("docker", ["rm", "-f", "-v", registry]);
      });
      // Docker Desktop's engine reaches the registry only on a port that was
      // given to it, not one that it picked itself.
      const port = await freePort();
      // Docker allows a registry on a loopback address without TLS. It is
      // addressed as 127.0.0.1, since `localhost` may also mean ::1.
      docker(
        "run",
        "-d",
        "--name",
        registry,
        "--label",
        `${LABEL_TEST}=${name}`,
        "-p",
        `127.0.0.1:${port}:5000`,
        REGISTRY_IMAGE,
      );
      const deadline = Date.now() + 15_000;
      const ready = (): Promise<boolean> =>
        fetch(`http://127.0.0.1:${port}/v2/`).then(
          (response) => response.ok,
          () => false,
        );
      // oxlint-disable-next-line no-await-in-loop
      while (!(await ready())) {
        assert.ok(Date.now() < deadline, "the registry answers");
        // oxlint-disable-next-line no-await-in-loop
        await sleep(200);
      }

      const base = (config: string): string =>
        `127.0.0.1:${port}/weka-it-${config}-${name}`;
      const dockerfile = (config: string) => (token: string) =>
        `FROM ${base(config)}\nLABEL ${LABEL_TEST}=${token}\n`;
      const single = fixture(t, {
        devcontainer: {
          build: { dockerfile: "Dockerfile" },
          remoteUser: "vscode",
        },
        files: (token) => ({
          ".devcontainer/Dockerfile": dockerfile("file")(token),
        }),
      });
      const compose = fixture(t, {
        devcontainer: {
          dockerComposeFile: "docker-compose.yml",
          service: "app",
          remoteUser: "vscode",
        },
        files: (token) => ({
          ".devcontainer/Dockerfile": dockerfile("compose")(token),
          ".devcontainer/docker-compose.yml": [
            "services:",
            "  app:",
            "    build: .",
            "    command: sleep infinity",
            "    init: true",
            "",
          ].join("\n"),
        }),
      });
      // After the fixtures' cleanup, which removes what is built on these.
      t.after(() => removeImages(name));

      const tags = [base("file"), base("compose")];
      const publish = (version: string): void => {
        buildImage(
          [
            `FROM ${IMAGE}`,
            `LABEL ${LABEL_TEST}=${name}`,
            `RUN echo ${version} > /opt/marker`,
          ],
          `${tags[0]}:${version}`,
        );
        for (const tag of tags) {
          docker("tag", `${tags[0]}:${version}`, `${tag}:latest`);
          docker("push", "-q", `${tag}:latest`);
        }
      };
      publish("old");
      publish("new");
      // The registry is now newer than the local tags.
      for (const tag of tags) {
        docker("tag", `${tags[0]}:old`, `${tag}:latest`);
      }
      docker("rmi", `${tags[0]}:new`);

      const check = async (fx: typeof single): Promise<void> => {
        const marker = (id: string): string => fx.inside(id, "cat /opt/marker");
        assert.match((await fx.ok("up")).stdout, /^Created/);
        const first = fx.container();
        // Podman 5.5 and later fetch it in any build (see docs/commands.md).
        if (!isPodman("5.")) {
          assert.equal(marker(first), "old");
          assert.match((await fx.ok("up")).stdout, /already running/);
          assert.equal(fx.container(), first);
        }

        assert.match(
          (await fx.ok("up", "--rebuild", "--yes")).stdout,
          /because --rebuild was given/,
        );
        const second = fx.container();
        assert.notEqual(second, first);
        assert.equal(marker(second), "new");

        assert.match((await fx.ok("up")).stdout, /already running/);
        assert.equal(fx.container(), second);
        assert.equal(marker(second), "new");
      };
      // On Windows, the dev container CLI inspects every dev container on the
      // machine, and fails if one is removed meanwhile. These two would remove
      // theirs at about the same time, so there they take turns.
      if (process.platform === "win32") {
        await check(single);
        await check(compose);
        return;
      }
      // Both finish before the cleanup, even when one fails.
      const results = await Promise.allSettled([check(single), check(compose)]);
      for (const result of results) {
        if (result.status === "rejected") throw result.reason;
      }
    });

    it("removes a Compose project with its own volumes, and keeps a shared one", async (t) => {
      let shared = "";
      const fx = fixture(t, {
        devcontainer: {
          dockerComposeFile: "docker-compose.yml",
          service: "app",
          remoteUser: "vscode",
        },
        files: (token) => {
          shared = `weka-it-shared-${token}`;
          return {
            ".devcontainer/docker-compose.yml": [
              "services:",
              "  app:",
              `    image: ${IMAGE}`,
              "    command: sleep infinity",
              "    init: true",
              "  side:",
              `    image: ${IMAGE}`,
              "    command: sleep infinity",
              "    init: true",
              '    volumes: ["data:/data", "shared:/shared", "/anonymous"]',
              "volumes:",
              "  data:",
              "  shared:",
              `    name: ${shared}`,
              "",
            ].join("\n"),
          };
        },
      });
      const label = `label=com.docker.compose.project=${fx.project}`;
      const listed = (kind: "volume" | "network"): string[] =>
        lines(
          docker(kind, "ls", "--format", "{{.Name}}", "--filter", label),
        ).toSorted();
      t.after(() => {
        for (const name of listed("volume")) docker("volume", "rm", name);
      });

      await fx.ok("up");
      const side = fx.container("side");
      const mounted = lines(
        docker(
          "inspect",
          "--format",
          '{{range .Mounts}}{{if eq .Type "volume"}}{{println .Name}}{{end}}{{end}}',
          side,
        ),
      );
      const own = `${fx.project}_data`;
      const anonymous = mounted.filter((n) => n !== own && n !== shared);
      assert.equal(anonymous.length, 1, mounted.join(" "));

      // --force, because the config's commit isn't on origin.
      const removed = await fx.weka(
        ["rm", fx.slug, "--yes", "--force"],
        fx.primary,
      );
      assert.equal(removed.status, 0, removed.stderr);
      assert.doesNotMatch(removed.stderr, /left behind/);
      assert.ok(removed.stdout.includes(`volume ${own}\n`), removed.stdout);
      assert.match(removed.stdout, /1 anonymous volume\n/);
      assert.ok(!existsSync(fx.worktree));
      assert.deepEqual(fx.containers(), []);
      assert.deepEqual(listed("network"), []);
      assert.deepEqual(listed("volume"), [shared]);
      const all = lines(docker("volume", "ls", "-q"));
      assert.ok(!all.includes(anonymous[0]!), "the anonymous volume is gone");
    });

    it("handles a Compose project with a side service", async (t) => {
      const fx = fixture(t, {
        devcontainer: {
          dockerComposeFile: "docker-compose.yml",
          service: "app",
          remoteUser: "vscode",
          // The Compose file needs this before anything else can run.
          initializeCommand: "echo WEKA_IT_INIT=yes> .devcontainer/init.env",
        },
        files: (token) => ({
          ".devcontainer/Dockerfile": `FROM ${IMAGE}\nLABEL ${LABEL_TEST}=${token}\nRUN echo ${token} > /opt/token\n`,
          // `init` passes the stop signal on to sleep, so `down` is quick.
          ".devcontainer/docker-compose.yml": [
            "services:",
            "  app:",
            "    build: .",
            "    command: sleep infinity",
            "    init: true",
            "    env_file: init.env",
            "  side:",
            `    image: ${IMAGE}`,
            "    command: sleep infinity",
            "    init: true",
            // An anonymous volume.
            '    volumes: ["/data"]',
            "",
          ].join("\n"),
        }),
      });
      // weka's own project name must beat these.
      fx.env["COMPOSE_PROJECT_NAME"] = `weka-it-env-${fx.token}`;
      for (const path of [".env", ".devcontainer/.env"]) {
        writeText(
          join(fx.worktree, path),
          `COMPOSE_PROJECT_NAME=weka-it-dotenv-${fx.token}\n`,
        );
      }
      const project = (id: string): string =>
        docker(
          "inspect",
          "--format",
          '{{index .Config.Labels "com.docker.compose.project"}}',
          id,
        );
      const composeFile = join(
        fx.worktree,
        ".devcontainer",
        "docker-compose.yml",
      );
      const services = readText(composeFile);

      writeText(composeFile, `${services}    ports: ["80"]\n`);
      const refused = await fx.weka(["up"]);
      assert.equal(refused.status, 1, refused.stdout);
      assert.match(refused.stderr, /services declare ports: side\./);
      assert.deepEqual(fx.containers(), []);
      writeText(composeFile, services);
      // So that the next `up` is a first one, with no env file yet.
      rmSync(join(fx.worktree, ".devcontainer", "init.env"));

      assert.match((await fx.ok("up")).stdout, /^Created/);
      const app = fx.container("app");
      const all = fx.containers();
      assert.equal(all.length, 2);
      assert.deepEqual(all.map(project), [fx.project, fx.project]);
      assert.equal(fx.inside(app, "printenv WEKA_IT_INIT"), "yes");
      fx.checkContainer(app);

      await fx.ok("down");
      assert.deepEqual(all.map(isRunning), [false, false]);

      assert.match((await fx.ok("up")).stdout, /^Started/);
      assert.equal(fx.container("app"), app);
      assert.deepEqual(all.map(isRunning), [true, true]);
      fx.checkContainer(app);

      // Runs the build's steps again, as after losing the build cache. weka
      // can't see past that with Podman (see docs/commands.md).
      if (!isPodman()) {
        docker(
          "build",
          "-q",
          "--no-cache",
          "-t",
          `${fx.project}-uncached`,
          join(fx.worktree, ".devcontainer"),
        );
        assert.match((await fx.ok("up")).stdout, /already running/);
        assert.equal(fx.container("app"), app);
      }

      const side = fx.container("side");
      docker("exec", side, "sh", "-c", "echo kept > /data/file");
      const kept = (id: string): string =>
        docker("exec", id, "cat", "/data/file");

      // Only the dev container's configuration changes.
      const config = join(fx.worktree, "weka.json");
      const changed = JSON.parse(readText(config));
      changed.devcontainer.containerEnv = { WEKA_IT_CHANGED: "yes" };
      writeText(config, JSON.stringify(changed));
      assert.match(
        (await fx.ok("up", "--yes")).stdout,
        /^Recreated .* because the configuration changed/,
      );
      const second = fx.container("app");
      assert.notEqual(second, app);
      assert.equal(fx.inside(second, "printenv WEKA_IT_CHANGED"), "yes");
      // Compose recreates every service with Podman 4 (see docs/commands.md).
      if (!isPodman("4.")) assert.equal(fx.container("side"), side);
      assert.equal(kept(fx.container("side")), "kept");

      // The side service's own configuration changes.
      writeText(
        composeFile,
        `${services}    environment: { WEKA_IT_SIDE: "yes" }\n`,
      );
      assert.match(
        (await fx.ok("up", "--yes")).stdout,
        /^Recreated .* because the configuration changed/,
      );
      const newSide = fx.container("side");
      assert.notEqual(newSide, side);
      assert.equal(docker("exec", newSide, "printenv", "WEKA_IT_SIDE"), "yes");
      assert.equal(kept(newSide), "kept");
      assert.deepEqual([fx.container("app"), newSide].map(project), [
        fx.project,
        fx.project,
      ]);
    });
  },
);
