import { exec } from "./exec.mts";

import { substituteVariables } from "./variables.mts";

import type { DeclaredVariable } from "./env.mts";

/** The variable that gives `gh`, and git through CREDENTIAL_HELPER, the GitHub login. */
const GITHUB_TOKEN = "GH_TOKEN";

/** `gh` reads the second one when the first isn't set. */
const TOKEN_NAMES = [GITHUB_TOKEN, "GITHUB_TOKEN"];

type Section = Readonly<Record<string, unknown>>;

/**
 * git's settings for the login, for every process in the container. The helper
 * prints nothing without a token, so git then tries the others, such as VS Code's.
 */
export const CREDENTIAL_HELPER: readonly [key: string, value: string] = [
  "credential.https://github.com.helper",
  `!f() { t=$GH_TOKEN; if [ -z "$t" ]; then t=$GITHUB_TOKEN; fi; if [ "$1" = get ] && [ -n "$t" ]; then printf 'username=x-access-token\\npassword=%s\\n' "$t"; fi; }; f`,
];

/** The token variables that weka.json sets itself, with their values. An unset one has none. */
function ownTokens(
  devcontainer: Section,
  declared: readonly DeclaredVariable[],
): unknown[] {
  const inSection = ["containerEnv", "remoteEnv"].flatMap((key) => {
    const env = new Map<string, unknown>(
      Object.entries(devcontainer[key] ?? {}),
    );
    return TOKEN_NAMES.filter((name) => env.has(name)).map((name) => {
      const variables = { localWorkspaceFolder: "", env: process.env };
      return substituteVariables(String(env.get(name)), variables);
    });
  });
  const inEnv = declared
    .filter(({ name }) => TOKEN_NAMES.includes(name))
    .map(({ value }) => value);
  return [...inSection, ...inEnv];
}

/**
 * The remoteEnv entry for the login, unless weka.json sets one of its variables.
 * It is the same with and without a login, so that logging in on the host doesn't
 * recreate the container.
 */
export function githubEntry(
  devcontainer: Section,
  declared: readonly DeclaredVariable[],
): Record<string, string> {
  return ownTokens(devcontainer, declared).length > 0
    ? {}
    : { [GITHUB_TOKEN]: `\${localEnv:${GITHUB_TOKEN}}` };
}

/** The host's GitHub login. `gh` itself prefers GH_TOKEN and GITHUB_TOKEN to its own login. */
function hostToken(cwd: string): string {
  const args = ["auth", "token", "--hostname", "github.com"];
  const result = exec("gh", args, { cwd, timeoutMs: 10_000 });
  const token = result.ok
    ? result.stdout
    : TOKEN_NAMES.map((name) => process.env[name]).find(Boolean);
  return token !== undefined && /^[\x21-\x7e]+$/.test(token) ? token : "";
}

/** What the dev container CLI and VS Code need in their environment for githubEntry. */
export function githubHostEnv(
  devcontainer: Section,
  declared: readonly DeclaredVariable[],
  cwd: string,
): Record<string, string> {
  if (ownTokens(devcontainer, declared).length > 0) return {};
  const token = hostToken(cwd);
  return token === "" ? {} : { [GITHUB_TOKEN]: token };
}

/** Whether the container gets a token. `hostEnv` is what githubHostEnv returned. */
export function hasGithubToken(
  devcontainer: Section,
  declared: readonly DeclaredVariable[],
  hostEnv: Readonly<Record<string, string>>,
): boolean {
  return (
    GITHUB_TOKEN in hostEnv ||
    ownTokens(devcontainer, declared).some((value) => Boolean(value))
  );
}
