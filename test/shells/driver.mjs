// Runs in the test container. Starts a shell in a terminal (tmux), types each
// step's keys into it and reports what happened. One process does it all,
// because `docker exec` is slow to start.
//
// Input, on stdin: {"id", "command", "steps": [step...]}. A step is
//   {"keys": [...], "until": "run"}     Waits until weka-spy has saved the
//                                       arguments of a command: {"args": [...]}.
//                                       An Enter before the last key has to run
//                                       "weka cd".
//   {"keys": [...], "until": "<text>"}  Waits until the text is on the screen:
//                                       {"screen": "..."}.
// A key is a tmux key name, or text to type after "text:". Output, on stdout: a
// JSON list with one result per step. A step that times out gives
// {"timedOut": "<screen>"}, and a new line is started for the next one.
//
// oxlint-disable no-await-in-loop -- The keys go in one after another.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const TIMEOUT_MS = 20_000;
/** For the shell to put a finished completion on the line. */
const SETTLE_MS = 300;

const { id, command, steps } = JSON.parse(readFileSync(0, "utf8"));
const spyFile = `/tmp/spy-${id}`;

const tmux = (...args) =>
  execFileSync("tmux", ["-L", id, ...args], { encoding: "utf8" });
const screen = () => tmux("capture-pane", "-p", "-J", "-t", id);

function press(key) {
  if (key.startsWith("text:")) {
    tmux("send-keys", "-t", id, "-l", "--", key.slice("text:".length));
  } else tmux("send-keys", "-t", id, key);
}

/** An empty command line, with nothing left of the last one. */
async function freshPrompt() {
  // The first one can close a list of choices and leave the line.
  for (let n = 0; n < 2; n++) {
    tmux("send-keys", "-t", id, "C-c");
    await sleep(300);
  }
  tmux("send-keys", "-t", id, "-R", "C-l");
  tmux("clear-history", "-t", id);
  await sleep(300);
}

/**
 * Waits for a completion or a "weka cd" to end. PowerShell loses keys that are
 * typed while one runs.
 */
async function finished(end) {
  while (!existsSync(`${spyFile}.completed`) && Date.now() < end) {
    await sleep(20);
  }
  rmSync(`${spyFile}.completed`, { force: true });
  await sleep(SETTLE_MS);
}

async function run({ keys, until }) {
  rmSync(spyFile, { force: true });
  rmSync(`${spyFile}.completed`, { force: true });
  const end = Date.now() + TIMEOUT_MS;
  for (const [index, key] of keys.entries()) {
    press(key);
    const runs = key === "Tab" || (key === "Enter" && index < keys.length - 1);
    if (!runs || until !== "run") continue;
    await finished(end);
  }
  while (Date.now() < end) {
    if (until === "run") {
      if (existsSync(spyFile)) {
        const saved = readFileSync(spyFile, "utf8");
        return { args: saved.split("\0").slice(0, -1) };
      }
    } else if (screen().includes(until)) {
      return { screen: screen() };
    }
    await sleep(50);
  }
  return { timedOut: screen() };
}

execFileSync(
  "tmux",
  ["-L", id, "new-session", "-d", "-s", id, "-x", "180", "-y", "50"].concat(
    ["-c", join(homedir(), "repo"), "-e", `WEKA_SPY_FILE=${spyFile}`],
    command,
  ),
);
const results = [];
const started = await run({ keys: [], until: "READY>" });
for (const step of steps) {
  if (started.timedOut !== undefined) {
    results.push(started);
    continue;
  }
  const result = await run(step);
  results.push(result);
  if (step.until !== "run" || result.timedOut !== undefined) {
    await freshPrompt();
  }
}
tmux("kill-server");
process.stdout.write(JSON.stringify(results));
