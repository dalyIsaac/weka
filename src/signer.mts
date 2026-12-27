/**
 * Signs commits and tags, and gives the current GitHub token, on the host for a
 * dev container, in a process of its own.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { exec, hideProgramWindows, start, type ExecResult } from "./exec.mts";
import {
  SIGN_DIR,
  SIGN_RELAY,
  TOKEN_REQUEST,
  hostGit,
  type Signing,
} from "./git-settings.mts";
import { storedToken } from "./github.mts";

/** Hidden: weka starts itself with it. */
export const SIGNER_COMMAND = "__sign";

/** `replace` ends a signer that runs for the container already, and `keep` leaves it. */
type Mode = "replace" | "keep";

/** Given to the signer when the container may ask for the host's GitHub login. */
const LOGIN = "github";

/** Far more than a commit or tag. Stops a container from filling the host's memory. */
const MAX_REQUEST = 32 * 1024 * 1024;

const COMMIT =
  /^tree [0-9a-f]{40,64}\n(?:parent [0-9a-f]{40,64}\n)*author [^\n]*\ncommitter [^\n]*\n/;
const TAG = /^object [0-9a-f]{40,64}\ntype [a-z]+\ntag [^\n]*\ntagger [^\n]*\n/;

/**
 * Whether git would sign this. Code in the container can ask for anything, and
 * a signature on other text could be used for more than git.
 */
export function isGitObject(payload: Buffer): boolean {
  const text = payload.toString("latin1");
  return COMMIT.test(text) || TAG.test(text);
}

/**
 * The environment for the signing program. On Windows, git comes with gpg and
 * ssh-keygen, which it finds first, and which aren't on PATH.
 */
function programEnv(): NodeJS.ProcessEnv {
  if (process.platform !== "win32") return process.env;
  const { stdout } = exec("git", ["--exec-path"]);
  const own = resolve(stdout, "..", "..", "..", "usr", "bin");
  const name = Object.keys(process.env).find((k) => /^path$/i.test(k));
  const path = name === undefined ? "" : (process.env[name] ?? "");
  return { ...process.env, [name ?? "PATH"]: `${own}${delimiter}${path}` };
}

function checked(program: string, result: ExecResult): ExecResult {
  if (result.ok) return result;
  throw new Error(
    `${program} failed: ${result.stderr || `exit code ${result.status}`}`,
  );
}

const isLiteralKey = (key: string): boolean => /^(ssh-|key::)/.test(key);

/** The SSH key to sign with: a file, or the key itself. */
function sshKey(signing: Signing, env: NodeJS.ProcessEnv): string {
  if (signing.key !== undefined) return signing.key;
  const [program, ...args] = signing.keyCommand?.trim().split(/\s+/) ?? [];
  if (program === undefined) {
    throw new Error("set user.signingKey in your git config");
  }
  const { stdout } = checked(program, exec(program, args, { env }));
  const key = stdout.split(/\r?\n/)[0] ?? "";
  if (!isLiteralKey(key)) throw new Error(`${program} didn't print an SSH key`);
  return key;
}

/** Runs the host's signing program as git would. */
function sign(payload: Buffer, signing: Signing): string {
  if (!isGitObject(payload)) {
    throw new Error("only commits and tags can be signed");
  }
  const env = programEnv();
  const { program, format } = signing;
  if (format !== "ssh") {
    // Without a key, git picks one by the name and email of who commits.
    const key =
      signing.key ??
      /^(?:committer|tagger) (.*>)/m.exec(payload.toString())?.[1] ??
      "";
    const args = ["--status-fd=2", "-bsau", key];
    const { stdout } = checked(
      program,
      exec(program, args, { env, input: payload }),
    );
    return `${stdout.replaceAll("\r\n", "\n")}\n`;
  }
  const dir = mkdtempSync(join(tmpdir(), "weka-sign-"));
  try {
    const key = sshKey(signing, env);
    const literal = isLiteralKey(key);
    const keyFile = literal ? join(dir, "key") : key;
    if (literal) {
      writeFileSync(keyFile, `${key.replace(/^key::/, "")}\n`, { mode: 0o600 });
    }
    const file = join(dir, "payload");
    writeFileSync(file, payload);
    const args = ["-Y", "sign", "-n", "git", "-f", keyFile];
    checked(
      program,
      exec(program, [...args, ...(literal ? ["-U"] : []), file], { env }),
    );
    return readFileSync(`${file}.sig`, "utf8").replaceAll("\r\n", "\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function currentToken(token: (() => string) | undefined): string {
  if (token === undefined) throw new Error("the GitHub login isn't forwarded");
  const current = token();
  if (current === "") throw new Error("there is no GitHub login on the host");
  return current;
}

/** The answer to one line from the relay, or undefined when it isn't a request. */
export function answer(
  line: string,
  signing: () => Signing | undefined,
  token?: () => string,
): string | undefined {
  const [, job, text] =
    /^(job\.[A-Za-z0-9]+) ([A-Za-z0-9+/=]+)$/.exec(line) ?? [];
  if (job === undefined || text === undefined) return undefined;
  const reply = (status: "ok" | "error", body: string): string =>
    `${job} ${status} ${Buffer.from(body).toString("base64")}\n`;
  try {
    const payload = Buffer.from(text, "base64");
    if (payload.toString() === TOKEN_REQUEST) {
      return reply("ok", currentToken(token));
    }
    const how = signing();
    if (how === undefined) throw new Error("git isn't set up to sign there");
    return reply("ok", sign(payload, how));
  } catch (error) {
    return reply(
      "error",
      error instanceof Error ? error.message : String(error),
    );
  }
}

/** Answers the relay's requests until it ends. */
function serve(
  relay: ChildProcess,
  worktree: string,
  login: boolean,
): Promise<void> {
  // Asked each time: `gh` refreshes a token that has expired.
  const token = login ? () => storedToken(tmpdir()) : undefined;
  return new Promise((done) => {
    let buffer = "";
    relay.stdout?.setEncoding("latin1").on("data", (chunk: string) => {
      buffer += chunk;
      if (buffer.length > MAX_REQUEST) relay.kill();
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        // Read again each time, so that a new key works straight away.
        const signing = () => hostGit(worktree).signing;
        const reply = answer(line, signing, token);
        if (reply !== undefined) relay.stdin?.write(reply);
      }
    });
    // Writing to a relay that has ended.
    relay.stdin?.on("error", () => {});
    relay.on("error", () => {
      done();
    });
    relay.on("close", () => {
      done();
    });
  });
}

/** Runs in the background until the container stops. Its arguments are startSigner's. */
export async function runSigner(args: readonly string[]): Promise<void> {
  hideProgramWindows();
  const [id, worktree, mode, login] = args;
  if (id === undefined || worktree === undefined || mode === undefined) return;
  // The relay runs as the dev container's user, who owns this folder.
  const owner = exec("docker", [
    "exec",
    "-u",
    "0",
    id,
    "stat",
    "-c",
    "%u",
    SIGN_DIR,
  ]);
  if (!owner.ok || !/^\d+$/.test(owner.stdout)) return;
  const command = [
    "exec",
    "-i",
    "-u",
    owner.stdout,
    id,
    "sh",
    SIGN_RELAY,
    mode,
  ];
  const relay = start("docker", command);
  if (relay !== undefined) await serve(relay, worktree, login === LOGIN);
}

/**
 * Starts a background process that serves the container until it stops, if the
 * host is set up to sign or `login` says that it gets the host's GitHub login.
 */
export function startSigner(
  id: string,
  worktree: string,
  mode: Mode,
  login: boolean,
): void {
  if (!login && hostGit(worktree).signing === undefined) return;
  const cli = import.meta.url.endsWith(".mts") ? "cli.mts" : "cli.mjs";
  const program = fileURLToPath(new URL(cli, import.meta.url));
  const child = spawn(
    process.execPath,
    [program, SIGNER_COMMAND, id, worktree, mode, ...(login ? [LOGIN] : [])],
    {
      // Windows can't remove a folder that a process runs in, such as the worktree.
      cwd: tmpdir(),
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    },
  );
  // Without it, signing in the container says that weka isn't running.
  child.on("error", () => {});
  child.unref();
}
