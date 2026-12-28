import assert from "node:assert/strict";
import { describe, it } from "node:test";

import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";

import type { BranchState } from "../src/git.mts";
import { decideRemoval, isMergedCandidate } from "../src/worktrees.mts";

describe("decideRemoval properties", () => {
  it("allows removal only when forced or when nothing is at risk, and lists exactly the risks", () =>
    hegel.test((tc) => {
      const state: BranchState = {
        dirty: tc.draw(gs.booleans()),
        unpushed: tc.draw(gs.booleans()),
        unmerged: tc.draw(gs.booleans()),
        mergedIntoDefault: tc.draw(gs.booleans()),
        goneUpstream: tc.draw(gs.booleans()),
        tipIsDefaultTip: tc.draw(gs.booleans()),
        unpublishedWork: tc.draw(gs.booleans()),
      };
      const force = tc.draw(gs.booleans());

      const decision = decideRemoval(state, { force });
      const atRisk = state.dirty || state.unpushed || state.unmerged;
      assert.equal(decision.allowed, force || !atRisk);

      const expected: string[] = [];
      if (state.dirty) expected.push("uncommitted changes");
      if (state.unpushed) expected.push("unpushed commits");
      if (state.unmerged) expected.push("unmerged commits");
      assert.deepEqual(decision.reasons, expected);

      // Force changes whether removal is allowed, never the reasons.
      assert.deepEqual(
        decideRemoval(state, { force: !force }).reasons,
        expected,
      );
    }));
});

describe("isMergedCandidate properties", () => {
  it("counts a branch as merged only when it is strictly behind the default branch", () =>
    hegel.test((tc) => {
      const state: BranchState = {
        dirty: tc.draw(gs.booleans()),
        unpushed: tc.draw(gs.booleans()),
        unmerged: tc.draw(gs.booleans()),
        mergedIntoDefault: tc.draw(gs.booleans()),
        goneUpstream: tc.draw(gs.booleans()),
        tipIsDefaultTip: tc.draw(gs.booleans()),
        unpublishedWork: tc.draw(gs.booleans()),
      };
      // Merged means strictly behind the default branch: in it, and not at its tip.
      assert.equal(
        isMergedCandidate(state),
        state.mergedIntoDefault && !state.tipIsDefaultTip,
      );
    }));
});
