import assert from "node:assert/strict";
import { it } from "node:test";

import { editorHostPath } from "../src/editor-path.mts";

import type { Exec } from "../src/exec.mts";

/** Finds the `code` of a WSL terminal of VS Code, and converts any path. */
const run: Exec = (command) => ({
  ok: true,
  status: 0,
  stdout:
    command === "sh"
      ? "/home/me/.vscode-server/bin/1/bin/remote-cli/code"
      : "the Windows path",
  stderr: "",
});

it("in a WSL terminal of VS Code, gives the worktree's Windows path", () => {
  assert.equal(
    editorHostPath("/home/me/repo", run, { WSL_DISTRO_NAME: "Ubuntu" }),
    "the Windows path",
  );
});
