import assert from "node:assert/strict";
import { describe, it } from "node:test";

import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";

import {
  LABEL_REPO,
  LABEL_WORKTREE,
  composeProjectName,
  containerName,
  containerPath,
  envSuffix,
  generateDevcontainer,
  renderDevcontainer,
  type GenerateInput,
  type PortMapping,
} from "../src/devcontainer-config.mts";
import { assignSlugs, shortHash } from "../src/names.mts";
import {
  drawDevcontainer,
  drawRunArgs,
  portName,
  unsafeName,
} from "./support/generators.mts";

const REPOS = ["/home/a/repo", "/home/b/repo", "C:\\work\\repo"];
const SERVICES = ["app", "on", "my app", "a:b"];
const PROJECT_NAME = /^[a-z0-9][a-z0-9_-]*$/;

function defined<T>(value: T | undefined): T {
  if (value === undefined) throw new TypeError("expected a value");
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function record(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new TypeError("expected an object");
  return value;
}

function strings(value: unknown): string[] {
  if (!Array.isArray(value) || !value.every((v) => typeof v === "string")) {
    throw new TypeError("expected an array of strings");
  }
  return value;
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return (
    isRecord(value) && Object.values(value).every((v) => typeof v === "string")
  );
}

function stringRecord(value: unknown): Record<string, string> {
  if (!isStringRecord(value))
    throw new TypeError("expected an object of strings");
  return value;
}

/** Whether a devcontainer section names a Compose file the way Compose accepts it. */
function declaresCompose(section: Record<string, unknown>): boolean {
  const files = section["dockerComposeFile"];
  return (
    typeof files === "string" ||
    (Array.isArray(files) && files.every((f) => typeof f === "string"))
  );
}

/** Whether a `key=value` label (or a bare key) names one of weka's label keys. */
function isWekaLabelValue(entry: string): boolean {
  const key = entry.split("=")[0] ?? "";
  return key === LABEL_REPO || key === LABEL_WORKTREE;
}

/** Env keys in weka's port namespace, which only weka may set. */
function isWekaPortKey(key: string): boolean {
  return key.startsWith("WEKA_PORT_") || key.startsWith("WEKA_HOST_PORT_");
}

function drawPorts(tc: hegel.TestCase): Record<string, PortMapping> {
  const names = tc.draw(
    gs.arrays(portName(), { maxSize: 4, uniqueBy: (n: string) => n }),
  );
  return Object.fromEntries(
    names.map((name, i) => [
      name,
      {
        container: tc.draw(gs.integers({ minValue: 1, maxValue: 65535 })),
        host: 20000 + i,
      },
    ]),
  );
}

interface DrawnInput {
  input: GenerateInput;
  /** The user's runArgs that weka must keep, in order. Empty when there are none. */
  keptRunArgs: string[];
}

function drawInput(tc: hegel.TestCase): DrawnInput {
  const devcontainer = drawDevcontainer(tc);
  // The generator must still win when the section sets a field weka owns.
  if (tc.draw(gs.booleans())) devcontainer["name"] = "mine";
  if (tc.draw(gs.booleans())) devcontainer["workspaceMount"] = "mine";
  if (tc.draw(gs.booleans())) devcontainer["appPort"] = [1234];
  if (tc.draw(gs.booleans())) {
    devcontainer["mounts"] = tc.draw(
      gs.arrays(
        gs.sampledFrom([
          "source=/a,target=/a,type=bind",
          "source=/b,target=/b,type=bind",
        ]),
        {
          maxSize: 4,
        },
      ),
    );
  }
  // User env keys in weka's namespace, which weka must drop unless it sets them.
  if (tc.draw(gs.booleans())) {
    devcontainer["containerEnv"] = {
      ...stringRecord(devcontainer["containerEnv"] ?? {}),
      WEKA_PORT_X: "1",
      WEKA_HOST_PORT_X: "2",
      WEKA_OTHER: "3",
    };
  }
  let keptRunArgs: string[] = [];
  if (tc.draw(gs.booleans())) {
    const runArgs = drawRunArgs(tc);
    devcontainer["runArgs"] = runArgs.args;
    keptRunArgs = runArgs.kept;
  }
  // A Compose config, or a dockerComposeFile of the wrong shape that must not leak.
  if (tc.draw(gs.booleans())) {
    devcontainer["dockerComposeFile"] = tc.draw(
      gs.sampledFrom<unknown>([
        "compose.yml",
        ["compose.yml", "extra.yml"],
        null,
        5,
        [1],
      ]),
    );
    devcontainer["service"] = tc.draw(gs.sampledFrom(SERVICES));
  }
  const slug = defined([...assignSlugs([tc.draw(unsafeName())]).values()][0]);
  const input: GenerateInput = {
    devcontainer,
    repo: tc.draw(gs.sampledFrom(REPOS)),
    worktree: slug,
    worktreePath: `/wt/${slug}`,
    gitCommonDir: tc.draw(
      gs.sampledFrom(["/home/a/repo/.git", "C:\\work\\repo\\.git"]),
    ),
    ports: drawPorts(tc),
  };
  return { input, keptRunArgs };
}

describe("generateDevcontainer properties", () => {
  it("always sets weka's own fields, whatever the section says", () => {
    hegel.test(
      (tc) => {
        const { input } = drawInput(tc);
        const { devcontainer: out, composeOverride } =
          generateDevcontainer(input);
        const name = containerName(input.repo, input.worktree);
        assert.equal(out["name"], name);
        // dockerComposeFile is kept only when it's a real Compose reference.
        assert.equal(
          composeOverride !== undefined,
          declaresCompose(record(input.devcontainer)),
        );
        if (composeOverride === undefined) {
          assert.equal("dockerComposeFile" in out, false);
          assert.ok(
            String(out["workspaceMount"]).includes(
              `source=${input.worktreePath},`,
            ),
          );
          const expectedPorts = Object.values(input.ports).map(
            (p) => `${p.host}:${p.container}`,
          );
          assert.deepEqual(out["appPort"] ?? [], expectedPorts);
        } else {
          assert.equal("workspaceMount" in out, false);
          assert.equal("appPort" in out, false);
        }
        assert.ok(
          strings(out["mounts"]).includes(
            `source=${input.gitCommonDir},target=${containerPath(input.gitCommonDir)},type=bind`,
          ),
        );
        const env = stringRecord(out["containerEnv"] ?? {});
        for (const [portKey, mapping] of Object.entries(input.ports)) {
          assert.equal(
            env[`WEKA_PORT_${envSuffix(portKey)}`],
            String(mapping.container),
          );
          assert.equal(
            env[`WEKA_HOST_PORT_${envSuffix(portKey)}`],
            String(mapping.host),
          );
        }
        // No WEKA_PORT_ or WEKA_HOST_PORT_ key that weka didn't set.
        const wekaKeys = new Set(
          Object.keys(input.ports).flatMap((portKey) => [
            `WEKA_PORT_${envSuffix(portKey)}`,
            `WEKA_HOST_PORT_${envSuffix(portKey)}`,
          ]),
        );
        for (const key of Object.keys(env)) {
          if (isWekaPortKey(key)) assert.ok(wekaKeys.has(key), `stray ${key}`);
        }
      },
      { testCases: 300 },
    );
  });

  it("keeps the section's other fields and every one of its mounts, without duplicates", () => {
    hegel.test(
      (tc) => {
        const { input } = drawInput(tc);
        const section = record(input.devcontainer);
        const { devcontainer: out } = generateDevcontainer(input);
        for (const key of ["image", "postCreateCommand", "remoteUser"]) {
          if (key in section) assert.deepEqual(out[key], section[key]);
        }
        const mounts = strings(out["mounts"]);
        assert.equal(new Set(mounts).size, mounts.length, "duplicate mount");
        for (const mount of strings(section["mounts"] ?? [])) {
          assert.ok(mounts.includes(mount), `lost ${mount}`);
        }
        const userEnv = stringRecord(section["containerEnv"] ?? {});
        const env = stringRecord(out["containerEnv"] ?? {});
        for (const [key, value] of Object.entries(userEnv)) {
          if (!isWekaPortKey(key)) assert.equal(env[key], value);
        }
      },
      { testCases: 300 },
    );
  });

  it("owns --name and the weka labels in runArgs, keeping the other user args in order", () => {
    hegel.test(
      (tc) => {
        const { input, keptRunArgs } = drawInput(tc);
        const { devcontainer: out, composeOverride } =
          generateDevcontainer(input);
        // Compose configs have no runArgs; the value is passed through.
        if (composeOverride !== undefined) return;
        const name = containerName(input.repo, input.worktree);
        const runArgs = strings(out["runArgs"]);
        assert.deepEqual(runArgs, [
          ...keptRunArgs,
          "--name",
          name,
          "--label",
          `${LABEL_REPO}=${shortHash(input.repo)}`,
          "--label",
          `${LABEL_WORKTREE}=${input.worktree}`,
        ]);
        // No user -l for a weka key survives, in either spelling.
        for (let i = 0; i < runArgs.length; i++) {
          const arg = defined(runArgs[i]);
          if (arg === "-l") {
            assert.equal(
              isWekaLabelValue(runArgs[i + 1] ?? ""),
              false,
              "user -l for a weka key",
            );
          }
          if (arg.startsWith("-l") && !arg.startsWith("--")) {
            assert.equal(isWekaLabelValue(arg.slice(2)), false, arg);
          }
        }
        // Every --name and --label is followed by a value, never by a flag.
        runArgs.forEach((arg, i) => {
          if (arg !== "--name" && arg !== "--label") return;
          const next = runArgs[i + 1];
          assert.ok(
            next !== undefined && !next.startsWith("-"),
            `${arg} without a value`,
          );
        });
      },
      { testCases: 300 },
    );
  });

  it("quotes the Compose service and gives a valid project name", () => {
    hegel.test(
      (tc) => {
        const { input } = drawInput(tc);
        const { composeOverride } = generateDevcontainer(input);
        if (composeOverride === undefined) return;
        const service = String(record(input.devcontainer)["service"]);
        assert.ok(
          composeOverride.includes(`\n  ${JSON.stringify(service)}:\n`),
          "service not quoted",
        );
        const match = /^name: "(.*)"$/m.exec(composeOverride);
        const project = defined(match?.[1]);
        assert.match(project, PROJECT_NAME);
        assert.equal(project, composeProjectName(input.repo, input.worktree));
      },
      { testCases: 300 },
    );
  });

  it("is idempotent: the same input gives the same file, and the output feeds back to itself", () => {
    hegel.test(
      (tc) => {
        const { input } = drawInput(tc);
        const first = generateDevcontainer(input);
        assert.equal(
          renderDevcontainer(first),
          renderDevcontainer(generateDevcontainer(input)),
        );
        const again = generateDevcontainer({
          ...input,
          devcontainer: first.devcontainer,
        });
        assert.equal(renderDevcontainer(again), renderDevcontainer(first));
      },
      { testCases: 300 },
    );
  });

  it("never gives two worktrees the same container or Compose project name", () => {
    hegel.test(
      (tc) => {
        const names = tc.draw(
          gs.arrays(unsafeName(), { minSize: 1, maxSize: 8 }),
        );
        const slugs = [...assignSlugs(names).values()];
        const repos = tc.draw(
          gs.arrays(gs.sampledFrom(REPOS), {
            minSize: 1,
            maxSize: 3,
            uniqueBy: (r: string) => r,
          }),
        );
        const all = repos.flatMap((repo) =>
          slugs.map((slug) => containerName(repo, slug)),
        );
        assert.equal(new Set(all).size, all.length);
        assert.ok(
          all.every((n) => /^[a-z0-9][A-Za-z0-9._-]*$/.test(n)),
          "not a valid container name",
        );
        const projects = repos.flatMap((repo) =>
          slugs.map((slug) => composeProjectName(repo, slug)),
        );
        assert.equal(new Set(projects).size, projects.length);
        assert.ok(
          projects.every((p) => PROJECT_NAME.test(p)),
          "not a valid Compose project name",
        );
      },
      { testCases: 300 },
    );
  });
});

describe("generateDevcontainer", () => {
  const base: GenerateInput = {
    devcontainer: { dockerComposeFile: "compose.yml", service: "app" },
    repo: "/r",
    worktree: "feat",
    worktreePath: "/wt/feat",
    gitCommonDir: "/r/.git",
    ports: { web: { container: 3000, host: 20001 } },
  };

  it("publishes ports and labels through a Compose override for Compose configs", () => {
    const { devcontainer, composeOverride } = generateDevcontainer(base);
    assert.deepEqual(devcontainer["dockerComposeFile"], [
      "compose.yml",
      "weka.compose.override.yml",
    ]);
    assert.equal("appPort" in devcontainer, false);
    assert.equal("workspaceMount" in devcontainer, false);
    assert.match(composeOverride ?? "", /"20001:3000"/);
    assert.match(composeOverride ?? "", /"weka.worktree": "feat"/);
    assert.ok(
      composeOverride?.includes(`name: "${composeProjectName("/r", "feat")}"`),
    );
    assert.match(composeOverride ?? "", /\n  "app":\n/);
  });

  it("needs a service for Compose configs", () => {
    assert.throws(
      () =>
        generateDevcontainer({
          ...base,
          devcontainer: { dockerComposeFile: "c.yml" },
        }),
      /needs a 'service'/,
    );
  });

  it("works with no devcontainer section and no ports", () => {
    const { devcontainer, composeOverride } = generateDevcontainer({
      ...base,
      devcontainer: undefined,
      ports: {},
    });
    assert.equal(composeOverride, undefined);
    assert.equal("appPort" in devcontainer, false);
    assert.equal("containerEnv" in devcontainer, false);
  });

  it("maps Windows paths into the container", () => {
    assert.equal(containerPath("C:\\work\\repo\\.git"), "/c/work/repo/.git");
    assert.equal(containerPath("/home/a/.git"), "/home/a/.git");
    assert.equal(envSuffix("api-server"), "API_SERVER");
  });
});
