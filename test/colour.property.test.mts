import assert from "node:assert/strict";
import { describe, it } from "node:test";

import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";

import { ansiRgb, worktreeColour } from "../src/colour.mts";
import { branchName, unsafeName } from "./support/generators.mts";

/** Any name at all, including empty, very long, and with a lone surrogate. */
function anyName(): gs.PrintableGenerator<string> {
  return gs.composite((tc) => {
    const name = tc.draw(gs.oneOf(branchName(), unsafeName(), gs.text()));
    const kind = tc.draw(
      gs.sampledFrom(["plain", "empty", "long", "surrogate"]),
    );
    if (kind === "empty") return "";
    if (kind === "surrogate") return `${name}\ud800`;
    if (kind === "long") {
      return `${name}x`.repeat(
        tc.draw(gs.integers({ minValue: 100, maxValue: 5000 })),
      );
    }
    return name;
  });
}

/** Red, green and blue, each 0 to 255. Rejects anything but "#rrggbb" in lowercase. */
function parseHex(hex: string): number[] {
  const match = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/.exec(hex);
  assert.ok(match, `${hex} is not #rrggbb`);
  return match.slice(1).map((channel) => Number.parseInt(channel, 16));
}

/** WCAG 2 contrast ratio, written from the specification rather than imported from src. */
function contrast(first: string, second: string): number {
  const [lighter = 0, darker = 0] = [first, second]
    .map((hex) => {
      const [r = 0, g = 0, b = 0] = parseHex(hex).map((channel) => {
        const c = channel / 255;
        return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
      });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    })
    .toSorted((x, y) => y - x);
  return (lighter + 0.05) / (darker + 0.05);
}

describe("worktreeColour", () => {
  it("gives the same name the same colour", () =>
    hegel.test((tc) => {
      const name = tc.draw(anyName());
      assert.deepEqual(worktreeColour(name), worktreeColour(name));
    }));

  it("gives a #rrggbb background away from grey, black and white", () =>
    hegel.test((tc) => {
      const rgb = parseHex(worktreeColour(tc.draw(anyName())).background);
      const max = Math.max(...rgb);
      const min = Math.min(...rgb);
      assert.ok(max - min >= 90, `${rgb.join()} is near grey`);
      const lightness = (max + min) / 510;
      assert.ok(
        lightness > 0.3 && lightness < 0.65,
        `${rgb.join()} is near black or white`,
      );
    }));

  it("gives readable text: white or black, at WCAG AA contrast or better", () =>
    hegel.test((tc) => {
      const { background, foreground } = worktreeColour(tc.draw(anyName()));
      assert.ok(["#ffffff", "#000000"].includes(foreground));
      const ratio = contrast(background, foreground);
      assert.ok(ratio >= 4.5, `${foreground} on ${background} is ${ratio}`);
      const other = foreground === "#ffffff" ? "#000000" : "#ffffff";
      assert.ok(ratio >= contrast(background, other));
    }));

  // A new algorithm would silently change everyone's colours, which no property can notice.
  it("keeps the colours of fixed names", () => {
    assert.deepEqual(worktreeColour("main"), {
      background: "#d15015",
      foreground: "#000000",
    });
    assert.deepEqual(worktreeColour("feature/b"), {
      background: "#d43446",
      foreground: "#ffffff",
    });
  });
});

describe("ansiRgb", () => {
  it("round trips any colour", () =>
    hegel.test((tc) => {
      const channel = gs.integers({ minValue: 0, maxValue: 255 });
      const rgb = [tc.draw(channel), tc.draw(channel), tc.draw(channel)];
      const hex = `#${rgb.map((c) => c.toString(16).padStart(2, "0")).join("")}`;
      assert.equal(ansiRgb(hex), rgb.join(";"));
    }));
});
