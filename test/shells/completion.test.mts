/**
 * Tab completion as a user gets it: each shell runs in a terminal (tmux) in a
 * container, with weka installed from its package and the completion installed
 * as its script says. The tests type a line, press Tab, then Enter, and check
 * the arguments that weka is then given.
 *
 * They run only with WEKA_SHELL_TESTS=1 (see CONTRIBUTING.md). They remove the
 * containers and images that they make.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFileSync, readdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { after, before, describe, it } from "node:test";

import { z } from "zod";

import { exec } from "../../src/exec.mts";
import { completionCommand } from "../../src/completion-scripts.mts";
import {
  REPO_ROOT,
  ensureBuilt,
  makeTempDir,
  removeDir,
  shell,
} from "../e2e/helpers.mts";

const ENABLED = process.env["WEKA_SHELL_TESTS"] === "1";
const SKIP_REASON = "needs Docker; set WEKA_SHELL_TESTS=1 to run";
const SHELLS_DIR = join(REPO_ROOT, "test", "shells");
const token = `weka-shells-${randomBytes(4).toString("hex")}`;

const STAGES = ["current", "old"] as const;
type Stage = (typeof STAGES)[number];

interface Shell {
  /** The name of its tests, and of its tmux server. */
  id: string;
  stage: Stage;
  /** The argument of `weka completion`. */
  completion: string;
  /** The program and its arguments. */
  command: string[];
  /** What `--version` prints. */
  version: RegExp;
  /** The startup file that the install lines go in, or undefined when they are run once. */
  profile: string | undefined;
  /** Startup lines that only set the prompt. */
  prompt: string;
}

const SHELLS: readonly Shell[] = [
  {
    id: "bash-5",
    stage: "current",
    completion: "bash",
    command: ["bash"],
    version: /version 5\./,
    profile: ".bashrc",
    prompt: "PS1='READY> '",
  },
  {
    id: "bash-3",
    stage: "old",
    completion: "bash",
    command: ["/opt/bash32/bash"],
    version: /version 3\.2\./,
    profile: ".bashrc",
    prompt: "PS1='READY> '",
  },
  {
    id: "zsh",
    stage: "current",
    completion: "zsh",
    command: ["zsh"],
    version: /zsh 5\./,
    profile: ".zshrc",
    prompt: "PS1='READY> '",
  },
  {
    id: "fish-4",
    stage: "current",
    completion: "fish",
    command: ["fish"],
    version: /version 4\./,
    profile: undefined,
    prompt: "function fish_prompt; echo 'READY> '; end",
  },
  {
    id: "fish-3",
    stage: "old",
    completion: "fish",
    command: ["fish"],
    version: /version 3\./,
    profile: undefined,
    prompt: "function fish_prompt; echo 'READY> '; end",
  },
  {
    id: "powershell",
    stage: "current",
    completion: "powershell",
    command: ["pwsh", "-NoLogo"],
    version: /PowerShell 7\./,
    profile: ".config/powershell/Microsoft.PowerShell_profile.ps1",
    prompt: "function prompt { 'READY> ' }",
  },
];

/** Runs if a shell evaluates a name. git allows all of this in a branch name. */
const PWNED = "touch${IFS}/tmp/pwned";
const HOSTILE: Readonly<Record<string, string>> = {
  "a command substitution": `cmd$(${PWNED})`,
  "a command substitution in backquotes": `tick\`${PWNED}\``,
  "a semicolon": `semi;${PWNED}`,
  "a pipe and an ampersand": `pipe|${PWNED}&`,
  "a variable": "var$HOME",
  "a single quote": "single'quote",
  "a double quote": 'double"quote',
  "an exclamation mark": "bang!bang",
  "parentheses and braces": "group(a){b,c}",
  "a hash, a percent sign and a comma": "misc#%,x",
  "an equals sign": "equals=x=y",
  "an at sign": "at@x",
  "other letters": "ünïcode-ветка",
};
const REMOTE_BRANCH = "remote/only";
/** A folder name. Branches can't have spaces or colons. */
const DETACHED = "folder: with spaces";
const BRANCHES = ["feature/login", "feature/logout", "topic/only"].concat(
  Object.values(HOSTILE),
);

const container = (stage: Stage): string => `${token}-${stage}`;

/** Runs docker, fails when it does, and returns its output. Not exec(), so that calls can overlap. */
async function docker(args: readonly string[], input = ""): Promise<string> {
  const child = spawn("docker", args, { stdio: ["pipe", "pipe", "pipe"] });
  child.stdin.end(input);
  const [stdout, stderr, status] = await Promise.all([
    text(child.stdout),
    text(child.stderr),
    new Promise<number | null>((resolve, reject) => {
      child.on("error", reject);
      child.on("close", resolve);
    }),
  ]);
  assert.equal(status, 0, `docker ${args[0]}: ${stderr}`);
  return stdout;
}

/** Runs a script in the container's `sh`, with `args` as $1 and on. */
function inside(
  stage: Stage,
  script: string,
  args: readonly string[] = [],
  env: Readonly<Record<string, string>> = {},
): Promise<string> {
  const vars = Object.entries(env).flatMap(([k, v]) => ["-e", `${k}=${v}`]);
  return docker(
    ["exec", "-w", "/home/node", ...vars, container(stage)].concat(
      ["sh", "-euc", script, "sh"],
      args,
    ),
  );
}

/** The lines that the script's own instructions say to run or to add. */
function installLines(completion: string): string[] {
  const script = completionCommand({
    positionals: [completion],
    flags: [],
    rest: [],
  }).stdout;
  const lines = [...script.matchAll(/^# {3}(\S.*)$/gm)].map((m) => m[1] ?? "");
  assert.ok(lines.length > 0, `${completion} says how to install it`);
  return lines;
}

/** Installs the completion as documented. Returns the shell's version. */
function install(sh: Shell): Promise<string> {
  const lines = installLines(sh.completion).join("\n");
  const program = sh.command[0] ?? "";
  return sh.profile === undefined
    ? inside(
        sh.stage,
        'mkdir -p .config/fish/conf.d .config/fish/completions; printf "%s\\n" "$1" >.config/fish/conf.d/prompt.fish; "$3" -c "$2"; "$3" --version',
        [sh.prompt, lines, program],
      )
    : inside(
        sh.stage,
        'mkdir -p "$(dirname "$1")"; printf "%s\\n" "$2" "$3" >"$1"; "$4" --version',
        [sh.profile, sh.prompt, lines, program],
      );
}

interface Step {
  /** Its test's name. */
  name: string;
  keys: string[];
  /** The arguments weka must be run with, or a check of the screen once `until` is on it. */
  expected: string[] | { until: string; check: (screen: string) => void };
}

const resultsSchema = z.array(
  z.object({
    args: z.array(z.string()).optional(),
    screen: z.string().optional(),
    timedOut: z.string().optional(),
  }),
);
type Result = z.infer<typeof resultsSchema>[number];

/** Types `line`, Tab and Enter. */
function completes(line: string, ...expected: string[]): Step {
  return {
    name: `completes '${line}'`,
    keys: [`text:${line}`, "Tab", "Enter"],
    expected,
  };
}

function stepsFor(sh: Shell): Step[] {
  const substitution = HOSTILE["a command substitution"] ?? "";
  const suffix = " --force";
  return [
    completes("weka prun", "prune"),
    completes("weka --vers", "--version"),
    completes("weka rm --del", "rm", "--delete-branch"),
    // An option that was given isn't offered again.
    completes("weka prune --all --a", "prune", "--all", "--at-default"),
    completes("weka up t", "up", "topic/only"),
    completes("weka up topic/o", "up", "topic/only"),
    completes("weka new remote/", "new", REMOTE_BRANCH),
    completes("weka rm fold", "rm", DETACHED),
    {
      name: "shows the choices when there are several",
      keys: ["text:weka rm feature/", "Tab", "Tab"],
      expected: {
        until: "feature/logout",
        check(screen) {
          assert.match(screen, /feature\/login/);
          assert.doesNotMatch(screen, /README|weka\.json/);
        },
      },
    },
    {
      name: "completes at a cursor in the middle of the line",
      keys: [`text:weka rm topic/o${suffix}`]
        .concat(Array.from(suffix, () => "Left"))
        .concat("Tab", "Enter"),
      expected: ["rm", "topic/only", "--force"],
    },
    completes(
      "weka exec -- cat READ",
      "exec",
      "--",
      "cat",
      sh.completion === "powershell" ? "./README.md" : "README.md",
    ),
    ...Object.entries(HOSTILE).map(([what, name]) => {
      const step = completes(
        `weka rm ${/^\p{L}+/u.exec(name)?.[0] ?? ""}`,
        "rm",
        name,
      );
      step.name = `passes on a name with ${what} as it is`;
      return step;
    }),
    completes("weka rm 'cmd", "rm", substitution),
    completes('weka rm "cmd', "rm", substitution),
    completes("weka rm 'cmd$(", "rm", substitution),
  ];
}

describe(
  "tab completion in real shells",
  { skip: ENABLED ? false : SKIP_REASON },
  () => {
    let context: string | undefined;
    const versions = new Map<string, string>();
    const results = new Map<string, Result[]>();

    /** Runs all the steps of a shell. */
    async function drive(sh: Shell): Promise<void> {
      versions.set(sh.id, await install(sh));
      const steps = stepsFor(sh).map(({ keys, expected }) => ({
        keys,
        until: Array.isArray(expected) ? "run" : expected.until,
      }));
      const output = await docker(
        ["exec", "-i", container(sh.stage), "node", "/opt/test/driver.mjs"],
        JSON.stringify({ id: sh.id, command: sh.command, steps }),
      );
      results.set(sh.id, resultsSchema.parse(JSON.parse(output)));
    }

    before(async () => {
      ensureBuilt();
      const dir = makeTempDir("weka-shells-");
      context = dir;
      for (const name of ["Dockerfile", "weka-spy", "driver.mjs", "repo.sh"]) {
        copyFileSync(join(SHELLS_DIR, name), join(dir, name));
      }
      const packed = shell(
        `npm pack --ignore-scripts --pack-destination "${dir}"`,
        REPO_ROOT,
        120_000,
      );
      assert.equal(packed.status, 0, packed.stderr);
      const tarball = readdirSync(dir).find((n) => n.endsWith(".tgz"));
      assert.ok(tarball);
      renameSync(join(dir, tarball), join(dir, "weka.tgz"));

      await Promise.all(
        STAGES.map(async (stage) => {
          const name = container(stage);
          await docker(["build", "-q", "--target", stage, "-t", name, dir]);
          await docker(
            ["run", "-d", "--rm", "--init", "--network", "none"].concat([
              "--name",
              name,
              name,
              "sleep",
              "3600",
            ]),
          );
          await inside(stage, 'sh /opt/test/repo.sh "$@"', BRANCHES, {
            REMOTE_BRANCH,
            DETACHED,
          });
          await Promise.all(
            SHELLS.filter((sh) => sh.stage === stage).map((sh) => drive(sh)),
          );
        }),
      );
    });

    after(async () => {
      for (const stage of STAGES) {
        exec("docker", ["rm", "-f", container(stage)]);
        exec("docker", ["rmi", "-f", container(stage)]);
      }
      if (context !== undefined) removeDir(context);
      const remaining = await docker([
        "ps",
        "-aq",
        "--filter",
        `name=${token}`,
      ]);
      assert.equal(remaining, "", "the test's containers are removed");
    });

    for (const sh of SHELLS) {
      describe(sh.id, () => {
        it("is the version that it stands for", () => {
          assert.match(versions.get(sh.id) ?? "", sh.version);
        });

        for (const [index, { name, expected }] of stepsFor(sh).entries()) {
          it(name, () => {
            const result = results.get(sh.id)?.[index];
            assert.ok(result);
            assert.equal(result.timedOut, undefined, result.timedOut);
            if (Array.isArray(expected)) {
              assert.deepEqual(result.args, expected);
            } else expected.check(result.screen ?? "");
          });
        }
      });
    }

    it("never ran anything from a name", async () => {
      const found = await Promise.all(
        STAGES.map((stage) =>
          inside(stage, "ls /tmp/pwned 2>/dev/null || true"),
        ),
      );
      assert.deepEqual(found, ["", ""]);
    });
  },
);
