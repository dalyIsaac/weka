import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import {
  applyEdits,
  modify,
  parse,
  parseTree,
  stripComments,
  type ParseError,
} from "jsonc-parser";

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

/** The extension reads the second, its old name, while the first isn't set. */
const DOCKER_PATH_KEYS = [DOCKER_PATH, "remote.containers.dockerPath"];

/** Why the Dev Containers extension can't run `value`, or undefined when it may. */
function dockerPathProblem(value: unknown): string | undefined {
  if (typeof value !== "string" || value === "" || value === "docker") {
    return "which runs 'docker'";
  }
  return isAbsolute(value) && !existsSync(value)
    ? "which isn't there"
    : undefined;
}

/**
 * `text`, a JSONC object, with `key` added as its first property. Only inserts,
 * so that the rest of the file keeps its layout.
 */
function withFirstProperty(text: string, key: string, value: string): string {
  const object = parseTree(text, [], PARSE_OPTIONS)!;
  const start = object.offset + 1;
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const indent = /^([ \t]+)"/m.exec(text)?.[1] ?? "    ";
  const property = `${eol}${indent}${JSON.stringify(key)}: ${JSON.stringify(value)}`;
  const rest = text.slice(start);
  const comma = object.children?.length ? "," : "";
  const end = comma === "" && !/^\r?\n/.test(rest) ? eol : "";
  return `${text.slice(0, start)}${property}${comma}${end}${rest}`;
}

/** Replaces the file in one step, so that it is never left half written. */
function replaceFile(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  // A link, such as one into dotfiles, stays a link.
  const file = existsSync(path) ? realpathSync(path) : path;
  const temporary = `${file}.weka-${process.pid}`;
  const mode = existsSync(file) ? statSync(file).mode : 0o666;
  try {
    writeFileSync(temporary, content, { mode });
    renameSync(temporary, file);
  } finally {
    rmSync(temporary, { force: true });
  }
}

/** `text` as an object: a file that is empty or only comments has none yet. */
function asObject(text: string): string {
  if (stripComments(text).trim() !== "") return text;
  const separator = text === "" || text.endsWith("\n") ? "" : "\n";
  return `${text}${separator}{}\n`;
}

/**
 * Sets the program that the Dev Containers extension runs as `docker`, in the
 * settings file at `path`. A value that is there already stays, with a warning
 * when it can't work. Never throws.
 */
export function setDockerPath(path: string, program: string): EditorResult {
  const leftAlone = (reason: string): EditorResult => ({
    changed: false,
    warning: `left ${path} alone: ${reason}`,
  });
  try {
    const raw = existsSync(path) ? readFileSync(path, "utf8") : "";
    const bom = raw.startsWith("\uFEFF") ? "\uFEFF" : "";
    const original = asObject(stripBom(raw));
    const errors: ParseError[] = [];
    const settings: unknown = parse(original, errors, PARSE_OPTIONS);
    if (errors.length > 0) return leftAlone("it has syntax errors");
    if (!isRecord(settings)) return leftAlone("it isn't a JSON object");
    const key = DOCKER_PATH_KEYS.find((name) => settings[name] !== undefined);
    if (key !== undefined) {
      const problem = dockerPathProblem(settings[key]);
      return problem === undefined
        ? { changed: false }
        : leftAlone(
            `it sets "${key}" to ${JSON.stringify(settings[key])}, ${problem}`,
          );
    }
    replaceFile(
      path,
      `${bom}${withFirstProperty(original, DOCKER_PATH, program)}`,
    );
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
