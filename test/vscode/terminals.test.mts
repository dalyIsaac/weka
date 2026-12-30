/**
 * The name before the prompts of real VS Code terminals, whose shell
 * integration changes the same settings of the shell. It runs only with
 * WEKA_VSCODE set to VS Code's binary (see CONTRIBUTING.md).
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { z } from "zod";

import { worktreeColour } from "../../src/colour.mts";
import { setUpTerminalsCommand } from "../../src/title-bar.mts";
import { withTempDir } from "../support/temp.mts";

// Not bin/code, which doesn't always wait for the tests to end.
const CODE = process.env["WEKA_VSCODE"];
const EXTENSION = fileURLToPath(new URL("extension", import.meta.url));
const NAME = "my-worktree";
const LINES = ["false", "true", "seq 100", "echo done"];
const EXITS = [1, 0, 0, 0];

const THEMES = {
  bash: String.raw`theme() { PS1='themed> '; }`,
  zsh: String.raw`theme() { PROMPT='themed> '; }`,
};
const HOME_FILES = {
  ".bashrc": `PS1='$ '
${THEMES.bash}
case $VARIANT in
  theme) PROMPT_COMMAND="$PROMPT_COMMAND"$'\\n'theme ;;
  array) PROMPT_COMMAND+=(theme) ;;
esac
`,
  ".zshrc": `PROMPT='> '
${THEMES.zsh}
if [[ $VARIANT == theme ]]; then precmd_functions+=(theme); fi
`,
  ".config/fish/conf.d/b.fish": "",
};

/**
 * Each terminal, with how many of the first commands VS Code misses there, and
 * how often the name shows: before each command, and before the last prompt.
 */
const TERMINALS = [
  { shell: "/usr/bin/bash", variant: "", lost: 0, names: 5 },
  // A theme that builds the prompt anew has it from the second prompt in bash.
  { shell: "/usr/bin/bash", variant: "theme", lost: 0, names: 4 },
  // VS Code wraps only the first entry of an array PROMPT_COMMAND, so the
  // theme runs outside its wrapper once, and it misses the first command.
  { shell: "/usr/bin/bash", variant: "array", lost: 1, names: 4 },
  { shell: "/usr/bin/zsh", variant: "", lost: 0, names: 5 },
  { shell: "/usr/bin/zsh", variant: "theme", lost: 0, names: 5 },
  { shell: "/usr/bin/fish", variant: "", lost: 0, names: 5 },
];

const resultsSchema = z.array(
  z.object({
    integrated: z.boolean(),
    ran: z.array(z.string()),
    exits: z.array(z.number().optional()),
    text: z.string(),
  }),
);

/** A home folder whose startup files read the ones that weka writes in `root`. */
function makeHome(root: string): string {
  mkdirSync(join(root, "etc/zsh"), { recursive: true });
  writeFileSync(join(root, "etc/bash.bashrc"), "");
  const set = setUpTerminalsCommand(NAME, worktreeColour(NAME), { root });
  const done = spawnSync("sh", set.command.slice(1), {
    input: set.input,
    encoding: "utf8",
  });
  assert.equal(done.stdout + done.stderr, "");
  const home = join(root, "home");
  mkdirSync(join(home, ".config/fish/conf.d"), { recursive: true });
  // Ubuntu's /etc/zsh/zshrc runs compinit, which can ask a question.
  writeFileSync(join(home, ".zshenv"), "skip_global_compinit=1\n");
  const sources = [
    "etc/bash.bashrc",
    "etc/zsh/zshrc",
    "etc/fish/conf.d/weka.fish",
  ];
  for (const [i, [file, text]] of Object.entries(HOME_FILES).entries()) {
    writeFileSync(join(home, file), `. ${join(root, sources[i]!)}\n${text}`);
  }
  return home;
}

describe(
  "the name in VS Code's terminals",
  { skip: CODE ? false : "set WEKA_VSCODE to VS Code's binary" },
  () => {
    it("shows before each prompt, and VS Code still sees the commands", () =>
      withTempDir((dir) => {
        const home = makeHome(join(dir, "root"));
        const user = join(dir, "user/User");
        mkdirSync(user, { recursive: true });
        writeFileSync(
          join(user, "settings.json"),
          JSON.stringify({
            "security.workspace.trust.enabled": false,
            "telemetry.telemetryLevel": "off",
            "update.mode": "none",
          }),
        );
        const results = join(dir, "results.json");
        // Without the developer's settings for the label. With
        // NODE_TEST_CONTEXT, VS Code's Node.js takes itself for part of this run.
        const inherited = Object.fromEntries(
          Object.entries(process.env).filter(
            ([name]) =>
              !/^(WEKA_|NODE_TEST_CONTEXT$|NO_COLOR$|ZDOTDIR$)/.test(name),
          ),
        );
        const code = spawnSync(
          CODE!,
          [
            // Ubuntu's AppArmor stops the sandbox of a VS Code from an archive.
            "--no-sandbox",
            "--disable-gpu",
            `--user-data-dir=${join(dir, "user")}`,
            `--extensions-dir=${join(dir, "extensions")}`,
            `--extensionDevelopmentPath=${EXTENSION}`,
            `--extensionTestsPath=${join(EXTENSION, "run.cjs")}`,
          ],
          {
            env: {
              ...inherited,
              HOME: home,
              // GitHub's runners set it, and fish reads it rather than HOME.
              XDG_CONFIG_HOME: join(home, ".config"),
              WEKA_LINES: JSON.stringify(LINES),
              WEKA_TERMINALS: JSON.stringify(TERMINALS),
              WEKA_RESULTS: results,
            },
            encoding: "utf8",
            timeout: 300_000,
          },
        );
        assert.equal(code.status, 0, code.stdout + code.stderr);

        const found = resultsSchema.parse(
          JSON.parse(readFileSync(results, "utf8")),
        );
        for (const [i, terminal] of TERMINALS.entries()) {
          const { integrated, ran, exits, text } = found[i]!;
          const which = `${terminal.shell} ${terminal.variant}\n${text}`;
          assert.ok(integrated, which);
          assert.deepEqual(ran, LINES.slice(terminal.lost), which);
          assert.deepEqual(exits, EXITS.slice(terminal.lost), which);
          const names = text.split(` ${NAME} `).length - 1;
          assert.equal(names, terminal.names, which);
          // Where there is a theme, the name is before the prompt it builds.
          const themed = text.split(` ${NAME}  themed> `).length - 1;
          assert.equal(themed, terminal.variant ? terminal.names : 0, which);
          // What scrolled off the screen is still there.
          assert.match(text, /^1\r?\n2\r?$/m, which);
        }
      }));
  },
);
