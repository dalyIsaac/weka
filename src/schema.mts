import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";

import {
  LOCAL_SCHEMA_PATH,
  UNSUPPORTED_DEVCONTAINER_PROPERTIES,
  configSchema,
} from "./config.mts";

const PACKAGE_NAME = "@dalyisaac/weka";

/** The versioned URL a published schema is served from (unpkg, jsDelivr). */
export function schemaUrl(version: string): string {
  return `https://unpkg.com/${PACKAGE_NAME}@${version}/schema.json`;
}

type Json = Record<string, unknown>;

function asRecord(value: unknown): Json {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError("expected a JSON object");
  }
  return Object.fromEntries(Object.entries(value));
}

const DEFINITIONS_PREFIX = "#/definitions/";
const EMBEDDED_PREFIX = "#/$defs/devcontainer/definitions/";

/** Re-points the devcontainer schema's internal references at where it is embedded. */
function embedDevcontainer(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(embedDevcontainer);
  if (typeof node !== "object" || node === null) return node;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node)) {
    if (key === "$ref") {
      if (typeof value !== "string" || !value.startsWith(DEFINITIONS_PREFIX)) {
        throw new Error(
          `unsupported $ref in the devcontainer schema: ${JSON.stringify(value)}`,
        );
      }
      out[key] = EMBEDDED_PREFIX + value.slice(DEFINITIONS_PREFIX.length);
    } else {
      out[key] = embedDevcontainer(value);
    }
  }
  return out;
}

/**
 * Builds the JSON Schema for weka.json from the config types, with the pinned
 * official devcontainer schema embedded for the `devcontainer` section.
 */
export function buildSchema(version: string, devcontainerSchema: Json): Json {
  const generated = z.toJSONSchema(configSchema, {
    target: "draft-2020-12",
    io: "input",
  }) as Json;
  const { $schema, ...rest } = generated;
  const properties = asRecord(rest["properties"]);
  const devcontainer = asRecord(properties["devcontainer"]);
  const {
    definitions,
    $schema: _ignored,
    allowComments: _comments,
    allowTrailingCommas: _commas,
    ...devcontainerRoot
  } = devcontainerSchema;
  return {
    $schema,
    $id: schemaUrl(version),
    title: "weka.json",
    allowComments: true,
    allowTrailingCommas: true,
    ...rest,
    properties: {
      ...properties,
      devcontainer: {
        description: devcontainer["description"] ?? "",
        $ref: "#/$defs/devcontainer",
      },
    },
    $defs: {
      devcontainer: embedDevcontainer({
        ...devcontainerRoot,
        definitions: removeUnsupported(definitions ?? {}),
      }),
    },
  };
}

/**
 * Removes the properties weka doesn't support, so editors flag them too.
 * Throws when one isn't found, so a schema update that moves it is noticed.
 */
function removeUnsupported(definitions: unknown): unknown {
  const copy = structuredClone(definitions);
  if (typeof copy !== "object" || copy === null) {
    throw new TypeError("the devcontainer schema has no definitions");
  }
  const removed = new Set<string>();
  for (const definition of Object.values(copy)) {
    const properties: unknown =
      typeof definition === "object" && definition !== null
        ? Reflect.get(definition, "properties")
        : undefined;
    if (typeof properties !== "object" || properties === null) continue;
    for (const key of Object.keys(UNSUPPORTED_DEVCONTAINER_PROPERTIES)) {
      if (Object.hasOwn(properties, key)) {
        Reflect.deleteProperty(properties, key);
        removed.add(key);
      }
    }
  }
  for (const key of Object.keys(UNSUPPORTED_DEVCONTAINER_PROPERTIES)) {
    if (!removed.has(key)) {
      throw new Error(
        `'${key}' isn't in the devcontainer schema; update UNSUPPORTED_DEVCONTAINER_PROPERTIES`,
      );
    }
  }
  return copy;
}

export function packagedSchemaPath(): URL {
  return new URL("../schema.json", import.meta.url);
}

export function readPackagedSchema(): string {
  return readFileSync(packagedSchemaPath(), "utf8");
}

/**
 * Writes this weka's schema to `<root>/.weka/schema.json`. Returns whether the
 * file changed: it is left alone when it is already up to date.
 */
export function installSchema(root: string): boolean {
  const target = join(root, LOCAL_SCHEMA_PATH);
  const content = readPackagedSchema();
  if (existsSync(target) && readFileSync(target, "utf8") === content) {
    return false;
  }
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content);
  return true;
}
