import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { after, before, describe, it, type TestContext } from "node:test";

import {
  REPO_ROOT,
  copyFixture,
  ensureBuilt,
  envWithPathFirst,
  removeDir,
  writeText,
  type CliResult,
} from "./helpers.mts";

/** A CLI as docs/custom-clis.md describes it. It gets weka from node_modules. */
const KAKA = `#!/usr/bin/env node
import { WekaError, exec, port, runCli, worktree } from "@dalyisaac/weka/common";

const node = (script, ...args) => exec("node", ["-e", script, ...args]);

await runCli({
  name: "kaka",
  version: "1.2.3",
  commands: [
    {
      name: "where",
      summary: "Show the folder and the arguments",
      passthrough: true,
      run: ({ rest }) =>
        node("console.log(JSON.stringify([process.cwd(), process.argv.slice(1)]))", "--", ...rest),
    },
    { name: "tool", summary: "Run an installed tool", run: () => exec("my-tool") },
    {
      name: "check",
      summary: "Fail in the first of two steps",
      async run() {
        await node("process.exit(3)");
        await node("console.log('second')");
      },
    },
    { name: "missing", summary: "Run nothing", run: () => exec("not-a-program") },
    { name: "code", summary: "Give an exit code", run: () => 7 },
    {
      name: "problem",
      summary: "Fail with a message",
      run() {
        throw new WekaError("start the database first");
      },
    },
    {
      name: "bug",
      summary: "Fail with a bug",
      run() {
        throw new TypeError("oops");
      },
    },
    {
      name: "info",
      summary: "Show what weka says",
      run: () => console.log(JSON.stringify({ ...worktree(), web: port("web") })),
    },
    {
      name: "serve",
      summary: "Run until it is stopped",
      flags: { "--graceful": "Take a while to stop" },
      run({ flags }) {
        const handler = "process.on('SIGINT', () => setTimeout(() => { console.log('stopped'); process.exit(0); }, 200));";
        return node((flags.length > 0 ? handler : "") + "console.log('ready'); setInterval(() => {}, 1000);");
      },
    },
    {
      name: "deploy",
      summary: "Deploy it",
      args: [{ name: "target", choices: ["production", "staging"] }],
      run: ({ args }) => console.log(args[0]),
    },
  ],
});
`;

let repo: string;
/** Holds `kaka`, as a link in /usr/local/bin would run it. */
let bin: string;
let script: string;

before(() => {
  ensureBuilt();
  repo = realpathSync.native(copyFixture());
  script = join(repo, "tools", "kaka.mjs");
  writeText(script, KAKA);
  const scope = join(repo, "node_modules", "@dalyisaac");
  mkdirSync(scope, { recursive: true });
  symlinkSync(REPO_ROOT, join(scope, "weka"), "junction");
  const tools = join(repo, "node_modules", ".bin");
  bin = join(repo, "bin");
  if (process.platform === "win32") {
    writeText(join(tools, "my-tool.cmd"), "@echo installed tool\r\n");
    writeText(join(bin, "kaka.cmd"), `@node "${script}" %*\r\n`);
  } else {
    writeText(join(tools, "my-tool"), "#!/bin/sh\necho installed tool\n");
    chmodSync(join(tools, "my-tool"), 0o755);
    mkdirSync(bin);
    chmodSync(script, 0o755);
    symlinkSync(script, join(bin, "kaka"));
  }
});

after(() => {
  // Only the link to this repository, and then the rest.
  rmSync(join(repo, "node_modules", "@dalyisaac", "weka"), { force: true });
  removeDir(repo);
});

function kaka(
  args: readonly string[],
  env: Readonly<Record<string, string>> = {},
): CliResult {
  const result = spawnSync(process.execPath, [script, ...args], {
    // Not the root, so that the tests see where programs run.
    cwd: join(repo, "src"),
    env: { ...process.env, ...env },
    encoding: "utf8",
  });
  return {
    status: result.status ?? 1,
    // Windows programs, and Node.js's own stack traces there, end lines with \r\n.
    stdout: result.stdout.replaceAll("\r\n", "\n"),
    stderr: result.stderr.replaceAll("\r\n", "\n"),
  };
}

describe("a custom CLI", () => {
  it("runs programs in the worktree's root, with arguments as they are", () => {
    const rest = ["--watch", "a b", "$HOME", "'\"", ""];
    const result = kaka(["where", "--", ...rest]);
    assert.equal(result.stderr, "");
    assert.deepEqual(JSON.parse(result.stdout), [repo, rest]);
  });

  it("finds the programs of installed packages", () => {
    const expected = { status: 0, stdout: "installed tool\n", stderr: "" };
    assert.deepEqual(kaka(["tool"]), expected);
  });

  it("stops at the first program that fails, with its exit code", () => {
    assert.deepEqual(kaka(["check"]), {
      status: 3,
      stdout: "",
      stderr: "kaka check: node failed with exit code 3\n",
    });
  });

  it("says when a program isn't installed", () => {
    assert.deepEqual(kaka(["missing"]), {
      status: 1,
      stdout: "",
      stderr:
        "kaka missing: can't run not-a-program: it isn't installed in node_modules or on PATH\n",
    });
  });

  it("exits with the number that a command returns", () => {
    assert.equal(kaka(["code"]).status, 7);
  });

  it("prints a WekaError as a message, and a bug with its stack", () => {
    assert.deepEqual(kaka(["problem"]), {
      status: 1,
      stdout: "",
      stderr: "kaka problem: start the database first\n",
    });
    const bug = kaka(["bug"]);
    assert.equal(bug.status, 1);
    assert.match(bug.stderr, /TypeError: oops\n +at /);
  });

  it("knows its worktree and its ports", () => {
    const env = { WEKA_PORT_WEB: "3000", WEKA_HOST_PORT_WEB: "20001" };
    const info: unknown = JSON.parse(kaka(["info"], env).stdout);
    assert.ok(typeof info === "object" && info !== null);
    assert.ok("path" in info && "web" in info && "name" in info);
    assert.equal(info.path, repo);
    assert.deepEqual(info.web, { container: 3000, host: 20001 });
    const without = kaka(["info"]);
    assert.equal(without.status, 1);
    assert.match(without.stderr, /^kaka info: WEKA_PORT_WEB isn't set/);
  });

  it("prints its version, and help in the same form as weka's", () => {
    assert.equal(kaka(["--version"]).stdout, "1.2.3\n");
    assert.match(kaka([]).stdout, /^Usage: kaka <command> \[options\]\n/);
    assert.equal(
      kaka(["deploy", "--help"]).stdout,
      `Usage: kaka deploy <target>

Deploy it.

Arguments:
  <target>  One of: production, staging

Options:
  -h, --help  Show this help
`,
    );
  });
});

/** Runs `kaka serve`, sends a signal once its program is ready, and gives how it ended. */
async function stopServing(
  args: readonly string[],
  stop: (pid: number) => void,
): Promise<{ code: number | null; stdout: string }> {
  const child = spawn(process.execPath, [script, "serve", ...args], {
    cwd: repo,
    // A process group of its own, as a terminal gives it.
    detached: true,
    stdio: ["ignore", "pipe", "inherit"],
  });
  child.stdout.once("data", () => stop(child.pid ?? 0));
  const ended = new Promise<number | null>((done) => {
    child.on("exit", (code) => done(code));
  });
  // The output only ends once the program has ended too.
  const [stdout, code] = await Promise.all([text(child.stdout), ended]);
  return { code, stdout };
}

/** As Ctrl+C in a terminal. */
const interrupt = (pid: number): void => void process.kill(-pid, "SIGINT");

describe(
  "stopping a custom CLI",
  { skip: process.platform === "win32" && "Windows has no such signals" },
  () => {
    it("waits after Ctrl+C until the program has stopped", async () => {
      const { code, stdout } = await stopServing(["--graceful"], interrupt);
      assert.deepEqual([code, stdout], [0, "ready\nstopped\n"]);
    });

    it("exits as a shell does when Ctrl+C ends the program", async () => {
      assert.equal((await stopServing([], interrupt)).code, 130);
    });

    it("passes on a SIGTERM, which only it gets", async () => {
      const { code } = await stopServing([], (pid) => {
        process.kill(pid, "SIGTERM");
      });
      assert.equal(code, 143);
    });
  },
);

describe("completion of a custom CLI", () => {
  const LINES = ["kaka dep", "kaka deploy st", "kaka serve --g"];
  const EXPECTED = ["deploy", "staging", "--graceful"];

  function tryShell(
    t: TestContext,
    program: string,
    args: readonly string[],
    code: string,
  ): void {
    const run = (words: readonly string[]) =>
      spawnSync(program, words, {
        cwd: repo,
        env: envWithPathFirst(bin),
        encoding: "utf8",
        timeout: 120_000,
      });
    if (run(["--version"]).status !== 0) {
      t.skip(`${program} isn't installed. test/shells covers it`);
      return;
    }
    const result = run([...args, "-c", code]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    assert.deepEqual(result.stdout.trimEnd().split("\n"), EXPECTED);
  }

  // On Windows, bash can be WSL's, and test/shells covers the others.
  const skip = process.platform === "win32" && "test/shells covers these";

  it("works in the bash on this machine", { skip }, (t) => {
    tryShell(
      t,
      "bash",
      ["--noprofile", "--norc"],
      `eval "$(kaka completion bash)"
for line in ${LINES.map((line) => `'${line}'`).join(" ")}; do
  COMP_LINE=$line COMP_POINT=\${#line}
  _weka_custom_kaka
  printf '%s\\n' "\${COMPREPLY[@]}"
done`,
    );
  });

  it("works in the fish on this machine", { skip }, (t) => {
    tryShell(
      t,
      "fish",
      ["--no-config"],
      `kaka completion fish | source
${LINES.map((line) => `complete -C '${line}'`).join("\n")}`,
    );
  });
});
