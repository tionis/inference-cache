# TODO

Backend error handling and API review (2026-12-07). One commit per item or group.

## Error handling

- [x] Global error handler: JSON 500 with CORS and a server log line; turn off Bun development mode
- [x] OpenAI-style error bodies on `/v1/*`: `{"error": {"message", "type", "code"}}`
- [x] Validate upstream vectors before caching (array of finite numbers, expected count, consistent length); never cache bad data
- [x] Map upstream statuses: 400/413/422 → 400, 429 → 429 + `Retry-After`, 401/402/403 → 503, 5xx/network → 502, timeout → 504; trim upstream bodies to a message; log upstream failures
- [x] OpenRouter timeout (60 s) and retries (2, with backoff) on network errors and 5xx
- [x] Record upstream cost as soon as it is incurred, even if the request later fails

## Embeddings API

- [x] Cap inputs per request (2048, as OpenAI)
- [x] Deduplicate repeated inputs within a request
- [x] Split upstream misses into chunks; cache each chunk as it succeeds, so a failure costs only the failed chunk
- [x] Share one upstream call between concurrent requests for the same input (single-flight)
- [x] Support `dimensions` (forwarded upstream, part of the cache key)
- [x] Canonicalise bare OpenAI model names to `openai/…`, reading legacy cache entries under the bare name
- [x] `X-Cache-Hits` / `X-Cache-Misses` response headers (exposed to CORS)

## Cache API

- [x] `encoding_format` on `/v1/cache/lookup`
- [x] Log lookup hits against the API key
- [x] `POST /v1/cache/check`: keys-only existence check with a higher limit
- [x] Admin: delete cache entries by model or by key list

## Immich ML

- [x] Validate runner vectors before caching; non-JSON or malformed runner replies become 502
- [x] Runner failover: on network error, 5xx or timeout mark the runner down and retry the next healthy one
- [x] Pass non-CLIP tasks (e.g. facial recognition) through to the runners uncached

## Docs

- [x] `POST /admin/tokens` returns `id` as documented
- [x] Document that the cache is shared across API keys, and all the changes above (README, `/docs.md`, `/openapi.json`)

## Operations and dashboard (2026-12-07)

- [x] Finish in-flight requests on SIGTERM before exiting (`SHUTDOWN_TIMEOUT_MS`)
- [x] Running usage and cache totals so the dashboard and budget checks don't scan whole tables
- [x] Dashboard redesign: health in the top bar, daily cached/fetched chart, per-key pages, per-model cache deletion, no blanking on refresh
- [x] `/health` endpoint (database reachable) and a container `HEALTHCHECK`, so a broken `:latest` is noticed
- [x] Pin the Bun version in the Dockerfile and CI; versioned image tags (`v1.2.3` → `1.2.3`, `1.2`, `1`)
- [x] Bump GitHub Actions to versions that don't run on the deprecated Node 20
- [x] Budget overshoot: parallel requests all passed the check before any of them was logged; in-flight calls now reserve an estimate
- [x] Old deployment leftovers: `HTTP-Referer` named the old Sprites host (now `OPENROUTER_APP_URL`), `start.sh` removed
- [x] Constant-time admin key comparison; run the container as a non-root user
- [x] Retention: `REQUEST_RETENTION_DAYS` prunes old `requests` rows (totals stay in `usage_daily`), `CACHE_MAX_ENTRIES` evicts least recently used vectors, Compact database runs `VACUUM`
- [x] Store vectors as float32 BLOBs: about 5× smaller (5.5 GB → 1.3 GB at production scale) and base64 responses are the bytes as stored; converted offline with `convert-vectors.ts`. An earlier measurement (2048 × 1536 dims) suggested float responses would get 190× slower; Vulcan's real shape (32 × 4096 dims) costs 13 ms per batch, which is negligible

## Decision models and the rename to inference-cache (2026-12-13)

- [x] Rename the project to inference-cache (`emb_` key prefix kept; existing keys keep working)
- [x] Sources in `src/`, request kinds in `src/kinds/`
- [x] One request engine for every kind (single-flight, budget, chunked fetches, logging); CLIP gains single-flight
- [x] `kind` column on requests, usage and cache stats; dashboard shows it and speaks of cached results
- [x] OpenRouter Decisions API (`POST /api/alpha/decisions`), cached per question, OpenRouter's request, reply and error shapes
- [x] Check with a real call whether OpenRouter's `usage.cost` for decisions is USD: it is (281 input tokens × $0.042/M = $0.0000118 reported, 2026-12-13), so budgets are right
- [x] Pass OpenRouter's reply through whole (annotations and future fields); at most 256 questions per request
- [x] Requests with `assets` send only their missing questions: a reference is an asset's key in a string of `state`, `instructions` or `criteria`, and a partial request carries the assets those refer to
- [x] OpenRouter's Extractions API (`POST /api/alpha/extractions`), cached per request (fields aren't documented as independent)
- [x] Extraction `usage.cost` is USD too: 176 input tokens cost 0.0000176, OpenRouter's published $0.10/M for cloudflare/clairic (2026-12-13)
- [x] Checked live (2026-12-13): image references in `state` and `instructions`, and a partly cached request with its unused asset left out, are accepted by typesafe/jev-1.14
- [x] TypeSafe's SDK through the proxy: OpenRouter's System One API (`/api/v1/systemone`) shares the decisions cache, bare model IDs map to OpenRouter's, zstd/gzip bodies accepted. Checked with `@typesafe-ai/sdk` 0.7.0 on Node (on Bun that version can't read any response)
- [x] `/v1/models` is OpenRouter's list of the embedding, decision and extraction models the proxy serves, or its answer to a query such as `?output_modalities=decisions`
- [x] Dashboard: one daily chart per kind instead of adding texts, images, questions and extractions together
- [x] Images through TypeSafe's SDK: its multipart form becomes OpenRouter's base64 assets, and assets are cached by content, since the SDK names each image object randomly. Checked live with a 512×512 PNG on Node (TypeSafe refuses a 64×64 one: "Invalid image dimensions")

## Considered, not now

- LLM gateway (OpenAI chat completions first, Anthropic Messages later, several backends, full logging). Set aside 2026-12-13: OpenRouter already gives one API over many providers, per-key spending limits and activity logs, and NetBird covers the network side. Caching, the reason this proxy exists, doesn't pay for chat, and the new work (streaming, cancellation, timeouts during generation, prompt storage) shares little with the rest. Revisit for a concrete gap: a backend OpenRouter doesn't offer (e.g. a local model) behind the same keys and budgets, logs OpenRouter doesn't give (full prompts kept locally), or one budget and dashboard across embeddings, decisions and LLMs. Then build only that gap, starting with a narrow non-streaming pass-through.
