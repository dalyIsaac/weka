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
  renameSync,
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
import { BEGIN, END } from "../src/powershell.mts";
import {
  SHOW_TITLE,
  setUpTerminalsCommand,
  titleArguments,
} from "../src/title-bar.mts";
import { drawCommandArgument } from "./support/generators.mts";
import { withTempDir } from "./support/temp.mts";
import { NO_TERMINAL, inTerminal } from "./support/terminal.mts";

const has = (command: string): boolean =>
  spawnSync("sh", ["-c", `command -v ${command}`]).status === 0;

/** Would leave a file behind if a shell ran any of it. */
const ODD = "$(touch pwned)`touch pwned`'\"; touch pwned; \\ %s é";

const env = (home: string, more: Record<string, string> = {}) => ({
  PATH: process.env["PATH"],
  HOME: home,
  TERM: "xterm",
  ...more,
});

/** Runs the set-up with `shell` as its sh. Returns what it couldn't do. */
function setUp(home: string, title = ODD, shell = "sh"): string {
  const [, ...args] = setUpTerminalsCommand(title, worktreeColour(title));
  const result = spawnSync(shell, args, {
    cwd: home,
    env: env(home),
    encoding: "utf8",
    // Given a pipe of Node's, which is a socket, bash reads ~/.bashrc here too.
    stdio: ["ignore", "pipe", "pipe"],
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  assert.ok(!existsSync(join(home, "pwned")));
  assert.deepEqual(
    readdirSync(join(home, ".config", "weka")).toSorted(),
    ["title", "title-plain"],
    "nothing temporary is left",
  );
  return result.stdout;
}

/** What `command` prints in a terminal of its own. */
function shownBy(
  home: string,
  command: string,
  more: Record<string, string> = {},
): string {
  const options = { cwd: home, env: env(home, { SHELL: "/bin/sh", ...more }) };
  return inTerminal(command, options).stdout;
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
describe("the title in terminals", { skip: NO_TERMINAL }, () => {
  it("setting up keeps what is in the startup file, and a second time changes nothing", () =>
    withTempDir((dir) => {
      let n = 0;
      hegel.test(
        (tc) => {
          const home = join(dir, String(n++));
          mkdirSync(home);
          const rc = join(home, ".bashrc");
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
          assert.equal(setUp(home, title, shell), "");
          const first = readFileSync(rc, "utf8");
          assert.ok(first.startsWith(`${BEGIN}\n`));
          assert.ok(first.endsWith(`${END}\n${before}`));
          assert.equal(setUp(home, title, shell), "");
          assert.equal(readFileSync(rc, "utf8"), first);

          // An older block, wherever it is, is replaced where it is.
          const block = first.slice(0, first.length - before.length);
          const head = before === "" ? "" : `${before}\n`;
          writeFileSync(rc, `${head}${BEGIN}\nold\n${END}\n${after}`);
          assert.equal(setUp(home, title, shell), "");
          assert.equal(readFileSync(rc, "utf8"), `${head}${block}${after}`);
        },
        { testCases: 25, suppressHealthCheck: [hegel.HealthCheck.TooSlow] },
      );
    }));

  it("writes only when something changed, through symlinks, and keeps the mode", () =>
    withTempDir((home) => {
      const rc = join(home, ".bashrc");
      const real = join(home, "dotfiles-bashrc");
      writeFileSync(real, "mine\n");
      chmodSync(real, 0o640);
      symlinkSync("dotfiles-bashrc", rc);
      assert.equal(setUp(home), "");
      assert.ok(lstatSync(rc).isSymbolicLink());
      assert.equal(statSync(real).mode & 0o777, 0o640);
      assert.match(readFileSync(real, "utf8"), /mine\n$/);

      const files = [
        real,
        ...["title", "title-plain"].map((f) => join(home, ".config/weka", f)),
      ];
      const old = new Date(1_000_000_000_000);
      for (const file of files) utimesSync(file, old, old);
      setUp(home);
      for (const file of files) {
        assert.equal(statSync(file).mtimeMs, old.getTime(), file);
      }
      const text = readFileSync(real, "utf8");
      setUp(home, "another");
      assert.equal(readFileSync(real, "utf8"), text, "the title isn't in it");
      assert.equal(readFileSync(files[1]!, "utf8"), `${bar("another")}\n`);
      assert.equal(readFileSync(files[2]!, "utf8"), "another\n");
    }));

  it("leaves a file with unpaired markers alone, and says so", () =>
    withTempDir((home) => {
      const rc = join(home, ".bashrc");
      for (const text of [
        `a\n${BEGIN}\nb\n`,
        `a\n${END}\nb\n`,
        `${END}\n${BEGIN}\n`,
        `${BEGIN}\n${BEGIN}\n${END}\n`,
        `${BEGIN}\n${END}\n${BEGIN}\n${END}\n`,
      ]) {
        writeFileSync(rc, text);
        assert.match(setUp(home), /^left ~\/\.bashrc alone/);
        assert.equal(readFileSync(rc, "utf8"), text);
      }
    }));

  it("reports what it can't write, and does the rest", () =>
    withTempDir((home) => {
      mkdirSync(join(home, ".bashrc"));
      assert.match(setUp(home), /^can't write ~\/\.bashrc, /);
      assert.ok(existsSync(join(home, ".config", "weka", "title")));

      const [, ...args] = setUpTerminalsCommand("a", worktreeColour("a"));
      const other = join(home, "other");
      mkdirSync(other);
      writeFileSync(join(other, ".config"), "in the way");
      const blocked = spawnSync("sh", args, {
        env: env(other),
        encoding: "utf8",
      });
      assert.equal(blocked.status, 0);
      assert.match(blocked.stdout, /^can't write ~\/\.config\/weka, /);
      assert.ok(!existsSync(join(other, ".bashrc")));
    }));

  it("bash shows it once, only in VS Code's own terminals", () =>
    withTempDir((home) => {
      writeFileSync(join(home, ".bashrc"), "set -u\n");
      assert.equal(setUp(home), "");
      const vscode = { TERM_PROGRAM: "vscode" };
      const shown = shownBy(home, "bash -ic true", vscode);
      assert.equal(count(shown, bar(ODD)), 1, JSON.stringify(shown));
      assert.doesNotMatch(shown, /unbound|not found/);
      // Before anything else that the startup file prints.
      assert.equal(shown.indexOf(bar(ODD)), 0);

      assert.equal(
        count(shownBy(home, "bash -ic true"), ODD),
        0,
        "another terminal",
      );
      assert.equal(count(shownBy(home, "bash -c :", vscode), ODD), 0);
      const nested = shownBy(home, "bash -ic 'bash -ic true; true'", vscode);
      assert.equal(count(nested, bar(ODD)), 1);
      const strict = shownBy(home, "bash -uic true", vscode);
      assert.equal(count(strict, bar(ODD)), 1);

      const plain = shownBy(home, "bash -ic true", {
        ...vscode,
        NO_COLOR: "1",
      });
      assert.equal(count(plain, ODD), 1);
      assert.equal(count(plain, "\x1b[48;2;"), 0);

      const piped = spawnSync("bash", ["-ic", "true"], {
        env: env(home, vscode),
        encoding: "utf8",
      });
      assert.equal(piped.stdout, "");

      renameSync(join(home, ".config/weka/title"), join(home, "moved"));
      const missing = shownBy(home, "bash -eic 'echo fine'", vscode);
      assert.equal(missing.trim(), "fine", "no error without the file");
    }));

  for (const [shell, file] of [
    ["zsh", ".zshrc"],
    ["fish", ".config/fish/conf.d/weka.fish"],
  ] as const) {
    it(
      `${shell} shows it once, and in no other terminal`,
      { skip: has(shell) ? false : `${shell} isn't installed` },
      () =>
        withTempDir((home) => {
          assert.equal(setUp(home), "");
          const text = readFileSync(join(home, file), "utf8");
          setUp(home);
          assert.equal(readFileSync(join(home, file), "utf8"), text);
          const vscode = { TERM_PROGRAM: "vscode" };
          const nested = `${shell} -ic '${shell} -ic true; true'`;
          assert.equal(count(shownBy(home, nested, vscode), bar(ODD)), 1);
          assert.equal(count(shownBy(home, nested), ODD), 0);
          const plain = shownBy(home, nested, { ...vscode, NO_COLOR: "1" });
          assert.equal(count(plain, ODD), 1);
          assert.equal(count(plain, "\x1b[48;2;"), 0);
        }),
    );
  }

  it("weka shell's script shows it in a terminal only", () =>
    withTempDir((home) => {
      const colour = worktreeColour(ODD);
      const file = join(home, "script");
      writeFileSync(file, SHOW_TITLE);
      for (const shell of ["sh", "bash"]) {
        for (const [given, expected] of [
          [colour, bar(ODD)],
          [undefined, ODD],
        ] as const) {
          const args = titleArguments(ODD, given);
          const quoted = args.map((a) => `'${a.replaceAll("'", "'\\''")}'`);
          const shown = shownBy(home, `${shell} script ${quoted.join(" ")}`);
          assert.equal(shown, `${expected}\r\n`);
          const piped = spawnSync(shell, ["-c", SHOW_TITLE, "sh", ...args], {
            encoding: "utf8",
          });
          assert.equal(piped.stdout + piped.stderr, "");
        }
      }
      unlinkSync(file);
      assert.ok(!existsSync(join(home, "pwned")));
    }));
});
