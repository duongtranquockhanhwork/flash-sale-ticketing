/** An expected failure with a stable code the client can act on. */
export class AppError extends Error {
  readonly status: number;
  readonly code: string;
  /** Set when trying again later is the right thing to do. */
  readonly retryAfterMs: number | undefined;

  constructor(status: number, code: string, message: string, retryAfterMs?: number) {
    super(message);
    this.status = status;
    this.code = code;
    this.retryAfterMs = retryAfterMs;
  }
}
