import assert from "node:assert/strict";
import { describe, it } from "node:test";

import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";

import type { ContainerState } from "../src/container-state.mts";
import {
  choiceLabels,
  decideMissing,
  matchesSearch,
  nameProblem,
  type Need,
  type Situation,
} from "../src/missing.mts";
import { branchName } from "./support/generators.mts";
import { slugify } from "../src/names.mts";

const NEEDS: Need[] = ["new-name", "worktree", "other-worktree"];
const STATES: ContainerState[] = ["running", "stopped", "none", "unknown"];

function drawSituation(tc: hegel.TestCase): Situation {
  return {
    command: tc.draw(gs.sampledFrom(["new", "up", "rm", "exec"])),
    need: tc.draw(gs.sampledFrom(NEEDS)),
    given: tc.draw(gs.booleans()),
    terminal: tc.draw(gs.booleans()),
    quiet: tc.draw(gs.booleans()),
    inWorktree: tc.draw(gs.booleans()),
    inPrimary: tc.draw(gs.booleans()),
    choices: tc.draw(gs.integers({ minValue: 0, maxValue: 5 })),
  };
}

describe("a <branch or name> that was left out", () => {
  it("is only asked for in a terminal, and otherwise named in the error", () =>
    hegel.test((tc) => {
      const situation = drawSituation(tc);
      const { command, need, given, terminal, quiet, choices } = situation;
      const decision = decideMissing(situation);

      const inOne = situation.inWorktree || situation.inPrimary;
      const needed = !given && !(need === "worktree" && inOne);
      if (!needed) {
        assert.deepEqual(decision, { action: "run" });
      } else if (!terminal || quiet) {
        assert.ok(decision.action === "fail");
        assert.match(decision.message, /branch or name/);
        assert.ok(decision.message.startsWith(`weka ${command}`));
      } else if (need !== "new-name" && choices === 0) {
        assert.ok(decision.action === "fail");
        assert.match(decision.message, /no worktrees|only one/);
      } else {
        assert.deepEqual(decision, { action: "ask" });
      }
    }));
});

describe("the worktree list", () => {
  it("keeps exactly the worktrees whose name or folder contains the typed text", () =>
    hegel.test((tc) => {
      const names = tc.draw(gs.arrays(branchName(), { maxSize: 8 }));
      const entries = names.map((name) => ({ name, slug: slugify(name) }));
      // Half the time, part of a real name, so that there are matches.
      const source = tc.draw(gs.booleans()) ? names[0] : undefined;
      const search =
        source === undefined
          ? tc.draw(gs.text({ maxSize: 4 }))
          : source.slice(
              tc.draw(gs.integers({ minValue: 0, maxValue: source.length })),
            );
      const typed = tc.draw(gs.booleans()) ? search.toUpperCase() : search;

      const kept = entries.filter((entry) => matchesSearch(typed, entry));
      const text = typed.trim().toLowerCase();
      for (const entry of entries) {
        const contains =
          entry.name.toLowerCase().includes(text) ||
          entry.slug.toLowerCase().includes(text);
        assert.equal(kept.includes(entry), contains);
      }
      if (source !== undefined) assert.ok(kept.length > 0);
    }));

  it("shows each worktree's name and status on one line, without control characters", () =>
    hegel.test((tc) => {
      const choices = tc
        .draw(gs.arrays(gs.text({ maxSize: 12 })))
        .map((name) => ({
          entry: {
            name,
            slug: name,
            label: name,
            path: `/w/${name}`,
            branch: tc.draw(gs.booleans()) ? name : undefined,
            head: "",
          },
          container: tc.draw(gs.sampledFrom(STATES)),
        }));
      const labels = choiceLabels(choices);
      assert.equal(labels.length, choices.length);
      for (const [index, label] of labels.entries()) {
        const { entry, container } = choices[index]!;
        assert.doesNotMatch(label, /\p{Cc}/u);
        assert.ok(label.startsWith(entry.name.replace(/\p{Cc}/gu, "?")));
        assert.ok(
          label.endsWith(container === "none" ? "no container" : container),
        );
        assert.equal(label.includes("(detached)"), entry.branch === undefined);
      }
    }));
});

describe("the name typed for a new worktree", () => {
  it("is accepted when it is a branch name, with any spaces around it", () =>
    hegel.test((tc) => {
      const pad = " ".repeat(
        tc.draw(gs.integers({ minValue: 0, maxValue: 3 })),
      );
      assert.equal(
        nameProblem(`${pad}${tc.draw(branchName())}${pad}`),
        undefined,
      );
    }));
});
