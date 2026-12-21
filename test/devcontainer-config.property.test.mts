import assert from "node:assert/strict";
import { describe, it } from "node:test";

import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";

import {
  containerName,
  containerPath,
  envSuffix,
  generateDevcontainer,
  renderDevcontainer,
  type GenerateInput,
  type PortMapping,
} from "../src/devcontainer-config.mts";
import { assignSlugs } from "../src/names.mts";
import {
  drawDevcontainer,
  portName,
  unsafeName,
} from "./support/generators.mts";

const REPOS = ["/home/a/repo", "/home/b/repo", "C:\\work\\repo"];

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

function drawInput(tc: hegel.TestCase): GenerateInput {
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
  const slug = defined([...assignSlugs([tc.draw(unsafeName())]).values()][0]);
  return {
    devcontainer,
    repo: tc.draw(gs.sampledFrom(REPOS)),
    worktree: slug,
    worktreePath: `/wt/${slug}`,
    gitCommonDir: tc.draw(
      gs.sampledFrom(["/home/a/repo/.git", "C:\\work\\repo\\.git"]),
    ),
    ports: drawPorts(tc),
  };
}

describe("generateDevcontainer properties", () => {
  it("always sets weka's own fields, whatever the section says", () => {
    hegel.test(
      (tc) => {
        const input = drawInput(tc);
        const { devcontainer: out } = generateDevcontainer(input);
        const name = containerName(input.repo, input.worktree);
        assert.equal(out["name"], name);
        const runArgs = strings(out["runArgs"]);
        assert.equal(runArgs[runArgs.indexOf("--name") + 1], name);
        assert.ok(
          String(out["workspaceMount"]).includes(
            `source=${input.worktreePath},`,
          ),
        );
        assert.ok(
          strings(out["mounts"]).includes(
            `source=${input.gitCommonDir},target=${containerPath(input.gitCommonDir)},type=bind`,
          ),
        );
        const env = stringRecord(out["containerEnv"] ?? {});
        const expectedPorts = Object.values(input.ports).map(
          (p) => `${p.host}:${p.container}`,
        );
        assert.deepEqual(out["appPort"] ?? [], expectedPorts);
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
      },
      { testCases: 300 },
    );
  });

  it("keeps the section's other fields and every one of its mounts, without duplicates", () => {
    hegel.test(
      (tc) => {
        const input = drawInput(tc);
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
          if (!key.startsWith("WEKA_")) assert.equal(env[key], value);
        }
      },
      { testCases: 300 },
    );
  });

  it("is idempotent: the same input gives the same file, and the output feeds back to itself", () => {
    hegel.test(
      (tc) => {
        const input = drawInput(tc);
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

  it("never gives two worktrees the same container name", () => {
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
    assert.match(
      composeOverride ?? "",
      new RegExp(`name: "${containerName("/r", "feat")}"`),
    );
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
