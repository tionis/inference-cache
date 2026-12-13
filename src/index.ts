import { handleEmbeddings } from "./kinds/embeddings";
import { handleCacheLookup, handleCacheCheck } from "./cache-api";
import { handleMlPredict } from "./kinds/clip";
import { handleDecisions, handleSystemOne } from "./kinds/decisions";
import { handleExtractions } from "./kinds/extractions";
import { handleAdmin } from "./admin";
import { handleDocs, handleOpenApi } from "./docs";
import { strategy, runnerStatus } from "./runners";
import { applyManagedKeysFile } from "./managed-keys";
import { guard, preflight, internalErrorResponse, withCors } from "./http";
import { openaiInternalError, openRouterInternalError } from "./errors";
import { installShutdown } from "./shutdown";
import { handleHealth } from "./health";
import { startMaintenance } from "./maintenance";
import { db } from "./db";
import dashboard from "./dashboard.html";

const PORT = parseInt(process.env.PORT ?? "8080");
const ADMIN_KEY = process.env.ADMIN_KEY ?? "";

if (!ADMIN_KEY) {
  console.error("FATAL: ADMIN_KEY env var is required");
  process.exit(1);
}
if (!process.env.OPENROUTER_API_KEY) {
  console.warn("WARNING: OPENROUTER_API_KEY not set — upstream requests will fail");
}

// Declarative keys: refuse to start on an invalid file rather than run with a stale key set.
const MANAGED_KEYS_FILE = process.env.MANAGED_KEYS_FILE;
if (MANAGED_KEYS_FILE) {
  try {
    await applyManagedKeysFile(MANAGED_KEYS_FILE);
  } catch (err) {
    console.error(`FATAL: MANAGED_KEYS_FILE: ${(err as Error).message}`);
    process.exit(1);
  }
}

const server = Bun.serve({
  port: PORT,
  // Production mode: no HTML error overlay, minified dashboard bundle.
  development: false,
  routes: {
    // Admin dashboard UI
    "/":        dashboard,
    "/admin":   dashboard,

    // Models list (informational)
    "/v1/models":     { GET: () => modelsResponse(), OPTIONS: preflight },
    "/api/v1/models": { GET: () => modelsResponse(), OPTIONS: preflight },

    // Embeddings proxy (text, via OpenRouter)
    "/v1/embeddings":     { POST: guard(handleEmbeddings, openaiInternalError), OPTIONS: preflight },
    "/api/v1/embeddings": { POST: guard(handleEmbeddings, openaiInternalError), OPTIONS: preflight },

    // Decision and extraction models (via OpenRouter's alpha APIs), at OpenRouter's paths
    "/alpha/decisions":     { POST: guard(handleDecisions, openRouterInternalError), OPTIONS: preflight },
    "/api/alpha/decisions": { POST: guard(handleDecisions, openRouterInternalError), OPTIONS: preflight },
    // TypeSafe's System One API (the TypeSafe SDK's shape), as OpenRouter serves it
    "/v1/systemone":     { POST: guard(handleSystemOne, openRouterInternalError), OPTIONS: preflight },
    "/api/v1/systemone": { POST: guard(handleSystemOne, openRouterInternalError), OPTIONS: preflight },
    "/alpha/extractions":     { POST: guard(handleExtractions, openRouterInternalError), OPTIONS: preflight },
    "/api/alpha/extractions": { POST: guard(handleExtractions, openRouterInternalError), OPTIONS: preflight },

    // Cache hydration — query cached embeddings by pre-computed cache keys
    "/v1/cache/lookup":     { POST: guard(handleCacheLookup, openaiInternalError), OPTIONS: preflight },
    "/api/v1/cache/lookup": { POST: guard(handleCacheLookup, openaiInternalError), OPTIONS: preflight },

    // Existence check — which keys are cached, without the vectors
    "/v1/cache/check":     { POST: guard(handleCacheCheck, openaiInternalError), OPTIONS: preflight },
    "/api/v1/cache/check": { POST: guard(handleCacheCheck, openaiInternalError), OPTIONS: preflight },

    // Immich ML predict proxy (image/text CLIP, via immich-machine-learning runners)
    "/ml/predict": { POST: guard(handleMlPredict), OPTIONS: preflight },

    // Liveness, for container health checks
    "/health": { GET: () => handleHealth() },

    // API reference
    "/docs.md":      { GET: () => handleDocs() },
    "/openapi.json": { GET: (req) => handleOpenApi(req) },
  },

  // Admin API (dynamic paths — handled via fetch fallback)
  fetch: guard(async (req) => {
    if (req.method === "OPTIONS") return preflight();
    const path = new URL(req.url).pathname;
    if (path.startsWith("/admin/")) return handleAdmin(req, path);
    return Response.json({ error: "Not found" }, { status: 404 });
  }),

  // Last resort for anything that escapes a guard.
  error(err) {
    console.error("Unhandled server error:", err);
    return withCors(internalErrorResponse());
  },
});

installShutdown(server, db);
startMaintenance();

function modelsResponse() {
  return Response.json({
    object: "list",
    data: [
      { id: "text-embedding-ada-002",       object: "model" },
      { id: "text-embedding-3-small",        object: "model" },
      { id: "text-embedding-3-large",        object: "model" },
      { id: "openai/text-embedding-ada-002", object: "model" },
      { id: "openai/text-embedding-3-small", object: "model" },
      { id: "openai/text-embedding-3-large", object: "model" },
    ],
  });
}

console.log(`inference-cache running on port ${PORT}`);
console.log(`Dashboard:  http://localhost:${PORT}/`);
console.log(`Text API:   POST http://localhost:${PORT}/v1/embeddings`);
console.log(`Decisions:  POST http://localhost:${PORT}/api/alpha/decisions (TypeSafe SDK: /api/v1/systemone)`);
console.log(`Extraction: POST http://localhost:${PORT}/api/alpha/extractions`);
console.log(`ML predict: POST http://localhost:${PORT}/ml/predict`);

const runners = runnerStatus();
if (runners.length > 0) {
  console.log(`Immich runners (${strategy}): ${runners.map(r => r.url).join(", ")}`);
} else {
  console.log(`Immich runners: none configured (set IMMICH_ML_URLS)`);
}