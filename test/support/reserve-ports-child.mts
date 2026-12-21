// Reserves two ports for one worktree and prints them as JSON. Used by the
// parallel-reservation test: argv is <state dir> <worktree> <min> <max>.
import { reservePorts } from "../../src/ports.mts";

const [dir, worktree, min, max] = process.argv.slice(2);
if (
  dir === undefined ||
  worktree === undefined ||
  min === undefined ||
  max === undefined
) {
  throw new Error(
    "usage: reserve-ports-child.mts <state dir> <worktree> <min> <max>",
  );
}
const ports = await reservePorts(
  { repo: "/r", worktree },
  { web: 3000, api: 8080 },
  { dir, range: { min: Number(min), max: Number(max) } },
);
process.stdout.write(JSON.stringify(ports));
