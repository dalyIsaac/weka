import assert from "node:assert/strict";
import { it } from "node:test";

import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";

import {
  renderWorktrees,
  type WorktreeRow,
} from "../src/worktree-commands.mts";
import type { ContainerState } from "../src/container-state.mts";
import { branchName, portName, portNumber } from "./support/generators.mts";

const STATES: ContainerState[] = ["running", "stopped", "none", "unknown"];

function drawRow(tc: hegel.TestCase): WorktreeRow {
  const name = tc.draw(branchName());
  return {
    current: tc.draw(gs.booleans()),
    name,
    branch: tc.draw(gs.booleans()) ? name : "(detached)",
    path: `/repos/${tc.draw(gs.fromRegex("[a-z]{1,30}", { fullmatch: true }))}`,
    container: tc.draw(gs.sampledFrom(STATES)),
    ports: tc
      .draw(gs.arrays(portName(), { maxSize: 4, unique: true }))
      .map((port) => ({
        name: port,
        host: tc.draw(portNumber()),
        container: tc.draw(gs.booleans()) ? tc.draw(portNumber()) : undefined,
      })),
  };
}

it("weka ls renders every worktree, container state and port, in order", () =>
  hegel.test((tc) => {
    const count = tc.draw(gs.integers({ minValue: 0, maxValue: 8 }));
    const rows = Array.from({ length: count }, () => drawRow(tc));
    const text = renderWorktrees(rows);
    assert.ok(text.endsWith("\n"));
    const [header = "", ...lines] = text.slice(0, -1).split("\n");
    assert.equal(lines.length, rows.length);

    const columns = ["NAME", "BRANCH", "PATH", "CONTAINER", "PORTS"].map(
      (title) => header.indexOf(title),
    );
    for (const [index, row] of rows.entries()) {
      const line = lines[index]!;
      assert.equal(line.startsWith("*"), row.current);
      const cells = columns.map((start, column) =>
        line.slice(start, columns[column + 1]).trim(),
      );
      const ports = row.ports.map(
        (p) => `${p.name}: ${p.host} -> ${p.container ?? "?"}`,
      );
      assert.deepEqual(cells, [
        row.name,
        row.branch,
        row.path,
        row.container,
        ports.join(", "),
      ]);
    }
  }));
