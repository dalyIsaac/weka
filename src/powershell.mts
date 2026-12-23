import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

import type { Context } from "./commands.mts";
import { confirmFromStdin } from "./confirm.mts";
import { exec } from "./exec.mts";
import { stateDir } from "./ports.mts";

const SCRIPT = "weka.ps1";

/** Around what weka writes in a profile or a shell's startup file, as Ansible's blockinfile does. Everything between them is weka's. */
export const BEGIN = "# BEGIN WEKA MANAGED BLOCK";
export const END = "# END WEKA MANAGED BLOCK";

/** Windows PowerShell and PowerShell 7 have separate profiles. */
const PROGRAMS = ["powershell", "pwsh"];

const PRINT_PROFILE =
  "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $PROFILE.CurrentUserAllHosts";

/** The profile of each PowerShell on this machine, which may not exist yet. */
function findProfiles(): string[] {
  const paths = PROGRAMS.map((program) =>
    exec(
      program,
      ["-NoProfile", "-NonInteractive", "-Command", PRINT_PROFILE],
      {
        timeoutMs: 20_000,
      },
    ),
  )
    .filter((result) => result.ok && result.stdout !== "")
    .map((result) => result.stdout);
  return [...new Set(paths)];
}

/**
 * The block for a profile, which loads the script at `script`. It does nothing
 * where the script is missing: profiles are often synced between machines, and
 * for the same reason it names the local app data folder by its variable.
 */
export function profileBlock(
  script: string,
  localAppData: string | undefined = process.env["LOCALAPPDATA"],
): string {
  const path =
    localAppData !== undefined && script === join(localAppData, "weka", SCRIPT)
      ? `"$env:LOCALAPPDATA\\weka\\${SCRIPT}"`
      : `'${script.replaceAll(/['\u2018-\u201b]/g, "$&$&")}'`;
  return [
    BEGIN,
    "# 'weka setup' replaces any changes in this block.",
    `if (Test-Path -LiteralPath ${path}) { . ${path} }`,
    END,
  ].join("\r\n");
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
function writeBlock(profile: Profile, block: string): boolean {
  const { path, content, encoding, block: old } = profile;
  if (old === "broken") return false;
  if (old === "absent") {
    const text = content.toString(encoding);
    const separator = text === "" || text.endsWith("\n") ? "" : "\r\n";
    mkdirSync(dirname(path), { recursive: true });
    appendFileSync(path, Buffer.from(`${separator}${block}\r\n`, encoding));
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

/** Writes the script, and a block that loads it in each profile. Returns what to tell the user. */
function install(profiles: readonly Profile[]): string {
  const script = join(stateDir(), SCRIPT);
  mkdirSync(dirname(script), { recursive: true });
  writeFileSync(
    script,
    readFileSync(new URL(`../powershell/${SCRIPT}`, import.meta.url)),
  );
  const done = profiles
    .filter((profile) => writeBlock(profile, profileBlock(script)))
    .map(({ path, block }) =>
      block === "absent"
        ? `Added weka's block to ${path}.\n`
        : `Updated weka's block in ${path}.\n`,
    );
  if (done.length === 0) return "";
  return `${done.join("")}Open a new PowerShell window to use it.\n`;
}

/**
 * Offers to make `weka cd` and an unquoted `--` work in PowerShell, by loading
 * powershell/weka.ps1 from the user's profiles. Asks before it adds its block
 * to a profile, so it does nothing without a terminal. Where the block already
 * is, it brings the block and the script up to date without asking.
 */
export function setUpPowerShell(context: Context): {
  stdout: string;
  stderr: string;
} {
  const canAsk = process.platform === "win32" && process.stdin.isTTY;
  if (context.powerShellProfiles === undefined && !canAsk) {
    return { stdout: "", stderr: "" };
  }
  let stdout = "";
  let stderr = "";
  try {
    const profiles = (context.powerShellProfiles ?? findProfiles)().map(
      readProfile,
    );
    for (const { path } of profiles.filter((p) => p.block === "broken")) {
      stderr += `warning: left ${path} alone, because its '${BEGIN}' and '${END}' lines don't pair up. Remove them and run 'weka setup' again.\n`;
    }
    const missing = profiles.filter((p) => p.block === "absent");
    const ask = context.confirm ?? confirmFromStdin;
    const question = `PowerShell drops the -- of 'weka exec -- <command>', unless it is quoted, and 'weka cd' needs a function.\n${missing.map((p) => `  ${p.path}\n`).join("")}Add a block to your PowerShell profile, listed above, for both?`;
    const add = missing.length > 0 && ask(question);
    const chosen = profiles.filter(
      (p) => p.block !== "broken" && (add || p.block !== "absent"),
    );
    if (chosen.length === 0) return { stdout, stderr };

    stdout = install(chosen);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    stderr += `warning: couldn't set up PowerShell: ${reason}\n`;
  }
  return { stdout, stderr };
}
