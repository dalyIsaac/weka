/** Shell history: which folder a repository uses, and what real shells do with it. */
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

import { historyBlock, historyFolder } from "../src/history.mts";
import { withTempDir } from "./support/temp.mts";
import { NO_TERMINAL, inTerminal } from "./support/terminal.mts";

const has = (command: string): boolean =>
  spawnSync("sh", ["-c", `command -v ${command}`]).status === 0;

describe("the history folder", () => {
  it("is one for each repository, and never another's or outside weka's folder", () => {
    // Alike on purpose: the same last folder, case, or characters a slug drops.
    const part = gs.fromRegex("[aA. é/-]{1,4}", { fullmatch: true });
    hegel.test((tc) => {
      const [one, two] = [`/r/${tc.draw(part)}`, `/r/${tc.draw(part)}`];
      const folder = historyFolder(one, "/state");
      assert.equal(historyFolder(one, "/state"), folder);
      assert.equal(folder === historyFolder(two, "/state"), one === two);
      assert.equal(dirname(folder), join("/state", "history"));
    });
  });
});

const USER = String(process.getuid?.() ?? 0);

/** A home folder and a history folder, and a way to run commands in a shell that then dies. */
function shells(dir: string, uid = USER) {
  const history = join(dir, "history");
  const home = join(dir, "home");
  mkdirSync(history);
  mkdirSync(home);
  return {
    history,
    home,
    /** Runs `lines` in a terminal. `startup` is the user's own startup file, after weka's block. */
    run(
      shell: string,
      lines: readonly string[],
      { startup = "", env = {} }: { startup?: string; env?: object } = {},
    ): string {
      const block = historyBlock(uid, history);
      writeFileSync(join(home, `.${shell}rc`), `${block}\n${startup}\n`);
      // -d, so that zsh doesn't read this machine's own files.
      return inTerminal(shell === "zsh" ? "zsh -di" : "bash -i", {
        cwd: home,
        env: { PATH: process.env["PATH"], HOME: home, TERM: "xterm", ...env },
        input: `${lines.join("\n")}\nkill -9 $$\n`,
      }).stdout;
    },
  };
}

const LIST = { bash: "history", zsh: "fc -l 1" };

describe("shared history", { skip: NO_TERMINAL }, () => {
  for (const shell of ["bash", "zsh"] as const) {
    const skip = has(shell) ? false : `${shell} isn't installed`;

    it(
      `${shell} keeps every command when it is killed, whatever its user sets`,
      { skip },
      () => {
        const options = {
          bash: [
            "shopt -s histappend",
            "HISTCONTROL=ignoreboth",
            "HISTFILESIZE=2000",
            "PROMPT_COMMAND='true;'\"$PROMPT_COMMAND\"",
            "set -u",
          ],
          zsh: [
            "setopt share_history",
            "setopt extended_history",
            "setopt inc_append_history_time",
            "HISTFILE=~/.zsh_history HISTSIZE=1000 SAVEHIST=1000",
            "precmd_functions+=(true)",
          ],
        }[shell];
        hegel.test(
          (tc) => {
            const startup = tc
              .draw(gs.arrays(gs.sampledFrom(options), { unique: true }))
              .join("\n");
            const words = gs.fromRegex("[a-z]{3,8}", { fullmatch: true });
            const typed = tc
              .draw(gs.arrays(words, { minSize: 1, maxSize: 3, unique: true }))
              .map((word) => `echo ${word}`);
            withTempDir((dir) => {
              const fx = shells(dir);
              fx.run(shell, typed, { startup });
              const file = join(fx.history, `.${shell}_history`);
              const kept = readFileSync(file, "utf8")
                .split("\n")
                .map((line) => line.replace(/^: \d+:\d+;/, ""));
              assert.deepEqual(kept.slice(0, typed.length), typed);
              // zsh can make the user's own file before the first prompt.
              const own = join(fx.home, `.${shell}_history`);
              assert.equal(
                existsSync(own) ? readFileSync(own, "utf8") : "",
                "",
              );

              // Another worktree's shell has them, each once.
              const next = fx.run(shell, [LIST[shell]], { startup });
              for (const line of typed) {
                const listed = new RegExp(
                  String.raw`^ *\d+\*? +${line}\r$`,
                  "gm",
                );
                assert.equal(next.match(listed)?.length, 1, next);
              }
            });
          },
          { testCases: 8 },
        );
      },
    );

    it(
      `${shell} leaves another user, and a history file elsewhere, alone`,
      { skip },
      () =>
        withTempDir((dir) => {
          const mine = join(dir, "mine");
          mkdirSync(join(dir, "a"));
          mkdirSync(join(dir, "b"));
          const other = shells(join(dir, "a"), "4242");
          other.run(shell, ["echo other"]);
          assert.deepEqual(readdirSync(other.history), []);

          const own = shells(join(dir, "b"));
          const env = { HISTFILE: mine };
          own.run(shell, ["echo own"], { env });
          assert.deepEqual(readdirSync(own.history), []);
        }),
    );
  }

  it("bash keeps the last command's exit code", () =>
    withTempDir((dir) => {
      const out = shells(dir).run("bash", ["(exit 7)", 'echo "code=$?"']);
      assert.match(out, /code=7\r/);
    }));
});
