import { envVariable } from "./variables.mts";

import type { Config } from "./config.mts";

/** Who can see a variable in the dev container (see the `env` section of weka.json). */
export type Lifetime = "container" | "session" | "setup";

/** A variable of the `env` section, with the value it has now. */
export interface DeclaredVariable {
  name: string;
  lifetime: Lifetime;
  /** The host variable it reads, if any. */
  fromHost: string | undefined;
  /** The value in weka.json, if any. */
  fallback: string | undefined;
  /** Where `value` comes from, or undefined when nothing sets it. */
  source: "host" | "weka.json" | undefined;
  value: string | undefined;
}

/** Set to 1 in every dev container, so that a script can tell that it runs in one. */
const MARKER = "WEKA_DEVCONTAINER";

/** The `env` section's variables, sorted by name, with their values from `host` or weka.json. */
export function declaredVariables(
  env: Config["env"],
  host: NodeJS.ProcessEnv,
): DeclaredVariable[] {
  return Object.entries(env ?? {})
    .map(([name, spec]) => {
      const fromHost = "fromHost" in spec ? spec.fromHost : undefined;
      const hostValue =
        fromHost === undefined ? undefined : envVariable(host, fromHost);
      const value = hostValue ?? spec.value;
      return {
        name,
        lifetime: spec.lifetime ?? "container",
        fromHost,
        fallback: spec.value,
        source:
          hostValue !== undefined
            ? ("host" as const)
            : value !== undefined
              ? ("weka.json" as const)
              : undefined,
        value,
      };
    })
    .toSorted((a, b) => (a.name < b.name ? -1 : 1));
}

/** The variables that weka sets itself in a dev container. */
export function wekaVariables(
  ports: Readonly<Record<string, { container: number; host?: number }>>,
): Record<string, string | undefined> {
  const variables: Record<string, string | undefined> = { [MARKER]: "1" };
  for (const [name, port] of Object.entries(ports)) {
    const suffix = envSuffix(name);
    variables[`WEKA_PORT_${suffix}`] = String(port.container);
    variables[`WEKA_HOST_PORT_${suffix}`] =
      port.host === undefined ? undefined : String(port.host);
  }
  return variables;
}

/** `WEB_APP` for `web-app`. */
export function envSuffix(portName: string): string {
  return portName.toUpperCase().replaceAll("-", "_");
}

/** Entries for the generated devcontainer.json. They refer to host values, and never hold them. */
export interface EnvEntries {
  containerEnv: Record<string, string>;
  remoteEnv: Record<string, string>;
}

/**
 * The text for a variable in devcontainer.json. A session variable is read again
 * later, so it keeps the default beside the reference. The dev container CLI
 * would cut a default at a `:` or `}`; see sessionHostEnv for those.
 */
function entryText(variable: DeclaredVariable): string {
  const { fromHost, fallback, lifetime, source } = variable;
  if (fromHost === undefined) return fallback ?? "";
  if (lifetime === "session") {
    return fallback === undefined || /[:}]/.test(fallback)
      ? `\${localEnv:${fromHost}}`
      : `\${localEnv:${fromHost}:${fallback}}`;
  }
  return source === "host" ? `\${localEnv:${fromHost}}` : (fallback ?? "");
}

export function envEntries(variables: readonly DeclaredVariable[]): EnvEntries {
  const of = (lifetime: Lifetime): Record<string, string> =>
    Object.fromEntries(
      variables
        .filter((v) => v.lifetime === lifetime && v.value !== undefined)
        .map((v) => [v.name, entryText(v)]),
    );
  return { containerEnv: of("container"), remoteEnv: of("session") };
}

/**
 * What to add to the environment of the dev container CLI and VS Code: the
 * defaults that devcontainer.json can't hold beside a reference (see entryText).
 */
export function sessionHostEnv(
  variables: readonly DeclaredVariable[],
): Record<string, string> {
  return Object.fromEntries(
    variables.flatMap(({ lifetime, fromHost, fallback, source }) =>
      lifetime === "session" &&
      source === "weka.json" &&
      fromHost !== undefined &&
      fallback !== undefined &&
      /[:}]/.test(fallback)
        ? [[fromHost, fallback]]
        : [],
    ),
  );
}

/**
 * Options that give the dev container CLI the variables of `lifetime`. `up`
 * passes them only to the lifecycle commands, and `exec` to its command.
 */
export function remoteEnvOptions(
  variables: readonly DeclaredVariable[],
  lifetime: Lifetime,
): string[] {
  return variables
    .filter((v) => v.lifetime === lifetime && v.value !== undefined)
    .map((v) => `--remote-env=${v.name}=${v.value}`);
}

/** What a container keeps from the host: it is out of date when one of these changes. */
export function containerHostValues(
  variables: readonly DeclaredVariable[],
): string {
  return JSON.stringify(
    variables
      .filter((v) => v.lifetime === "container" && v.source === "host")
      .map((v) => [v.name, v.value]),
  );
}

/**
 * The variables that tell programs in the container how many colours this
 * terminal has. Docker only sets TERM=xterm, which means 16. A host's own TERM
 * isn't passed on, because the container may not know it.
 */
export function terminalEnv(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): Record<string, string> {
  // Windows' terminals have all colours, and set neither variable.
  const all =
    platform === "win32" || /^(truecolor|24bit)$/.test(env["COLORTERM"] ?? "");
  if (env["TERM"] === "dumb") return {};
  if (!all && !/256color/.test(env["TERM"] ?? "")) return {};
  return {
    TERM: "xterm-256color",
    ...(all ? { COLORTERM: "truecolor" } : {}),
  };
}

const MASK = "********";

/** A value on one line, without control characters that could reach the terminal. */
function oneLine(value: string): string {
  return value.replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, (character) => {
    if (character === "\n") return "\\n";
    if (character === "\r") return "\\r";
    if (character === "\t") return "\\t";
    const code = character.codePointAt(0) ?? 0;
    return `\\u${code.toString(16).padStart(4, "0")}`;
  });
}

function declaredLine(variable: DeclaredVariable, reveal: boolean): string {
  const { name, fromHost, lifetime, source, value } = variable;
  const host = fromHost === name ? "host" : `host ${fromHost}`;
  if (value === undefined) return `${name} isn't set (${host}, ${lifetime})`;
  if (source === "host") {
    return `${name}=${reveal ? oneLine(value) : MASK} (${host}, ${lifetime})`;
  }
  return `${name}=${oneLine(value)} (weka.json, ${lifetime})`;
}

/** What `weka env` prints: a line for each variable, sorted by name. */
export function renderVariables(
  declared: readonly DeclaredVariable[],
  own: Readonly<Record<string, string | undefined>>,
  reveal: boolean,
): string {
  const lines: [name: string, line: string][] = [
    ...declared.map((v): [string, string] => [v.name, declaredLine(v, reveal)]),
    ...Object.entries(own).map(([name, value]): [string, string] => [
      name,
      value === undefined
        ? `${name} isn't reserved yet (weka, container)`
        : `${name}=${value} (weka, container)`,
    ]),
  ];
  return lines
    .toSorted(([a], [b]) => (a < b ? -1 : 1))
    .map(([, line]) => `${line}\n`)
    .join("");
}
