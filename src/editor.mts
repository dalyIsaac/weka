import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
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
    const errors: ParseError[] = [];
    const initial: unknown = parse(original, errors, {
      allowTrailingComma: true,
    });
    if (errors.length > 0) return skip("it has syntax errors");
    if (!isRecord(initial)) return skip("it isn't a JSON object");
    const existing = initial["files.associations"];
    if (existing !== undefined && !isRecord(existing)) {
      return skip("'files.associations' isn't an object");
    }

    let text = original;
    for (const pattern of ASSOCIATIONS) {
      const current: unknown = parse(text, [], { allowTrailingComma: true });
      const associations = isRecord(current)
        ? current["files.associations"]
        : undefined;
      if (isRecord(associations) && associations[pattern] === "jsonc") {
        continue;
      }
      text = applyEdits(
        text,
        modify(text, ["files.associations", pattern], "jsonc", {
          formattingOptions: { insertSpaces: true, tabSize: 2, eol: "\n" },
        }),
      );
    }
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
