import { readFileSync } from "node:fs";

export interface RunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export function getVersion(): string {
  const pkgUrl = new URL("../package.json", import.meta.url);
  const pkg: unknown = JSON.parse(readFileSync(pkgUrl, "utf8"));
  if (
    typeof pkg !== "object" ||
    pkg === null ||
    !("version" in pkg) ||
    typeof pkg.version !== "string"
  ) {
    throw new Error("package.json has no version");
  }
  return pkg.version;
}

const HELP = `Usage: weka [options]

Options:
  -h, --help     Show this help
  -v, --version  Show the version
`;

export function run(args: readonly string[]): RunResult {
  const [first] = args;

  if (first === undefined || first === "-h" || first === "--help") {
    return { exitCode: 0, stdout: HELP, stderr: "" };
  }

  if (first === "-v" || first === "--version") {
    return { exitCode: 0, stdout: `${getVersion()}\n`, stderr: "" };
  }

  return {
    exitCode: 1,
    stdout: "",
    stderr: `weka: unknown option '${first}'\n\n${HELP}`,
  };
}
