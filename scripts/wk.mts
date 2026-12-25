// Weka's own CLI, for the tasks of its repository. The dev container has it as
// `wk` (see "cli" in weka.json). It is built on what custom CLIs get, from this
// checkout's source. CI runs the npm scripts themselves.
import { fileURLToPath } from "node:url";

import { ExecError, WekaError, exec, runCli } from "../src/common.mts";

const RUN_TESTS = fileURLToPath(new URL("run-tests.mts", import.meta.url));

/** The npm scripts that a change has to pass, besides the tests. */
const CHECKS = ["typecheck", "lint", "schema:check", "pins:check", "fallow"];

/** Where the tests of each suite are, and the variable that they need to run. */
const SUITES: Readonly<Record<string, { files: string; variable?: string }>> = {
  unit: { files: "test/*.test.mts" },
  e2e: { files: "test/e2e/**/*.test.mts" },
  containers: {
    files: "test/containers/**/*.test.mts",
    variable: "WEKA_REAL_CONTAINERS",
  },
  shells: { files: "test/shells/**/*.test.mts", variable: "WEKA_SHELL_TESTS" },
};

const npmRun = (script: string): Promise<void> =>
  exec("npm", ["run", "--silent", script]);

/** Runs every check, also after one fails, so that one run shows all the problems. */
async function check(fix: boolean): Promise<void> {
  if (fix) {
    await npmRun("schema");
    // It fails for the problems that it can't fix, which the lint check shows.
    await exec("oxlint", ["--type-aware", "--fix", "--quiet"]).catch(goOn);
    await npmRun("format");
  }
  const failed: string[] = [];
  for (const name of CHECKS) {
    console.log(`\n> ${name}`);
    try {
      // One at a time, so that their output doesn't mix.
      // oxlint-disable-next-line no-await-in-loop
      await npmRun(name);
    } catch (error) {
      goOn(error);
      failed.push(name);
    }
  }
  if (failed.length > 0) throw new WekaError(`failed: ${failed.join(", ")}`);
  console.log("\nAll checks passed.");
}

/** Throws `error` again, unless it says that a program ran and failed by itself. */
function goOn(error: unknown): void {
  if (!(error instanceof ExecError) || error.signal !== undefined) throw error;
}

async function test(
  suite: string | undefined,
  options: readonly string[],
): Promise<void> {
  const { files, variable } =
    suite === undefined ? { files: "test/**/*.test.mts" } : SUITES[suite]!;
  await npmRun("build");
  // Node.js reads options only before the files.
  await exec("node", [RUN_TESTS, ...options, files], {
    env: variable === undefined ? {} : { [variable]: "1" },
  });
}

await runCli({
  name: "wk",
  commands: [
    {
      name: "check",
      summary: "Run every check that a change has to pass, except the tests",
      flags: { "--fix": "First update schema.json, and fix lint and format" },
      run: ({ flags }) => check(flags.includes("--fix")),
    },
    {
      name: "test",
      summary: "Build, then run the tests",
      args: [
        {
          name: "suite",
          summary:
            "The tests to run. Without it, all except containers and shells",
          optional: true,
          choices: Object.keys(SUITES),
        },
      ],
      passthrough: true,
      run: ({ args, rest }) => test(args[0], rest),
    },
  ],
});
