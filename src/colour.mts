import { createHash } from "node:crypto";

export interface Colour {
  /** "#rrggbb", lowercase */
  background: string;
  /** "#ffffff" or "#000000", whichever contrasts more with background */
  foreground: "#ffffff" | "#000000";
}

/**
 * The parts of the VS Code window to colour, as `workbench.colorCustomizations` keys.
 * Each background is listed with the foregrounds drawn on it.
 */
export const VSCODE_AREAS: ReadonlyArray<{
  background: string;
  foregrounds: readonly string[];
}> = [
  {
    background: "titleBar.activeBackground",
    foregrounds: ["titleBar.activeForeground"],
  },
  {
    background: "titleBar.inactiveBackground",
    foregrounds: ["titleBar.inactiveForeground"],
  },
  {
    background: "activityBar.background",
    foregrounds: [
      "activityBar.foreground",
      "activityBar.inactiveForeground",
      "activityBar.activeBorder",
    ],
  },
  {
    background: "statusBar.background",
    foregrounds: ["statusBar.foreground"],
  },
  // Without its own entry, the text would take statusBar.foreground on the theme's debugging colour.
  {
    background: "statusBar.debuggingBackground",
    foregrounds: ["statusBar.debuggingForeground"],
  },
];

/** The red, green and blue channels of "#rrggbb", each 0 to 255. */
function channels(hex: string): [number, number, number] {
  const value = Number.parseInt(hex.slice(1), 16);
  return [(value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff];
}

/** Converts a hue in degrees, and a saturation and lightness from 0 to 1, to "#rrggbb". */
function hslToHex(hue: number, saturation: number, lightness: number): string {
  const amplitude = saturation * Math.min(lightness, 1 - lightness);
  const channel = (offset: number): string => {
    const k = (offset + hue / 30) % 12;
    const level =
      lightness - amplitude * Math.max(-1, Math.min(k - 3, 9 - k, 1));
    return Math.round(level * 255)
      .toString(16)
      .padStart(2, "0");
  };
  return `#${channel(0)}${channel(8)}${channel(4)}`;
}

/** An sRGB channel from 0 to 255, as linear light from 0 to 1. */
function linear(channel: number): number {
  const level = channel / 255;
  return level <= 0.04045 ? level / 12.92 : ((level + 0.055) / 1.055) ** 2.4;
}

/** WCAG relative luminance, from 0 (black) to 1 (white). */
function luminance(hex: string): number {
  const [red, green, blue] = channels(hex);
  return 0.2126 * linear(red) + 0.7152 * linear(green) + 0.0722 * linear(blue);
}

/**
 * White or black, whichever contrasts more with the background.
 * The two contrast ratios always multiply to 1.05 / 0.05 = 21, so the higher is at least √21 ≈ 4.58,
 * which is above the 4.5 that WCAG AA asks for.
 */
function foregroundFor(background: string): Colour["foreground"] {
  const level = luminance(background) + 0.05;
  return 1.05 / level >= level / 0.05 ? "#ffffff" : "#000000";
}

/**
 * Stable colour for a worktree's original branch name (not its slug).
 * It comes from a hash, so similar names get unrelated colours.
 * Changing the algorithm changes everyone's colours.
 */
export function worktreeColour(name: string): Colour {
  const hash = createHash("sha256").update(name, "utf8").digest();
  const hue = (hash.readUInt32BE(0) / 2 ** 32) * 360;
  // These ranges keep every colour away from grey, black and white.
  const saturation = 0.55 + (hash.readUInt8(4) / 255) * 0.3;
  const lightness = 0.35 + (hash.readUInt8(5) / 255) * 0.25;
  const background = hslToHex(hue, saturation, lightness);
  return { background, foreground: foregroundFor(background) };
}

/** "r;g;b" decimal, for ANSI 24-bit escape codes. */
export function ansiRgb(hex: string): string {
  return channels(hex).join(";");
}
