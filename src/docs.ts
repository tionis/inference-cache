// Serves GET /docs.md  — LLM/human-readable markdown API reference
// Serves GET /openapi.json — OpenAPI 3.1 spec for tooling integration

import readme from "../README.md" with { type: "text" };

export function handleDocs(): Response {
  return new Response(DOCS_MD, {
    headers: { "Content-Type": "text/markdown; charset=utf-8" },
  });
}

export function handleOpenApi(req: Request): Response {
  const url = new URL(req.url);
  const serverUrl = `${url.protocol}//${url.host}`;
  return Response.json(buildOpenApiSpec(serverUrl));
}

// ─── Markdown reference ────────────────────────────────────────────────────
// Built from the README's API sections, so the served reference cannot drift from it.

function section(text: string, from: string, to: string): string {
  const start = text.indexOf(from);
  const end = text.indexOf(to, start);
  if (start < 0 || end < 0) throw new Error(`README is missing the "${from}" or "${to}" heading`);
  return text.slice(start, end).trim();
}

export const DOCS_MD = `# inference-cache — API Reference

A caching proxy for model inference. Text embeddings, decision and extraction
models are forwarded to OpenRouter; image/text CLIP embeddings are forwarded to
immich-machine-learning runners. Results are cached in SQLite so identical inputs
never hit upstream twice.

${section(readme, "## Environment variables", "## Data model")}
`;

// ─── OpenAPI 3.1 spec ──────────────────────────────────────────────────────

function buildOpenApiSpec(serverUrl: string) {
  return {
    openapi: "3.1.0",
    info: {
      title: "inference-cache",
      version: "1.0.0",
      description:
        "Caching proxy for text embeddings (via OpenRouter) and image/text CLIP embeddings " +
        "(via immich-machine-learning runners). Identical inputs are served from SQLite cache " +
        "with no upstream call.",
    },
    servers: [{ url: serverUrl }],
    security: [{ bearerAuth: [] }],
    components: {
      securitySchemes: {
        bearerAuth: {
          type: "http",
          scheme: "bearer",
          description: "API key issued via the admin panel (emb_ prefix). Used for all embedding endpoints.",
        },
        adminAuth: {
          type: "http",
          scheme: "bearer",
          description: "Admin key (ADMIN_KEY env var). Used for all /admin/* endpoints.",
        },
      },
      schemas: {
        EmbeddingObject: {
          type: "object",
          properties: {
            object:    { type: "string", enum: ["embedding"] },
            index:     { type: "integer" },
            embedding: { oneOf: [{ type: "array", items: { type: "number" } }, { type: "string", description: "base64 of little-endian float32 (encoding_format: base64)" }] },
          },
          required: ["object", "index", "embedding"],
        },
        EmbeddingsResponse: {
          type: "object",
          properties: {
            object: { type: "string", enum: ["list"] },
            data:   { type: "array", items: { $ref: "#/components/schemas/EmbeddingObject" } },
            model:  { type: "string" },
            usage: {
              type: "object",
              properties: {
                prompt_tokens: { type: "integer" },
                total_tokens:  { type: "integer" },
              },
              required: ["prompt_tokens", "total_tokens"],
            },
          },
          required: ["object", "data", "model", "usage"],
        },
        ClipResponse: {
          type: "object",
          properties: {
            clip:        { type: "array", items: { type: "number" }, description: "CLIP embedding vector" },
            imageHeight: { type: "integer", description: "Original image height (visual only, omitted on cache hit)" },
            imageWidth:  { type: "integer", description: "Original image width (visual only, omitted on cache hit)" },
          },
          required: ["clip"],
        },
        ApiKey: {
          type: "object",
          properties: {
            id:         { type: "integer" },
            name:       { type: "string" },
            key_prefix: { type: "string" },
            enabled:    { type: "integer", enum: [0, 1] },
            budget_usd: { type: ["number", "null"], description: "null = unlimited" },
            managed:    { type: "integer", enum: [0, 1], description: "1 = declared in MANAGED_KEYS_FILE; read-only via the admin API" },
            created_at: { type: "string", format: "date-time" },
          },
          required: ["id", "name", "key_prefix", "enabled", "budget_usd", "managed", "created_at"],
        },
        Error: {
          type: "object",
          description: "Plain error body used by /ml/predict and /admin/*",
          properties: { error: { type: "string" } },
          required: ["error"],
        },
        OpenRouterError: {
          type: "object",
          description: "OpenRouter-style error body used by the decision and extraction APIs",
          properties: {
            error: {
              type: "object",
              properties: {
                code: { type: "integer", description: "The HTTP status" },
                message: { type: "string" },
                metadata: {
                  type: "object",
                  properties: {
                    type: { type: "string", description: "As in ApiError" },
                    proxy_code: { type: ["string", "null"], description: "As ApiError's code" },
                  },
                },
              },
              required: ["code", "message"],
            },
          },
          required: ["error"],
        },
        ApiError: {
          type: "object",
          description: "OpenAI-style error body used by /v1/*",
          properties: {
            error: {
              type: "object",
              properties: {
                message: { type: "string" },
                type: {
                  type: "string",
                  enum: ["invalid_request_error", "authentication_error", "rate_limit_error", "insufficient_quota", "upstream_error", "server_error"],
                },
                code: {
                  type: ["string", "null"],
                  examples: ["budget_exceeded", "upstream_rejected_request", "upstream_rate_limited", "upstream_credits_exhausted", "upstream_auth_failed", "upstream_timeout", "upstream_error"],
                },
              },
              required: ["message", "type", "code"],
            },
          },
          required: ["error"],
        },
      },
    },
    paths: {
      "/v1/embeddings": {
        post: embeddingsOperation(),
      },
      "/api/v1/embeddings": {
        post: { ...embeddingsOperation(), summary: "Text embeddings (alternate path)" },
      },
      "/api/alpha/decisions": {
        post: decisionsOperation(),
      },
      "/alpha/decisions": {
        post: { ...decisionsOperation(), summary: "Decision models (alternate path)" },
      },
      "/api/v1/systemone": {
        post: { ...decisionsOperation(), summary: "Decision models (TypeSafe System One API, for TypeSafe's SDK)",
          description: "TypeSafe's System One API as OpenRouter serves it: the Decisions API's questions and answers, " +
            "sharing its cache. Bare TypeSafe model IDs map onto OpenRouter's (jev-1.14 → typesafe/jev-1.14, " +
            "jev-latest → ~typesafe/jev-latest, not cached). Accepts Content-Encoding zstd, gzip, deflate, br; " +
            "TypeSafe's multipart form for image assets is turned into base64 assets.",
          tags: ["Decisions"] },
      },
      "/v1/systemone": {
        post: { ...decisionsOperation(), summary: "Decision models (TypeSafe System One API, alternate path)", tags: ["Decisions"] },
      },
      "/api/alpha/extractions": {
        post: extractionsOperation(),
      },
      "/alpha/extractions": {
        post: { ...extractionsOperation(), summary: "Extraction models (alternate path)" },
      },
      "/ml/predict": {
        post: {
          summary: "Immich CLIP predict (image or text)",
          description:
            "Proxy to immich-machine-learning runners. Same multipart/form-data body as the " +
            "immich /predict endpoint. Single-CLIP requests are cached per model+content, and concurrent " +
            "requests for the same input share one runner call; other tasks " +
            "(e.g. facial recognition) are passed through uncached. Failing runners are skipped. " +
            "Requires IMMICH_ML_URLS on the server.",
          tags: ["CLIP"],
          requestBody: {
            required: true,
            content: {
              "multipart/form-data": {
                schema: {
                  type: "object",
                  required: ["entries"],
                  properties: {
                    entries: {
                      type: "string",
                      description:
                        'JSON string. Visual: {"clip":{"visual":{"modelName":"ViT-SO400M-16-SigLIP2-384__webli"}}} ' +
                        '— Textual: {"clip":{"textual":{"modelName":"ViT-SO400M-16-SigLIP2-384__webli"}}}',
                      examples: {
                        visual:   { value: '{"clip":{"visual":{"modelName":"ViT-SO400M-16-SigLIP2-384__webli"}}}' },
                        textual:  { value: '{"clip":{"textual":{"modelName":"ViT-SO400M-16-SigLIP2-384__webli"}}}' },
                      },
                    },
                    image: {
                      type: "string",
                      format: "binary",
                      description: "Image file. Required for visual CLIP.",
                    },
                    text: {
                      type: "string",
                      description: "Plain text. Required for textual CLIP.",
                    },
                  },
                },
              },
            },
          },
          responses: {
            "200": {
              description: "CLIP embedding vector (and image dimensions when served from runner)",
              content: { "application/json": { schema: { $ref: "#/components/schemas/ClipResponse" } } },
            },
            "400": { description: "Malformed body or missing fields, or a runner rejected the request", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
            "401": { description: "Missing or invalid API key",       content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
            "502": { description: "Every runner failed or returned unusable data", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
            "503": { description: "No runners configured or all unhealthy", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
            "504": { description: "The last runner tried timed out",  content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          },
        },
      },
      "/v1/cache/lookup": {
        post: cacheLookupOperation(),
      },
      "/api/v1/cache/lookup": {
        post: { ...cacheLookupOperation(), summary: "Cache hydration lookup (alternate path)" },
      },
      "/v1/cache/check": {
        post: cacheCheckOperation(),
      },
      "/api/v1/cache/check": {
        post: { ...cacheCheckOperation(), summary: "Cache existence check (alternate path)" },
      },
      "/v1/models": {
        get: {
          summary: "List the models the proxy serves",
          description: "OpenRouter's model list. Without a query: its embedding models, its decision and extraction " +
            "models (each entry's `endpoints` names its API, at the same path on the proxy) and the bare OpenAI embedding " +
            "names the proxy accepts. With a query string (such as ?output_modalities=decisions): OpenRouter's answer " +
            "to it, refusals included. Kept for an hour; the last listing is served while OpenRouter is down. " +
            "Also at /api/v1/models.",
          tags: ["Text embeddings"],
          security: [],
          parameters: [
            { name: "output_modalities", in: "query", required: false, schema: { type: "string" },
              description: "Passed to OpenRouter, as is any other query parameter" },
          ],
          responses: {
            "200": {
              description: "Model list",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      object: { type: "string", enum: ["list"] },
                      data: {
                        type: "array",
                        items: {
                          type: "object",
                          properties: {
                            id:        { type: "string" },
                            name:      { type: "string" },
                            endpoints: { type: "array", items: { type: "string" }, description: "The API that serves it, e.g. /api/alpha/decisions" },
                          },
                          additionalProperties: true,
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
      "/admin/stats": {
        get: {
          summary: "Global usage and cache stats",
          tags: ["Admin"],
          security: [{ adminAuth: [] }],
          responses: { "200": { description: "Stats object" }, "401": { description: "Unauthorized" } },
        },
      },
      "/admin/tokens": {
        get: {
          summary: "List all API keys",
          tags: ["Admin"],
          security: [{ adminAuth: [] }],
          responses: { "200": { description: "Array of token objects with usage stats" }, "401": { description: "Unauthorized" } },
        },
        post: {
          summary: "Create an API key",
          tags: ["Admin"],
          security: [{ adminAuth: [] }],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["name"],
                  properties: {
                    name:       { type: "string" },
                    budget_usd: { type: "number", description: "Omit for unlimited" },
                  },
                },
              },
            },
          },
          responses: {
            "201": { description: "Created. Returns {id, key, prefix, name} — the raw key is shown once only." },
            "400": { description: "Missing name" },
            "401": { description: "Unauthorized" },
          },
        },
      },
      "/admin/tokens/{id}": {
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "integer" } }],
        get: {
          summary: "Get token detail with per-model breakdown",
          tags: ["Admin"],
          security: [{ adminAuth: [] }],
          responses: { "200": { description: "Token detail" }, "401": { description: "Unauthorized" }, "404": { description: "Not found" } },
        },
        patch: {
          summary: "Update a token",
          tags: ["Admin"],
          security: [{ adminAuth: [] }],
          requestBody: {
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    name:       { type: "string" },
                    enabled:    { type: "integer", enum: [0, 1] },
                    budget_usd: { type: ["number", "null"], description: "null = unlimited" },
                  },
                },
              },
            },
          },
          responses: { "200": { description: "Updated token" }, "401": { description: "Unauthorized" }, "404": { description: "Not found" }, "409": { description: "Key is managed by MANAGED_KEYS_FILE" } },
        },
        delete: {
          summary: "Delete a token and its request history",
          tags: ["Admin"],
          security: [{ adminAuth: [] }],
          responses: { "200": { description: "Deleted" }, "401": { description: "Unauthorized" }, "404": { description: "Not found" }, "409": { description: "Key is managed by MANAGED_KEYS_FILE" } },
        },
      },
      "/admin/cache": {
        get: {
          summary: "Cache stats grouped by model",
          tags: ["Admin"],
          security: [{ adminAuth: [] }],
          responses: { "200": { description: "Cache stats" }, "401": { description: "Unauthorized" } },
        },
        delete: {
          summary: "Purge cached embeddings: all of them, or one model's with ?model=",
          tags: ["Admin"],
          security: [{ adminAuth: [] }],
          parameters: [{
            name: "model", in: "query", required: false, schema: { type: "string" },
            description: "Only delete this model's entries (all dimensions variants). Omit to flush everything.",
          }],
          responses: { "200": { description: "{ deleted: N }" }, "401": { description: "Unauthorized" } },
        },
      },
      "/admin/cache/delete": {
        post: {
          summary: "Delete the listed cache entries",
          tags: ["Admin"],
          security: [{ adminAuth: [] }],
          requestBody: {
            required: true,
            content: { "application/json": { schema: {
              type: "object", required: ["keys"],
              properties: { keys: { type: "array", items: { type: "string" }, minItems: 1 } },
            } } },
          },
          responses: { "200": { description: "{ deleted: N }" }, "400": { description: "keys missing or invalid" }, "401": { description: "Unauthorized" } },
        },
      },
      "/admin/maintenance": {
        post: {
          summary: "Prune old request rows and evict over-limit cache entries now",
          description: "Applies REQUEST_RETENTION_DAYS and CACHE_MAX_ENTRIES, which otherwise run hourly. A no-op for limits that are not set.",
          tags: ["Admin"],
          security: [{ adminAuth: [] }],
          responses: { "200": { description: "{ requests_pruned: N, cache_evicted: N }" }, "401": { description: "Unauthorized" } },
        },
      },
      "/admin/vacuum": {
        post: {
          summary: "Compact the database file",
          description: "Runs SQLite VACUUM, giving back the space of deleted rows. Every other request waits until it finishes; needs free disk space about the database's size.",
          tags: ["Admin"],
          security: [{ adminAuth: [] }],
          responses: { "200": { description: "{ before_bytes: N, after_bytes: N }" }, "401": { description: "Unauthorized" } },
        },
      },
      "/health": {
        get: {
          summary: "Liveness check",
          description: "200 while the server is up and its database answers; 503 otherwise. No authentication.",
          tags: ["Meta"],
          security: [],
          responses: {
            "200": { description: "{ status: \"ok\" }", content: { "application/json": {} } },
            "503": { description: "{ status: \"error\" }: the database is unavailable", content: { "application/json": {} } },
          },
        },
      },
      "/docs.md": {
        get: {
          summary: "LLM-friendly markdown API reference",
          tags: ["Meta"],
          security: [],
          responses: { "200": { description: "Markdown document", content: { "text/markdown": {} } } },
        },
      },
      "/openapi.json": {
        get: {
          summary: "This OpenAPI spec",
          tags: ["Meta"],
          security: [],
          responses: { "200": { description: "OpenAPI 3.1 JSON", content: { "application/json": {} } } },
        },
      },
    },
  };
}

function cacheLookupOperation() {
  return {
    summary: "Cache hydration lookup",
    description:
      "Batch-query the cache by pre-computed SHA-256 cache keys. " +
      "Clients hash their inputs locally to check which are already cached before sending data over the wire. " +
      KEY_FORMAT + " Served vectors are logged against the API key as cache hits.",
    tags: ["Cache"],
    requestBody: {
      required: true,
      content: {
        "application/json": {
          schema: {
            type: "object",
            required: ["keys"],
            properties: {
              keys: {
                type: "array",
                items: { type: "string" },
                maxItems: 999,
                description: "Pre-computed hex SHA-256 cache keys. Max 999 per request — split larger batches client-side.",
                example: ["a3f1c2d4...", "7bd09400..."],
              },
              encoding_format: ENCODING_FORMAT,
            },
          },
        },
      },
    },
    responses: {
      "200": {
        description: "Hits and misses",
        content: {
          "application/json": {
            schema: {
              type: "object",
              properties: {
                hits: {
                  type: "object",
                  additionalProperties: {
                    type: "object",
                    properties: {
                      object:    { type: "string", enum: ["embedding"] },
                      embedding: EMBEDDING_VALUE,
                    },
                    required: ["object", "embedding"],
                  },
                  description: "Map of cache key → embedding for each hit",
                },
                misses: {
                  type: "array",
                  items: { type: "string" },
                  description: "Keys that were not found in the cache",
                },
              },
              required: ["hits", "misses"],
            },
          },
        },
      },
      "400": { description: "keys missing, not a non-empty array of strings, or too many; bad encoding_format", content: API_ERROR },
      "401": { description: "Missing or invalid API key", content: API_ERROR },
    },
  };
}

function cacheCheckOperation() {
  return {
    summary: "Cache existence check",
    description:
      "Which of the given cache keys are cached, without transferring vectors or counting hits. " +
      "Use it to find what still needs embedding before syncing. " + KEY_FORMAT,
    tags: ["Cache"],
    requestBody: {
      required: true,
      content: { "application/json": { schema: {
        type: "object", required: ["keys"],
        properties: { keys: { type: "array", items: { type: "string" }, maxItems: 10000, description: "Hex SHA-256 cache keys, at most 10,000" } },
      } } },
    },
    responses: {
      "200": {
        description: "Unique keys split into cached and missing, in request order",
        content: { "application/json": { schema: {
          type: "object", required: ["cached", "missing"],
          properties: {
            cached:  { type: "array", items: { type: "string" } },
            missing: { type: "array", items: { type: "string" } },
          },
        } } },
      },
      "400": { description: "keys missing, not a non-empty array of strings, or more than 10,000", content: API_ERROR },
      "401": { description: "Missing or invalid API key", content: API_ERROR },
    },
  };
}

function embeddingsOperation() {
  return {
    summary: "Text embeddings",
    description:
      "OpenAI-compatible embeddings endpoint backed by OpenRouter. Each distinct input is looked up in " +
      "the cache; misses are fetched in chunks of 256 (cached as each succeeds), and concurrent requests " +
      "for the same input share one upstream call.",
    tags: ["Text embeddings"],
    requestBody: {
      required: true,
      content: {
        "application/json": {
          schema: {
            type: "object",
            required: ["model", "input"],
            properties: {
              model:           { type: "string", example: "openai/text-embedding-3-small", description: "Bare OpenAI names are mapped to their openai/ IDs" },
              input:           { oneOf: [{ type: "string" }, { type: "array", items: { type: "string" }, minItems: 1, maxItems: 2048 }] },
              encoding_format: ENCODING_FORMAT,
              dimensions:      { type: "integer", minimum: 1, description: "Shortened output vectors, for models that support it; cached separately" },
            },
          },
        },
      },
    },
    responses: {
      "200": {
        description: "Embedding vectors in OpenAI format",
        headers: {
          "X-Cache-Hits":   { schema: { type: "integer" }, description: "Inputs served without an upstream call by this request" },
          "X-Cache-Misses": { schema: { type: "integer" }, description: "Inputs fetched from OpenRouter" },
        },
        content: { "application/json": { schema: { $ref: "#/components/schemas/EmbeddingsResponse" } } },
      },
      "400": { description: "Invalid request, or OpenRouter rejected it (code upstream_rejected_request)", content: API_ERROR },
      "401": { description: "Missing or invalid API key", content: API_ERROR },
      "429": {
        description: "Key budget exceeded (insufficient_quota / budget_exceeded; cache hits still work) or OpenRouter rate limit (rate_limit_error, with Retry-After)",
        headers: { "Retry-After": { schema: { type: "string" } } },
        content: API_ERROR,
      },
      "500": { description: "Internal error", content: API_ERROR },
      "502": { description: "OpenRouter failed or returned malformed data; nothing was cached", content: API_ERROR },
      "503": { description: "OPENROUTER_API_KEY not configured, or OpenRouter rejected the proxy's key or credits", content: API_ERROR },
      "504": { description: "OpenRouter did not answer in time", content: API_ERROR },
    },
  };
}

const API_ERROR = { "application/json": { schema: { $ref: "#/components/schemas/ApiError" } } };

const ENCODING_FORMAT = {
  type: "string", enum: ["float", "base64"], default: "float",
  description: "base64 = little-endian float32 bytes, base64-encoded (about 4x smaller)",
};

const EMBEDDING_VALUE = {
  oneOf: [
    { type: "array", items: { type: "number" } },
    { type: "string", description: "base64 of little-endian float32 (encoding_format: base64)" },
  ],
};

const KEY_FORMAT =
  "Keys are hex SHA-256 of: text embeddings — keyModel + '\\x00' + text, where keyModel is the canonical model ID, " +
  "or '<model>#dimensions=<n>' when dimensions was given; textual CLIP — modelName + '\\x00' + text; " +
  "visual CLIP — modelName + '\\x00image\\x00' + imageBytes.";

function decisionsOperation() {
  const error = { content: { "application/json": { schema: { $ref: "#/components/schemas/OpenRouterError" } } } };
  return {
    summary: "Decision models (OpenRouter Decisions API)",
    description:
      "OpenRouter's Decisions API (alpha), forwarded and cached per question: answers are keyed by the model, " +
      "the state, assets and unknown fields, and the question (not its ID). Only missing questions are sent " +
      "upstream, with the assets they or the state refer to. Refusals and ~aliases are not cached. " +
      "Cache-Control: no-cache asks again; no-store also leaves the cache unchanged. Errors use OpenRouter's format.",
    tags: ["Decisions"],
    parameters: [
      { name: "Cache-Control", in: "header", required: false, schema: { type: "string", enum: ["no-cache", "no-store"] } },
      { name: "X-Session-Id", in: "header", required: false, schema: { type: "string" }, description: "Forwarded to OpenRouter" },
    ],
    requestBody: {
      required: true,
      content: {
        "application/json": {
          schema: {
            type: "object",
            required: ["model", "state", "questions"],
            properties: {
              model: { type: "string", examples: ["typesafe/jev-1.14"] },
              state: { description: "The content to evaluate: a string, object or array" },
              questions: {
                type: "object",
                description: "Questions by ID. Each has a type (noul, choice, score, box, …) and optional instructions and criteria.",
                additionalProperties: {
                  type: "object", required: ["type"],
                  properties: { type: { type: "string" }, instructions: {}, criteria: {} },
                },
              },
              assets: { type: "object", description: "Images by name: {type: \"image\", format, data_base64}" },
              provider: { type: "object", description: "OpenRouter provider preferences; forwarded, not part of the cache key" },
              session_id: { type: "string" },
              trace: { type: "object" },
              user: { type: "string" },
            },
          },
        },
      },
    },
    responses: {
      "200": {
        description: "Answers by question ID. X-Cache-Hits and X-Cache-Misses count questions.",
        content: {
          "application/json": {
            schema: {
              type: "object",
              properties: {
                id: { type: "string", description: "OpenRouter's when one upstream call answered the whole request; else gen-dec-cache-…" },
                model: { type: "string", description: "The dated model that answered" },
                provider: { type: ["string", "null"] },
                answers: { type: "object", additionalProperties: { type: "object", required: ["type"] } },
                usage: { type: "object", description: "What this request paid upstream: input_tokens, output_tokens, cost" },
              },
            },
          },
        },
      },
      "400": { description: "Malformed request, or OpenRouter rejected it", ...error },
      "401": { description: "Missing or invalid API key", ...error },
      "429": { description: "Budget exceeded (proxy_code budget_exceeded) or OpenRouter rate limit", ...error },
      "502": { description: "OpenRouter failed or returned a malformed answer", ...error },
      "503": { description: "No OpenRouter key, credits exhausted or credentials rejected", ...error },
      "504": { description: "OpenRouter timed out", ...error },
    },
  };
}

function extractionsOperation() {
  const error = { content: { "application/json": { schema: { $ref: "#/components/schemas/OpenRouterError" } } } };
  return {
    summary: "Extraction models (OpenRouter Extractions API)",
    description:
      "OpenRouter's Extractions API (alpha), forwarded as it came and cached per request: the whole reply is " +
      "keyed by the model and the request without provider, session_id, trace and user. ~aliases are not " +
      "cached; Cache-Control: no-cache asks again, no-store also leaves the cache unchanged. Errors use OpenRouter's format.",
    tags: ["Extractions"],
    parameters: [
      { name: "Cache-Control", in: "header", required: false, schema: { type: "string", enum: ["no-cache", "no-store"] } },
      { name: "X-Session-Id", in: "header", required: false, schema: { type: "string" }, description: "Forwarded to OpenRouter" },
    ],
    requestBody: {
      required: true,
      content: {
        "application/json": {
          schema: {
            type: "object",
            required: ["model", "fields"],
            properties: {
              model: { type: "string", examples: ["cloudflare/clairic"] },
              state: { type: "string", description: "The text to extract from; may be empty when assets are given" },
              fields: {
                type: "object",
                description: "Fields by name. Each has a type (text, number, date, time, datetime, duration, list, estimate, forecast) and type-specific options.",
                additionalProperties: { type: "object", required: ["type"], properties: { type: { type: "string" }, instructions: { type: "string" } } },
              },
              assets: { type: "object", description: "Images or documents by name: {type, format, data_base64}" },
              reference_date: { type: "string", description: "YYYY-MM-DD; anchors dates written without a year" },
              provider: { type: "object", description: "OpenRouter provider preferences; forwarded, not part of the cache key" },
              session_id: { type: "string" },
              trace: { type: "object" },
              user: { type: "string" },
            },
          },
        },
      },
    },
    responses: {
      "200": {
        description: "One answer per field. X-Cache-Hits and X-Cache-Misses count the request.",
        content: {
          "application/json": {
            schema: {
              type: "object",
              properties: {
                id: { type: "string", description: "OpenRouter's when fetched for this request; gen-ext-cache-… when cached" },
                model: { type: "string" },
                provider: { type: ["string", "null"] },
                answers: { type: "object", additionalProperties: { type: "object", required: ["type"] } },
                truncated: { type: "boolean" },
                usage: { type: "object", description: "What this request paid upstream (zero when cached)" },
              },
            },
          },
        },
      },
      "400": { description: "Malformed request, or OpenRouter rejected it", ...error },
      "401": { description: "Missing or invalid API key", ...error },
      "429": { description: "Budget exceeded (proxy_code budget_exceeded) or OpenRouter rate limit", ...error },
      "502": { description: "OpenRouter failed or its reply lacks a field's answer", ...error },
      "503": { description: "No OpenRouter key, credits exhausted or credentials rejected", ...error },
      "504": { description: "OpenRouter timed out", ...error },
    },
  };
}
