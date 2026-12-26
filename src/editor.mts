import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { applyEdits, modify, parse, type ParseError } from "jsonc-parser";

import { CONFIG_FILE, stripBom } from "./config.mts";

const ASSOCIATIONS = [CONFIG_FILE, `*.${CONFIG_FILE}`];
const GIT_ATTRIBUTE = `${CONFIG_FILE} linguist-language=JSON-with-Comments`;

function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

export interface EditorResult {
  changed: boolean;
  /** Why the file was left alone, when it was. */
  warning?: string;
}

function skip(reason: string): EditorResult {
  return {
    changed: false,
    warning: `left .vscode/settings.json alone: ${reason}`,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const PARSE_OPTIONS = { allowTrailingComma: true };

/** Why weka can't safely edit the settings file `text`, or undefined when it can. */
function editProblem(text: string): string | undefined {
  const errors: ParseError[] = [];
  const settings: unknown = parse(text, errors, PARSE_OPTIONS);
  if (errors.length > 0) return "it has syntax errors";
  if (!isRecord(settings)) return "it isn't a JSON object";
  const existing = settings["files.associations"];
  return existing === undefined || isRecord(existing)
    ? undefined
    : "'files.associations' isn't an object";
}

/** The settings file `text`, with files that match `pattern` read as JSONC. */
function withAssociation(text: string, pattern: string): string {
  const settings: unknown = parse(text, [], PARSE_OPTIONS);
  const associations = isRecord(settings)
    ? settings["files.associations"]
    : undefined;
  if (isRecord(associations) && associations[pattern] === "jsonc") return text;
  return applyEdits(
    text,
    modify(text, ["files.associations", pattern], "jsonc", {
      formattingOptions: { insertSpaces: true, tabSize: 2, eol: "\n" },
    }),
  );
}

const DOCKER_PATH = "dev.containers.dockerPath";

/** The settings file of VS Code's default profile. VS Code reads VSCODE_APPDATA itself. */
export function userSettingsPath(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): string {
  const folders: Partial<Record<NodeJS.Platform, string>> = {
    win32: env["APPDATA"] || join(home, "AppData", "Roaming"),
    darwin: join(home, "Library", "Application Support"),
  };
  const appData =
    env["VSCODE_APPDATA"] ||
    (folders[platform] ?? (env["XDG_CONFIG_HOME"] || join(home, ".config")));
  return join(appData, "Code", "User", "settings.json");
}

/**
 * Sets the program that the Dev Containers extension runs as `docker`, in the
 * settings file at `path`. A value that is there already stays. Never throws.
 */
export function setDockerPath(path: string, program: string): EditorResult {
  const leftAlone = (reason: string): EditorResult => ({
    changed: false,
    warning: `left ${path} alone: ${reason}`,
  });
  try {
    const raw = existsSync(path) ? readFileSync(path, "utf8") : "";
    const bom = raw.startsWith("\uFEFF") ? "\uFEFF" : "";
    const original = stripBom(raw).trim() === "" ? "{}\n" : stripBom(raw);
    const errors: ParseError[] = [];
    const settings: unknown = parse(original, errors, PARSE_OPTIONS);
    if (errors.length > 0) return leftAlone("it has syntax errors");
    if (!isRecord(settings)) return leftAlone("it isn't a JSON object");
    if (settings[DOCKER_PATH] !== undefined) return { changed: false };
    const eol = original.includes("\r\n") ? "\r\n" : "\n";
    const edits = modify(original, [DOCKER_PATH], program, {
      formattingOptions: { insertSpaces: true, tabSize: 4, eol },
    });
    write(path, `${bom}${applyEdits(original, edits)}`);
    return { changed: true };
  } catch (error) {
    return leftAlone(error instanceof Error ? error.message : String(error));
  }
}

/**
 * Makes VS Code treat weka.json as JSONC, so comments aren't flagged.
 * Merges into an existing .vscode/settings.json and keeps its comments. Never
 * throws: a file it can't safely edit is left untouched, with a warning.
 */
export function associateJsonc(root: string): EditorResult {
  const path = join(root, ".vscode", "settings.json");
  try {
    const raw = existsSync(path) ? readFileSync(path, "utf8") : "{}\n";
    const bom = raw.startsWith("\uFEFF") ? "\uFEFF" : "";
    // An empty settings file is valid for VS Code, and means an empty object.
    const original = stripBom(raw).trim() === "" ? "{}\n" : stripBom(raw);
    const problem = editProblem(original);
    if (problem !== undefined) return skip(problem);
    const text = ASSOCIATIONS.reduce(withAssociation, original);
    if (text === original) return { changed: false };
    write(path, `${bom}${text}`);
    return { changed: true };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return {
      changed: false,
      warning: `couldn't update .vscode/settings.json: ${reason}`,
    };
  }
}

/** Makes GitHub highlight weka.json as JSON with comments. */
export function addGitAttribute(root: string): boolean {
  const path = join(root, ".gitattributes");
  const original = existsSync(path) ? readFileSync(path, "utf8") : "";
  if (original.split(/\r?\n/).includes(GIT_ATTRIBUTE)) return false;
  const eol = original.includes("\r\n") ? "\r\n" : "\n";
  const separator = original === "" || original.endsWith("\n") ? "" : eol;
  write(path, `${original}${separator}${GIT_ATTRIBUTE}${eol}`);
  return true;
}
