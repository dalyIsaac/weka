import { applyEdits, modify } from "jsonc-parser";

/** Sets `minimumVersion` in the text of a weka.json, keeping its comments and layout. */
export function setMinimumVersion(text: string, version: string): string {
  return applyEdits(text, modify(text, ["minimumVersion"], version, {}));
}
