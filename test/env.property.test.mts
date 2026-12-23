import assert from "node:assert/strict";
import { describe, it } from "node:test";

import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";

import {
  containerHostValues,
  declaredVariables,
  envEntries,
  remoteEnvOptions,
  renderVariables,
  sessionHostEnv,
  terminalEnv,
  wekaVariables,
} from "../src/env.mts";
import {
  generateDevcontainer,
  renderDevcontainer,
} from "../src/devcontainer-config.mts";
import {
  drawEnvSection,
  drawHostEnv,
  portName,
  type EnvSection,
} from "./support/generators.mts";

/** The value a variable should have, by the documented rule. */
function expectedValue(
  spec: EnvSection[string],
  host: Record<string, string>,
): string | undefined {
  const name = "fromHost" in spec ? spec.fromHost : undefined;
  return name !== undefined && Object.hasOwn(host, name)
    ? host[name]
    : spec.value;
}

/** Resolves `${localEnv:NAME}` and `${localEnv:NAME:default}` as the dev container CLI does. */
function resolve(text: string, host: Record<string, string>): string {
  return text.replace(
    /\$\{localEnv:([^}]*)\}/g,
    (_match, reference: string) => {
      const [name = "", fallback = ""] = reference.split(":");
      return host[name] ?? fallback;
    },
  );
}

describe("the env section", () => {
  it("gives each variable to its own lifetime only, with the host's value or else the default", () => {
    hegel.test(
      (tc) => {
        const section = drawEnvSection(tc);
        const host = drawHostEnv(tc);
        const declared = declaredVariables(section, host);
        const { containerEnv, remoteEnv } = envEntries(declared);
        const setup = remoteEnvOptions(declared, "setup");
        const session = remoteEnvOptions(declared, "session");

        for (const [name, spec] of Object.entries(section)) {
          const lifetime = spec.lifetime ?? "container";
          const value = expectedValue(spec, host);
          const isIn = (wanted: string): boolean =>
            lifetime === wanted && value !== undefined;
          assert.equal(Object.hasOwn(containerEnv, name), isIn("container"));
          assert.equal(Object.hasOwn(remoteEnv, name), isIn("session"));
          const option = `--remote-env=${name}=${value}`;
          assert.equal(setup.includes(option), isIn("setup"));
          assert.equal(session.includes(option), isIn("session"));
          if (isIn("container")) {
            assert.equal(resolve(containerEnv[name]!, host), value);
          }
        }
        const count = (l: string): number =>
          declared.filter((v) => v.lifetime === l && v.value !== undefined)
            .length;
        assert.equal(setup.length, count("setup"));
        assert.equal(session.length, count("session"));
        assert.equal(Object.keys(containerEnv).length, count("container"));
        assert.equal(Object.keys(remoteEnv).length, count("session"));
      },
      { testCases: 500 },
    );
  });

  it("reads a session variable again from devcontainer.json, whatever the host sets by then", () => {
    hegel.test(
      (tc) => {
        const drawn = Object.entries(drawEnvSection(tc))[0];
        if (drawn === undefined) return;
        const section: EnvSection = {
          [drawn[0]]: { ...drawn[1], lifetime: "session" },
        };
        const spec = section[drawn[0]]!;
        const { remoteEnv } = envEntries(
          declaredVariables(section, drawHostEnv(tc)),
        );
        const later = drawHostEnv(tc);
        const text = remoteEnv[drawn[0]];
        // Left out when nothing set it at first; weka passes that one as an option.
        if (text === undefined) return;
        const added = sessionHostEnv(declaredVariables(section, later));
        assert.equal(
          resolve(text, { ...later, ...added }),
          expectedValue(spec, later) ?? "",
        );
      },
      { testCases: 500 },
    );
  });

  it("never writes a host value to devcontainer.json, only references to it", () => {
    hegel.test(
      (tc) => {
        const section = drawEnvSection(tc);
        // Marked, so that a value can't be found by chance.
        const host = Object.fromEntries(
          Object.entries(drawHostEnv(tc)).map(([name, value], i) => [
            name,
            `secret-${i}-${value}`,
          ]),
        );
        const generated = generateDevcontainer({
          devcontainer: { image: "x" },
          repo: "/r",
          worktree: "w",
          worktreePath: "/w",
          gitCommonDir: "/r/.git",
          gitDir: "/r/.git/worktrees/w",
          ports: {},
          env: envEntries(declaredVariables(section, host)),
        });
        assert.doesNotMatch(renderDevcontainer(generated), /secret-\d/);
      },
      { testCases: 300 },
    );
  });

  it("makes a container out of date exactly when a host value in it changes", () => {
    hegel.test(
      (tc) => {
        const section = drawEnvSection(tc);
        const [before, after] = [drawHostEnv(tc), drawHostEnv(tc)];
        const state = (host: Record<string, string>): string => {
          const declared = declaredVariables(section, host);
          return JSON.stringify([
            envEntries(declared).containerEnv,
            containerHostValues(declared),
          ]);
        };
        const values = (host: Record<string, string>): string =>
          JSON.stringify(
            Object.entries(section)
              .filter(([, s]) => (s.lifetime ?? "container") === "container")
              .map(([name, s]) => [name, expectedValue(s, host) ?? null]),
          );
        if (values(before) !== values(after)) {
          assert.notEqual(state(before), state(after));
        }
        assert.equal(state(before), state({ ...before, UNRELATED: "x" }));
      },
      { testCases: 500 },
    );
  });
});

describe("the output of weka env", () => {
  it("has one line per variable, sorted, and shows host values only with --reveal", () => {
    hegel.test(
      (tc) => {
        const section = drawEnvSection(tc);
        const host = Object.fromEntries(
          Object.entries(drawHostEnv(tc)).map(([name, value], i) => [
            name,
            `secret-${i}-${value}`,
          ]),
        );
        const ports = Object.fromEntries(
          tc
            .draw(gs.arrays(portName(), { maxSize: 3, unique: true }))
            .map((name, i) => [
              name,
              tc.draw(gs.booleans())
                ? { container: 3000 + i, host: 20000 + i }
                : { container: 3000 + i },
            ]),
        );
        const declared = declaredVariables(section, host);
        const own = wekaVariables(ports);
        const masked = renderVariables(declared, own, false);
        const revealed = renderVariables(declared, own, true);
        const expected = [
          ...Object.keys(section),
          ...Object.keys(own),
        ].toSorted((a, b) => (a < b ? -1 : 1));
        for (const text of [masked, revealed]) {
          assert.ok(text.endsWith("\n"));
          const lines = text.slice(0, -1).split(/[\n\r\u2028\u2029]/);
          assert.deepEqual(
            lines.map((line) => /^\w+/.exec(line)?.[0]),
            expected,
          );
        }
        assert.doesNotMatch(masked, /secret-\d/);
        for (const { source, value } of declared) {
          if (source !== "host") continue;
          assert.ok(revealed.includes(/^secret-\d+-/.exec(value ?? "")![0]));
        }
      },
      { testCases: 300 },
    );
  });
});

describe("the terminal's colours", () => {
  it("are passed on, without the host's own TERM", () => {
    const all = { TERM: "xterm-256color", COLORTERM: "truecolor" };
    assert.deepEqual(terminalEnv("win32", {}), all);
    assert.deepEqual(
      terminalEnv("linux", { TERM: "xterm-kitty", COLORTERM: "truecolor" }),
      all,
    );
    assert.deepEqual(terminalEnv("darwin", { TERM: "screen-256color" }), {
      TERM: "xterm-256color",
    });
    // Docker's own TERM, for the 16 colours that every terminal has.
    assert.deepEqual(terminalEnv("linux", { TERM: "xterm" }), {});
    assert.deepEqual(terminalEnv("linux", {}), {});
    assert.deepEqual(terminalEnv("win32", { TERM: "dumb" }), {});
  });
});
