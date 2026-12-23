// Runs a program in a pseudo-terminal for terminal.mts, which forks this file
// and talks to it over IPC. It is a process of its own because node-pty keeps
// its process alive on Windows after the program has exited.
import { chmodSync, existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

import { spawn } from "node-pty";

/** node-pty 1.1.0 is published without the execute bit on the program it starts everything with on macOS. */
function fixSpawnHelper(): void {
  const root = dirname(
    createRequire(import.meta.url).resolve("node-pty/package.json"),
  );
  const helper = join(
    root,
    "prebuilds",
    `${process.platform}-${process.arch}`,
    "spawn-helper",
  );
  if (process.platform !== "win32" && existsSync(helper)) {
    chmodSync(helper, 0o755);
  }
}

fixSpawnHelper();
const child = spawn(process.execPath, process.argv.slice(2), {
  cwd: process.cwd(),
  cols: 200,
  rows: 50,
  env: process.env,
});
child.onData((data) => process.send?.({ data }));
// node-pty reports the exit after the last output.
child.onExit(({ exitCode }) => {
  process.send?.({ exitCode }, () => process.exit());
});
process.on("message", (keys) => child.write(String(keys)));
// The test process has gone.
process.on("disconnect", () => process.exit());
