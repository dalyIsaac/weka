import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";

import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";

import { withTempDir } from "./support/temp.mts";

const CONFIRM = pathToFileURL(
  join(import.meta.dirname, "..", "src", "confirm.mts"),
).href;

/** Asks in a new process, without a terminal, so that the answer comes from its stdin. */
function ask(
  fallback: boolean,
  stdin: { input: string } | { stdio: [number, "pipe", "pipe"] },
): boolean {
  const script = `
    import { askYesNo } from ${JSON.stringify(CONFIRM)};
    process.stdout.write(String(await askYesNo({}, "", "Remove it?", ${fallback})));`;
  const result = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", script],
    { ...stdin, encoding: "utf8" },
  );
  assert.equal(result.stderr, `Remove it? ${fallback ? "[Y/n]" : "[y/N]"} `);
  assert.match(result.stdout, /^(true|false)$/);
  return result.stdout === "true";
}

describe("a yes/no question on stdin", () => {
  it("takes a clear answer, the fallback for another line, and no when there is none", () => {
    const space = gs.sampledFrom(["", " ", "\t"]);
    const word = gs.oneOf(
      gs.sampledFrom(["", "y", "Y", "yes", "YeS", "n", "N", "no", "nO"]),
      gs.fromRegex("[a-z]{1,6}", { fullmatch: true }),
    );
    hegel.test(
      (tc) => {
        const fallback = tc.draw(gs.booleans());
        const typed = tc.draw(word);
        const line = `${tc.draw(space)}${typed}${tc.draw(space)}`;
        // Without an end, the input stops as it does on Ctrl+D.
        const end = tc.draw(gs.sampledFrom(["", "\n", "\r\n", "\nn\n"]));
        const input = `${line}${end}`;
        const said = typed.toLowerCase();
        const expected =
          input === ""
            ? false
            : ["y", "yes"].includes(said) ||
              (!["n", "no"].includes(said) && fallback);
        assert.equal(ask(fallback, { input }), expected, JSON.stringify(input));
      },
      { testCases: 60 },
    );
  });

  it("is a no without any input, or when stdin can't be read", () => {
    // The property rarely draws this together with a fallback of true.
    assert.equal(ask(true, { input: "" }), false);
    withTempDir((dir) => {
      // Open for writing only, so that reading it fails.
      const stdin = openSync(join(dir, "stdin"), "w");
      try {
        assert.equal(ask(true, { stdio: [stdin, "pipe", "pipe"] }), false);
      } finally {
        closeSync(stdin);
      }
    });
  });
});
