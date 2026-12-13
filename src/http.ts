// HTTP plumbing shared by the routes: CORS and a last-resort error guard.

export const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type, Content-Encoding, Cache-Control, X-Session-Id",
  "Access-Control-Expose-Headers": "Retry-After, X-Cache-Hits, X-Cache-Misses",
};

export function withCors(res: Response): Response {
  const headers = new Headers(res.headers);
  for (const [k, v] of Object.entries(CORS_HEADERS)) headers.set(k, v);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

export function preflight(): Response {
  return new Response(null, { status: 204, headers: CORS_HEADERS });
}

/** Body for an unexpected server error; never exposes the exception itself. */
export function internalErrorResponse(): Response {
  return Response.json({ error: "Internal server error" }, { status: 500 });
}

/**
 * Wrap a route handler: add CORS headers, and turn any thrown exception into a
 * logged JSON 500 (with CORS) instead of Bun's HTML error page.
 */
export function guard(
  handler: (req: Request) => Response | Promise<Response>,
  onError: () => Response = internalErrorResponse,
): (req: Request) => Promise<Response> {
  return async (req) => {
    try {
      return withCors(await handler(req));
    } catch (err) {
      console.error(`${req.method} ${new URL(req.url).pathname} failed:`, err);
      return withCors(onError());
    }
  };
}
