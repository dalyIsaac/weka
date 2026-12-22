import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";

import {
  DEVCONTAINER_CLI_VERSION,
  MINIMUM_NODE,
  PREREQUISITES,
  checkContainerEngine,
  checkPrerequisites,
  prerequisiteError,
  type Runner,
} from "../src/prerequisites.mts";
import { semverVersion } from "./support/generators.mts";
import { referenceIsOlder } from "./support/semver.mts";

/** The tools checked by running a command (node is checked by version). */
const TOOLS = PREREQUISITES.filter((tool) => tool.name !== "node");

/** A runner that reports the given commands as present and everything else as missing. */
function fakeRunner(available: ReadonlySet<string>): Runner {
  return (command) => ({ ok: available.has(command) });
}

describe("checkPrerequisites", () => {
  it("reports exactly the missing tools", () =>
    hegel.test((tc) => {
      const available = new Set(
        TOOLS.filter(() => tc.draw(gs.booleans())).map((tool) => tool.command),
      );
      const problems = checkPrerequisites({
        run: fakeRunner(available),
        nodeVersion: MINIMUM_NODE,
      });
      const missing = TOOLS.filter((tool) => !available.has(tool.command));
      assert.equal(problems.length, missing.length);
      for (const tool of missing) {
        assert.ok(
          problems.some((problem) =>
            problem.startsWith(
              `${tool.name} isn't installed or isn't on PATH.`,
            ),
          ),
          `expected a problem for ${tool.name}`,
        );
      }
    }));

  it("reports nothing when every tool and a current node are present", () =>
    hegel.test((tc) => {
      const nodeVersion = tc.draw(semverVersion());
      const problems = checkPrerequisites({
        run: fakeRunner(new Set(TOOLS.map((tool) => tool.command))),
        nodeVersion: referenceIsOlder(nodeVersion, MINIMUM_NODE)
          ? MINIMUM_NODE
          : nodeVersion,
      });
      assert.deepEqual(problems, []);
    }));

  it("reports a node problem exactly when node is older than the minimum", () =>
    hegel.test((tc) => {
      const nodeVersion = tc.draw(semverVersion());
      const problems = checkPrerequisites({
        run: fakeRunner(new Set(TOOLS.map((tool) => tool.command))),
        nodeVersion,
      });
      const nodeProblems = problems.filter((problem) =>
        problem.startsWith("node "),
      );
      if (referenceIsOlder(nodeVersion, MINIMUM_NODE)) {
        assert.deepEqual(nodeProblems, [
          `node ${nodeVersion} is older than ${MINIMUM_NODE}. Install a newer one: https://nodejs.org`,
        ]);
      } else {
        assert.deepEqual(nodeProblems, []);
      }
    }));
});

describe("checkContainerEngine", () => {
  it("runs docker info, and reports a problem exactly when it fails", () =>
    hegel.test((tc) => {
      const ok = tc.draw(gs.booleans());
      const calls: string[][] = [];
      const run: Runner = (command, args) => {
        calls.push([command, ...args]);
        return { ok };
      };
      const problem = checkContainerEngine({ run });
      assert.deepEqual(calls, [["docker", "info"]]);
      assert.equal(problem === undefined, ok);
    }));

  it("gives the exact problem line when docker info fails", () => {
    assert.equal(
      checkContainerEngine({ run: fakeRunner(new Set()) }),
      "the container engine isn't running or isn't reachable (docker info failed). Start Docker or Podman and try again.",
    );
  });
});

describe("prerequisiteError", () => {
  it("lists each problem as a bullet", () => {
    const problems = [
      "git isn't installed or isn't on PATH. Install it: https://git-scm.com/downloads",
      "node 20.0.0 is older than 22.18.0. Install a newer one: https://nodejs.org",
    ];
    const message = prerequisiteError(problems);
    assert.ok(message.startsWith("weka: missing prerequisites:\n"));
    for (const problem of problems) {
      assert.ok(message.includes(`  - ${problem}\n`));
    }
  });
});

describe("checkPrerequisites with tools", () => {
  it("checks only the named prerequisites", () =>
    hegel.test((tc) => {
      const tools = PREREQUISITES.filter(() => tc.draw(gs.booleans())).map(
        (tool) => tool.name,
      );
      const nodeVersion = tc.draw(semverVersion());
      const ran: string[] = [];
      const problems = checkPrerequisites({
        run: (command) => {
          ran.push(command);
          return { ok: false };
        },
        nodeVersion,
        tools,
      });
      const commands = tools.filter((name) => name !== "node");
      assert.deepEqual(ran, commands);
      const nodeIsOld =
        tools.includes("node") && referenceIsOlder(nodeVersion, MINIMUM_NODE);
      assert.equal(problems.length, commands.length + (nodeIsOld ? 1 : 0));
    }));
});

describe("the dev container CLI version", () => {
  it("is the same in the install hint, CI and the docs", () => {
    const hint = PREREQUISITES.find(
      (tool) => tool.name === "devcontainer",
    )?.hint;
    assert.ok(hint);
    const texts = [
      hint,
      ...[
        ".github/workflows/ci.yml",
        "CONTRIBUTING.md",
        "docs/commands.md",
      ].map((path) =>
        readFileSync(new URL(`../${path}`, import.meta.url), "utf8"),
      ),
    ];
    for (const text of texts) {
      const versions = [
        ...text.matchAll(/@devcontainers\/cli(?:@([\w.-]*\w))?/g),
      ];
      assert.notEqual(versions.length, 0);
      for (const [mention, version] of versions) {
        assert.equal(version, DEVCONTAINER_CLI_VERSION, mention);
      }
    }
  });
});
