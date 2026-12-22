import assert from "node:assert/strict";
import { it } from "node:test";

import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";

import {
  containerCommand,
  devContainerUri,
  singleLineScript,
} from "../src/session-commands.mts";
import { drawCommandArgument } from "./support/generators.mts";
import { PRINT_WORDS, findSh, printedWords } from "./support/posix-sh.mts";
import { skipUnlessCi } from "./support/skip.mts";

it("a shell turns the one-line script back into the same arguments", (t) => {
  const sh = findSh();
  if (skipUnlessCi(t, sh === undefined ? "needs a POSIX sh" : undefined)) {
    return;
  }
  const check = (args: string[]): void => {
    const script = singleLineScript([...PRINT_WORDS, ...args]);
    assert.doesNotMatch(script, /[\r\n]/);
    assert.deepEqual(printedWords(sh!, script), args);
  };
  // Known hard ones, so they run every time.
  check([
    "\n",
    "\n\n",
    "a\n",
    "\r",
    "\r\n",
    "",
    "'\n'",
    "$1\n${1%.}",
    "\\n\n",
    "\\\\",
  ]);
  hegel.test(
    (tc) => {
      const count = tc.draw(gs.integers({ minValue: 1, maxValue: 5 }));
      check(Array.from({ length: count }, () => drawCommandArgument(tc)));
    },
    { testCases: 40, suppressHealthCheck: [hegel.HealthCheck.TooSlow] },
  );
});

it("changes the command only on Windows, and only for line breaks", () =>
  hegel.test((tc) => {
    const count = tc.draw(gs.integers({ minValue: 1, maxValue: 5 }));
    const args = Array.from({ length: count }, () => drawCommandArgument(tc));
    assert.deepEqual(containerCommand(args, "linux"), args);
    const command = containerCommand(args, "win32");
    assert.ok(command.every((arg) => !/[\r\n]/.test(arg)));
    if (args.every((arg) => !/[\r\n]/.test(arg))) {
      assert.deepEqual(command, args);
    }
  }));

it("the VS Code URI gives back the host path and the folder", () =>
  hegel.test((tc) => {
    const text = gs.text({
      minSize: 1,
      maxSize: 12,
      excludeCategories: ["Cs"],
    });
    const hostPath = tc.draw(text);
    const names = tc.draw(gs.arrays(text, { minSize: 1, maxSize: 3 }));
    tc.assume(names.every((name) => name !== "." && name !== ".."));
    const folder = `/${names.join("/")}`;
    const uri = devContainerUri(hostPath, folder);
    const [, hex, path] =
      /^vscode-remote:\/\/dev-container\+([0-9a-f]+)(\/[^?#]*)$/.exec(uri) ??
      [];
    assert.equal(Buffer.from(hex ?? "", "hex").toString("utf8"), hostPath);
    assert.equal(decodeURIComponent(path ?? ""), folder);
  }));
