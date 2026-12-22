import assert from "node:assert/strict";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";

import { makeFakeDocker, type FakeDocker } from "../support/fake-docker.mts";
import { makeTempDir, removeDir, writeText } from "./helpers.mts";

/** Wraps one argument in double quotes for cmd.exe, so paths with spaces survive. */
function quoteForCmd(arg: string): string {
  return `"${arg}"`;
}

/** Runs the launcher for `tool` from the fake's bin directory. */
function run(
  fake: FakeDocker,
  tool: "docker" | "devcontainer",
  args: readonly string[],
  options: { env?: NodeJS.ProcessEnv; cwd?: string } = {},
): SpawnSyncReturns<string> {
  const launcher = join(
    fake.binDir,
    process.platform === "win32" ? `${tool}.cmd` : tool,
  );
  const env = options.env ?? fake.env();
  if (process.platform === "win32") {
    // With shell: true, Node joins the command and arguments with spaces, so quote each one.
    const command = [launcher, ...args].map(quoteForCmd).join(" ");
    return spawnSync(command, {
      encoding: "utf8",
      shell: true,
      env,
      cwd: options.cwd,
    });
  }
  return spawnSync(launcher, args, {
    encoding: "utf8",
    env,
    cwd: options.cwd,
  });
}

/** A temporary workspace whose .devcontainer/devcontainer.json has the given contents. */
function workspace(config: string): string {
  const dir = makeTempDir("weka-fake-ws-");
  writeText(join(dir, ".devcontainer", "devcontainer.json"), config);
  return dir;
}

/** A config whose published port and label are both `port`. */
const portConfig = (port: string): string =>
  JSON.stringify({
    image: "base",
    appPort: [`${port}:80`],
    runArgs: ["--name", "weka-test-keep", "--label", `port=${port}`],
  });

describe("fake docker and devcontainer", () => {
  it("records every call with its arguments and working directory", () => {
    const fake = makeFakeDocker();
    try {
      const cwd = makeTempDir("weka-fake-cwd-");
      const result = run(fake, "docker", ["--version"], { cwd });
      assert.equal(result.status, 0);
      assert.equal(result.stdout.trim(), "Docker version 0.0.0-fake");

      assert.deepEqual(fake.calls(), [
        { tool: "docker", args: ["--version"], cwd: realpathSync(cwd) },
      ]);
      removeDir(cwd);
    } finally {
      fake.remove();
    }
  });

  it("succeeds for docker info by default and fails when WEKA_FAKE_DOCKER_DOWN=1", () => {
    const fake = makeFakeDocker();
    try {
      assert.equal(run(fake, "docker", ["info"]).status, 0);

      const down = run(fake, "docker", ["info"], {
        env: fake.env(process.env, { WEKA_FAKE_DOCKER_DOWN: "1" }),
      });
      assert.equal(down.status, 1);
      assert.match(down.stderr, /Cannot connect to the Docker daemon/);
    } finally {
      fake.remove();
    }
  });

  it("makes every docker call and devcontainer up fail when the daemon is down, except the version checks", () => {
    const fake = makeFakeDocker();
    const ws = workspace('{"name": "weka-test-down"}');
    try {
      const env = fake.env(process.env, { WEKA_FAKE_DOCKER_DOWN: "1" });

      for (const args of [["ps"], ["ps", "-a"], ["stop", "x"], ["rm", "x"]]) {
        const result = run(fake, "docker", args, { env });
        assert.equal(result.status, 1, `docker ${args.join(" ")}`);
        assert.match(result.stderr, /Cannot connect to the Docker daemon/);
      }

      const up = run(fake, "devcontainer", ["up", "--workspace-folder", ws], {
        env,
      });
      assert.equal(up.status, 1);
      assert.match(up.stderr, /Cannot connect to the Docker daemon/);
      assert.deepEqual(fake.state().containers, []);

      assert.equal(run(fake, "docker", ["--version"], { env }).status, 0);
      assert.equal(run(fake, "devcontainer", ["--version"], { env }).status, 0);
    } finally {
      removeDir(ws);
      fake.remove();
    }
  });

  it("creates a container with the labels from runArgs, visible to docker ps", () => {
    const fake = makeFakeDocker();
    const ws = workspace(
      [
        "{",
        "  // a comment, as devcontainer.json allows",
        '  "runArgs": ["--name", "weka-test-up", "--label", "weka.test=yes"]',
        "}",
      ].join("\n"),
    );
    try {
      const up = run(fake, "devcontainer", ["up", "--workspace-folder", ws]);
      assert.equal(up.status, 0, up.stderr);
      assert.match(up.stdout, /"outcome":"success"/);
      const idMatch = /"containerId":"([0-9a-f]+)"/.exec(up.stdout);
      assert.ok(idMatch, `no containerId in ${up.stdout}`);
      const containerId = idMatch[1];

      const ps = run(fake, "docker", [
        "ps",
        "-a",
        "--filter",
        "label=weka.test=yes",
        "--format",
        "{{.Names}}",
      ]);
      assert.equal(ps.status, 0);
      assert.equal(ps.stdout.trim(), "weka-test-up");

      assert.deepEqual(fake.state().containers, [
        {
          id: containerId,
          name: "weka-test-up",
          labels: {
            "weka.test": "yes",
            "devcontainer.local_folder": resolve(ws),
          },
          running: true,
          image: "",
          ports: [],
          config: {
            runArgs: ["--name", "weka-test-up", "--label", "weka.test=yes"],
          },
        },
      ]);
    } finally {
      removeDir(ws);
      fake.remove();
    }
  });

  it("removes a container with docker rm -f", () => {
    const fake = makeFakeDocker();
    const ws = workspace('{"name": "weka-test-rm"}');
    try {
      assert.equal(
        run(fake, "devcontainer", ["up", "--workspace-folder", ws]).status,
        0,
      );
      assert.equal(fake.state().containers.length, 1);

      assert.equal(run(fake, "docker", ["rm", "-f", "weka-test-rm"]).status, 0);
      assert.deepEqual(fake.state().containers, []);

      const ps = run(fake, "docker", ["ps", "-a", "--format", "{{.Names}}"]);
      assert.equal(ps.stdout.trim(), "");
    } finally {
      removeDir(ws);
      fake.remove();
    }
  });

  it("fails docker rm, stop and start for a missing container, but still handles the others", () => {
    const fake = makeFakeDocker();
    const ws = workspace('{"name": "weka-test-missing"}');
    try {
      assert.equal(
        run(fake, "devcontainer", ["up", "--workspace-folder", ws]).status,
        0,
      );

      const rm = run(fake, "docker", ["rm", "-f", "nope", "weka-test-missing"]);
      assert.equal(rm.status, 1);
      assert.match(
        rm.stderr,
        /Error response from daemon: No such container: nope/,
      );
      assert.deepEqual(fake.state().containers, []);

      for (const sub of ["stop", "start"]) {
        const result = run(fake, "docker", [sub, "nope"]);
        assert.equal(result.status, 1, sub);
        assert.match(
          result.stderr,
          /Error response from daemon: No such container: nope/,
        );
      }

      assert.equal(run(fake, "docker", ["frobnicate", "nope"]).status, 0);
    } finally {
      removeDir(ws);
      fake.remove();
    }
  });

  it("strips inherited WEKA_FAKE_* variables in env()", () => {
    const fake = makeFakeDocker();
    try {
      const env = fake.env({
        ...process.env,
        WEKA_FAKE_DOCKER_DOWN: "1",
        WEKA_FAKE_FAIL: "docker:info",
      });
      assert.equal(env.WEKA_FAKE_DOCKER_DOWN, undefined);
      assert.equal(env.WEKA_FAKE_FAIL, undefined);
      assert.equal(env.WEKA_FAKE_DOCKER_DIR, fake.dataDir);

      assert.equal(run(fake, "docker", ["info"], { env }).status, 0);
    } finally {
      fake.remove();
    }
  });

  it("fails the call named in WEKA_FAKE_FAIL", () => {
    const fake = makeFakeDocker();
    const ws = workspace('{"name": "weka-test-fail"}');
    try {
      const failing = run(
        fake,
        "devcontainer",
        ["up", "--workspace-folder", ws],
        {
          env: fake.env(process.env, { WEKA_FAKE_FAIL: "devcontainer:up" }),
        },
      );
      assert.equal(failing.status, 1);
      assert.match(failing.stderr, /fake failure/);
      assert.deepEqual(fake.state().containers, []);

      // A different subcommand is unaffected by the same variable.
      assert.equal(
        run(fake, "docker", ["info"], {
          env: fake.env(process.env, { WEKA_FAKE_FAIL: "devcontainer:up" }),
        }).status,
        0,
      );
    } finally {
      removeDir(ws);
      fake.remove();
    }
  });

  it("only starts an existing container, until asked to remove it", () => {
    const fake = makeFakeDocker();
    const ws = workspace(portConfig("3000"));
    try {
      const up = ["up", "--workspace-folder", "."];
      assert.equal(run(fake, "devcontainer", up, { cwd: ws }).status, 0);
      assert.ok(fake.state().images["base"], "up pulls a missing image");
      assert.equal(run(fake, "docker", ["stop", "weka-test-keep"]).status, 0);

      writeText(
        join(ws, ".devcontainer", "devcontainer.json"),
        portConfig("4000"),
      );
      assert.equal(run(fake, "devcontainer", up, { cwd: ws }).status, 0);
      const [kept] = fake.state().containers;
      assert.equal(kept?.running, true);
      assert.equal(kept?.image, "base");
      assert.deepEqual(kept?.ports, [3000]);
      assert.equal(kept?.labels["port"], "3000");
      assert.deepEqual(kept?.config["appPort"], ["3000:80"]);

      const recreate = [...up, "--remove-existing-container"];
      assert.equal(run(fake, "devcontainer", recreate, { cwd: ws }).status, 0);
      const [recreated] = fake.state().containers;
      assert.notEqual(recreated?.id, kept?.id);
      assert.deepEqual(recreated?.ports, [4000]);
    } finally {
      removeDir(ws);
      fake.remove();
    }
  });

  it("prints JSON for docker ps and inspect", () => {
    const fake = makeFakeDocker();
    const ws = workspace(
      '{"image": "base", "runArgs": ["--name", "weka-test-json", "--label", "a=1", "--label", "b=2"]}',
    );
    try {
      assert.equal(
        run(fake, "devcontainer", ["up", "--workspace-folder", ws]).status,
        0,
      );
      assert.equal(run(fake, "docker", ["stop", "weka-test-json"]).status, 0);
      const id = fake.state().containers[0]?.id;

      const ps = run(fake, "docker", [
        "ps",
        "-a",
        "--filter",
        "label=a=1",
        "--filter",
        "label=b=2",
        "--format",
        "{{json .}}",
      ]);
      assert.deepEqual(JSON.parse(ps.stdout), {
        ID: id,
        Image: "base",
        Labels: `a=1,b=2,devcontainer.local_folder=${resolve(ws)}`,
        Names: "weka-test-json",
        State: "exited",
      });

      const expected = [
        {
          Id: id,
          Name: "/weka-test-json",
          State: { Running: false, Status: "exited" },
          Config: {
            Labels: {
              a: "1",
              b: "2",
              "devcontainer.local_folder": resolve(ws),
            },
            Image: "base",
          },
          Mounts: [],
        },
      ];
      for (const command of [["inspect"], ["container", "inspect"]]) {
        const found = run(fake, "docker", [...command, "weka-test-json"]);
        assert.equal(found.status, 0, found.stderr);
        assert.deepEqual(JSON.parse(found.stdout), expected);
        assert.equal(run(fake, "docker", [...command, "nope"]).status, 1);
      }
    } finally {
      removeDir(ws);
      fake.remove();
    }
  });

  it("keeps a build's layers until its files change, under a new id each time", () => {
    const fake = makeFakeDocker();
    const ws = workspace(
      '{"build": {"dockerfile": "Dockerfile", "context": ".."}}',
    );
    try {
      writeText(join(ws, ".devcontainer", "Dockerfile"), "FROM base\n");
      const build = (env?: NodeJS.ProcessEnv) => {
        const args = [
          "build",
          "--workspace-folder",
          ".",
          "--image-name",
          "built",
        ];
        const result = run(fake, "devcontainer", args, { cwd: ws, env });
        assert.equal(result.status, 0, result.stderr);
        const image = fake.state().images["built"];
        assert.ok(image);
        return image;
      };
      const pull = (env: NodeJS.ProcessEnv) => {
        assert.equal(run(fake, "docker", ["pull", "base"], { env }).status, 0);
        return fake.state().images["base"];
      };
      const newer = fake.env(process.env, { WEKA_FAKE_IMAGE_VERSION: "2" });

      const first = build();
      const cached = build(newer);
      assert.deepEqual(cached.layers, first.layers);
      assert.notEqual(cached.id, first.id);

      const base = fake.state().images["base"];
      assert.deepEqual(pull(fake.env()), base);
      assert.notDeepEqual(pull(newer), base);
      const rebased = build();
      assert.notDeepEqual(rebased.layers, first.layers);

      writeText(join(ws, "app.txt"), "changed\n");
      assert.notDeepEqual(build().layers, rebased.layers);

      const inspect = run(fake, "docker", ["image", "inspect", "built"]);
      assert.equal(inspect.status, 0, inspect.stderr);
      assert.match(inspect.stdout, /"Layers"/);

      const missing = run(fake, "docker", ["image", "inspect", "nope"]);
      assert.equal(missing.status, 1);
      assert.match(missing.stderr, /No such image: nope/);
    } finally {
      removeDir(ws);
      fake.remove();
    }
  });

  it("merges Compose files and creates a container per service", () => {
    const fake = makeFakeDocker();
    const ws = workspace(
      JSON.stringify({
        dockerComposeFile: ["../compose.yml", "weka.compose.override.yml"],
        service: "app",
      }),
    );
    try {
      writeText(
        join(ws, "compose.yml"),
        JSON.stringify({
          services: {
            app: { build: { context: "." } },
            db: { image: "db", ports: ["5432:5432"] },
          },
        }),
      );
      writeText(join(ws, "Dockerfile"), "FROM base\n");
      writeText(
        join(ws, ".devcontainer", "weka.compose.override.yml"),
        [
          'name: "proj"',
          "services:",
          '  "app":',
          "    labels:",
          '      "weka.repo": "abc"',
          "    ports:",
          '      - "8080:80"',
          "    volumes:",
          '      - "C:\\\\a:/workspaces/a:cached"',
          "",
        ].join("\n"),
      );
      const files = [
        "compose",
        "-f",
        "../compose.yml",
        "-f",
        "weka.compose.override.yml",
      ];
      const cwd = join(ws, ".devcontainer");

      const config = run(
        fake,
        "docker",
        [...files, "config", "--format", "json"],
        { cwd },
      );
      assert.equal(config.status, 0, config.stderr);
      const model: unknown = JSON.parse(config.stdout);
      assert.partialDeepStrictEqual(model, {
        name: "proj",
        services: {
          app: {
            ports: [
              {
                mode: "ingress",
                target: 80,
                published: "8080",
                protocol: "tcp",
              },
            ],
          },
        },
      });

      assert.equal(run(fake, "docker", [...files, "build"], { cwd }).status, 0);
      assert.equal(
        run(fake, "docker", [...files, "pull", "--ignore-buildable"], { cwd })
          .status,
        0,
      );
      assert.deepEqual(Object.keys(fake.state().images).toSorted(), [
        "base",
        "db",
        "proj-app",
      ]);

      const up = run(fake, "devcontainer", ["up", "--workspace-folder", ws]);
      assert.equal(up.status, 0, up.stderr);
      assert.deepEqual(
        fake.state().containers.map(({ name, image, ports, labels }) => {
          const {
            "com.docker.compose.config-hash": hash,
            "devcontainer.local_folder": folder,
            ...rest
          } = labels;
          assert.equal(folder !== undefined, name === "proj-app-1");
          assert.ok(hash);
          return [name, image, ports, rest];
        }),
        [
          [
            "proj-app-1",
            "proj-app",
            [8080],
            {
              "weka.repo": "abc",
              "com.docker.compose.project": "proj",
              "com.docker.compose.service": "app",
            },
          ],
          [
            "proj-db-1",
            "db",
            [5432],
            {
              "com.docker.compose.project": "proj",
              "com.docker.compose.service": "db",
            },
          ],
        ],
      );
    } finally {
      removeDir(ws);
      fake.remove();
    }
  });

  it("fails compose config for a missing or unparsable file", () => {
    const fake = makeFakeDocker();
    const cwd = makeTempDir("weka-fake-cwd-");
    try {
      writeText(join(cwd, "bad.yml"), "services:\n  app: {}\n");
      for (const [file, message] of [
        ["nope.yml", /no such file or directory/],
        ["bad.yml", /failed to parse/],
      ] as const) {
        const args = ["compose", "-f", file, "config", "--format", "json"];
        const result = run(fake, "docker", args, { cwd });
        assert.equal(result.status, 1, file);
        assert.match(result.stderr, message);
      }
    } finally {
      removeDir(cwd);
      fake.remove();
    }
  });

  it("matches multi-word commands in WEKA_FAKE_FAIL", () => {
    const fake = makeFakeDocker();
    try {
      for (const [fail, args] of [
        ["docker:compose build", ["compose", "-f", "x.yml", "build"]],
        ["docker:image inspect", ["image", "inspect", "x"]],
        ["docker:ps", ["ps", "-a"]],
      ] as const) {
        const env = fake.env(process.env, { WEKA_FAKE_FAIL: fail });
        const result = run(fake, "docker", args, { env });
        assert.equal(result.status, 1, fail);
        assert.match(result.stderr, /fake failure/);
        assert.equal(run(fake, "docker", ["info"], { env }).status, 0);
      }
    } finally {
      fake.remove();
    }
  });
});
