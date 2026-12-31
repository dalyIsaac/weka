import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";

import {
  complete,
  completeOutput,
  type Completable,
  type Names,
} from "../src/completion.mts";
import { SHELLS } from "../src/completion-scripts.mts";
import { COMMANDS } from "../src/commands.mts";
import { run } from "../src/index.mts";
import { slugify } from "../src/names.mts";
import { pickSlug } from "../src/worktrees.mts";
import { branchName } from "./support/generators.mts";
import { isolatedGitEnv } from "./support/git-env.mts";
import {
  createRepoTemplate,
  type RepoTemplate,
} from "./support/repo-template.mts";
import { makeTempDir, removeDir } from "./e2e/helpers.mts";

const HELP = ["-h", "--help"];
const COMMAND_NAMES = COMMANDS.flatMap((c) => [c.name, ...c.aliases]);
const OPTIONS = [
  ...HELP,
  "-v",
  "--version",
  ...COMMANDS.flatMap((c) => Object.keys({ ...c.flags, ...c.valueFlags })),
];

const VALUE_OPTIONS = COMMANDS.flatMap((c) => Object.keys(c.valueFlags ?? {}));

/** Each option that takes a value, joined with each of `values`, as in `--from=main`. */
function joined(values: readonly string[]): string[] {
  return VALUE_OPTIONS.flatMap((o) => values.map((value) => `${o}=${value}`));
}

/** Names as folders and hand-made refs can have them, not only sensible ones. */
function anyName(): gs.PrintableGenerator<string> {
  return gs.oneOf(branchName(), gs.text({ maxSize: 10 }));
}

interface Repo {
  worktrees: { name: string; slug: string; current: boolean }[];
  branches: string[];
}

function drawRepo(tc: hegel.TestCase): Repo {
  const count = tc.draw(gs.integers({ minValue: 0, maxValue: 5 }));
  const worktrees = Array.from({ length: count }, () => {
    const slug = tc.draw(anyName());
    return {
      name: tc.draw(gs.booleans()) ? tc.draw(anyName()) : slug,
      slug,
      current: tc.draw(gs.booleans()),
    };
  });
  return { worktrees, branches: tc.draw(gs.arrays(anyName(), { maxSize: 5 })) };
}

function namesOf(repo: Repo): Names {
  return {
    worktrees: () => repo.worktrees,
    branches: () => repo.branches,
    startPoints: () => repo.branches,
  };
}

/** Words of a partial command line: mostly ones that mean something to weka. */
function drawWords(tc: hegel.TestCase, repo: Repo): string[] {
  const known = [
    ...COMMAND_NAMES,
    ...OPTIONS,
    ...SHELLS,
    ...repo.branches,
    ...joined(["", ...repo.branches]),
    ...repo.worktrees.flatMap((w) => [w.name, w.slug]),
    "--",
    "-",
    "",
    "--base64",
  ];
  const count = tc.draw(gs.integers({ minValue: 0, maxValue: 5 }));
  const words = Array.from({ length: count }, (_, index) =>
    index === 0 && count > 1 && tc.draw(gs.booleans())
      ? tc.draw(gs.sampledFrom(COMMAND_NAMES))
      : tc.draw(gs.oneOf(gs.sampledFrom(known), gs.text({ maxSize: 6 }))),
  );
  const last = words.at(-1);
  // A part of a word, as when Tab is pressed.
  if (last !== undefined && tc.draw(gs.booleans())) {
    const length = tc.draw(gs.integers({ minValue: 0, maxValue: last.length }));
    words[words.length - 1] = last.slice(0, length);
  }
  return words;
}

describe("complete()", () => {
  it("only offers real commands, options and names that match what was typed", () => {
    hegel.test(
      (tc) => {
        const repo = drawRepo(tc);
        const words = drawWords(tc, repo);
        const real = new Set([
          ...COMMAND_NAMES,
          ...OPTIONS,
          ...SHELLS,
          ...repo.branches,
          ...joined(repo.branches),
          ...repo.worktrees.flatMap((w) => [w.name, w.slug]),
        ]);
        const candidates = complete(words, COMMANDS, namesOf(repo));
        assert.equal(new Set(candidates).size, candidates.length);
        for (const candidate of candidates) {
          assert.ok(real.has(candidate), candidate);
          assert.ok(candidate.startsWith(words.at(-1) ?? ""), candidate);
          // One line each, and nothing that a terminal acts on.
          assert.doesNotMatch(candidate, /\p{Cc}/u);
          // Only a word that starts with a dash gets options.
          assert.equal(
            candidate.startsWith("-"),
            (words.at(-1) ?? "").startsWith("-"),
          );
        }
      },
      { testCases: 500 },
    );
  });

  it("offers every option of a command that wasn't given yet", () => {
    hegel.test(
      (tc) => {
        const command = tc.draw(gs.sampledFrom([...COMMANDS]));
        const { flags, valueFlags = {} } = command;
        const options = Object.keys({ ...flags, ...valueFlags });
        const given = options.filter(() => tc.draw(gs.booleans()));
        const words = given.map((o) =>
          Object.hasOwn(valueFlags, o) ? `${o}=x` : o,
        );
        const candidates = complete(
          [command.name, ...words, "-"],
          COMMANDS,
          namesOf({ worktrees: [], branches: [] }),
        );
        assert.deepEqual(
          candidates,
          [...options.filter((o) => !given.includes(o)), ...HELP].toSorted(),
        );
      },
      { testCases: 100 },
    );
  });

  it("offers each usable worktree, or branch for new, exactly where a name is expected", () => {
    hegel.test(
      (tc) => {
        const branches = tc.draw(gs.arrays(branchName(), { maxSize: 5 }));
        const worktrees = tc
          .draw(gs.arrays(branchName(), { maxSize: 5 }))
          .map((name, i) => {
            // A folder name that was chosen, or one weka makes, with a hash
            // when the plain one is taken.
            const plain = slugify(name);
            const made = [plain, pickSlug(name, [plain])];
            const slug = tc.draw(gs.sampledFrom([`folder-${i}`, ...made]));
            const alias = !made.includes(slug);
            return { name, slug, alias, current: i === 0 };
          });
        const command = tc.draw(gs.sampledFrom([...COMMANDS]));
        const flags = Object.keys(command.flags);
        const given = flags.filter(() => tc.draw(gs.booleans()));
        const used = tc.draw(gs.booleans()) ? ["word"] : [];
        const candidates = complete(
          [command.name, ...given, ...used, ""],
          COMMANDS,
          namesOf({ worktrees, branches }),
        );
        let expected: readonly string[] = [];
        if (used.length === 0) {
          if (command.name === "completion") expected = SHELLS;
          else if (command.name === "new") expected = branches;
          else if (command.args.includes("<branch or name>")) {
            const offered =
              command.name === "rm" || command.name === "cd"
                ? worktrees.slice(1)
                : worktrees;
            expected = offered.flatMap((w) =>
              w.alias ? [w.name, w.slug] : [w.name],
            );
            if (expected.length === 0) {
              expected = offered.map((w) => w.slug);
            }
          }
        }
        assert.deepEqual(candidates, [...new Set(expected)].toSorted());
      },
      { testCases: 300 },
    );
  });

  it("completes the value of an option, in both forms, and doesn't count it as an argument", () => {
    const command: Completable = {
      name: "make",
      aliases: [],
      args: "<branch or name>",
      maxPositionals: 1,
      flags: { "--yes": "" },
      valueFlags: {
        "--from": { value: "<branch>" },
        "--size": { value: "<number>" },
      },
    };
    hegel.test(
      (tc) => {
        const branches = tc.draw(
          gs.arrays(branchName(), { minSize: 1, maxSize: 5 }),
        );
        const names = namesOf({
          worktrees: [{ name: "wt", slug: "wt", current: false }],
          branches,
        });
        const at = (...words: string[]): string[] =>
          complete(["make", ...words], [command], names);
        const chosen = tc.draw(gs.sampledFrom(branches));
        const length = tc.draw(
          gs.integers({ minValue: 0, maxValue: chosen.length }),
        );
        const typed = chosen.slice(0, length);
        const earlier = tc.draw(gs.booleans()) ? ["name"] : [];

        const values = [...new Set(branches)]
          .filter((name) => name.startsWith(typed))
          .toSorted();
        assert.deepEqual(at(...earlier, "--from", typed), values);
        assert.deepEqual(
          at(...earlier, `--from=${typed}`),
          values.map((value) => `--from=${value}`),
        );
        // A kind of value that weka knows no candidates for.
        assert.deepEqual(at("--size", ""), []);
        assert.deepEqual(at("--size="), []);
        assert.deepEqual(at("--yes="), []);

        for (const given of [["--from", chosen], [`--from=${chosen}`]]) {
          assert.deepEqual(at(...given, ""), ["wt"]);
          assert.deepEqual(at(...given, "name", ""), []);
          assert.deepEqual(at(...given, "--"), ["--help", "--size", "--yes"]);
        }
        assert.deepEqual(at("--"), ["--from", "--help", "--size", "--yes"]);
      },
      { testCases: 100 },
    );
  });

  it("offers nothing after --", () => {
    hegel.test(
      (tc) => {
        const repo = drawRepo(tc);
        const words = drawWords(tc, repo);
        const name = tc.draw(gs.sampledFrom(COMMAND_NAMES));
        const line = [name, "--", ...words, ""];
        assert.deepEqual(complete(line, COMMANDS, namesOf(repo)), []);
      },
      { testCases: 100 },
    );
  });

  it("offers a chosen folder name, and a made one only when nothing else matches", () => {
    const names = namesOf({
      worktrees: [
        { name: "feature/x", slug: "feature-x", current: false },
        { name: "main-2", slug: "other", current: false },
      ],
      branches: [],
    });
    const up = (prefix: string): string[] =>
      complete(["up", prefix], COMMANDS, names);
    assert.deepEqual(up("feature"), ["feature/x"]);
    assert.deepEqual(up("feature-"), ["feature-x"]);
    assert.deepEqual(up("o"), ["other"]);
    assert.deepEqual(up(""), ["feature/x", "main-2", "other"]);
  });
});

describe("weka __complete", () => {
  let template: RepoTemplate;
  let root: string;
  let clone: string;

  before(() => {
    template = createRepoTemplate();
    root = makeTempDir();
    clone = template.cloneTemplate(root).clone;
    execFileSync("git", ["branch", "feature/x"], {
      cwd: clone,
      env: isolatedGitEnv(),
    });
    execFileSync(
      "git",
      ["worktree", "add", "-q", "-b", "wt", join(root, "wt")],
      { cwd: clone, env: isolatedGitEnv() },
    );
  });

  after(() => {
    removeDir(root);
    template.dispose();
  });

  it("never fails, for any words, inside or outside a repository", async () => {
    await hegel.testAsync(
      async (tc) => {
        const repo = {
          worktrees: [{ name: "wt", slug: "wt", current: false }],
          branches: ["feature/x"],
        };
        const words = drawWords(tc, repo);
        const cwd = tc.draw(
          gs.sampledFrom([clone, root, join(root, "missing")]),
        );
        const result = await run(["__complete", ...words], { cwd });
        assert.equal(result.exitCode, 0);
        assert.equal(result.stderr, "");
      },
      { testCases: 60 },
    );
  });

  it("gives the same answer with --base64", () => {
    hegel.test(
      (tc) => {
        const words = drawWords(tc, { worktrees: [], branches: ["feature/x"] });
        tc.assume(words[0] !== "--base64");
        const encoded = Buffer.from(JSON.stringify(words)).toString("base64");
        const output = completeOutput(["--base64", encoded], COMMANDS, clone);
        assert.match(output, /^[A-Za-z0-9+/=]*\n$/);
        assert.equal(
          Buffer.from(output, "base64").toString("utf8"),
          completeOutput(words, COMMANDS, clone),
        );
      },
      { testCases: 40 },
    );
  });
});
