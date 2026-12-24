import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { describe, it } from "node:test";

import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";

import { runDevcontainer } from "../src/devcontainer-cli.mts";
import { exec, podmanAsDocker, type ExecOptions } from "../src/exec.mts";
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

describe(
  "docker on Windows",
  { skip: WINDOWS ? false : "only on Windows" },
  () => {
    const SHIM =
      "@echo Emulate Docker CLI using podman. 1>&2\r\n@echo podman version 6.2.0\r\n";
    const DOCKER = "@echo Docker version 29.0.0\r\n";

    it("is podman.exe when docker is missing, or a batch file that runs Podman", () => {
      hegel.test(
        (tc) => {
          const docker = tc.draw(
            gs.sampledFrom(["", "docker.exe", "docker.cmd", "docker.bat"]),
          );
          const shim = tc.draw(gs.booleans());
          const podman = tc.draw(
            gs.sampledFrom(["", "podman.exe", "podman.cmd"]),
          );
          const dockerFirst = tc.draw(gs.booleans());
          withTempDir((temp) => {
            const [one, two] = [
              join(temp, "docker bin"),
              join(temp, "podman bin"),
            ];
            mkdirSync(one);
            mkdirSync(two);
            if (docker) writeFileSync(join(one, docker), shim ? SHIM : DOCKER);
            if (podman) writeFileSync(join(two, podman), "");
            const path = (dockerFirst ? [one, two] : [two, one]).join(
              delimiter,
            );
            const replaced =
              podman === "podman.exe" &&
              (docker === "" || (docker !== "docker.exe" && shim));
            assert.equal(
              podmanAsDocker(envWithPath(path))?.toLowerCase(),
              replaced ? join(two, podman).toLowerCase() : undefined,
            );
          });
        },
        { ...SLOW, testCases: 50 },
      );
    });

    it("gives the dev container CLI the path of podman.exe", () => {
      withTempDir((temp) => {
        writeFileSync(join(temp, "docker.bat"), SHIM);
        writeFileSync(join(temp, "podman.exe"), "");
        const override = process.env["WEKA_DEVCONTAINER_CLI"];
        process.env["WEKA_DEVCONTAINER_CLI"] = writeArgsScript(temp);
        try {
          const result = runDevcontainer(
            ["exec", "--container-id", "x", "ls"],
            {
              env: envWithPath(temp),
            },
          );
          assert.ok(result.ok, result.stderr);
          const args: unknown = JSON.parse(result.stdout.toLowerCase());
          assert.deepEqual(args, [
            "exec",
            "--docker-path",
            join(temp, "podman.exe").toLowerCase(),
            "--container-id",
            "x",
            "ls",
          ]);
        } finally {
          if (override === undefined)
            delete process.env["WEKA_DEVCONTAINER_CLI"];
          else process.env["WEKA_DEVCONTAINER_CLI"] = override;
        }
      });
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
