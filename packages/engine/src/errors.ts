/** An error a route turns into the C7 ApiError body {error: {code, message}} with this HTTP status. */
export class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "HttpError";
    this.status = status;
    this.code = code;
  }
}

/** The order reached its call cap (C11, default 60): the card goes to needs_owner. */
export class BudgetExceeded extends Error {
  constructor(orderId: string, calls: number, cap: number) {
    super(`order ${orderId} reached its call cap (${calls}/${cap})`);
    this.name = "BudgetExceeded";
  }
}

/** The card's rate-limit waits reached rate_limit_wait_cap_ms (C5, default 6 h). */
export class RateLimitCap extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RateLimitCap";
  }
}

/** The run was superseded (delete_reupload decline) or the engine stopped. */
export class RunCancelled extends Error {
  constructor() {
    super("run cancelled");
    this.name = "RunCancelled";
  }
}
