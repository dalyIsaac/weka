import assert from "node:assert/strict";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import {
  chmodSync,
  existsSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { join } from "node:path";
import { after, before, describe, it, type TestContext } from "node:test";

import { SHELLS, completionScript } from "../../src/completion-scripts.mts";
import { COMMANDS } from "../../src/commands.mts";
import { exec } from "../../src/exec.mts";
import { SHELL_SETUP } from "../../src/folder-commands.mts";
import { isolatedGitEnv } from "../support/git-env.mts";
import {
  createRepoTemplate,
  type RepoTemplate,
} from "../support/repo-template.mts";
import {
  DIST_CLI,
  FIXTURE_REPO,
  ensureBuilt,
  envWithPathFirst,
  hashTree,
  makeTempDir,
  removeDir,
  runCli,
  writeText,
} from "./helpers.mts";

/** A branch that runs a command when a shell evaluates it. git allows it. */
const HOSTILE = "hostile$(touch${IFS}pwned)&calc;'x'";

let template: RepoTemplate;
let root: string;
let clone: string;
/** Holds a `weka` that runs the built CLI, as npm would install it. */
let bin: string;
/** Holds only a `weka.cmd`. */
let cmdBin: string;

function git(cwd: string, args: readonly string[]): void {
  const result = exec("git", args, { cwd, env: isolatedGitEnv() });
  assert.ok(result.ok, `git ${args.join(" ")}: ${result.stderr}`);
}

before(() => {
  ensureBuilt();
  template = createRepoTemplate({ fixture: FIXTURE_REPO });
  root = makeTempDir();
  clone = template.cloneTemplate(root).clone;
  git(clone, ["branch", "local/only"]);
  git(clone, ["push", "-q", "origin", "main:refs/heads/remote/only"]);
  git(clone, ["fetch", "-q", "origin"]);
  git(clone, [
    "worktree",
    "add",
    "-q",
    "-b",
    "feature/one",
    join(root, "wt", "feature-one"),
  ]);
  git(clone, ["worktree", "add", "-q", "-b", HOSTILE, join(root, "wt", "h")]);
  git(clone, [
    "worktree",
    "add",
    "-q",
    "--detach",
    join(root, "wt", "detached one"),
  ]);

  bin = join(root, "bin");
  cmdBin = join(root, "cmd-bin");
  // The parts of npm's shims that matter here.
  writeText(
    join(bin, "weka"),
    `#!/bin/sh\nexec "${process.execPath}" "${DIST_CLI}" "$@"\n`,
  );
  chmodSync(join(bin, "weka"), 0o755);
  if (process.platform === "win32") {
    for (const dir of [bin, cmdBin]) {
      writeText(
        join(dir, "weka.cmd"),
        `@"${process.execPath}" "${DIST_CLI}" %*\r\n`,
      );
    }
    writeText(
      join(bin, "weka.ps1"),
      `& "${process.execPath}" "${DIST_CLI}" $args\r\nexit $LASTEXITCODE\r\n`,
    );
  }
});

after(() => {
  template.dispose();
  removeDir(root);
});

function completions(cwd: string, ...words: string[]): string[] {
  const result = runCli(cwd, ["__complete", ...words]);
  assert.equal(result.status, 0);
  assert.equal(result.stderr, "");
  return result.stdout.split("\n").slice(0, -1);
}

describe("weka __complete", () => {
  it("lists commands and aliases, and options after a dash", () => {
    assert.deepEqual(
      completions(clone, ""),
      ["claude", ...COMMANDS.flatMap((c) => [c.name, ...c.aliases])].toSorted(),
    );
    assert.deepEqual(completions(clone, "-"), [
      "--help",
      "--version",
      "-h",
      "-v",
    ]);
    assert.deepEqual(completions(clone, "rm", "--f"), ["--force"]);
    assert.deepEqual(completions(clone, "completion", ""), SHELLS.toSorted());
  });

  it("lists worktrees, from the clone and from a worktree", () => {
    const all = ["detached one", "feature/one", HOSTILE].toSorted();
    assert.deepEqual(completions(clone, "up", ""), all);
    const inside = join(root, "wt", "feature-one", "src");
    assert.deepEqual(completions(inside, "up", ""), all);
    // rm refuses the worktree it is run in.
    assert.deepEqual(
      completions(inside, "rm", ""),
      all.filter((name) => name !== "feature/one"),
    );
  });

  it("lists the branches that new can use", () => {
    assert.deepEqual(completions(clone, "new", ""), [
      "local/only",
      "remote/only",
    ]);
  });

  it("lists every branch for new --from, in both forms", () => {
    const branches = [
      "feature/one",
      HOSTILE,
      "local/only",
      "main",
      "origin/main",
      "origin/remote/only",
      "remote/only",
    ].toSorted();
    assert.deepEqual(completions(clone, "new", "x", "--from", ""), branches);
    assert.deepEqual(
      completions(clone, "new", "x", "--from="),
      branches.map((branch) => `--from=${branch}`),
    );
  });

  it("completes the arguments of every command, and the value of every option", () => {
    const nothing: string[] = [];
    for (const { name, args, maxPositionals, valueFlags } of COMMANDS) {
      if (maxPositionals > 0 && completions(clone, name, "").length === 0) {
        nothing.push(`${name} ${args}`);
      }
      for (const option of Object.keys(valueFlags ?? {})) {
        if (completions(clone, name, option, "").length === 0) {
          nothing.push(`${name} ${option}`);
        }
      }
    }
    // weka can't know a new name or a URL. The shell completes the folder.
    assert.deepEqual(nothing, ["new --name", "setup [<url> [<dir>]]"]);
  });

  it("offers cd the other worktrees only, and path all of them", () => {
    const all = ["detached one", "feature/one", HOSTILE].toSorted();
    const inside = join(root, "wt", "feature-one", "src");
    assert.deepEqual(completions(clone, "cd", ""), all);
    assert.deepEqual(completions(inside, "path", ""), all);
    assert.deepEqual(
      completions(inside, "cd", ""),
      all.filter((name) => name !== "feature/one"),
    );
  });

  it("stays silent with a broken or too new weka.json, and outside a repository", () => {
    const dir = makeTempDir();
    try {
      for (const text of ["{ nope", '{ "minimumVersion": "99.0.0" }']) {
        writeText(join(dir, "weka.json"), text);
        assert.deepEqual(completions(dir, "prun"), ["prune"]);
        assert.deepEqual(completions(dir, "up", ""), []);
      }
    } finally {
      removeDir(dir);
    }
  });

  it("changes nothing in the repository", () => {
    const hashes = hashTree(clone);
    completions(clone, "up", "");
    completions(clone, "new", "");
    assert.deepEqual(hashTree(clone), hashes);
  });

  it("isn't in the help", () => {
    assert.doesNotMatch(runCli(clone, ["--help"]).stdout, /__complete/);
  });
});

/** Starts a shell. Not with exec(), which misses PowerShell from the Microsoft Store. */
function spawnShell(
  command: string,
  args: readonly string[],
): SpawnSyncReturns<string> {
  return spawnSync(command, args, {
    cwd: clone,
    env: envWithPathFirst(bin),
    encoding: "utf8",
    timeout: 120_000,
  });
}

/** Runs a shell on `script`, which it reads from a file, with weka on its PATH. */
function runShell(
  command: string,
  args: readonly string[],
  extension: string,
  script: string,
): string {
  const file = join(root, `script${extension}`);
  writeText(file, script);
  const result = spawnShell(command, [...args, file]);
  assert.equal(
    result.status,
    0,
    `${command}: ${result.error?.message ?? ""}${result.stderr}\n${result.stdout}`,
  );
  assert.equal(existsSync(join(clone, "pwned")), false, "nothing ran");
  return result.stdout.replaceAll("\r\n", "\n").trimEnd();
}

/** Skips the test when `command` isn't installed. test/shells covers every shell in a container. */
function skipWithout(t: TestContext, command: string, args: string[]): boolean {
  if (spawnShell(command, args).status === 0) return false;
  t.skip(`${command} isn't installed`);
  return true;
}

describe("weka completion", () => {
  it("prints a script for each shell, with how to install it", () => {
    const dir = makeTempDir();
    try {
      for (const name of SHELLS) {
        const result = runCli(dir, ["completion", name]);
        assert.equal(result.status, 0, result.stderr);
        assert.match(result.stdout, /^# To install it,/m);
        assert.ok(result.stdout.includes(`weka completion ${name}`));
        assert.match(result.stdout, /weka __complete/);
        assert.match(result.stdout, /weka __cd /);
        // Windows PowerShell reads other characters with a legacy code page.
        assert.doesNotMatch(result.stdout, /[^\n\x20-\x7e]/);
      }
    } finally {
      removeDir(dir);
    }
  });

  it("names the shells when none, or an unknown one, is given", () => {
    for (const [args, problem] of [
      [[], "weka completion needs a shell"],
      [["tcsh"], "weka completion: unknown shell 'tcsh'"],
    ] as const) {
      const result = runCli(clone, ["completion", ...args]);
      assert.equal(result.status, 1);
      assert.equal(result.stdout, "");
      assert.equal(
        result.stderr,
        `${problem}. Pass one of: ${SHELLS.join(", ")}\n`,
      );
    }
  });

  it("works in the bash on this machine", (t) => {
    // On Windows, bash can be WSL's, which can't run this weka.
    if (process.platform === "win32") {
      t.skip("test/shells covers bash");
      return;
    }
    if (skipWithout(t, "bash", ["--version"])) return;
    const output = runShell(
      "bash",
      ["--noprofile", "--norc"],
      ".bash",
      `eval "$(weka completion bash)"
try() {
  COMP_LINE=$1 COMP_POINT=\${2:-\${#1}}
  _weka
  eval "set -- \${COMPREPLY[*]}"
  printf '%s\\n' "$*"
}
try 'weka prun'
try 'weka up feature/o'
try 'weka up feature/o --x' 17
try 'weka rm host'
IFS=:
try 'weka up feature/o'
unset IFS
complete -p weka
`,
    );
    assert.equal(
      output,
      [
        "prune",
        "feature/one",
        "feature/one",
        HOSTILE,
        "feature/one",
        "complete -o default -F _weka weka",
      ].join("\n"),
    );
  });

  it("is valid for the zsh on this machine", (t) => {
    if (skipWithout(t, "zsh", ["--version"])) return;
    const output = runShell(
      "zsh",
      ["-f"],
      ".zsh",
      `autoload -Uz compinit && compinit -D -u
weka completion zsh | zsh -n || exit 1
eval "$(weka completion zsh)"
print -r -- $_comps[weka]
`,
    );
    assert.equal(output, "_weka");
  });

  it("works in the fish on this machine", (t) => {
    if (process.platform === "win32") {
      t.skip("test/shells covers fish");
      return;
    }
    if (skipWithout(t, "fish", ["--version"])) return;
    const output = runShell(
      "fish",
      ["--no-config"],
      ".fish",
      `weka completion fish | source
complete -C 'weka prun'
complete -C 'weka up feature/o'
complete -C 'weka rm host'
`,
    );
    assert.equal(output, ["prune", "feature/one", HOSTILE].join("\n"));
  });

  for (const program of ["powershell", "pwsh"]) {
    it(`works in the ${program} on this machine`, (t) => {
      const options = ["-NoProfile", "-NonInteractive"];
      if (skipWithout(t, program, [...options, "-Command", "exit 0"])) return;
      const setupScript = join(root, "weka-setup.ps1");
      writeText(setupScript, completionScript("powershell").toString("utf8"));
      const output = runShell(
        program,
        [...options, "-ExecutionPolicy", "Bypass", "-File"],
        ".ps1",
        `weka completion powershell | Out-String | Invoke-Expression
function Try-Complete($line, $at = $line.Length) {
  $result = TabExpansion2 $line $at
  $match = $result.CompletionMatches | Select-Object -First 1
  $line.Substring(0, $result.ReplacementIndex) + $match.CompletionText + $line.Substring($result.ReplacementIndex + $result.ReplacementLength)
}
$global:LASTEXITCODE = 7
Try-Complete 'weka prun'
Try-Complete 'weka rm --del'
Try-Complete 'weka up '
Try-Complete 'weka up feature/o'
Try-Complete 'weka up feature/o --x' 17
Try-Complete 'weka rm host'
Try-Complete "weka rm 'host"
Try-Complete 'weka rm "host'
Try-Complete 'weka.cmd prun'
Try-Complete ('weka rm ' + [char]0x2018 + 'host')
# weka.cmd would run what follows the &.
@((TabExpansion2 'weka.cmd rm host' 16).CompletionMatches).Count
$LASTEXITCODE
# With what weka setup adds.
. '${setupScript.replaceAll("'", "''")}'
Try-Complete 'weka new x --from local'
Try-Complete 'weka new x --from=local'
Try-Complete 'weka rm host'
# README.md is in this folder, but isn't a worktree.
@((TabExpansion2 'weka up READ' 12).CompletionMatches).Count
Try-Complete 'weka cd READ'
Try-Complete "weka cd 'READ"
Try-Complete 'weka path READ'
(Try-Complete 'weka path x ') + '.'
# The function runs weka.cmd when it comes first on PATH.
$env:PATH = '${cmdBin.replaceAll("'", "''")}' + [IO.Path]::PathSeparator + $env:PATH
@((TabExpansion2 'weka rm host' 12).CompletionMatches).Count
Try-Complete 'weka cd host'
`,
      );
      const quoted = `'${HOSTILE.replaceAll("'", "''")}'`;
      assert.deepEqual(output.split("\n"), [
        "weka prune",
        "weka rm --delete-branch",
        "weka up 'detached one'",
        "weka up feature/one",
        "weka up feature/one --x",
        `weka rm ${quoted}`,
        `weka rm ${quoted}`,
        `weka rm ${quoted}`,
        "weka.cmd prune",
        `weka rm ${quoted}`,
        "0",
        "7",
        "weka new x --from local/only",
        "weka new x --from=local/only",
        `weka rm ${quoted}`,
        "1",
        "weka cd READ",
        "weka cd 'READ'",
        "weka path READ",
        "weka path x  .",
        process.platform === "win32" ? "0" : "1",
        `weka cd ${quoted}`,
      ]);
    });
  }
});

const real = (path: string): string => realpathSync.native(path);

/** Goes through the folders in `expected`, below. bash, zsh and fish all read it. */
const steps = (hostile: string, status: string): string => `weka cd odd; pwd
weka cd '${hostile}'; pwd
weka cd nope 2>/dev/null && echo wrong; pwd
weka cd --help | grep -q '^Usage: weka cd' || echo wrong; pwd
weka cd 1.10; pwd
weka cd; pwd
weka path nope 2>/dev/null; echo ${status}
`;

describe("weka path and weka cd", () => {
  /** A folder with what shells split, expand or escape, and a letter outside ASCII. */
  const ODD = "it's $(touch pwned) \u00fc";
  let expected: string[];

  before(() => {
    const odd = join(root, "wt", ODD);
    git(clone, ["worktree", "add", "-q", "-b", "odd", odd]);
    git(clone, ["worktree", "add", "-q", "-b", "1.10", join(root, "wt", "v")]);
    // Where each step of the scripts below ends up.
    expected = [
      odd,
      join(root, "wt", "h"),
      join(root, "wt", "h"),
      join(root, "wt", "h"),
      join(root, "wt", "v"),
      clone,
    ].map(real);
  });

  it("prints only the folder, from anywhere in the repository", () => {
    const inside = join(root, "wt", "feature-one", "src");
    for (const [args, folder] of [
      [["odd"], join(root, "wt", ODD)],
      [[ODD], join(root, "wt", ODD)],
      [["feature/one"], join(root, "wt", "feature-one")],
      [["main"], clone],
      [[], join(root, "wt", "feature-one")],
    ] as const) {
      const result = runCli(inside, ["path", ...args]);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stderr, "");
      assert.match(result.stdout, /^[^\n]+\n$/);
      assert.equal(real(result.stdout.slice(0, -1)), real(folder));
    }
  });

  it("prints the primary clone's folder without a name in it", () => {
    const result = runCli(clone, ["path"]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(real(result.stdout.slice(0, -1)), real(clone));
  });

  it("finds a worktree that was moved and linked back", () => {
    const linked = join(root, "wt", "linked");
    const moved = join(root, "moved");
    git(clone, ["worktree", "add", "-q", "-b", "linked", linked]);
    renameSync(linked, moved);
    symlinkSync(moved, linked, "junction");
    try {
      const result = runCli(linked, ["path"]);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(real(result.stdout.slice(0, -1)), real(moved));
    } finally {
      rmSync(linked, { recursive: true });
      removeDir(moved);
      git(clone, ["worktree", "prune"]);
    }
  });

  it("fails without a name when no listed worktree holds the folder", () => {
    const dir = makeTempDir();
    try {
      // git lists the separate git folder, not the folder with the files.
      const work = join(dir, "work");
      git(dir, ["init", "-q", "--separate-git-dir", join(dir, "git"), work]);
      const result = runCli(work, ["path"]);
      assert.equal(result.status, 1);
      assert.equal(result.stdout, "");
      assert.equal(result.stderr, "weka path: not inside a worktree\n");
    } finally {
      removeDir(dir);
    }
  });

  it("works with a broken weka.json", () => {
    const dir = join(root, "wt", "feature-one", "broken");
    writeText(join(dir, "weka.json"), "{ nope");
    assert.equal(runCli(dir, ["path"]).status, 0);
    assert.equal(runCli(dir, ["ls"]).status, 1);
    removeDir(dir);
  });

  it("fails for an unknown name, a deleted folder and outside a repository", () => {
    const gone = join(root, "wt", "gone");
    git(clone, ["worktree", "add", "-q", "-b", "gone", gone]);
    removeDir(gone);
    const outside = makeTempDir();
    try {
      for (const command of ["path", "__cd"]) {
        const name = command === "path" ? "path" : "cd";
        for (const [cwd, args, problem] of [
          [clone, ["nope"], "no worktree named nope\n"],
          [clone, ["gone"], "doesn't exist\n"],
          [clone, ["a", "b"], "unexpected argument 'b'"],
          [outside, [], "not inside a git repository\n"],
        ] as const) {
          const result = runCli(cwd, [command, ...args]);
          assert.equal(result.status, 1);
          assert.equal(result.stdout, "");
          assert.ok(result.stderr.startsWith(`weka ${name}: `), result.stderr);
          assert.ok(result.stderr.includes(problem), result.stderr);
        }
      }
    } finally {
      removeDir(outside);
      git(clone, ["worktree", "prune"]);
    }
  });

  it("says how to load the function without it, as the scripts do", () => {
    const result = runCli(clone, ["cd", "odd"]);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    for (const [shell, file, line] of SHELL_SETUP) {
      assert.ok(result.stderr.includes(`${shell}, in ${file}:\n    ${line}\n`));
      const script = runCli(clone, ["completion", shell.toLowerCase()]).stdout;
      assert.ok(script.includes(`#   ${line}\n`), shell);
    }
  });

  for (const [shell, options, load] of [
    ["bash", ["--noprofile", "--norc"], 'eval "$(weka completion bash)"'],
    [
      "zsh",
      ["-f"],
      'autoload -Uz compinit && compinit -D -u\neval "$(weka completion zsh)"',
    ],
    ["fish", ["--no-config"], "weka completion fish | source"],
  ] as const) {
    it(`changes the folder in the ${shell} on this machine`, (t) => {
      if (process.platform === "win32") {
        t.skip(`test/shells covers ${shell}`);
        return;
      }
      if (skipWithout(t, shell, ["--version"])) return;
      const [quote, status] =
        shell === "fish" ? ["\\'", "$status"] : ["'\\''", "$?"];
      const script = `${load}\n${steps(HOSTILE.replaceAll("'", quote), status)}`;
      const output = runShell(shell, options, `.${shell}`, script);
      const lines = output.split("\n");
      assert.equal(lines.pop(), "1");
      assert.deepEqual(lines.map(real), expected);
    });
  }

  for (const program of ["powershell", "pwsh"]) {
    it(`changes the folder in the ${program} on this machine`, (t) => {
      const options = ["-NoProfile", "-NonInteractive"];
      if (skipWithout(t, program, [...options, "-Command", "exit 0"])) return;
      const output = runShell(
        program,
        [...options, "-ExecutionPolicy", "Bypass", "-File"],
        ".ps1",
        // In base64, because Windows PowerShell prints with a legacy code page.
        `weka completion powershell | Out-String | Invoke-Expression
function Show-Folder { [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes((Get-Location).ProviderPath)) }
weka cd odd; Show-Folder
weka cd '${HOSTILE.replaceAll("'", "''")}'; Show-Folder
weka cd nope 2>$null; Show-Folder
if ("$(weka cd --help)" -notmatch '^Usage: weka cd') { 'wrong' }; Show-Folder
weka cd 1.10; Show-Folder
weka cd; Show-Folder
exit 0
`,
      );
      assert.deepEqual(
        output
          .split("\n")
          .map((line) => real(Buffer.from(line, "base64").toString("utf8"))),
        expected,
      );
    });
  }
});
