/**
 * The setup-local-weka scripts, in the shells installed on this machine.
 * test/shells runs them in every supported shell, in containers.
 *
 * They run in a copy of the parts of a checkout that they need. Its weka
 * prints what it was given, and its only dependency is a local folder, so
 * `npm ci` needs no registry.
 */
import assert from "node:assert/strict";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
} from "node:fs";
import { join } from "node:path";
import {
  after,
  before,
  beforeEach,
  describe,
  it,
  type TestContext,
} from "node:test";

import {
  REPO_ROOT,
  makeTempDir,
  removeDir,
  shell,
  writeText,
} from "./helpers.mts";

const FAKE_CLI = `
const piped = process.argv[2] === "stdin";
let input = "";
if (piped) for await (const chunk of process.stdin) input += chunk;
console.log("ARGS " + JSON.stringify(process.argv.slice(2)));
if (piped) console.log("INPUT " + input.trim());
process.exitCode = 7;
`;

interface Shell {
  program: string;
  args: string[];
  extension: "sh" | "fish" | "ps1";
  /** Prints the last exit code. */
  status: string;
}

const POSIX = { extension: "sh", status: 'echo "STATUS $?"' } as const;
const POWERSHELL = {
  args: ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass"].concat(
    "-Command",
  ),
  extension: "ps1",
  status: 'echo "STATUS $LASTEXITCODE"',
} as const;
const SHELLS: readonly Shell[] = [
  {
    // On Windows, the bash on PATH can be WSL's, which has no node.
    program:
      process.platform === "win32"
        ? String.raw`C:\Program Files\Git\bin\bash.exe`
        : "bash",
    args: ["--noprofile", "--norc", "-c"],
    ...POSIX,
  },
  { program: "zsh", args: ["-f", "-c"], ...POSIX },
  {
    program: "fish",
    args: ["--no-config", "-c"],
    extension: "fish",
    status: 'echo "STATUS $status"',
  },
  { program: "powershell", ...POWERSHELL },
  { program: "pwsh", ...POWERSHELL },
];

let root: string;
let checkout: string;
let lockfile: string;
let installed: string;

before(() => {
  // Without symlinks and short names, because the scripts print the real path.
  root = realpathSync.native(makeTempDir());
  checkout = join(root, "my checkout's");
  lockfile = join(checkout, "package-lock.json");
  installed = join(checkout, "node_modules", ".package-lock.json");
  for (const dir of ["scripts", "powershell"]) {
    cpSync(join(REPO_ROOT, dir), join(checkout, dir), { recursive: true });
  }
  writeText(join(checkout, "src", "cli.mts"), FAKE_CLI);
  writeText(
    join(checkout, "package.json"),
    '{ "type": "module", "dependencies": { "dep": "file:dep" } }',
  );
  writeText(
    join(checkout, "dep", "package.json"),
    '{ "name": "dep", "version": "1.0.0" }',
  );
  const result = shell("npm install --package-lock-only", checkout);
  assert.equal(result.status, 0, result.stderr);
});

after(() => removeDir(root));

/** Runs `lines` in the shell, from a folder outside the checkout. */
function run(
  { program, args }: Shell,
  lines: readonly string[],
): SpawnSyncReturns<string> {
  return spawnSync(program, [...args, lines.join("\n")], {
    cwd: root,
    encoding: "utf8",
    timeout: 120_000,
  });
}

/** The line that a user types to run the setup script. */
function setupLine({ extension }: Shell): string {
  const script = `./my checkout's/scripts/setup-local-weka.${extension}`;
  return extension === "ps1" ? `& "${script}"` : `source "${script}"`;
}

function skipWithout(t: TestContext, sh: Shell): boolean {
  if (run(sh, ["exit 0"]).status === 0) return false;
  t.skip(`${sh.program} isn't installed`);
  return true;
}

const linesOf = (text: string): string[] => text.split(/\r?\n/);

for (const sh of SHELLS) {
  describe(`setup-local-weka.${sh.extension} in ${sh.program}`, () => {
    beforeEach(() => {
      rmSync(join(checkout, "node_modules"), { recursive: true, force: true });
      const now = new Date();
      utimesSync(lockfile, now, now);
    });

    it("makes weka run the checkout's source", (t) => {
      if (skipWithout(t, sh)) return;
      const result = run(sh, [
        setupLine(sh),
        "weka exec 'two words' -- npm --watch",
        sh.status,
        "echo piped | weka stdin",
      ]);
      const lines = linesOf(result.stdout);
      const output = `${result.stdout}\n${result.stderr}`;
      for (const line of [
        'ARGS ["exec","two words","--","npm","--watch"]',
        "STATUS 7",
        'ARGS ["stdin"]',
        "INPUT piped",
      ]) {
        assert.ok(lines.includes(line), `${line} is missing from:\n${output}`);
      }
    });

    it("restores a lost executable bit", (t) => {
      if (sh.extension === "ps1" || process.platform === "win32") {
        t.skip("weka doesn't need the bit here");
        return;
      }
      if (skipWithout(t, sh)) return;
      chmodSync(join(checkout, "scripts", "local-bin", "weka"), 0o644);
      const result = run(sh, [setupLine(sh), "weka restored"]);
      assert.ok(
        linesOf(result.stdout).includes('ARGS ["restored"]'),
        `${result.stdout}\n${result.stderr}`,
      );
    });

    it("runs npm ci only when node_modules is missing or out of date", (t) => {
      if (skipWithout(t, sh)) return;
      const installs = (): boolean => {
        const result = run(sh, [setupLine(sh)]);
        assert.match(result.stdout, /weka now runs from/, result.stderr);
        assert.ok(existsSync(installed));
        return linesOf(result.stdout).includes("$ npm ci");
      };
      assert.equal(installs(), true, "missing");
      assert.equal(installs(), false, "up to date");
      const later = new Date(statSync(installed).mtimeMs + 5000);
      utimesSync(lockfile, later, later);
      assert.equal(installs(), true, "out of date");
    });

    it("changes nothing when npm ci fails", (t) => {
      if (skipWithout(t, sh)) return;
      const dep = join(checkout, "package.json");
      const moved = join(root, "package.json");
      cpSync(dep, moved);
      try {
        writeText(dep, "{ broken");
        const path = sh.extension === "ps1" ? "$env:PATH" : '"$PATH"';
        const failing =
          sh.extension === "ps1"
            ? `try { ${setupLine(sh)} } catch { echo "FAILED" }`
            : `${setupLine(sh)} || echo FAILED`;
        const result = run(sh, [failing, `echo ${path}`]);
        assert.ok(linesOf(result.stdout).includes("FAILED"), result.stdout);
        assert.match(result.stderr, /npm ci failed, so weka wasn't set up/);
        // Not any local-bin, as PATH may already hold the one of a set up checkout.
        assert.doesNotMatch(result.stdout, /weka now runs from|my checkout's/);
      } finally {
        cpSync(moved, dep);
      }
    });

    it("says to source it when it is run instead", (t) => {
      if (sh.extension === "ps1") {
        t.skip("PowerShell runs it in the current session");
        return;
      }
      if (skipWithout(t, sh)) return;
      const script = join(
        checkout,
        "scripts",
        `setup-local-weka.${sh.extension}`,
      );
      const result = spawnSync(sh.program, [script], { encoding: "utf8" });
      assert.equal(result.status, 1);
      assert.equal(result.stdout, "");
      assert.match(result.stderr, /source scripts\/setup-local-weka\./);
    });
  });
}
