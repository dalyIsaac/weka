import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";

import { worktreeColour } from "../src/colour.mts";
import {
  WekaError,
  loadConfig,
  parseConfig,
  port,
  worktree,
} from "../src/common.mts";
import { loadConfig as cliConfig, parseConfigText } from "../src/config.mts";
import { generateDevcontainer } from "../src/devcontainer-config.mts";
import { recordedName } from "../src/recorded-name.mts";
import { getVersion } from "../src/version.mts";
import {
  branchName,
  drawCommandArgument,
  editedWekaConfig,
  portName,
  portNumber,
  wekaConfig,
} from "./support/generators.mts";
import { isolatedGitEnv } from "./support/git-env.mts";
import { gitInit, withTempDir } from "./support/temp.mts";

Object.assign(process.env, isolatedGitEnv());

/** What `fn` returns, or the WekaError that it throws. Any other error fails the test. */
function resultOf<T>(fn: () => T): T | WekaError {
  try {
    return fn();
  } catch (error) {
    if (error instanceof WekaError) return error;
    throw error;
  }
}

/** Runs `fn` with only these WEKA_PORT_ and WEKA_HOST_PORT_ variables set. */
function withPorts(
  variables: Readonly<Record<string, string>>,
  fn: () => void,
): void {
  Object.assign(process.env, variables);
  try {
    fn();
  } finally {
    for (const name of Object.keys(variables)) delete process.env[name];
  }
}

describe("parseConfig", () => {
  it("round-trips every valid config", () =>
    hegel.test((tc) => {
      const config = tc.draw(wekaConfig());
      assert.deepEqual(parseConfig(JSON.stringify(config)), config);
    }));

  it("agrees with the CLI on any text, and only throws a WekaError with every problem", () =>
    hegel.test(
      (tc) => {
        const text = tc.draw(gs.booleans())
          ? JSON.stringify(tc.draw(editedWekaConfig()))
          : tc.draw(gs.text());
        const expected = parseConfigText(text);
        const actual = resultOf(() => parseConfig(text));
        if (expected.ok) {
          assert.deepEqual(actual, expected.config);
          return;
        }
        assert.ok(actual instanceof WekaError);
        for (const problem of expected.errors) {
          assert.ok(actual.message.includes(problem), problem);
        }
      },
      { testCases: 300 },
    ));
});

describe("loadConfig", () => {
  it("finds, accepts and refuses the same files as the CLI", () =>
    withTempDir((dir) => {
      gitInit(dir);
      const from = join(dir, "a", "b");
      mkdirSync(from, { recursive: true });
      const file = join(dir, "weka.json");
      hegel.test((tc) => {
        rmSync(file, { force: true });
        if (tc.draw(gs.booleans())) {
          writeFileSync(file, JSON.stringify(tc.draw(editedWekaConfig())));
        }
        const { status, ...expected } = cliConfig(from, getVersion());
        const actual = resultOf(() => loadConfig(from));
        if (status === "ok") assert.deepEqual(actual, expected);
        else assert.ok(actual instanceof WekaError, status);
      });
    }));
});

describe("port", () => {
  it("reads what weka up sets in the container", () =>
    hegel.test((tc) => {
      const names = tc.draw(
        gs.arrays(portName(), { minSize: 1, maxSize: 4, unique: true }),
      );
      const ports = Object.fromEntries(
        names.map((name) => [
          name,
          { container: tc.draw(portNumber()), host: tc.draw(portNumber()) },
        ]),
      );
      const { devcontainer } = generateDevcontainer({
        devcontainer: { image: "x" },
        repo: "/repo",
        worktree: "w",
        worktreePath: "/wt/w",
        gitCommonDir: "/repo/.git",
        gitDir: "/repo/.git/worktrees/w",
        ports,
      });
      const env = Object.fromEntries(
        Object.entries(devcontainer["containerEnv"] ?? {}).filter(([name]) =>
          /^WEKA_(HOST_)?PORT_/.test(name),
        ),
      );
      withPorts(env, () => {
        for (const name of names) assert.deepEqual(port(name), ports[name]);
      });
      for (const name of names) assert.throws(() => port(name), WekaError);
    }));

  it("gives a port number or a WekaError, whatever the name and the values are", () =>
    hegel.test((tc) => {
      const values = gs.oneOf(
        gs.fromRegex("-?[0-9]{1,6}", { fullmatch: true }),
        gs.text({ excludeCategories: ["Cs"], excludeCharacters: "\0" }),
      );
      const variables = {
        WEKA_PORT_WEB: tc.draw(values),
        WEKA_HOST_PORT_WEB: tc.draw(values),
      };
      withPorts(variables, () => {
        const found = resultOf(() => port("web"));
        if (found instanceof WekaError) return;
        assert.equal(found.container, Number(variables.WEKA_PORT_WEB));
        assert.equal(found.host, Number(variables.WEKA_HOST_PORT_WEB));
        for (const number of Object.values(found)) {
          assert.ok(number >= 1 && number <= 65535);
        }
      });
      resultOf(() => port(drawCommandArgument(tc)));
    }));
});

describe("worktree", () => {
  it("has the name and colour that weka up gives it, whatever the branch is now", () =>
    withTempDir((dir) => {
      gitInit(dir);
      const inside = join(dir, "sub");
      mkdirSync(inside);
      hegel.test(
        (tc) => {
          rmSync(join(dir, ".git", "weka-title"), { force: true });
          const recorded = tc.draw(gs.booleans());
          const first = tc.draw(branchName());
          const branch = tc.draw(branchName());
          if (recorded) {
            recordedName({ name: first, branch: first, path: dir });
          }
          writeFileSync(
            join(dir, ".git", "HEAD"),
            `ref: refs/heads/${branch}\n`,
          );
          const found = worktree(inside);
          assert.equal(found.branch, branch);
          assert.equal(found.name, recorded ? first : branch);
          assert.equal(
            found.name,
            recordedName({ name: branch, branch, path: dir }),
          );
          assert.deepEqual(found.colour, worktreeColour(found.name));
        },
        { testCases: 40, suppressHealthCheck: [hegel.HealthCheck.TooSlow] },
      );
    }));

  it("throws a WekaError where git finds no worktree", () =>
    withTempDir((dir) => {
      assert.throws(() => worktree(join(dir, "missing")), WekaError);
    }));
});
