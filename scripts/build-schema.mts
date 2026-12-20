// Generates schema.json from the config types and the vendored devcontainer
// schema. With --check, fails when the committed schema is out of date.
import { readFileSync, writeFileSync } from "node:fs";

import { buildSchema } from "../src/schema.mts";
import { fail, readPackageField } from "./lib.mts";

const output = new URL("../schema.json", import.meta.url);
const devcontainer: Record<string, unknown> = JSON.parse(
  readFileSync(
    new URL("../schemas/devcontainer.schema.json", import.meta.url),
    "utf8",
  ),
);
const content = `${JSON.stringify(
  buildSchema(readPackageField("version"), devcontainer),
  null,
  2,
)}\n`;

if (process.argv.includes("--check")) {
  let current = "";
  try {
    current = readFileSync(output, "utf8");
  } catch {
    // Missing counts as out of date.
  }
  if (current !== content) {
    fail("build-schema", "schema.json is out of date; run npm run schema");
  }
  console.log("schema.json is up to date");
} else {
  writeFileSync(output, content);
  console.log("wrote schema.json");
}
