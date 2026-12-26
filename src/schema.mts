import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";

import {
  LOCAL_SCHEMA_PATH,
  OWNED_ENV_PATTERN,
  OWNED_RUN_ARGS,
  UNSUPPORTED_DEVCONTAINER_PROPERTIES,
  configSchema,
} from "./config.mts";
import { HARNESS_NAME_PATTERN } from "./harnesses.mts";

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
      // zod can't express this for an object that also names a property.
      harnesses: {
        ...asRecord(properties["harnesses"]),
        propertyNames: { pattern: HARNESS_NAME_PATTERN.source },
      },
      devcontainer: {
        description: devcontainer["description"] ?? "",
        $ref: "#/$defs/devcontainer",
      },
    },
    $defs: {
      devcontainer: embedDevcontainer({
        ...devcontainerRoot,
        definitions: describeVsCode(
          constrainOwnedFields(removeUnsupported(definitions ?? {})),
        ),
      }),
    },
  };
}

/** The `properties` object of each definition that has one. */
function* definitionProperties(definitions: object): Generator<object> {
  for (const definition of Object.values(definitions)) {
    const properties: unknown =
      typeof definition === "object" && definition !== null
        ? Reflect.get(definition, "properties")
        : undefined;
    if (typeof properties === "object" && properties !== null) yield properties;
  }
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
  for (const properties of definitionProperties(copy)) {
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

/**
 * Rejects the runArgs tokens and containerEnv keys weka owns (see
 * ownedFieldProblems), so editors and the JSON Schema flag them as well. Throws
 * when `runArgs` or `containerEnv` isn't found, so a schema update that moves
 * them is noticed.
 */
function constrainOwnedFields(definitions: unknown): unknown {
  const copy = structuredClone(definitions);
  if (typeof copy !== "object" || copy === null) {
    throw new TypeError("the devcontainer schema has no definitions");
  }
  const ownedRunArgs = {
    anyOf: OWNED_RUN_ARGS.flatMap(({ patterns }) =>
      patterns.map((pattern) => ({ pattern: pattern.source })),
    ),
  };
  let runArgsFound = false;
  let containerEnvFound = false;
  for (const properties of definitionProperties(copy)) {
    const runArgs: unknown = Reflect.get(properties, "runArgs");
    const items: unknown =
      typeof runArgs === "object" && runArgs !== null
        ? Reflect.get(runArgs, "items")
        : undefined;
    if (typeof items === "object" && items !== null) {
      Reflect.set(items, "not", ownedRunArgs);
      runArgsFound = true;
    }
    const containerEnv: unknown = Reflect.get(properties, "containerEnv");
    if (typeof containerEnv === "object" && containerEnv !== null) {
      Reflect.set(containerEnv, "propertyNames", {
        not: { pattern: OWNED_ENV_PATTERN.source },
      });
      containerEnvFound = true;
    }
  }
  if (!runArgsFound) {
    throw new Error(
      "'runArgs' isn't in the devcontainer schema; update constrainOwnedFields",
    );
  }
  if (!containerEnvFound) {
    throw new Error(
      "'containerEnv' isn't in the devcontainer schema; update constrainOwnedFields",
    );
  }
  return copy;
}

/** An extension ID, such as `publisher.name`, with an optional `-` or `@version`. */
const EXTENSION_PATTERN =
  "^-?[A-Za-z0-9][A-Za-z0-9-]*\\.[A-Za-z0-9][A-Za-z0-9_.-]*(@(prerelease|\\d+\\.\\d+\\.\\d+(-[A-Za-z0-9.-]+)?))?$";

/** The `customizations.vscode` object that VS Code reads. Other keys are allowed. */
const VSCODE_CUSTOMIZATIONS = {
  type: "object",
  description: "Configuration for VS Code.",
  properties: {
    extensions: {
      type: "array",
      description:
        "Extensions to install in the container. Start an ID with '-' to leave that extension out.",
      items: { type: "string", pattern: EXTENSION_PATTERN },
    },
    settings: {
      type: "object",
      description: "VS Code settings for the container.",
    },
    devPort: {
      type: "integer",
      description:
        "The port that VS Code uses to connect to its server in the container.",
    },
    mcp: {
      type: "object",
      description: "Model Context Protocol server configuration.",
    },
  },
};

/**
 * Describes `customizations.vscode`, which the devcontainer schema leaves to
 * VS Code, so editors can complete and check it. Throws when `customizations`
 * isn't found, so a schema update that moves it is noticed.
 */
function describeVsCode(definitions: unknown): unknown {
  const copy = structuredClone(definitions);
  if (typeof copy !== "object" || copy === null) {
    throw new TypeError("the devcontainer schema has no definitions");
  }
  let found = false;
  for (const properties of definitionProperties(copy)) {
    const customizations: unknown = Reflect.get(properties, "customizations");
    if (typeof customizations === "object" && customizations !== null) {
      Reflect.set(customizations, "properties", {
        vscode: VSCODE_CUSTOMIZATIONS,
      });
      found = true;
    }
  }
  if (!found) {
    throw new Error(
      "'customizations' isn't in the devcontainer schema; update describeVsCode",
    );
  }
  return copy;
}

function packagedSchemaPath(): URL {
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
