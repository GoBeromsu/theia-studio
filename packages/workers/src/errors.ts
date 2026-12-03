// Every failure of WorkerAdapter.run is thrown (C3: "A failure is thrown, never returned"). A rate limit is not a
// failure: it is returned as WorkerRunResult.rateLimit (change 001).

export type WorkerErrorCode =
  | "request_rejected" // the request breaks C3 (strict-mode schema, missing denyRead, paths) and never reached a CLI
  | "sandbox_breach" // a self-check found an MCP, web, browser, computer or unrequested tool (fails closed)
  | "worker_failed" // claude is_error, codex error/turn.failed, a non-zero exit or no result
  | "output_invalid" // the structured output is missing or does not match outputSchema
  | "timeout" // timeoutMs elapsed; the whole process group was killed
  | "aborted" // the AbortSignal fired; the whole process group was killed
  | "unavailable"; // the CLI binary cannot be found or the sandbox cannot be mapped

export class WorkerError extends Error {
  readonly code: WorkerErrorCode;
  constructor(code: WorkerErrorCode, message: string) {
    super(message);
    this.name = "WorkerError";
    this.code = code;
  }
}

export const rejectRequest = (message: string) => new WorkerError("request_rejected", message);
export const sandboxBreach = (message: string) => new WorkerError("sandbox_breach", message);
export const workerFailed = (message: string) => new WorkerError("worker_failed", message);
export const outputInvalid = (message: string) => new WorkerError("output_invalid", message);

/** Bounded, single-line excerpt for error messages, so a CLI's output never floods a log. */
export function excerpt(text: string, max = 300): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}...` : flat;
}
