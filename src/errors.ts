// OpenAI-compatible error bodies for the /v1/* API:
//   { "error": { "message": string, "type": string, "code": string | null } }

export type ErrorType =
  | "invalid_request_error"
  | "authentication_error"
  | "rate_limit_error"
  | "insufficient_quota"
  | "upstream_error"
  | "server_error";

function defaultType(status: number): ErrorType {
  if (status === 401 || status === 403) return "authentication_error";
  if (status === 429) return "rate_limit_error";
  if (status >= 500) return status === 500 ? "server_error" : "upstream_error";
  return "invalid_request_error";
}

/** An error that maps directly onto an API response. */
export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly type: ErrorType = defaultType(status),
    public readonly code: string | null = null,
    public readonly headers: Record<string, string> = {},
  ) {
    super(message);
    this.name = "ApiError";
  }

  toResponse(): Response {
    return Response.json(
      { error: { message: this.message, type: this.type, code: this.code } },
      { status: this.status, headers: this.headers },
    );
  }
}

export function apiError(
  status: number, message: string, type?: ErrorType, code: string | null = null, headers: Record<string, string> = {},
): Response {
  return new ApiError(status, message, type, code, headers).toResponse();
}

/** The guard() fallback for /v1/* routes. */
export function openaiInternalError(): Response {
  return apiError(500, "Internal server error", "server_error");
}

/**
 * OpenRouter-style error bodies for the decision API, which OpenRouter's clients parse:
 *   { "error": { "code": <HTTP status>, "message": string, "metadata": { "type", "proxy_code" } } }
 * `type` and `proxy_code` carry what the OpenAI-style body has as `type` and `code`.
 */
export function openRouterError(
  status: number, message: string, type: ErrorType = defaultType(status), code: string | null = null,
  headers: Record<string, string> = {},
): Response {
  return Response.json(
    { error: { code: status, message, metadata: { type, proxy_code: code } } },
    { status, headers },
  );
}

/** The guard() fallback for the decision API. */
export function openRouterInternalError(): Response {
  return openRouterError(500, "Internal server error", "server_error");
}
