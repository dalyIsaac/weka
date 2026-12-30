/** The scripts that show a worktree's name in a container, run in this machine's shells. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";

import { ansiRgb, worktreeColour } from "../src/colour.mts";
import { BEGIN, END } from "../src/profile.mts";
import {
  SHOW_TITLE,
  setUpTerminalsCommand,
  titleArguments,
} from "../src/title-bar.mts";
import { drawCommandArgument } from "./support/generators.mts";
import { screenAfter } from "./support/screen.mts";
import { withTempDir, withTempDirAsync } from "./support/temp.mts";
import { NO_TERMINAL, inTerminal } from "./support/terminal.mts";

const has = (command: string): boolean =>
  spawnSync("sh", ["-c", `command -v ${command}`]).status === 0;

/** A name for the prompt's tests, short enough not to wrap. */
const LABEL = "a$(touch pwned)`b`";

/** Would leave a file behind if a shell ran any of it. */
const ODD = "$(touch pwned)`touch pwned`'\"; touch pwned; \\ %s é";

const env = (home: string, more: Record<string, string> = {}) => ({
  PATH: process.env["PATH"],
  HOME: home,
  TERM: "xterm",
  ...more,
});

const BASHRC = "etc/bash.bashrc";
const FILES = ["etc/weka/name", "etc/weka/colour", "etc/weka/text-colour"];

/**
 * Makes `root` a container's root folder, as far as the scripts see, with a
 * home folder whose startup files read the system-wide ones in `root`. The
 * shells here read this machine's own.
 */
function makeRoot(root: string): string {
  mkdirSync(join(root, "etc/zsh"), { recursive: true });
  mkdirSync(join(root, "home/.config/fish/conf.d"), { recursive: true });
  writeFileSync(join(root, BASHRC), "");
  // Ubuntu's /etc/zsh/zshrc runs compinit, which can ask a question and take
  // what a test types, as on GitHub's runners.
  writeFileSync(join(root, "home/.zshenv"), "skip_global_compinit=1\n");
  for (const [file, source] of [
    [".bashrc", BASHRC],
    [".zshrc", "etc/zsh/zshrc"],
    [".config/fish/conf.d/a.fish", "etc/fish/conf.d/weka.fish"],
  ] as const) {
    writeFileSync(join(root, "home", file), `. ${join(root, source)}\n`);
  }
  return root;
}

/** Runs `test` with a root folder from makeRoot. */
function withRoot(test: (root: string) => void): void {
  withTempDir((dir) => test(makeRoot(dir)));
}

/** Runs the set-up with `shell` as its sh. Returns what it couldn't do. */
function setUp(root: string, title = ODD, shell = "sh"): string {
  const set = setUpTerminalsCommand(title, worktreeColour(title), { root });
  const result = spawnSync(shell, set.command.slice(1), {
    cwd: root,
    env: env(root),
    encoding: "utf8",
    input: set.input,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  assert.ok(!existsSync(join(root, "pwned")));
  return result.stdout;
}

const ROWS = 10;
const COLS = 80;

/** What `command` prints in a terminal of its own. */
function shownBy(
  root: string,
  command: string,
  more: Record<string, string> = {},
): string {
  const home = join(root, "home");
  const options = { cwd: root, env: env(home, { SHELL: "/bin/sh", ...more }) };
  // As wide as the screen that the tests read.
  return inTerminal(`stty rows ${ROWS} cols ${COLS}; ${command}`, options)
    .stdout;
}

const quoted = (args: readonly string[]): string =>
  args.map((a) => `'${a.replaceAll("'", "'\\''")}'`).join(" ");

/** Types `lines` into the shell that `command` starts, and then `exit`. */
function typedInto(
  root: string,
  command: string,
  lines: readonly string[],
  more: Record<string, string> = {},
): string {
  const options = {
    cwd: root,
    env: env(join(root, "home"), { SHELL: "/bin/sh", ...more }),
    input: [...lines, "exit"].map((line) => `${line}\r`).join(""),
  };
  return inTerminal(`stty rows ${ROWS} cols ${COLS}; ${command}`, options)
    .stdout;
}

function bar(title: string): string {
  const { background, foreground } = worktreeColour(title);
  return `\x1b[48;2;${ansiRgb(background)}m\x1b[38;2;${ansiRgb(foreground)}m ${title}\x1b[K\x1b[0m`;
}

const count = (text: string, part: string): number =>
  text.split(part).length - 1;

describe("titleArguments", () => {
  it("has no control characters, and changes nothing else", () =>
    hegel.test((tc) => {
      const title = tc.draw(gs.text());
      const [shown, ...colours] = titleArguments(title, undefined);
      assert.doesNotMatch(shown, /[\p{Cc}\u2028\u2029]/u);
      assert.equal(shown.length, title.length);
      for (const [i, unit] of shown.split("").entries()) {
        if (unit !== title[i]) assert.match(title[i]!, /[\p{Cc}\u2028\u2029]/u);
      }
      assert.deepEqual(colours, ["", ""]);
    }));
});

// The scripts are for Linux containers, so other systems' sed doesn't matter.
describe("the name in terminals", { skip: NO_TERMINAL }, () => {
  it("setting up keeps what is in the startup file, and a second time changes nothing", () =>
    withTempDir((dir) => {
      let n = 0;
      hegel.test(
        (tc) => {
          const root = makeRoot(join(dir, String(n++)));
          const rc = join(root, BASHRC);
          const line = gs.oneOf(
            gs.sampledFrom(["", "\r", " ", `${BEGIN} `, "x=$(echo \\n)", "%s"]),
            gs.text({
              maxSize: 8,
              excludeCategories: ["Cs"],
              excludeCharacters: "\0\n",
            }),
          );
          const before = tc.draw(gs.arrays(line, { maxSize: 5 })).join("\n");
          const after = tc.draw(gs.arrays(line, { maxSize: 5 })).join("\n");
          const shell = tc.draw(gs.sampledFrom(["sh", "bash"]));
          const title = drawCommandArgument(tc);
          writeFileSync(rc, before);
          assert.equal(setUp(root, title, shell), "");
          const first = readFileSync(rc, "utf8");
          assert.ok(first.startsWith(`${BEGIN}\n`));
          assert.ok(first.endsWith(`${END}\n${before}`));
          assert.equal(setUp(root, title, shell), "");
          assert.equal(readFileSync(rc, "utf8"), first);

          // An older block, wherever it is, is replaced where it is.
          const block = first.slice(0, first.length - before.length);
          const head = before === "" ? "" : `${before}\n`;
          writeFileSync(rc, `${head}${BEGIN}\nold\n${END}\n${after}`);
          assert.equal(setUp(root, title, shell), "");
          assert.equal(readFileSync(rc, "utf8"), `${head}${block}${after}`);
        },
        { testCases: 25, suppressHealthCheck: [hegel.HealthCheck.TooSlow] },
      );
    }));

  it("writes only when something changed, through symlinks, and keeps the mode", () =>
    withRoot((root) => {
      const rc = join(root, BASHRC);
      const real = join(root, "etc/real-bashrc");
      unlinkSync(rc);
      writeFileSync(real, "mine\n");
      chmodSync(real, 0o640);
      symlinkSync("real-bashrc", rc);
      assert.equal(setUp(root), "");
      assert.ok(lstatSync(rc).isSymbolicLink());
      assert.equal(statSync(real).mode & 0o777, 0o640);
      assert.match(readFileSync(real, "utf8"), /mine\n$/);

      const files = [real, ...FILES.map((file) => join(root, file))];
      const old = new Date(1_000_000_000_000);
      for (const file of files) utimesSync(file, old, old);
      setUp(root);
      for (const file of files) {
        assert.equal(statSync(file).mtimeMs, old.getTime(), file);
      }
      const text = readFileSync(real, "utf8");
      setUp(root, "another");
      assert.equal(readFileSync(real, "utf8"), text, "the name isn't in it");
      const { background, foreground } = worktreeColour("another");
      assert.deepEqual(
        files.slice(1).map((file) => readFileSync(file, "utf8")),
        ["another\n", `${background}\n`, `${foreground}\n`],
      );
    }));

  it("leaves a file with unpaired markers alone, and says so", () =>
    withRoot((root) => {
      const rc = join(root, BASHRC);
      for (const text of [
        `a\n${BEGIN}\nb\n`,
        `a\n${END}\nb\n`,
        `${END}\n${BEGIN}\n`,
        `${BEGIN}\n${BEGIN}\n${END}\n`,
        `${BEGIN}\n${END}\n${BEGIN}\n${END}\n`,
      ]) {
        writeFileSync(rc, text);
        assert.match(setUp(root), /^left \/etc\/bash\.bashrc alone/);
        assert.equal(readFileSync(rc, "utf8"), text);
      }
    }));

  it("reports what it can't write, and does the rest", () =>
    withRoot((root) => {
      unlinkSync(join(root, BASHRC));
      mkdirSync(join(root, BASHRC));
      assert.match(setUp(root), /^can't write \/etc\/bash\.bashrc, /);
      assert.ok(existsSync(join(root, FILES[0]!)));

      const other = makeRoot(join(root, "other"));
      writeFileSync(join(other, "etc/weka"), "in the way");
      assert.match(setUp(other), /^can't write \/etc\/weka, /);
      assert.equal(readFileSync(join(other, BASHRC), "utf8"), "");
    }));

  it("uses the startup file that the container's shell reads", () =>
    withTempDir((dir) => {
      const files = ["etc/bash.bashrc", "etc/bash/bashrc", "etc/bashrc"];
      for (const [i, expected] of files.entries()) {
        const root = join(dir, String(i));
        mkdirSync(join(root, "etc/bash"), { recursive: true });
        // The ones after it are there too.
        for (const file of files.slice(i)) writeFileSync(join(root, file), "");
        assert.equal(setUp(root), "");
        for (const file of files.slice(i)) {
          const text = readFileSync(join(root, file), "utf8");
          assert.equal(text.includes(BEGIN), file === expected, file);
        }
        // No /etc/zsh here.
        assert.equal(existsSync(join(root, "etc/zshrc")), has("zsh"));
        assert.ok(!existsSync(join(root, "etc/zsh")));
      }

      const none = join(dir, "none");
      mkdirSync(none);
      assert.match(setUp(none), /^bash has no system-wide startup file/);
      assert.ok(!files.some((file) => existsSync(join(none, file))));
    }));

  it("lets every user read what it makes, and leaves nothing else", () =>
    withRoot((root) => {
      const umask = process.umask(0o077);
      try {
        assert.equal(setUp(root), "");
      } finally {
        process.umask(umask);
      }
      const made = [
        ...FILES,
        ...(has("zsh") ? ["etc/zsh/zshrc"] : []),
        ...(has("fish") ? ["etc/fish/conf.d/weka.fish"] : []),
      ];
      const mode = (path: string): number =>
        statSync(join(root, path)).mode & 0o777;
      for (const file of made) assert.equal(mode(file), 0o644, file);
      assert.equal(mode("etc/weka"), 0o755);
      if (has("fish")) assert.equal(mode("etc/fish/conf.d"), 0o755);
      assert.deepEqual(readdirSync(join(root, "etc/weka")).toSorted(), [
        "colour",
        "name",
        "text-colour",
      ]);
    }));

  for (const shell of ["bash", "zsh", "fish"]) {
    describe(
      `the prompt in ${shell}`,
      { skip: has(shell) ? false : `${shell} isn't installed` },
      () => {
        const { background, foreground } = worktreeColour(LABEL);
        const coloured = `\x1b[48;2;${ansiRgb(background)}`;
        const status = shell === "fish" ? "$status" : "$?";

        /** The lines on the screen after typing `lines`, and everything printed. */
        async function prompted(
          root: string,
          lines: readonly string[],
          more: Record<string, string> = {},
        ) {
          assert.equal(setUp(root, LABEL), "");
          const output = typedInto(root, `${shell} -i`, lines, {
            TERM_PROGRAM: "vscode",
            ...more,
          });
          const { screen, scrollback } = await screenAfter(output, ROWS, COLS);
          assert.ok(!existsSync(join(root, "pwned")));
          return { output, screen: [...scrollback, ...screen].join("\n") };
        }

        it("has the name before each one, and keeps the last status", () =>
          withTempDirAsync(async (dir) => {
            const { output, screen } = await prompted(makeRoot(dir), [
              "false",
              `echo got ${status}`,
              "echo $WEKA_COLOR $WEKA_TEXT_COLOR",
            ]);
            assert.ok(count(screen, ` ${LABEL} `) >= 3, screen);
            assert.ok(screen.includes("got 1"), screen);
            assert.ok(screen.includes(`${background} ${foreground}`), screen);
            assert.ok(output.includes(coloured), JSON.stringify(output));
          }));

        it("keeps every line and its name in the scrollback", () =>
          withTempDirAsync(async (dir) => {
            const { screen } = await prompted(makeRoot(dir), ["seq 101 130"]);
            assert.ok(screen.includes(` ${LABEL} `), screen);
            assert.ok(screen.includes("101\n102"), screen);
          }));

        it("has it in brackets with NO_COLOR", () =>
          withTempDirAsync(async (dir) => {
            const { output, screen } = await prompted(makeRoot(dir), [], {
              NO_COLOR: "1",
            });
            assert.ok(screen.includes(`[${LABEL}] `), screen);
            assert.ok(!output.includes(coloured), JSON.stringify(output));
          }));

        it("is left alone with WEKA_PROMPT=0 in the dotfiles", () =>
          withTempDirAsync(async (dir) => {
            const root = makeRoot(dir);
            const [file, set] =
              shell === "fish"
                ? [".config/fish/conf.d/b.fish", "set -g WEKA_PROMPT 0"]
                : [`.${shell}rc`, "WEKA_PROMPT=0"];
            appendFileSync(join(root, "home", file), `${set}\n`);
            const { screen } = await prompted(root, ["echo $WEKA_NAME"]);
            assert.ok(!screen.includes(` ${LABEL}  `), screen);
            assert.ok(!screen.includes(`[${LABEL}]`), screen);
            assert.ok(screen.includes(LABEL), screen);
          }));

        it("keeps the status of each command in a pipeline", () =>
          withTempDirAsync(async (dir) => {
            const all =
              shell === "bash" ? '"${PIPESTATUS[*]}"' : '"$pipestatus"';
            const root = makeRoot(dir);
            if (shell === "bash") {
              // A hook of the dotfiles, which reads them after weka's.
              appendFileSync(
                join(root, "home/.bashrc"),
                `hook() { echo "hook \${PIPESTATUS[*]}"; }\nPROMPT_COMMAND="$PROMPT_COMMAND; hook"\n`,
              );
            }
            const { screen } = await prompted(root, [
              "false | true",
              `echo all ${all}`,
              "false | true",
            ]);
            assert.ok(screen.includes("all 1 0"), screen);
            if (shell === "bash") {
              assert.ok(screen.includes("hook 1 0"), screen);
              assert.doesNotMatch(screen, /syntax error/);
            }
          }));

        if (shell === "zsh") {
          it("stays open and quiet with strict options", () =>
            withTempDirAsync(async (dir) => {
              for (const [i, option] of ["", "sh_glob"].entries()) {
                const root = makeRoot(join(dir, String(i)));
                appendFileSync(
                  join(root, "home/.zshrc"),
                  `setopt err_exit warn_create_global ${option}\n`,
                );
                // One at a time, as both would use the same file for `pwned`.
                // oxlint-disable-next-line no-await-in-loop
                const { screen } = await prompted(root, [
                  "true",
                  "echo still $((1 + 1))",
                ]);
                assert.ok(screen.includes("still 2"), screen);
                assert.ok(screen.includes(` ${LABEL} `), screen);
                assert.doesNotMatch(screen, /No such widget|created globally/);
              }
            }));

          it("goes before the cursor with Powerlevel10k's two lines", () =>
            withTempDirAsync(async (dir) => {
              for (const [i, setting] of [
                "POWERLEVEL9K_LEFT_PROMPT_ELEMENTS=(dir newline)",
                "POWERLEVEL9K_PROMPT_ON_NEWLINE=true",
              ].entries()) {
                const root = makeRoot(join(dir, String(i)));
                appendFileSync(
                  join(root, "home/.zshrc"),
                  `${setting}\nPROMPT='two> '\n`,
                );
                // One at a time, as both would use the same file for `pwned`.
                // oxlint-disable-next-line no-await-in-loop
                const { screen } = await prompted(root, ["true"]);
                assert.ok(screen.includes(`two>  ${LABEL} `), screen);
              }
            }));

          it("keeps the other hooks with ksh_arrays", () =>
            withTempDirAsync(async (dir) => {
              const root = makeRoot(dir);
              appendFileSync(
                join(root, "home/.zshrc"),
                "setopt ksh_arrays\none() { echo one; }\ntwo() { echo two; }\nprecmd_functions+=(one two)\n",
              );
              const { screen } = await prompted(root, ["true", "true"]);
              assert.ok(screen.includes(` ${LABEL} `), screen);
              assert.equal(screen.match(/one *\ntwo/g)?.length, 3, screen);
            }));
        }

        if (shell === "bash") {
          it("stays open and quiet with set -eu", () =>
            withTempDirAsync(async (dir) => {
              const root = makeRoot(dir);
              appendFileSync(join(root, "home/.bashrc"), "set -eu\n");
              const { screen } = await prompted(root, [
                "true",
                "echo still $((1 + 1))",
              ]);
              assert.ok(screen.includes("still 2"), screen);
              assert.ok(screen.includes(` ${LABEL} `), screen);
              assert.doesNotMatch(screen, /unbound variable/);
            }));

          it("has it after a theme in an array PROMPT_COMMAND", () =>
            withTempDirAsync(async (dir) => {
              const root = makeRoot(dir);
              appendFileSync(
                join(root, "home/.bashrc"),
                "theme() { PS1='themed> '; }\nPROMPT_COMMAND+=(theme)\n",
              );
              const { screen } = await prompted(root, ["true", "true"]);
              assert.ok(screen.includes(` ${LABEL}  themed> `), screen);
            }));

          it("tells VS Code about the label, so that it doesn't wrap it again", () =>
            withTempDirAsync(async (dir) => {
              const root = makeRoot(dir);
              appendFileSync(
                join(root, "home/.bashrc"),
                [
                  "__vsc_custom_PS1=$PS1",
                  "__vsc_original_prompt_command=$PROMPT_COMMAND",
                  '__vsc_prompt_cmd_original() { eval "$__vsc_original_prompt_command"; }',
                  "PROMPT_COMMAND=__vsc_prompt_cmd_original",
                  "",
                ].join("\n"),
              );
              const { screen } = await prompted(root, [
                '[ "$PS1" = "$__vsc_custom_PS1" ] && echo to""ld',
              ]);
              assert.ok(screen.includes("\ntold"), screen);
            }));

          it("stays inside VS Code's wrapper of PROMPT_COMMAND", () =>
            withTempDirAsync(async (dir) => {
              const root = makeRoot(dir);
              // As VS Code's shell integration does, after the dotfiles, which
              // add to an array here.
              appendFileSync(
                join(root, "home/.bashrc"),
                [
                  "theme() { PS1='themed> '; }",
                  "PROMPT_COMMAND+=(theme)",
                  "__vsc_original_prompt_command=$PROMPT_COMMAND",
                  "__vsc_custom_PS1=$PS1",
                  '__vsc_prompt_cmd_original() { eval "$__vsc_original_prompt_command"; }',
                  "PROMPT_COMMAND=__vsc_prompt_cmd_original",
                  "",
                ].join("\n"),
              );
              const { screen } = await prompted(root, [
                'echo "now $PROMPT_COMMAND"',
                'echo "entries ${#PROMPT_COMMAND[@]}"',
              ]);
              assert.ok(
                screen.includes("now __vsc_prompt_cmd_original"),
                screen,
              );
              assert.ok(screen.includes("entries 1"), screen);
              assert.ok(screen.includes(` ${LABEL}  themed> `), screen);
            }));
        }

        if (shell !== "fish") {
          it("has it again after a theme builds the prompt anew", () =>
            withTempDirAsync(async (dir) => {
              const root = makeRoot(dir);
              // In zsh it moves itself to the end, as Powerlevel10k's hook does.
              const hook =
                shell === "zsh"
                  ? "precmd_functions+=(theme)\nlast() { precmd_functions=(${precmd_functions:#theme} theme); }\nprecmd_functions+=(last)"
                  : String.raw`PROMPT_COMMAND="$PROMPT_COMMAND"$'\n'theme`;
              appendFileSync(
                join(root, "home", `.${shell}rc`),
                `theme() { PS1='themed> '; }\n${hook}\n`,
              );
              const { screen } = await prompted(root, ["true", "true"]);
              const labelled = count(screen, ` ${LABEL}  themed> `);
              // bash has no hook that runs after the dotfiles' at the first prompt.
              assert.ok(labelled >= (shell === "zsh" ? 3 : 2), screen);
            }));
        }

        it("has the variables but no name in other terminals", () =>
          withTempDirAsync(async (dir) => {
            const { screen } = await prompted(
              makeRoot(dir),
              ["echo name=$WEKA_NAME"],
              { TERM_PROGRAM: "other" },
            );
            assert.ok(screen.includes(`name=${LABEL}`), screen);
            assert.equal(count(screen, LABEL), 1, screen);
          }));
      },
    );
  }

  it("setting up zsh and fish again changes nothing", () =>
    withRoot((root) => {
      const files = [
        ...(has("zsh") ? ["etc/zsh/zshrc"] : []),
        ...(has("fish") ? ["etc/fish/conf.d/weka.fish"] : []),
      ];
      setUp(root);
      const first = files.map((file) => readFileSync(join(root, file), "utf8"));
      setUp(root);
      const second = files.map((file) =>
        readFileSync(join(root, file), "utf8"),
      );
      assert.deepEqual(second, first);
    }));

  it("shows the name before weka shell's prompts", () =>
    withRoot((root) => {
      assert.equal(setUp(root, LABEL), "");
      for (const [WEKA_SHELL, shown] of [
        ["colour", ` ${LABEL} `],
        ["plain", `[${LABEL}] `],
      ] as const) {
        const output = typedInto(root, "bash -i", [], { WEKA_SHELL });
        assert.ok(output.includes(shown), JSON.stringify(output));
      }
    }));

  it("weka shell's script shows it in a terminal only", () =>
    withRoot((root) => {
      const colour = worktreeColour(ODD);
      const file = join(root, "script");
      writeFileSync(file, SHOW_TITLE);
      for (const shell of ["sh", "bash"]) {
        for (const [given, expected] of [
          [colour, bar(ODD)],
          [undefined, ODD],
        ] as const) {
          const args = titleArguments(ODD, given);
          const shown = shownBy(root, `${shell} script ${quoted(args)}`);
          assert.equal(shown, `${expected}\r\n`);
          const piped = spawnSync(shell, ["-c", SHOW_TITLE, "sh", ...args], {
            encoding: "utf8",
          });
          assert.equal(piped.stdout + piped.stderr, "");
        }
      }
      unlinkSync(file);
      assert.ok(!existsSync(join(root, "pwned")));
    }));
});
