const CODES = {
  400: "bad_request",
  401: "unauthorized",
  402: "payment_failed",
  403: "forbidden",
  404: "not_found",
  405: "method_not_allowed",
  409: "conflict",
  413: "payload_too_large",
  429: "too_many_requests",
  500: "internal_error",
  503: "service_unavailable",
} as const;

export type ErrorStatus = keyof typeof CODES;

export class ApiError extends Error {
  readonly status: ErrorStatus;
  readonly details?: unknown;
  constructor(status: ErrorStatus, message: string, details?: unknown) {
    super(message);
    this.status = status;
    this.details = details;
  }
  get body() {
    return { error: CODES[this.status], message: this.message, ...(this.details ? { details: this.details } : {}) };
  }
}

export const notFound = (what = "Resource") => new ApiError(404, `${what} was not found`);

/** Turns database and body-parser errors into API answers. */
export function toApiError(error: unknown): ApiError {
  if (error instanceof ApiError) return error;
  const { code, type, constraint, message } = error as { code?: string; type?: string; constraint?: string; message?: string };

  if (type === "entity.parse.failed") return new ApiError(400, "Request body is not valid JSON");
  if (type === "entity.too.large") return new ApiError(413, "Request body is too large");
  if (error instanceof URIError) return new ApiError(400, "The address is not valid");

  if (code === "23505") return new ApiError(409, "This value already exists", { constraint });
  if (code === "23503") return new ApiError(409, "Other records still use this record", { constraint });
  if (code === "55P03" || code === "40P01")
    return new ApiError(503, "The data is locked. Finish the open transaction in your SQL tool and try again");
  // Network (ECONNREFUSED, ETIMEDOUT ...), certificate, sign in to the database, or its pooler (XX000).
  if (/^(08|57P|28|3D000|XX000)/.test(code ?? "") || /^(E[A-Z_]+|[A-Z_]*CERT[A-Z_]*|[A-Z_]*SIGNATURE[A-Z_]*)$/.test(code ?? "") && !/^ERR_(?!TLS)/.test(code!) ||
      message?.includes("timeout") && message.includes("connect") || message?.includes("Connection terminated")) {
    console.error("Database:", code, message);
    return new ApiError(503, "The database is not reachable", code ? { code } : undefined);
  }

  console.error(error);
  return new ApiError(500, "Something went wrong on the server");
}
