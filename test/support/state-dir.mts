/** Runs `fn` with weka's state folder in `dir`. */
export async function withState<T>(
  dir: string,
  fn: () => Promise<T>,
): Promise<T> {
  const before = process.env["WEKA_STATE_DIR"];
  process.env["WEKA_STATE_DIR"] = dir;
  try {
    return await fn();
  } finally {
    if (before === undefined) delete process.env["WEKA_STATE_DIR"];
    else process.env["WEKA_STATE_DIR"] = before;
  }
}
