import { basename } from "node:path";

export interface LocalVariables {
  localWorkspaceFolder: string;
  env: NodeJS.ProcessEnv;
}

/** The value of a host variable. Windows ignores the case of the names. */
export function envVariable(
  env: NodeJS.ProcessEnv,
  name: string,
): string | undefined {
  if (process.platform !== "win32") {
    return Object.hasOwn(env, name) ? env[name] : undefined;
  }
  const upper = name.toUpperCase();
  const key = Object.keys(env).find((k) => k.toUpperCase() === upper);
  return key === undefined ? undefined : env[key];
}

const VARIABLE =
  /\$\{(?:(localWorkspaceFolder|localWorkspaceFolderBasename)|localEnv:([^}:]+)(?::([^}]*))?)\}/g;

/**
 * Replaces the dev container variables that are about the host, for the values
 * weka uses before the dev container CLI sees them. An unset variable without a
 * default becomes empty, as in the CLI. Everything else is left as it is.
 */
export function substituteVariables(
  text: string,
  variables: LocalVariables,
): string {
  return text.replace(
    VARIABLE,
    (
      _match,
      workspace: string | undefined,
      name: string | undefined,
      fallback: string | undefined,
    ) => {
      if (workspace !== undefined) {
        return workspace === "localWorkspaceFolder"
          ? variables.localWorkspaceFolder
          : basename(variables.localWorkspaceFolder);
      }
      return envVariable(variables.env, name ?? "") || (fallback ?? "");
    },
  );
}
