export class RouterError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public details?: unknown,
    public headers?: Record<string, string>,
  ) {
    super(message);
    this.name = "RouterError";
  }
}

export function errorBody(err: RouterError, requestId?: string) {
  return {
    error: {
      message: err.message,
      type: "tisr_error",
      code: err.code,
      details: err.details ?? null,
      request_id: requestId ?? null,
    },
  };
}

export function isBudgetError(value: unknown): value is { ok: false; code: string; message: string } {
  return Boolean(value && typeof value === "object" && (value as { ok?: boolean }).ok === false);
}
