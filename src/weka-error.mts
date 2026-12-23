/**
 * A problem to tell the user about, rather than a bug. A custom CLI prints the
 * message alone, without a stack trace.
 */
export class WekaError extends Error {
  override name = "WekaError";
}

/** A program that `exec` ran failed or was interrupted. */
export class ExecError extends WekaError {
  override name = "ExecError";
  /** The program's exit code, or 128 plus the signal's number, as shells give it. */
  readonly exitCode: number;
  /** The signal that stopped it, if one did. */
  readonly signal: NodeJS.Signals | undefined;

  constructor(program: string, exitCode: number, signal?: NodeJS.Signals) {
    super(
      signal === undefined
        ? `${program} failed with exit code ${exitCode}`
        : `${program} was stopped by ${signal}`,
    );
    this.exitCode = exitCode;
    this.signal = signal;
  }
}
