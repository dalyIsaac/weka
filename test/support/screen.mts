import xterm from "@xterm/headless";

/**
 * What a terminal of this size has after printing `output`: the rows on its
 * screen, and those that can be scrolled back to. xterm.js is VS Code's.
 */
export async function screenAfter(
  output: string,
  rows: number,
  cols: number,
): Promise<{ screen: string[]; scrollback: string[] }> {
  const terminal = new xterm.Terminal({ rows, cols, allowProposedApi: true });
  await new Promise<void>((done) => terminal.write(output, done));
  const { active } = terminal.buffer;
  const lines = Array.from(
    { length: active.length },
    (_, row) => active.getLine(row)?.translateToString(true) ?? "",
  );
  terminal.dispose();
  return {
    screen: lines.slice(active.baseY),
    scrollback: lines.slice(0, active.baseY),
  };
}
