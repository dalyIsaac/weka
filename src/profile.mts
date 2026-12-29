import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

import type { Context } from "./commands.mts";
import { askYesNo } from "./confirm.mts";
import { stateDir } from "./ports.mts";

/** Around what weka writes in a profile or a shell's startup file, as Ansible's blockinfile does. Everything between them is weka's. */
export const BEGIN = "# BEGIN WEKA MANAGED BLOCK";
export const END = "# END WEKA MANAGED BLOCK";

/** Lines for a shell's startup file, between weka's markers. */
export function managedBlock(lines: readonly string[], newline: string) {
  return [
    BEGIN,
    "# 'weka setup' replaces any changes in this block.",
    ...lines,
    END,
  ].join(newline);
}

const UTF16LE_BOM = Buffer.from([0xff, 0xfe]);

/**
 * A profile as bytes, because its encoding may be one that Node can't read.
 * weka's own text is found and replaced without decoding the rest.
 */
interface Profile {
  path: string;
  content: Buffer;
  /** Windows PowerShell's own tools write UTF-16. */
  encoding: "utf16le" | "utf8";
  /** Where weka's block is, `absent`, or `broken` when its markers don't pair up. */
  block: { start: number; end: number } | "absent" | "broken";
}

function readProfile(path: string): Profile {
  const content = existsSync(path) ? readFileSync(path) : Buffer.alloc(0);
  const isWide = content.subarray(0, 2).equals(UTF16LE_BOM);
  const encoding = isWide ? "utf16le" : "utf8";
  const start = content.indexOf(BEGIN, 0, encoding);
  const end = content.indexOf(END, 0, encoding);
  const single =
    start === content.lastIndexOf(BEGIN, undefined, encoding) &&
    end === content.lastIndexOf(END, undefined, encoding);
  const block =
    start === -1 && end === -1
      ? "absent"
      : single && start !== -1 && start < end
        ? { start, end: end + Buffer.byteLength(END, encoding) }
        : "broken";
  return { path, content, encoding, block };
}

/** Puts `block` in the profile, in place of an older one or else at the end. Returns whether that changed anything. */
function writeBlock(profile: Profile, block: string, newline: string): boolean {
  const { path, content, encoding, block: old } = profile;
  if (old === "broken") return false;
  if (old === "absent") {
    const text = content.toString(encoding);
    const separator = text === "" || text.endsWith("\n") ? "" : newline;
    mkdirSync(dirname(path), { recursive: true });
    appendFileSync(
      path,
      Buffer.from(`${separator}${block}${newline}`, encoding),
    );
    return true;
  }
  const bytes = Buffer.from(block, encoding);
  if (content.subarray(old.start, old.end).equals(bytes)) return false;
  writeFileSync(
    path,
    Buffer.concat([
      content.subarray(0, old.start),
      bytes,
      content.subarray(old.end),
    ]),
  );
  return true;
}

/** What to tell the user. */
export interface SetupOutput {
  stdout: string;
  stderr: string;
}

/** A script that a shell should load, and the startup files to load it from. */
export interface ProfileSetup {
  profiles: readonly string[];
  /** The script's file name in weka's state folder. */
  script: string;
  content: Buffer;
  /** The lines that load the script at `path`. */
  load: (path: string) => string[];
  newline: string;
  /** Whether a profile without weka's block already does what the script does. */
  isDone?: (profile: string) => boolean;
  /** What the script is for, as whole lines. */
  about: string;
  question: string;
  /** What to do before it works. */
  next: string;
}

/**
 * Loads a script from the user's startup files. Asks before it adds weka's block
 * to a file. Where the block already is, it brings the block and the script up
 * to date without asking.
 */
export async function setUpProfiles(
  context: Context,
  setup: ProfileSetup,
): Promise<SetupOutput> {
  const { newline, isDone } = setup;
  const profiles = setup.profiles.map(readProfile);
  const stderr = profiles
    .filter((p) => p.block === "broken")
    .map(
      ({ path }) =>
        `warning: left ${path} alone, because its '${BEGIN}' and '${END}' lines don't pair up. Remove them and run 'weka setup' again.\n`,
    )
    .join("");
  const missing = profiles.filter(
    (p) =>
      p.block === "absent" && isDone?.(p.content.toString(p.encoding)) !== true,
  );
  const add =
    missing.length > 0 &&
    (await askYesNo(
      context,
      `${setup.about}${missing.map((p) => `  ${p.path}\n`).join("")}`,
      setup.question,
      true,
    ));
  const chosen = profiles.filter(
    (p) => typeof p.block === "object" || (add && missing.includes(p)),
  );
  if (chosen.length === 0) return { stdout: "", stderr };

  const script = join(stateDir(), setup.script);
  mkdirSync(dirname(script), { recursive: true });
  writeFileSync(script, setup.content);
  const block = managedBlock(setup.load(script), newline);
  const done = chosen
    .filter((profile) => writeBlock(profile, block, newline))
    .map(({ path, block: old }) =>
      old === "absent"
        ? `Added weka's block to ${path}.\n`
        : `Updated weka's block in ${path}.\n`,
    );
  return {
    stdout: done.length === 0 ? "" : `${done.join("")}${setup.next}\n`,
    stderr,
  };
}
