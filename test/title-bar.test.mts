/** The scripts that show a worktree's title in a container, run in this machine's shells. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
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
import {
  NO_TERMINAL,
  inTerminal,
  typeInTerminal,
} from "./support/terminal.mts";

const has = (command: string): boolean =>
  spawnSync("sh", ["-c", `command -v ${command}`]).status === 0;

/** Would leave a file behind if a shell ran any of it. */
const ODD = "$(touch pwned)`touch pwned`'\"; touch pwned; \\ %s é";

/**
 * In weka's own dev container, /etc has the title of the worktree. The shells
 * read that first, so this says that it was shown, and they leave the screen as
 * it is. The startup files from makeRoot then clear it.
 */
const OWN_TITLE = "own";

const env = (home: string, more: Record<string, string> = {}) => ({
  PATH: process.env["PATH"],
  HOME: home,
  TERM: "xterm",
  WEKA_TITLE_SHOWN: OWN_TITLE,
  ...more,
});

const BASHRC = "etc/bash.bashrc";
const TITLES = ["etc/weka/title", "etc/weka/title-plain"];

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
    const clear = file.endsWith(".fish")
      ? `if test "$WEKA_TITLE_SHOWN" = ${OWN_TITLE}; set -e WEKA_TITLE_SHOWN; end`
      : `if [ "\${WEKA_TITLE_SHOWN:-}" = ${OWN_TITLE} ]; then unset WEKA_TITLE_SHOWN; fi`;
    const read = `. ${join(root, source)}`;
    writeFileSync(join(root, "home", file), `${clear}\n${read}\n`);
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
  // Without a size of its own, the terminal has no rows to keep a title in.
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
    // Ctrl+L goes without an Enter, which would bring a prompt that draws again.
    input: [...lines, "exit"]
      .map((line) =>
        line.startsWith("\u001B\f") || line === "\f" ? line : `${line}\r`,
      )
      .join(""),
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

/** What the shell that `weka shell`'s own script starts prints as `lines` are typed. */
function wekaShellCommand(shell: string, root: string): string {
  assert.equal(setUp(root), "");
  const script = join(root, "script");
  writeFileSync(script, `${SHOW_TITLE}\nexec ${shell} -i`);
  const args = titleArguments(ODD, worktreeColour(ODD));
  return `seq 101 105; sh script ${quoted(args)}`;
}

/** What the shell that `weka shell`'s own script starts prints as `lines` are typed. */
function typedIntoWekaShell(
  shell: string,
  root: string,
  lines: readonly string[],
) {
  return typedInto(root, wekaShellCommand(shell, root), lines);
}

/** What a shell prints to take the title off the screen as it exits. */
const ERASED = "\u001B7\u001B[r\u001B[H\u001B[2K\u001B8";

/** `output` up to where the last shell to exit took the title off the screen. */
function beforeExit(output: string): string {
  const end = output.lastIndexOf(ERASED);
  return end === -1 ? output : output.slice(0, end);
}

/** What is on the screen after that, just before the shell exits. */
const wekaShell = (shell: string, root: string, lines: readonly string[]) =>
  screenAfter(beforeExit(typedIntoWekaShell(shell, root, lines)), ROWS, COLS);

const ESC = "\u001B";
/** less scrolling back four lines, and then its prompt. */
const SCROLLED_BACK_4 = new RegExp(`(?:${ESC}M[^]*?){4}:`);
/** The end of drawing the title. */
const DRAWN = new RegExp(`${ESC}\\[\\?7h${ESC}8`);
/** A new shell draws it as it starts, and then for its first prompt. */
const PROMPTED = new RegExp(`(?:${DRAWN.source}[^]*?){2}`);
/** A shell inside takes it off as it exits, and the one outside draws it. */
const ERASED_THEN_DRAWN = new RegExp(`${ESC}\\[2K${ESC}8[^]*?${DRAWN.source}`);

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
describe("the title in terminals", { skip: NO_TERMINAL }, () => {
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

      const files = [real, ...TITLES.map((file) => join(root, file))];
      const old = new Date(1_000_000_000_000);
      for (const file of files) utimesSync(file, old, old);
      setUp(root);
      for (const file of files) {
        assert.equal(statSync(file).mtimeMs, old.getTime(), file);
      }
      const text = readFileSync(real, "utf8");
      setUp(root, "another");
      assert.equal(readFileSync(real, "utf8"), text, "the title isn't in it");
      assert.equal(readFileSync(files[1]!, "utf8"), `${bar("another")}\n`);
      assert.equal(readFileSync(files[2]!, "utf8"), "another\n");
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
      assert.ok(existsSync(join(root, TITLES[0]!)));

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
        ...TITLES,
        ...(has("zsh") ? ["etc/zsh/zshrc"] : []),
        ...(has("fish") ? ["etc/fish/conf.d/weka.fish"] : []),
      ];
      const mode = (path: string): number =>
        statSync(join(root, path)).mode & 0o777;
      for (const file of made) assert.equal(mode(file), 0o644, file);
      assert.equal(mode("etc/weka"), 0o755);
      if (has("fish")) assert.equal(mode("etc/fish/conf.d"), 0o755);
      assert.deepEqual(readdirSync(join(root, "etc/weka")).toSorted(), [
        "title",
        "title-plain",
      ]);
    }));

  it("bash shows it only in VS Code's terminals and weka shell's", () =>
    withRoot((root) => {
      writeFileSync(join(root, BASHRC), "set -u\n");
      assert.equal(setUp(root), "");
      const vscode = { TERM_PROGRAM: "vscode" };
      const shown = shownBy(root, "bash -ic true", vscode);
      assert.equal(count(shown, bar(ODD)), 1, JSON.stringify(shown));
      assert.doesNotMatch(shown, /unbound|not found/);

      assert.equal(
        count(shownBy(root, "bash -ic true"), ODD),
        0,
        "another terminal",
      );
      assert.equal(count(shownBy(root, "bash -c :", vscode), ODD), 0);
      const dumb = shownBy(root, "bash -ic true", { ...vscode, TERM: "dumb" });
      assert.equal(count(dumb, ODD), 0);
      const strict = shownBy(root, "bash -uic true", vscode);
      assert.equal(count(strict, bar(ODD)), 1);

      const uncoloured: Record<string, string>[] = [
        { ...vscode, NO_COLOR: "1" },
        { WEKA_BAR: "plain" },
      ];
      for (const more of uncoloured) {
        const plain = shownBy(root, "bash -ic true", more);
        assert.equal(count(plain, ODD), 1);
        assert.equal(count(plain, "\x1b[48;2;"), 0);
      }

      const piped = spawnSync("bash", ["-ic", "true"], {
        env: env(join(root, "home"), vscode),
        encoding: "utf8",
      });
      assert.equal(piped.stdout, "");

      unlinkSync(join(root, TITLES[0]!));
      const missing = shownBy(root, "bash -eic 'echo fine'", vscode);
      assert.equal(missing.trim(), "fine", "no error without the file");
    }));

  for (const shell of ["bash", "zsh", "fish"]) {
    describe(
      `in ${shell}`,
      {
        skip: has(shell) ? false : `${shell} isn't installed`,
      },
      () => {
        for (const [name, lines] of [
          ["output scrolls", ["seq 30"]],
          ["clear", ["seq 30", "clear", "seq 30"]],
          [
            "a full-screen program that leaves the screen empty",
            [
              String.raw`printf '\033[?1049h\033[?1049l\033[H\033[2J'`,
              "seq 30",
            ],
          ],
          ["a terminal reset", [String.raw`printf '\033c'`, "seq 30"]],
        ] as const) {
          it(`keeps it in the top row when ${name}`, () =>
            withTempDirAsync(async (dir) => {
              const { screen } = await wekaShell(shell, makeRoot(dir), lines);
              assert.equal(screen[0], ` ${ODD}`, screen.join("\n"));
              assert.equal(count(screen.join("\n"), ODD), 1);
              assert.ok(screen.includes("30"), screen.join("\n"));
            }));
        }

        it("leaves the cursor on the bottom row there", () =>
          withTempDirAsync(async (dir) => {
            const output = typedIntoWekaShell(shell, makeRoot(dir), ["seq 30"]);
            // Up to the end of the last drawing, before that prompt is printed.
            const end = "\u001B[?7h\u001B8";
            const last = output.lastIndexOf(end) + end.length;
            const { screen } = await screenAfter(
              output.slice(0, last),
              ROWS,
              COLS,
            );
            // Only the row for the prompt is empty.
            assert.deepEqual(
              screen.slice(-2).map((row) => row.trim()),
              ["30", ""],
              screen.join("\n"),
            );
          }));

        it(
          "keeps every line when less scrolls back",
          {
            skip: has("less") ? false : "less isn't installed",
          },
          () =>
            withTempDirAsync(async (dir) => {
              const root = makeRoot(dir);
              const output = await typeInTerminal(
                `stty rows ${ROWS} cols ${COLS}; ${wekaShellCommand(shell, root)}`,
                {
                  cwd: root,
                  env: env(join(root, "home"), { SHELL: "/bin/sh" }),
                },
                [
                  [/(?:)/, "seq 30 | less -X +G\r"],
                  [/\(END\)/, "kkkk"],
                  // less's prompt after the last of them.
                  [SCROLLED_BACK_4, "q"],
                  // The name, drawn for the shell's next prompt.
                  [DRAWN, "exit\r"],
                ],
              );
              const before = beforeExit(output);
              const { screen } = await screenAfter(before, ROWS, COLS);
              const text = screen.join(" ");
              assert.match(text, / 22 23 24 25 26 /, text);
              assert.ok(!screen.includes("30"), text);
            }),
        );

        if (shell !== "zsh") {
          it("draws it again on Ctrl+L with vi's keys", () =>
            withTempDirAsync(async (dir) => {
              const typed =
                shell === "bash"
                  ? // Escape, for vi's command mode, and i to type again.
                    ["set -o vi", "seq 3", "\u001B\fi"]
                  : ["fish_vi_key_bindings", "seq 3", "\f"];
              const { screen } = await wekaShell(shell, makeRoot(dir), typed);
              assert.equal(screen[0], ` ${ODD}`, screen.join("\n"));
            }));
        }

        if (shell !== "fish") {
          it("stays open with set -e after a failed test", () =>
            withTempDirAsync(async (dir) => {
              const { screen } = await wekaShell(shell, makeRoot(dir), [
                "set -e",
                "! true",
                "echo still $((1 + 1))",
              ]);
              assert.ok(screen.includes("still 2"), screen.join("\n"));
            }));
        }

        it("takes it from the screen when the size arrives after the start", () =>
          // As with `docker exec`, which sets the size once the shell is running.
          withTempDirAsync(async (dir) => {
            const root = makeRoot(dir);
            const command = wekaShellCommand(shell, root);
            writeFileSync(
              join(root, "script"),
              `${SHOW_TITLE}\nstty rows 0 cols 0\nexec ${shell} -i`,
            );
            const output = typedInto(root, command, [
              `stty rows ${ROWS} cols ${COLS}`,
            ]);
            const before = beforeExit(output);
            const { screen } = await screenAfter(before, ROWS, COLS);
            assert.equal(screen[0], ` ${ODD}`, screen.join("\n"));
            assert.equal(count(screen.join("\n"), ODD), 1, screen.join("\n"));
          }));

        it("takes it off the screen on exit", () =>
          withTempDirAsync(async (dir) => {
            const output = typedIntoWekaShell(shell, makeRoot(dir), ["seq 3"]);
            const { screen } = await screenAfter(output, ROWS, COLS);
            assert.equal(screen[0], "", screen.join("\n"));
            assert.equal(count(screen.join("\n"), ODD), 0, screen.join("\n"));
            assert.ok(screen.includes("3"), screen.join("\n"));
          }));

        it("keeps it when a shell inside exits", () =>
          withTempDirAsync(async (dir) => {
            const root = makeRoot(dir);
            const output = await typeInTerminal(
              `stty rows ${ROWS} cols ${COLS}; ${wekaShellCommand(shell, root)}`,
              { cwd: root, env: env(join(root, "home"), { SHELL: "/bin/sh" }) },
              // Each line waits for its prompt: fish can lose what is typed
              // ahead of one.
              [
                [PROMPTED, `${shell}\r`],
                [PROMPTED, "exit\r"],
                [ERASED_THEN_DRAWN, "seq 3\r"],
                [DRAWN, "exit\r"],
              ],
            );
            const before = beforeExit(output);
            const { screen } = await screenAfter(before, ROWS, COLS);
            assert.equal(screen[0], ` ${ODD}`, screen.join("\n"));
          }));

        it("draws it again on Ctrl+L", () =>
          withTempDirAsync(async (dir) => {
            const { screen } = await wekaShell(shell, makeRoot(dir), [
              "seq 3",
              "\f",
            ]);
            assert.equal(screen[0], ` ${ODD}`, screen.join("\n"));
            assert.ok(!screen.includes("3"), screen.join("\n"));
          }));

        it("keeps what was on the screen in the scrollback", () =>
          withTempDirAsync(async (dir) => {
            const { scrollback } = await wekaShell(shell, makeRoot(dir), []);
            for (const line of ["101", "105"]) {
              assert.ok(scrollback.includes(line), scrollback.join("\n"));
            }
          }));

        it("shows it in VS Code's terminals, and in no other", () =>
          withRoot((root) => {
            assert.equal(setUp(root), "");
            const nested = `${shell} -ic '${shell} -ic true; true'`;
            const vscode = { TERM_PROGRAM: "vscode" };
            // Each shell draws it, over the same row.
            assert.ok(count(shownBy(root, nested, vscode), bar(ODD)) >= 1);
            assert.equal(count(shownBy(root, nested), ODD), 0);
            const plain = shownBy(root, nested, { ...vscode, NO_COLOR: "1" });
            assert.equal(count(plain, "\x1b[48;2;"), 0);
            assert.ok(count(plain, ODD) >= 1);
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
