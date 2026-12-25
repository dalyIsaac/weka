import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { text as readText } from "node:stream/consumers";
import { describe, it, type TestContext } from "node:test";

import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";

import { runDevcontainer } from "../src/devcontainer-cli.mts";
import { exec, podmanAsDocker, start, type ExecOptions } from "../src/exec.mts";
import { skipUnlessCi } from "./support/skip.mts";
import { withTempDir } from "./support/temp.mts";

const WINDOWS = process.platform === "win32";

/** For properties that start a process in each case. */
const SLOW = { suppressHealthCheck: [hegel.HealthCheck.TooSlow] };

/** Pieces that cmd.exe, sh or the C runtime's argument parsing treat specially. */
const AWKWARD = [
  " ",
  '"',
  "'",
  "\\",
  '\\"',
  "%",
  "%PATH%",
  "%1",
  "%*",
  "%~dp0",
  "^",
  "&",
  "|",
  "<",
  ">",
  "!",
  "!PATH!",
  "(",
  ")",
  ";",
  ",",
  "=",
  "*",
  "?",
  "$HOME",
  "`",
  "-",
  "é",
  "日本",
  "😀",
];

/** Any argument a command line can carry: no NUL, line breaks or lone surrogates. */
function drawArgument(tc: hegel.TestCase): string {
  const piece = gs.oneOf(
    gs.sampledFrom(AWKWARD),
    gs.text({
      maxSize: 4,
      excludeCategories: ["Cs"],
      excludeCharacters: "\0\r\n",
    }),
  );
  return tc.draw(gs.arrays(piece, { maxSize: 5 })).join("");
}

/** Writes a script that prints its arguments as JSON. */
function writeArgsScript(dir: string): string {
  const script = join(dir, "args.mjs");
  writeFileSync(
    script,
    "process.stdout.write(JSON.stringify(process.argv.slice(2)));\n",
  );
  return script;
}

/** A launcher that forwards its arguments to the script, as npm's shims do. */
function writeLauncher(dir: string): string {
  if (WINDOWS) {
    const launcher = join(dir, "launch.cmd");
    writeFileSync(
      launcher,
      `@echo off\r\n"${process.execPath}" "%~dp0args.mjs" %*\r\n`,
    );
    return launcher;
  }
  const launcher = join(dir, "launch");
  writeFileSync(
    launcher,
    `#!/bin/sh\nexec "${process.execPath}" "$(dirname "$0")/args.mjs" "$@"\n`,
  );
  chmodSync(launcher, 0o755);
  return launcher;
}

/** Runs `check` against a script and its launcher, in a folder with a space in its name. */
function withLauncher(check: (script: string, launcher: string) => void): void {
  withTempDir((temp) => {
    const dir = join(temp, "with space");
    mkdirSync(dir);
    check(writeArgsScript(dir), writeLauncher(dir));
  });
}

function echoed(command: string, args: string[]): unknown {
  const result = exec(command, args);
  assert.equal(result.ok, true, result.stderr);
  return JSON.parse(result.stdout);
}

/** Runs exec in a process of its own, to see where the child's output really goes. */
function execOutside(output: ExecOptions["output"]) {
  const inner = 'process.stdout.write("OUT"); process.stderr.write("ERR");';
  const outer = [
    `import { exec } from ${JSON.stringify(new URL("../src/exec.mts", import.meta.url).href)};`,
    `const result = exec(process.execPath, ["-e", ${JSON.stringify(inner)}], ${JSON.stringify({ output })});`,
    "process.stdout.write(JSON.stringify(result));",
  ].join("\n");
  return exec(process.execPath, ["--input-type=module", "-e", outer]);
}

/** This environment with only `path` on PATH, whatever case the variable has. */
function envWithPath(path: string): NodeJS.ProcessEnv {
  const others = Object.entries(process.env).filter(
    ([key]) => key.toUpperCase() !== "PATH",
  );
  return { ...Object.fromEntries(others), PATH: path };
}

describe("exec", () => {
  it("passes any arguments to a program unchanged", () => {
    withLauncher((script) => {
      hegel.test(
        (tc) => {
          const count = tc.draw(gs.integers({ minValue: 0, maxValue: 4 }));
          const args = Array.from({ length: count }, () => drawArgument(tc));
          assert.deepEqual(echoed(process.execPath, [script, ...args]), args);
        },
        { ...SLOW, testCases: 25 },
      );
    });
  });

  it("passes any arguments through a launcher script unchanged", () => {
    withLauncher((_script, launcher) => {
      // A fixed case first, so the known hard ones run every time.
      const hard = ["", 'a"&b', "%PATH%", "x\\", 'y\\"', "a b^|!c!", "é 😀"];
      assert.deepEqual(echoed(launcher, hard), hard);
      hegel.test(
        (tc) => {
          const count = tc.draw(gs.integers({ minValue: 0, maxValue: 4 }));
          const args = Array.from({ length: count }, () => drawArgument(tc));
          assert.deepEqual(echoed(launcher, args), args);
        },
        { ...SLOW, testCases: 25 },
      );
    });
  });

  it("reports the exit code, and ok only for zero", () => {
    hegel.test(
      (tc) => {
        const code = tc.draw(gs.integers({ minValue: 0, maxValue: 120 }));
        const result = exec(process.execPath, ["-e", `process.exit(${code})`]);
        assert.equal(result.status, code);
        assert.equal(result.ok, code === 0);
      },
      { ...SLOW, testCases: 10 },
    );
  });

  it("captures both streams, trimmed, in the given folder and environment", () => {
    withTempDir((dir) => {
      const result = exec(
        process.execPath,
        [
          "-e",
          'console.log("  " + process.env.WEKA_X + " "); console.error(require("node:fs").readdirSync(".").join());',
        ],
        { cwd: dir, env: { ...process.env, WEKA_X: "value" } },
      );
      assert.deepEqual(result, {
        ok: true,
        status: 0,
        stdout: "value",
        stderr: "",
      });
    });
  });

  it("captures more than Node's default buffer", () => {
    const size = 3 * 1024 * 1024;
    const result = exec(process.execPath, [
      "-e",
      `process.stdout.write("x".repeat(${size}))`,
    ]);
    assert.equal(result.ok, true, result.stderr);
    assert.equal(result.stdout.length, size);
  });

  it("sends live output to stderr, never to stdout", () => {
    const expected = {
      capture: { stdout: "OUT", stderr: "ERR", live: [] },
      progress: { stdout: "OUT", stderr: "", live: ["ERR"] },
      stream: { stdout: "", stderr: "", live: ["ERR", "OUT"] },
    } as const;
    for (const output of ["capture", "progress", "stream"] as const) {
      const { live, ...captured } = expected[output];
      const outside = execOutside(output);
      assert.deepEqual(
        JSON.parse(outside.stdout),
        { ok: true, status: 0, ...captured },
        outside.stderr,
      );
      for (const text of live) assert.ok(outside.stderr.includes(text), output);
    }
  });

  it("hands over stdin, stdout and stderr with inherit", () => {
    const inner =
      'process.stdout.write(require("node:fs").readFileSync(0)); process.stderr.write("ERR"); process.exitCode = 7;';
    const outer = [
      `import { exec } from ${JSON.stringify(new URL("../src/exec.mts", import.meta.url).href)};`,
      `const result = exec(process.execPath, ["-e", ${JSON.stringify(inner)}], { output: "inherit" });`,
      "process.exitCode = result.status;",
    ].join("\n");
    const result = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", outer],
      { input: "IN", encoding: "utf8" },
    );
    assert.equal(result.status, 7, result.stderr);
    assert.equal(result.stdout, "IN");
    assert.match(result.stderr, /ERR/);
  });

  it("runs the program on PATH, not one with its name in the current folder", () => {
    withTempDir((temp) => {
      const write = (folder: string): string => {
        const dir = join(temp, folder);
        mkdirSync(dir);
        const file = join(dir, WINDOWS ? "weka-tool.cmd" : "weka-tool");
        writeFileSync(
          file,
          WINDOWS ? `@echo ${folder}\r\n` : `#!/bin/sh\necho ${folder}\n`,
        );
        chmodSync(file, 0o755);
        return dir;
      };
      const cwd = write("planted");
      const real = write("real");
      assert.equal(
        exec("weka-tool", [], { cwd, env: envWithPath(real) }).stdout,
        "real",
      );
      assert.equal(
        exec("weka-tool", [], { cwd, env: envWithPath(temp) }).ok,
        false,
      );
    });
  });

  it("reports a program that can't start, without throwing", () => {
    for (const [command, args] of [
      ["weka-no-such-program", []],
      [process.execPath, ["a\0b"]],
    ] as const) {
      const result = exec(command, args);
      assert.equal(result.ok, false);
      assert.equal(result.status, undefined);
      assert.notEqual(result.stderr, "");
    }
  });

  it("reports a timeout", () => {
    const result = exec(
      process.execPath,
      ["-e", "setTimeout(() => {}, 60_000)"],
      { timeoutMs: 200 },
    );
    assert.equal(result.ok, false);
    assert.match(result.stderr, /ETIMEDOUT/);
  });
});

/** Writes an empty program called `name`, and returns its path. */
function writeTool(dir: string, name: string): string {
  const file = join(dir, WINDOWS ? `${name}.EXE` : name);
  writeFileSync(file, "", { mode: 0o755 });
  return file;
}

describe("podman in place of docker", () => {
  it("is used exactly when podman is on PATH and docker isn't", () => {
    hegel.test(
      (tc) => {
        const docker = tc.draw(gs.booleans());
        const podman = tc.draw(gs.booleans());
        const dockerFirst = tc.draw(gs.booleans());
        withTempDir((temp) => {
          const [one, two] = [
            join(temp, "docker bin"),
            join(temp, "podman bin"),
          ];
          mkdirSync(one);
          mkdirSync(two);
          if (docker) writeTool(one, "docker");
          const file = podman ? writeTool(two, "podman") : undefined;
          const path = (dockerFirst ? [one, two] : [two, one]).join(delimiter);
          assert.equal(
            podmanAsDocker(envWithPath(path))?.toLowerCase(),
            docker ? undefined : file?.toLowerCase(),
          );
        });
      },
      { ...SLOW, testCases: 25 },
    );
  });

  it(
    "is used when Node.js can't read the docker on PATH",
    { skip: WINDOWS ? "symlinks need extra rights on Windows" : false },
    () => {
      withTempDir((temp) => {
        // A link to itself, which statSync fails on for root too.
        const docker = join(temp, "docker");
        symlinkSync(docker, docker);
        assert.throws(() => statSync(docker), { code: "ELOOP" });
        const podman = writeTool(temp, "podman");
        assert.equal(podmanAsDocker(envWithPath(temp)), podman);
      });
    },
  );

  it("is given to the dev container CLI, after the subcommand", () => {
    withTempDir((temp) => {
      const podman = writeTool(temp, "podman");
      const override = process.env["WEKA_DEVCONTAINER_CLI"];
      process.env["WEKA_DEVCONTAINER_CLI"] = writeArgsScript(temp);
      try {
        const args = ["--container-id", "x", "ls"];
        const env = envWithPath(temp);
        const result = runDevcontainer(["exec", ...args], { env });
        assert.ok(result.ok, result.stderr);
        assert.deepEqual(JSON.parse(result.stdout.toLowerCase()), [
          "exec",
          "--docker-path",
          podman.toLowerCase(),
          ...args,
        ]);
      } finally {
        if (override === undefined) delete process.env["WEKA_DEVCONTAINER_CLI"];
        else process.env["WEKA_DEVCONTAINER_CLI"] = override;
      }
    });
  });
});

/** Where Windows puts the app execution aliases of Store apps. */
const ALIASES = join(
  process.env["LOCALAPPDATA"] ?? "",
  "Microsoft",
  "WindowsApps",
);
const WINGET = join(ALIASES, "winget.exe");

/** Skips the test when Windows has no alias for winget, which comes with it. */
function skipWithoutAlias(t: TestContext): boolean {
  const missing =
    lstatSync(WINGET, { throwIfNoEntry: false }) === undefined
      ? `there is no ${WINGET}`
      : undefined;
  if (skipUnlessCi(t, missing)) return true;
  // What makes an alias special. Without it, these tests would check nothing.
  assert.throws(() => statSync(WINGET), { code: "EACCES" });
  return false;
}

describe(
  "a Windows app execution alias, which statSync can't read",
  { skip: WINDOWS ? false : "only Windows has them" },
  () => {
    const VERSION = /^v\d+\.\d+/;

    it("runs when given by its full path", (t) => {
      if (skipWithoutAlias(t)) return;
      // Git's config usually has forward slashes.
      for (const path of [WINGET, WINGET.replaceAll("\\", "/")]) {
        const result = exec(path, ["--version"]);
        assert.equal(result.ok, true, result.stderr);
        assert.match(result.stdout, VERSION);
      }
    });

    it("is found on PATH and runs", (t) => {
      if (skipWithoutAlias(t)) return;
      const env = envWithPath(ALIASES);
      for (const name of ["winget", "winget.exe"]) {
        const result = exec(name, ["--version"], { env });
        assert.equal(result.ok, true, result.stderr);
        assert.match(result.stdout, VERSION);
      }
    });

    it("starts with pipes", async (t) => {
      if (skipWithoutAlias(t)) return;
      const child = start(WINGET, ["--version"]);
      assert.ok(child?.stdout);
      assert.match(await readText(child.stdout), VERSION);
    });
  },
);

/** Prints the handle of the console window that the program got, or 0. */
const CONSOLE_WINDOW = `Add-Type -Name Native -Namespace Weka -MemberDefinition '[DllImport("kernel32.dll")] public static extern IntPtr GetConsoleWindow();'; [Weka.Native]::GetConsoleWindow().ToInt64()`;

/** The window that a program gets from a process like weka's background one. */
async function windowOf(hide: boolean): Promise<string> {
  const module = new URL("../src/exec.mts", import.meta.url).href;
  const dir = mkdtempSync(join(tmpdir(), "weka-window-"));
  try {
    const out = join(dir, "out");
    const command = Buffer.from(CONSOLE_WINDOW, "utf16le").toString("base64");
    const script = [
      'import { writeFileSync } from "node:fs";',
      `import { exec, hideProgramWindows } from ${JSON.stringify(module)};`,
      hide ? "hideProgramWindows();" : "",
      `const r = exec("powershell", ["-NoProfile", "-EncodedCommand", "${command}"]);`,
      `writeFileSync(${JSON.stringify(out)}, r.ok ? r.stdout : r.stderr);`,
    ].join("\n");
    const child = spawn(
      process.execPath,
      ["--input-type=module", "-e", script],
      { detached: true, stdio: "ignore", windowsHide: true },
    );
    await once(child, "close");
    return readFileSync(out, "utf8");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("a process without a console", () => {
  it(
    "opens no windows for its programs once it hides them",
    { skip: WINDOWS ? false : "only Windows opens windows" },
    async () => {
      assert.match(await windowOf(false), /^[1-9]\d*$/);
      assert.equal(await windowOf(true), "0");
    },
  );
});
