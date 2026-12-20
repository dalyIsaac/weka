/** The value as a plain object, or an empty object when it isn't one. */
export function objectOrEmpty(value: unknown): Record<string, unknown> {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return { ...value };
  }
  return {};
}
