/** An image a Dockerfile builds on. */
export interface BaseImage {
  image: string;
  /** From `--platform`, when it can be resolved. */
  platform?: string;
}

export interface BaseImages {
  images: BaseImage[];
  /** FROM references with variables that have no value here. */
  unresolved: string[];
}

/** The instructions, with comments removed and continued lines joined. */
function instructions(dockerfile: string): string[] {
  const escape = /^(?:\s*#\s*\w+\s*=.*\n)*?\s*#\s*escape\s*=\s*`/i.test(
    dockerfile,
  )
    ? "`"
    : "\\";
  const result: string[] = [];
  let pending = "";
  /** The delimiters of the here-documents being skipped. */
  let heredocs: string[] = [];
  for (const line of dockerfile.split(/\r?\n/)) {
    if (heredocs.length > 0) {
      if (line.trim() === heredocs[0]) heredocs = heredocs.slice(1);
      continue;
    }
    const trimmed = line.trim();
    // Comments and blank lines don't end a continued instruction.
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    if (trimmed.endsWith(escape)) {
      pending += line.trimEnd().slice(0, -1);
      continue;
    }
    const instruction = (pending + line).trim();
    pending = "";
    result.push(instruction);
    if (/^(RUN|COPY|ADD)\s/i.test(instruction)) {
      heredocs = [
        ...instruction.matchAll(/(?<!<)<<(?!<)-?\s*(["']?)([A-Za-z_]\w*)\1/g),
      ].map((match) => match[2]!);
    }
  }
  if (pending.trim() !== "") result.push(pending.trim());
  return result;
}

/** `text` with its variables replaced, or undefined when one has no value. */
function expand(
  text: string,
  values: ReadonlyMap<string, string>,
): string | undefined {
  let missing = false;
  const expanded = text.replace(
    /\$(?:\{([A-Za-z_]\w*)(?:(:?[-+])([^}]*))?\}|([A-Za-z_]\w*))/g,
    (
      _match,
      braced: string | undefined,
      operator: string | undefined,
      word: string | undefined,
      plain: string | undefined,
    ) => {
      const value = values.get(braced ?? plain ?? "");
      // With a colon, an empty value counts as unset.
      const set =
        value !== undefined && !(operator?.startsWith(":") && value === "");
      let result = value;
      if (operator?.endsWith("-") && !set) result = expand(word!, values);
      if (operator?.endsWith("+")) result = set ? expand(word!, values) : "";
      if (result === undefined) missing = true;
      return result ?? "";
    },
  );
  return missing || expanded.includes("${") ? undefined : expanded;
}

/** The words of an ARG instruction, keeping quoted spaces. */
function words(text: string): string[] {
  return text.match(/(?:[^\s"']|"[^"]*"|'[^']*')+/g) ?? [];
}

/** Sets the variables that an ARG instruction declares, from `text`, what follows the keyword. */
function declareArgs(
  text: string,
  args: Map<string, string>,
  buildArgs: Readonly<Record<string, string>>,
): void {
  for (const word of words(text)) {
    const [name = "", ...value] = word.split("=");
    const fallback =
      value.length === 0
        ? undefined
        : expand(value.join("=").replace(/^(["'])(.*)\1$/s, "$2"), args);
    const given = Object.hasOwn(buildArgs, name) ? buildArgs[name] : fallback;
    if (given === undefined) args.delete(name);
    else args.set(name, given);
  }
}

/** Reads what follows the keyword of a FROM instruction. Undefined when it names no image. */
function readFrom(
  rest: readonly string[],
  args: ReadonlyMap<string, string>,
):
  | {
      reference: string;
      /** Undefined when a variable in `reference` has no value. */
      base: BaseImage | undefined;
      stage: string | undefined;
    }
  | undefined {
  const [reference, as, name] = rest.filter((word) => !word.startsWith("--"));
  if (reference === undefined) return undefined;
  const stage = as?.toUpperCase() === "AS" ? name : undefined;
  const image = expand(reference, args);
  if (!image) return { reference, base: undefined, stage };
  const flag = rest.find((word) => word.startsWith("--platform="));
  const platform = expand(flag?.slice("--platform=".length) ?? "", args);
  return {
    reference,
    base: platform ? { image, platform } : { image },
    stage,
  };
}

/**
 * The images a Dockerfile's FROM lines pull: not its own earlier stages, nor
 * `scratch`. Variables take the values of the ARGs before the first FROM,
 * which `buildArgs` override.
 */
export function baseImages(
  dockerfile: string,
  buildArgs: Readonly<Record<string, string>> = {},
): BaseImages {
  const args = new Map<string, string>();
  const stages = new Set<string>();
  const images = new Map<string, BaseImage>();
  const unresolved = new Set<string>();
  let inStage = false;
  for (const instruction of instructions(dockerfile)) {
    const [keyword = "", ...rest] = instruction.split(/\s+/);
    if (keyword.toUpperCase() === "ARG" && !inStage) {
      declareArgs(instruction.slice(keyword.length), args, buildArgs);
    }
    if (keyword.toUpperCase() !== "FROM") continue;
    inStage = true;
    const from = readFrom(rest, args);
    if (from === undefined) continue;
    const { reference, base, stage } = from;
    if (base === undefined) {
      unresolved.add(reference);
    } else if (
      base.image !== "scratch" &&
      !stages.has(base.image.toLowerCase())
    ) {
      images.set(`${base.platform ?? ""} ${base.image}`, base);
    }
    if (stage !== undefined) stages.add(stage.toLowerCase());
  }
  return { images: [...images.values()], unresolved: [...unresolved] };
}
