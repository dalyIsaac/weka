import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";

import { completionScript } from "../src/completion-scripts.mts";
import { setUpPowerShell } from "../src/powershell.mts";
import { managedBlock } from "../src/profile.mts";
import { withState } from "./support/state-dir.mts";
import { withTempDir, withTempDirAsync } from "./support/temp.mts";

/** The block that a profile should get, to load the script at `script`. */
function profileBlock(script: string): string {
  const path = `'${script.replaceAll("'", "''")}'`;
  return managedBlock(
    [`if (Test-Path -LiteralPath ${path}) { . ${path} }`],
    "\r\n",
  );
}

describe("setting up a PowerShell profile", () => {
  it("only adds one block, after a yes, and keeps what was there", async () => {
    await withTempDirAsync(async (root) => {
      let run = 0;
      await hegel.testAsync(
        async (tc) => {
          const dir = join(root, String(run++));
          const state = join(dir, "state");
          const profile = join(dir, "Documents", "profile.ps1");
          const text = tc.draw(gs.optional(gs.text({ maxSize: 40 })));
          const wide = tc.draw(gs.booleans());
          // Undefined is just Enter.
          const typed = tc.draw(
            gs.sampledFrom([true, false, undefined] as const),
          );
          const yes = typed !== false;
          const encoding = wide ? "utf16le" : "utf8";
          const old = Buffer.from(`${wide ? "\ufeff" : ""}${text}`, encoding);
          if (text !== null) {
            mkdirSync(join(dir, "Documents"), { recursive: true });
            writeFileSync(profile, old);
          }

          let asked = 0;
          const setUp = (answer: boolean | undefined) =>
            withState(state, () =>
              setUpPowerShell({
                cwd: dir,
                version: "0.0.0",
                color: false,
                powerShellProfiles: () => [profile],
                confirm: (question, fallback) => {
                  asked++;
                  assert.ok(question.includes(profile));
                  return answer ?? fallback === true;
                },
              }),
            );

          assert.equal((await setUp(typed)).stderr, "");
          assert.equal(asked, 1);
          if (!yes) {
            assert.equal(existsSync(state), false);
            assert.equal(existsSync(profile), text !== null);
            if (text !== null) assert.deepEqual(readFileSync(profile), old);
            return;
          }

          const added = readFileSync(profile);
          const kept = text === null ? Buffer.alloc(0) : old;
          assert.deepEqual(added.subarray(0, kept.length), kept);
          const block = profileBlock(join(state, "weka.ps1"));
          const rest = added
            .subarray(kept.length)
            .toString(text === null ? "utf8" : encoding);
          assert.equal(rest.trimStart(), `${block}\r\n`);
          assert.deepEqual(
            readFileSync(join(state, "weka.ps1")),
            completionScript("powershell"),
          );

          // Again: no question and no second block, but a fresh script.
          writeFileSync(join(state, "weka.ps1"), "old");
          assert.deepEqual(await setUp(true), { stdout: "", stderr: "" });
          assert.equal(asked, 1);
          assert.deepEqual(readFileSync(profile), added);

          // An edited block, wherever it is, is put right in place. The bytes
          // around it stay, even when they aren't valid text.
          const wideNow = text !== null && wide;
          const as = (value: string): Buffer =>
            Buffer.from(value, wideNow ? "utf16le" : "utf8");
          const head = Buffer.concat([
            kept,
            as("\n"),
            Buffer.from([0xe9, 0xff]),
          ]);
          const tail = Buffer.concat([
            as("\n"),
            tc.draw(gs.binary({ maxSize: 10 })),
          ]);
          const edited = block.replace("if (", "# mine\r\nif (0 -and ");
          writeFileSync(profile, Buffer.concat([head, as(edited), tail]));
          assert.match((await setUp(true)).stdout, /^Updated weka's block in /);
          assert.equal(asked, 1);
          assert.deepEqual(
            readFileSync(profile),
            Buffer.concat([head, as(block), tail]),
          );

          // Markers that don't pair up: nothing is changed.
          const [begin = "", end = ""] = [
            block.split("\r\n").at(0),
            block.split("\r\n").at(-1),
          ];
          const broken = as(
            tc.draw(
              gs.sampledFrom([
                begin,
                end,
                `${end}\n${begin}`,
                `${block}\n${block}`,
              ]),
            ),
          );
          const damaged = Buffer.concat([kept, as("\n"), broken]);
          writeFileSync(profile, damaged);
          assert.match(
            (await setUp(true)).stderr,
            /^warning: left .* don't pair up/,
          );
          assert.equal(asked, 1);
          assert.deepEqual(readFileSync(profile), damaged);
          assert.deepEqual(
            readFileSync(join(state, "weka.ps1")),
            completionScript("powershell"),
          );
        },
        { testCases: 60 },
      );
    });
  });
});

/** What npm generates to start a package's command, with a script that prints its arguments. */
const LAUNCHER = `if ($MyInvocation.ExpectingInput) { $input | & node "$PSScriptRoot/print.js" $args } else { & node "$PSScriptRoot/print.js" $args }
exit $LASTEXITCODE
`;

describe("weka in PowerShell", () => {
  for (const program of ["powershell", "pwsh"]) {
    it(`gets every -- that was typed in ${program}`, (t) => {
      const options = ["-NoProfile", "-NonInteractive"];
      const works = spawnSync(program, [...options, "-Command", "exit 0"]);
      if (process.platform !== "win32" || works.status !== 0) {
        t.skip(`needs ${program} on Windows`);
        return;
      }
      withTempDir((dir) => {
        writeFileSync(join(dir, "weka.ps1"), LAUNCHER);
        writeFileSync(
          join(dir, "print.js"),
          "console.log(JSON.stringify(process.argv.slice(2)));",
        );
        // A quote in the path, to check the profile line too.
        const state = join(dir, "it's");
        mkdirSync(state);
        writeFileSync(join(state, "weka.ps1"), completionScript("powershell"));

        const word = gs.oneOf(
          gs.just("--"),
          gs.just("--watch"),
          gs.just("-v"),
          gs.fromRegex("[a-z][a-z0-9./=_-]{0,6}", { fullmatch: true }),
        );
        hegel.test(
          (tc) => {
            const commands = tc.draw(
              gs.arrays(gs.arrays(word, { maxSize: 7 }), {
                minSize: 10,
                maxSize: 20,
              }),
            );
            const piped = tc.draw(gs.booleans());
            const file = join(dir, "test.ps1");
            const prefix = piped ? "'in' | " : "";
            writeFileSync(
              file,
              [
                `$env:PATH = "$PSScriptRoot;$env:PATH"`,
                profileBlock(join(state, "weka.ps1")),
                ...commands.map((args) => `${prefix}weka ${args.join(" ")}`),
              ].join("\n"),
            );
            const result = spawnSync(
              program,
              [...options, "-ExecutionPolicy", "Bypass", "-File", file],
              { encoding: "utf8" },
            );
            assert.equal(result.stderr, "");
            assert.deepEqual(
              result.stdout
                .trim()
                .split(/\r?\n/)
                .map((line): unknown => JSON.parse(line)),
              commands,
            );
            rmSync(file);
          },
          { testCases: 6 },
        );
      });
    });
  }
});
