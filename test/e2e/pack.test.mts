import assert from "node:assert/strict";
import {
  existsSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { after, before, describe, it, type TestContext } from "node:test";

import { IN_CI, skipUnlessCi } from "../support/skip.mts";
import { SHELLS } from "../../src/completion-scripts.mts";
import {
  REPO_ROOT,
  emptyRepo,
  ensureBuilt,
  makeTempDir,
  removeDir,
  shell,
  writeText,
} from "./helpers.mts";

/** Generous: npm install needs the network and can be slow. */
const TIMEOUT = 5 * 60 * 1000;

const created: string[] = [];

function track(dir: string): string {
  created.push(dir);
  return dir;
}

function quote(path: string): string {
  return `"${path}"`;
}

let registryReachable = false;
let skipReason = "";
let tarball = "";
let project = "";

function skipOffline(t: TestContext): boolean {
  return skipUnlessCi(t, registryReachable ? undefined : skipReason);
}
let installedRoot = "";

/** The `weka` entry of the installed package's `bin`, relative to its folder. */
function binPath(): string {
  const pkg: unknown = JSON.parse(
    readFileSync(join(installedRoot, "package.json"), "utf8"),
  );
  const bin =
    typeof pkg === "object" && pkg !== null && "bin" in pkg
      ? pkg.bin
      : undefined;
  const entry =
    typeof bin === "object" && bin !== null && "weka" in bin ? bin.weka : bin;
  assert.equal(typeof entry, "string", "package.json bin.weka");
  return String(entry);
}

/** The launcher npm creates in node_modules/.bin: weka.cmd on Windows, a symlink elsewhere. */
function binShim(): string {
  return join(
    project,
    "node_modules",
    ".bin",
    process.platform === "win32" ? "weka.cmd" : "weka",
  );
}

describe("packed package", () => {
  before(
    () => {
      ensureBuilt();

      // npm install needs the registry; skip the tests when it is unreachable.
      const ping = shell("npm ping --fetch-retries=0", REPO_ROOT, 20_000);
      registryReachable = ping.status === 0;
      if (!registryReachable) {
        skipReason = `the npm registry is unreachable (npm ping exited ${ping.status}), so the pack tests need network access`;
        if (!IN_CI) console.log(`SKIPPING pack tests: ${skipReason}`);
        return;
      }

      const packDir = track(makeTempDir("weka-pack-"));
      // Built by ensureBuilt above, so the pack doesn't need to run prepack.
      const pack = shell(
        `npm pack --ignore-scripts --pack-destination ${quote(packDir)}`,
        REPO_ROOT,
        TIMEOUT,
      );
      assert.equal(pack.status, 0, pack.stderr);
      const tgz = readdirSync(packDir).find((name) => name.endsWith(".tgz"));
      assert.ok(tgz, `no tarball in ${packDir}`);
      tarball = join(packDir, tgz);

      project = track(makeTempDir("weka-project-"));
      writeFileSync(
        join(project, "package.json"),
        `${JSON.stringify({ name: "weka-smoke", private: true, type: "module" }, null, 2)}\n`,
      );
      const install = shell(
        `npm install --ignore-scripts --no-audit --no-fund ${quote(tarball)}`,
        project,
        TIMEOUT,
      );
      assert.equal(install.status, 0, install.stderr);

      installedRoot = join(project, "node_modules", "@dalyisaac", "weka");
    },
    { timeout: TIMEOUT },
  );

  after(() => {
    for (const dir of created) removeDir(dir);
  });

  it(
    "ships schema.json and the PowerShell script in the package",
    { timeout: TIMEOUT },
    (t) => {
      if (skipOffline(t)) return;
      assert.ok(existsSync(join(installedRoot, "schema.json")));
      assert.ok(existsSync(join(installedRoot, "powershell", "weka.ps1")));
    },
  );

  it(
    "resolves @dalyisaac/weka/schema.json through package exports",
    { timeout: TIMEOUT },
    (t) => {
      if (skipOffline(t)) return;
      const script = join(project, "resolve-schema.mjs");
      writeText(
        script,
        [
          'import { createRequire } from "node:module";',
          "const require = createRequire(import.meta.url);",
          'console.log(require.resolve("@dalyisaac/weka/schema.json"));',
          "",
        ].join("\n"),
      );
      const result = shell(`node ${quote(script)}`, project, TIMEOUT);
      assert.equal(result.status, 0, result.stderr);
      // The temp directory can sit behind a symlink (macOS: /var -> /private/var).
      assert.equal(
        realpathSync(result.stdout.trim()),
        realpathSync(join(installedRoot, "schema.json")),
      );
    },
  );

  it(
    "resolves @dalyisaac/weka/common and its types, and runs a custom CLI with it",
    { timeout: TIMEOUT },
    (t) => {
      if (skipOffline(t)) return;
      const script = join(project, "kaka.mts");
      writeText(
        script,
        `import * as common from "@dalyisaac/weka/common";
import { runCli, type CliInput, type Config } from "@dalyisaac/weka/common";

const config: Config = common.parseConfig('{ "minimumVersion": "0.1.0" }');
await runCli({
  name: "kaka",
  commands: [
    {
      name: "show",
      summary: "Show the exports",
      flags: { "--config": "Show the config instead" },
      run({ flags }: CliInput) {
        const shown = flags.includes("--config") ? config : Object.keys(common);
        console.log(JSON.stringify(shown));
      },
    },
  ],
});
`,
      );
      const run = (args: string) => {
        const result = shell(`node ${quote(script)} ${args}`, project, TIMEOUT);
        assert.equal(result.status, 0, result.stderr);
        return result.stdout;
      };
      assert.deepEqual(JSON.parse(run("show")), [
        "ExecError",
        "WekaError",
        "exec",
        "loadConfig",
        "parseConfig",
        "port",
        "runCli",
        "slugify",
        "worktree",
      ]);
      assert.deepEqual(JSON.parse(run("show --config")), {
        minimumVersion: "0.1.0",
      });
      // The scripts are read from the package.
      assert.match(run("completion bash"), /kaka __complete/);

      // As in a project with TypeScript and @types/node.
      writeText(
        join(project, "tsconfig.json"),
        JSON.stringify({
          compilerOptions: {
            module: "nodenext",
            strict: true,
            noEmit: true,
            types: ["node"],
            typeRoots: [join(REPO_ROOT, "node_modules", "@types")],
          },
          files: ["kaka.mts"],
        }),
      );
      const tsc = join(REPO_ROOT, "node_modules", "typescript", "bin", "tsc");
      const checked = shell(`node ${quote(tsc)} -p .`, project, TIMEOUT);
      assert.equal(checked.status, 0, checked.stdout);
    },
  );

  it(
    "runs the bin shim npm installed for --help",
    { timeout: TIMEOUT },
    (t) => {
      if (skipOffline(t)) return;
      const result = shell(`${quote(binShim())} --help`, project, TIMEOUT);
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /^Usage: weka <command>/);
    },
  );

  it("ships the completion scripts", { timeout: TIMEOUT }, (t) => {
    if (skipOffline(t)) return;
    for (const name of SHELLS) {
      const command = `${quote(binShim())} completion ${name}`;
      const result = shell(command, project, TIMEOUT);
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /weka __complete/);
    }
  });

  it(
    "runs the bin path from package.json for --help",
    { timeout: TIMEOUT },
    (t) => {
      if (skipOffline(t)) return;
      const result = shell(
        `node ${quote(join(installedRoot, binPath()))} --help`,
        project,
        TIMEOUT,
      );
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /^Usage: weka <command>/);
    },
  );

  it(
    "runs weka init through the bin shim in a git repository",
    { timeout: TIMEOUT },
    (t) => {
      if (skipOffline(t)) return;
      const repo = track(emptyRepo());
      const result = shell(`${quote(binShim())} init`, repo, TIMEOUT);
      assert.equal(result.status, 0, result.stderr);
      assert.ok(existsSync(join(repo, "weka.json")));
      assert.ok(existsSync(join(repo, ".weka", "schema.json")));
    },
  );

  it(
    "ships the embedded devcontainer schema intact",
    { timeout: TIMEOUT },
    (t) => {
      if (skipOffline(t)) return;
      const text = readFileSync(join(installedRoot, "schema.json"), "utf8");
      const schema: unknown = JSON.parse(text);
      assert.ok(typeof schema === "object" && schema !== null);
      const defs = "$defs" in schema ? schema.$defs : undefined;
      assert.ok(typeof defs === "object" && defs !== null);
      const devcontainer =
        "devcontainer" in defs ? defs.devcontainer : undefined;
      assert.ok(typeof devcontainer === "object" && devcontainer !== null);
      assert.ok(
        "definitions" in devcontainer && devcontainer.definitions,
        "$defs.devcontainer.definitions is missing",
      );
      assert.ok(
        !text.includes("#/definitions/"),
        "unrewritten #/definitions/ ref",
      );
    },
  );
});
