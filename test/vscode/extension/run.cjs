/**
 * Runs inside VS Code. Types WEKA_LINES into each terminal in WEKA_TERMINALS,
 * and writes to WEKA_RESULTS what VS Code's shell integration says ran, and
 * the text of the terminal with its scrollback.
 */
/* oxlint-disable no-await-in-loop -- one thing happens at a time */
const { writeFileSync } = require("node:fs");
const { setTimeout: sleep } = require("node:timers/promises");
const vscode = require("vscode");

/** Waits for `ready`, for at most `ms`. */
async function until(ready, ms) {
  for (const end = Date.now() + ms; !ready() && Date.now() < end;) {
    await sleep(100);
  }
}

async function typeInto({ shell, variant }, lines) {
  const terminal = vscode.window.createTerminal({
    shellPath: shell,
    env: { VARIANT: variant },
  });
  const ran = [];
  const exits = [];
  const listeners = [
    vscode.window.onDidStartTerminalShellExecution((event) => {
      if (event.terminal === terminal) {
        ran.push(event.execution.commandLine.value);
      }
    }),
    vscode.window.onDidEndTerminalShellExecution((event) => {
      if (event.terminal === terminal) exits.push(event.exitCode);
    }),
  ];
  terminal.show();
  await until(() => terminal.shellIntegration !== undefined, 30_000);
  const integrated = terminal.shellIntegration !== undefined;
  await sleep(2000);
  for (const line of lines) {
    const before = exits.length;
    terminal.sendText(line);
    await until(() => exits.length > before, 5000);
    await sleep(500);
  }
  await vscode.commands.executeCommand("workbench.action.terminal.selectAll");
  // So that a copy that fails doesn't leave the last terminal's text.
  await vscode.env.clipboard.writeText("");
  await vscode.commands.executeCommand(
    "workbench.action.terminal.copySelection",
  );
  const text = await vscode.env.clipboard.readText();
  for (const listener of listeners) listener.dispose();
  terminal.dispose();
  return { integrated, ran, exits, text };
}

// VS Code calls it.
// fallow-ignore-next-line unused-export
exports.run = async () => {
  const lines = JSON.parse(process.env.WEKA_LINES);
  const results = [];
  for (const wanted of JSON.parse(process.env.WEKA_TERMINALS)) {
    // One at a time, as they share the clipboard.
    results.push(await typeInto(wanted, lines));
  }
  writeFileSync(process.env.WEKA_RESULTS, JSON.stringify(results));
};
