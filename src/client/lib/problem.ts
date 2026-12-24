// API errors in the page's words. Kept apart from the fetch wrapper so logic
// that only classifies errors can be tested under the Node tsconfig too.

export class ApiError extends Error {
  /** 0 when Canary could not be reached at all. */
  readonly status: number;
  readonly code: string;
  readonly retryAfter?: number;
  constructor(status: number, code: string, message: string, retryAfter?: number) {
    super(message);
    this.status = status;
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

/** A failed call in the page's words: what went wrong, then what to do. */
export function problemText(error: unknown): string {
  if (!(error instanceof ApiError)) return "Something went wrong in this page. Reload it and try again.";
  if (error.status === 0) return "Canary could not be reached. Check the connection and try again.";
  if (error.code === "rate_limited") return `A test was sent less than 30 seconds ago. Try again in ${error.retryAfter ?? 30} s.`;
  if (error.code === "not_configured") return "This monitor has no channel. Add one on its edit page.";
  if (error.code === "delivery_failed" || error.code === "invalid_settings") return error.message;
  if (error.code === "not_found") return "This monitor no longer exists.";
  return `Canary answered ${error.status}: ${error.message}`;
}
