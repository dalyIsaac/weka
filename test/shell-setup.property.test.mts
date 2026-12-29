import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";

import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";

import { completionScript } from "../src/completion-scripts.mts";
import {
  quotePath,
  setUpCompletion,
  type Machine,
} from "../src/shell-setup.mts";
import { withState } from "./support/state-dir.mts";
import { withTempDirAsync } from "./support/temp.mts";

/** A shell whose files are where each platform's terminals read them. No zsh is run, so its folder is the home folder. */
const CASES = [
  { shell: "bash", platform: "linux", file: ".bashrc" },
  { shell: "bash", platform: "darwin", file: ".bash_profile" },
  { shell: "zsh", platform: "darwin", file: ".zshrc" },
  {
    shell: "fish",
    platform: "linux",
    file: ".config/fish/conf.d/weka-completion.fish",
  },
] as const;

/** What someone types at the question. Undefined is just Enter. */
type Answer = boolean | undefined;
const ANSWERS = gs.sampledFrom<Answer>([true, false, undefined]);

interface Setup {
  file: string;
  state: string;
  asked: string[];
  run(
    answer: Answer,
    changes?: Partial<Machine> & { interactive?: boolean },
  ): Promise<{ stdout: string; stderr: string }>;
}

function setupIn(home: string, which: (typeof CASES)[number]): Setup {
  const state = join(home, "state");
  const asked: string[] = [];
  mkdirSync(home, { recursive: true });
  return {
    file: join(home, which.file),
    state,
    asked,
    run: (answer, { interactive = true, ...changes } = {}) =>
      withState(state, () =>
        setUpCompletion(
          {
            cwd: home,
            version: "0.0.0",
            color: false,
            interactive,
            confirm: (question, fallback) => {
              asked.push(question);
              return answer ?? fallback === true;
            },
          },
          {
            platform: which.platform,
            env: { SHELL: `/nowhere/${which.shell}` },
            home,
            ...changes,
          },
        ),
      ),
  };
}

describe("setting up tab completion", () => {
  it("adds one block after a yes, keeps what was there, and doesn't ask again", async () => {
    await withTempDirAsync(async (root) => {
      let run = 0;
      await hegel.testAsync(
        async (tc) => {
          const which = tc.draw(gs.sampledFrom(CASES.slice(0, 3)));
          const setup = setupIn(join(root, String(run++)), which);
          const text = tc.draw(gs.optional(gs.text({ maxSize: 40 })));
          if (text !== null) writeFileSync(setup.file, text);

          assert.deepEqual(await setup.run(false), { stdout: "", stderr: "" });
          assert.equal(existsSync(setup.state), false);
          assert.equal(existsSync(setup.file), text !== null);
          assert.ok(setup.asked[0]?.includes(setup.file));

          const added = await setup.run(
            tc.draw(gs.sampledFrom([true, undefined])),
          );
          assert.equal(added.stderr, "");
          assert.ok(
            added.stdout.includes(`Added weka's block to ${setup.file}`),
          );
          assert.equal(setup.asked.length, 2);
          const after = readFileSync(setup.file, "utf8");
          assert.ok(after.startsWith(Buffer.from(text ?? "").toString("utf8")));
          assert.equal(after.split("BEGIN WEKA MANAGED BLOCK").length, 2);

          // Again: no question and no change, but a fresh script.
          const script = join(setup.state, `weka.${which.shell}`);
          writeFileSync(script, "old");
          assert.deepEqual(await setup.run(false), { stdout: "", stderr: "" });
          assert.equal(setup.asked.length, 2);
          assert.equal(readFileSync(setup.file, "utf8"), after);
          assert.deepEqual(readFileSync(script), completionScript(which.shell));
        },
        { testCases: 60 },
      );
    });
  });

  it("writes fish's own file unless the answer is no, and only replaces one that weka wrote", async () => {
    await withTempDirAsync(async (root) => {
      let run = 0;
      const script = completionScript("fish");
      await hegel.testAsync(
        async (tc) => {
          const setup = setupIn(join(root, String(run++)), CASES[3]);
          const answer = tc.draw(ANSWERS);
          const first = await setup.run(answer);
          assert.equal(setup.asked.length, 1);
          assert.equal(existsSync(setup.file), answer !== false);
          if (answer === false) return;
          assert.match(first.stdout, /^Added .*weka-completion\.fish/);
          assert.deepEqual(readFileSync(setup.file), script);

          writeFileSync(setup.file, `${script.toString("utf8")}# older\n`);
          assert.match((await setup.run(tc.draw(ANSWERS))).stdout, /^Updated /);
          assert.deepEqual(readFileSync(setup.file), script);

          writeFileSync(setup.file, "# mine\n");
          assert.match(
            (await setup.run(tc.draw(ANSWERS))).stderr,
            /weka didn't write it/,
          );
          assert.equal(readFileSync(setup.file, "utf8"), "# mine\n");
          assert.equal(setup.asked.length, 1);
        },
        { testCases: 20 },
      );
    });
  });

  it("does nothing without someone to ask, for other shells, or when it was added by hand", async () => {
    await withTempDirAsync(async (root) => {
      const nothing = { stdout: "", stderr: "" };
      for (const [index, which] of CASES.entries()) {
        const setup = setupIn(join(root, String(index)), which);
        const outcomes = [
          // oxlint-disable-next-line no-await-in-loop -- One at a time, because they share WEKA_STATE_DIR.
          await setup.run(true, { interactive: false }),
          // oxlint-disable-next-line no-await-in-loop
          await setup.run(true, { platform: "win32" }),
          // oxlint-disable-next-line no-await-in-loop
          await setup.run(true, { env: { SHELL: "/bin/tcsh" } }),
          // oxlint-disable-next-line no-await-in-loop
          await setup.run(true, { env: {} }),
        ];
        assert.deepEqual(outcomes, [nothing, nothing, nothing, nothing]);
        assert.deepEqual(readdirSync(join(root, String(index))), []);
        const isFish = which.shell === "fish";
        const startup = isFish
          ? join(dirname(setup.file), "..", "config.fish")
          : setup.file;
        mkdirSync(dirname(startup), { recursive: true });
        writeFileSync(
          startup,
          isFish
            ? "weka completion fish | source\n"
            : `eval "$(weka completion ${which.shell})"\n`,
        );
        // oxlint-disable-next-line no-await-in-loop
        assert.deepEqual(await setup.run(true), nothing);
        assert.deepEqual(setup.asked, []);
      }
    });
  });

  it("uses the login file that bash already reads on macOS", async () => {
    await withTempDirAsync(async (root) => {
      const setup = setupIn(root, CASES[1]);
      const profile = join(root, ".profile");
      writeFileSync(profile, "# mine\n");
      await setup.run(true);
      // A new ~/.bash_profile would stop bash from reading ~/.profile.
      assert.equal(existsSync(setup.file), false);
      assert.match(readFileSync(profile, "utf8"), /^# mine\n# BEGIN WEKA/);
      assert.equal(dirname(setup.file), root);
    });
  });
});

describe("the path in a startup file", () => {
  it("is what the shell gets, whatever characters it has", (t) => {
    if (process.platform === "win32") {
      t.skip("only used by bash and zsh on macOS and Linux");
      return;
    }
    hegel.test(
      (tc) => {
        const part = gs
          .text({ minSize: 1, maxSize: 12, categories: ["L", "N", "P", "S"] })
          .filter((text) => !text.includes("\0"));
        const home = `/home/${tc.draw(part)}`;
        const inHome = tc.draw(gs.booleans());
        const path = `${inHome ? home : "/state"}/${tc.draw(part)}`;
        const result = spawnSync(
          "sh",
          ["-c", `printf %s ${quotePath(path, home)}`],
          { env: { ...process.env, HOME: home }, encoding: "utf8" },
        );
        assert.equal(result.stderr, "");
        assert.equal(result.stdout, path);
        assert.equal(quotePath(path, home).includes("$HOME"), inHome);
      },
      { testCases: 60 },
    );
  });
});
