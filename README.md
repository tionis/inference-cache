# inference-cache

A caching proxy for model inference, with SQLite caching, API key management, and a web dashboard. Sits in front of [OpenRouter](https://openrouter.ai) for text embeddings, decision models (such as TypeSafe's Jev) and extraction models, and [immich-machine-learning](https://immich.app) runners for image/CLIP embeddings. Cached results are served instantly with no upstream call.

## Features

- **Drop-in OpenAI replacement** — compatible with any client that calls `/v1/embeddings` (Obsidian, LangChain, llama-index, etc.)
- **Decision models** — OpenRouter's Decisions API (`POST /api/alpha/decisions`) with each answer cached per question, so clients of that API only change their base URL and key
- **Extraction models** — OpenRouter's Extractions API (`POST /api/alpha/extractions`), cached per request
- **Immich CLIP support** — proxy `POST /ml/predict` to your own immich-machine-learning runners for image and text CLIP embeddings
- **Multi-runner pool** — configure multiple immich runners with `first-healthy` (immich default) or `round-robin` load balancing, backed by periodic `/ping` health checks
- **Persistent embedding cache** — SHA-256 keyed per model+input (or model+image bytes), stored in SQLite; cache hits are free and instant
- **Multi-tenant API keys** — issue scoped keys to different apps/users, each with an optional USD spend limit
- **Admin dashboard** — web UI with global stats, per-key breakdowns, cache hit rates, daily cost history, and cache management
- **OpenRouter backend** — supports all embedding models available on OpenRouter (`text-embedding-3-small`, `text-embedding-3-large`, `text-embedding-ada-002`, etc.)
- **CORS enabled** — works directly from browser-based clients

## Quick start

```bash
# Install dependencies
bun install

# Set required env vars
export ADMIN_KEY="your-secret-admin-key"
export OPENROUTER_API_KEY="sk-or-..."

# Run the server
bun run src/index.ts
```

Server starts on port `8080` by default. Open `http://localhost:8080/` for the admin dashboard.

## Environment variables

| Variable | Required | Default | Description |
|---|---|---|---|
| `ADMIN_KEY` | Yes | — | Bearer token for admin API and dashboard |
| `OPENROUTER_API_KEY` | Yes* | — | Your OpenRouter API key (*not needed if only using immich CLIP) |
| `IMMICH_ML_URLS` | No | — | Comma-separated list of immich-machine-learning runner base URLs |
| `IMMICH_ML_STRATEGY` | No | `first-healthy` | Runner selection: `first-healthy` or `round-robin` |
| `IMMICH_ML_HEALTH_INTERVAL` | No | `30` | Seconds between runner `/ping` health checks |
| `PORT` | No | `8080` | Port to listen on |
| `DB_PATH` | No | `./data.db` | Path to the SQLite database file |
| `OPENROUTER_APP_URL` | No | — | Sent to OpenRouter as `HTTP-Referer`, which its dashboard uses to attribute usage to this app |
| `OPENROUTER_TIMEOUT_MS` | No | `60000` | Timeout per OpenRouter attempt, in milliseconds |
| `SHUTDOWN_TIMEOUT_MS` | No | `9000` | On SIGTERM, how long to let in-flight requests finish before exiting. Keep it below the container stop timeout (10 s by default); raise both together if needed. |
| `REQUEST_RETENTION_DAYS` | No | — | Delete per-request log rows older than this many days. The daily totals behind the dashboard and budgets are kept. Unset keeps rows forever |
| `CACHE_MAX_ENTRIES` | No | — | Keep at most this many cached vectors, evicting the least recently used. Unset means no limit |
| `MANAGED_KEYS_FILE` | No | — | JSON file of API keys declared by SHA-256 hash, reconciled on startup (see [Managed keys](#managed-keys)) |

## API

All endpoints except the admin API require an API key issued via the admin panel or declared in `MANAGED_KEYS_FILE`:

```
Authorization: Bearer emb_<key>
```

The full reference is served by the proxy itself at `/docs.md` (Markdown) and `/openapi.json` (OpenAPI 3.1). Neither needs a key, and neither does `GET /health`, which answers `200 {"status":"ok"}` while the server is up and its database answers a query, and `503` otherwise.

### Errors

`/v1/*` endpoints return errors in the OpenAI format:

```json
{ "error": { "message": "OpenRouter rate limit: …", "type": "rate_limit_error", "code": "upstream_rate_limited" } }
```

| Status | `type` | `code` | Meaning |
|---|---|---|---|
| `400` | `invalid_request_error` | `null` | Malformed request (bad JSON, missing `model`, more than 2048 inputs, …) |
| `400` | `invalid_request_error` | `upstream_rejected_request` | OpenRouter rejected the request (input too long, unknown model, …); retrying won't help |
| `401` | `authentication_error` | `null` | Missing, unknown or disabled API key |
| `429` | `insufficient_quota` | `budget_exceeded` | The key's `budget_usd` is spent (cached inputs are still served) |
| `429` | `rate_limit_error` | `upstream_rate_limited` | OpenRouter rate limit; `Retry-After` is passed through |
| `502` | `upstream_error` | `upstream_error` | OpenRouter failed or returned malformed data (nothing is cached) |
| `503` | `insufficient_quota` | `upstream_credits_exhausted` | The proxy's OpenRouter credits are exhausted |
| `503` | `upstream_error` | `upstream_auth_failed` | OpenRouter rejected the proxy's own API key |
| `504` | `upstream_error` | `upstream_timeout` | OpenRouter did not answer within `OPENROUTER_TIMEOUT_MS` |
| `500` | `server_error` | `null` | Bug in the proxy (logged server-side) |

Network errors, 5xx and timeouts from OpenRouter are retried twice (after 250 ms and 1 s) before the client sees them. The decision and extraction APIs use OpenRouter's error format instead (see [Decision models](#decision-models-openrouter)). The admin API and `/ml/predict` use a plain `{"error": "message"}` body.

### Text embeddings (OpenRouter)

```
POST /v1/embeddings
POST /api/v1/embeddings
```

**Request** — as in the OpenAI API:

```json
{
  "model": "text-embedding-3-small",
  "input": ["first text", "second text"],
  "encoding_format": "float",
  "dimensions": 512
}
```

| Field | Description |
|---|---|
| `model` | Any OpenRouter embedding model ID. The bare OpenAI names `text-embedding-ada-002`, `text-embedding-3-small` and `text-embedding-3-large` are sent upstream (and cached) as their `openai/…` IDs, so both spellings share one cache entry. |
| `input` | A string or an array of up to 2048 strings. Token arrays are not supported. |
| `encoding_format` | `"float"` (default) or `"base64"`: each vector as base64 of little-endian float32, about 4× smaller. |
| `dimensions` | Optional positive integer, forwarded to OpenRouter for models that support shortened vectors. Vectors of different `dimensions` are cached separately. |

**Response** — the OpenAI format, with the requested `model` echoed back. Two extra headers say how the request was served: `X-Cache-Hits` (inputs served without an upstream call by this request) and `X-Cache-Misses` (inputs fetched from OpenRouter).

How a request is served:

1. Every input is looked up in the cache; repeated inputs are looked up and fetched once.
2. If another request is already fetching one of the missing inputs, this request waits for that result instead of paying for its own call.
3. The remaining misses go to OpenRouter in chunks of 256, at most 4 at a time. Each chunk is validated and cached as soon as it returns.
4. If a chunk fails, no new chunks start, and the error message says how many inputs were cached; a retry fetches only the rest. The cost of every successful chunk is recorded against the key either way.

### Model list

```
GET /v1/models
GET /api/v1/models
```

OpenRouter's model list, needing no key. Without a query it lists the models the proxy serves: OpenRouter's embedding models, its decision and extraction models, and the bare OpenAI names (`text-embedding-3-small`, …) the embeddings route maps onto `openai/…`. Each decision or extraction model's `endpoints` names its API (`/api/alpha/decisions` or `/api/alpha/extractions`), at the same path on the proxy. With a query string, such as `?output_modalities=decisions`, the answer is OpenRouter's for that query, its `400` for an unknown filter value included. Listings are kept for an hour, and the last one is served while OpenRouter can't be reached; without one that's a `502`.

### Cache API

Clients can hash their inputs locally and ask the cache directly, e.g. to sync embeddings between devices without re-sending text. Keys are hex SHA-256 digests:

| Input type | Hashed bytes |
|---|---|
| Text embedding | `keyModel + "\x00" + text`, where `keyModel` is the canonical model ID, or `<model>#dimensions=<n>` when `dimensions` was given |
| Image CLIP (visual) | `modelName + "\x00image\x00" + imageBytes` |
| Text CLIP (textual) | `modelName + "\x00" + text` |

**`POST /v1/cache/check`** — which keys are cached, without transferring vectors or counting hits. Up to 10,000 keys per request.

```json
{ "keys": ["a3f1c2…", "7bd094…"] }
→ { "cached": ["a3f1c2…"], "missing": ["7bd094…"] }
```

**`POST /v1/cache/lookup`** — the cached vectors themselves. Up to 999 keys per request; accepts `encoding_format` like `/v1/embeddings`. Served vectors are logged against the API key as cache hits.

```json
{ "keys": ["a3f1c2…", "7bd094…"], "encoding_format": "base64" }
→ { "hits": { "a3f1c2…": { "object": "embedding", "embedding": "…" } }, "misses": ["7bd094…"] }
```

A typical sync: hash every input, `check` in batches of 10,000, `lookup` the cached ones you don't have locally, and send the missing inputs to `/v1/embeddings`.

**The cache is shared by all API keys.** Any key can read any cached vector by its key, and can find out whether a given text has been embedded by anyone. That is the point when every key belongs to you; don't hand keys to people who must not learn what the others embed.

### Decision models (OpenRouter)

```
POST /api/alpha/decisions
POST /alpha/decisions
```

The same API as OpenRouter's [Decisions API](https://openrouter.ai/docs/guides/community/jev), at the same path: a client of it points its base URL at the proxy (`https://<proxy>/api` for `https://openrouter.ai/api`) and uses a proxy key instead of an OpenRouter key. The request (`model`, `state`, `questions`, optional `assets`, `provider`, `session_id`, `trace`, `user`, and the `X-Session-Id` header) is forwarded as it is, and the reply has OpenRouter's shape:

```json
{
  "model": "typesafe/jev-1.14",
  "state": { "listing": { "title": "Cheap watches", "description": "…" } },
  "questions": {
    "spam": { "type": "noul", "instructions": "Is `listing` spam?" },
    "category": { "type": "choice", "criteria": { "watches": "Watches", "other": "Anything else" } }
  }
}
```

How a request is served:

Up to 256 questions per request (the proxy's limit, since missing questions go upstream in one call).

1. **Each question is cached on its own.** Decision models answer the questions of a request independently, so an answer is keyed by the model, the request's context (`state`, `assets` and any field the proxy doesn't know, in case it changes the answer) and the question itself, not its ID. Renaming a question still hits the cache. Assets count by their content, not their names: the same picture under another name (TypeSafe's SDK makes up a new `<image:…>` name for every image object) is still a hit, while upstream gets the names as sent. `provider`, `session_id`, `trace` and `user` are forwarded but don't count.
2. **Only missing questions go upstream**, in one call. OpenRouter rejects assets nothing in a request refers to (a reference is the asset's key written in a string of `state`, `instructions` or `criteria`), so such a partial request carries only the assets the state or the questions sent refer to. A request sent whole is forwarded as it came.
3. **Concurrent requests share one call** for the same question, as for embeddings, and the [budget](#budget-enforcement) applies the same way.
4. **What isn't cached:** refusals (`"type": "refusal"`) are served but not kept, and aliases starting with `~` (such as `~typesafe/jev-latest`) are passed through uncached, since they move to new models. A request with `Cache-Control: no-cache` asks again and caches the new answer; `no-store` asks again and leaves the cache as it was.

Answers are validated before they are cached (a probability between 0 and 1, a choice and probabilities, a score, a box); question types the proxy doesn't know are passed through as given. A malformed answer fails the request with `502`, while the good answers of the same call are cached and its cost is recorded.

Decision models don't promise the same answer twice: probabilities vary slightly from run to run. A cached answer is one such run, served again.

**Response**: OpenRouter's reply as it came, fields the proxy doesn't know included, with `answers` under the request's question IDs. When the whole request was answered by one upstream call, `id`, `model`, `provider` and `usage` are OpenRouter's. Otherwise `id` is the proxy's own (`gen-dec-cache-…`, unknown to OpenRouter's generation lookup), `model` and `provider` are those that answered, and `usage` is what this request paid upstream (zero when everything was cached). `X-Cache-Hits` and `X-Cache-Misses` count questions.

**Errors** use OpenRouter's format, with the HTTP status as `code`. `metadata` carries the `type` and code from the [table above](#errors) as `type` and `proxy_code`:

```json
{ "error": { "code": 429, "message": "OpenRouter rate limit: …", "metadata": { "type": "rate_limit_error", "proxy_code": "upstream_rate_limited" } } }
```

#### TypeSafe's SDK (System One API)

```
POST /api/v1/systemone
POST /v1/systemone
```

TypeSafe's SDKs (`@typesafe-ai/sdk`, `typesafe-sdk`) call `POST /v1/systemone` under their base URL, which OpenRouter also serves. Point the SDK's `baseURL` / `base_url` (or `TYPESAFE_BASE_URL`) at `https://<proxy>/api` with a proxy key as the API key. The questions and answers are those of the Decisions API, served and cached the same way and in the same cache, and the request goes to OpenRouter's System One path. It accepts TypeSafe's bare model IDs: `jev-1.14` is cached as `typesafe/jev-1.14`, and `jev-latest` maps to the alias `~typesafe/jev-latest`, so it isn't cached; name a version to get caching.

The SDK compresses bodies of 1 KiB or more with zstd. The proxy accepts `Content-Encoding` `zstd`, `gzip`, `deflate` and `br` on all of its OpenRouter-style routes. Image assets come as the SDK's multipart form (a `request` part with the JSON, and a PNG or JPEG file part per image), which the proxy turns into OpenRouter's base64 `assets` before handling the request, on the decisions and extractions routes alike. The SDK's `models.list()` expects TypeSafe's model list and doesn't work against OpenRouter or the proxy.

Checked with `@typesafe-ai/sdk` 0.7.0 under Node. Under Bun that SDK version fails to read any response (`Body already used`), whatever the server, so run it on Node.

### Extraction models (OpenRouter)

```
POST /api/alpha/extractions
POST /alpha/extractions
```

OpenRouter's [Extractions API](https://openrouter.ai/docs/guides/community/extractions), at the same path and with the same request, reply and error format as there, the way [decision models](#decision-models-openrouter) are served: a `state` text (and/or `assets`) and named `fields` to pull out of it (`text`, `number`, `date`, `list`, `estimate`, `forecast`, …), one answer per field.

```json
{
  "model": "cloudflare/clairic",
  "state": "Ada Lovelace, 36, wrote the first program.",
  "fields": { "name": { "type": "text" }, "age": { "type": "number", "integer": true } }
}
```

The whole reply is cached per request, keyed by the model and everything in the request except `provider`, `session_id`, `trace` and `user`. Fields aren't cached one by one, unlike decision questions: they aren't documented as independent, and some providers read them together. A reply that lacks an answer for a requested field fails with `502` and isn't cached. Aliases starting with `~` and `Cache-Control` work as for decisions.

A reply fetched for the request is OpenRouter's as it came. One served from the cache has an id of the proxy's own (`gen-ext-cache-…`) and zero `usage`. `X-Cache-Hits` and `X-Cache-Misses` count the request (`1` or `0`), and it counts as one input in the statistics.

### Immich CLIP predict (image + text)

```
POST /ml/predict
```

Same multipart/form-data body format as the immich-machine-learning `/predict` endpoint. Configure runners via `IMMICH_ML_URLS`.

**Image embedding request:**

```bash
curl http://localhost:8080/ml/predict \
  -H "Authorization: Bearer emb_your_token" \
  -F 'entries={"clip":{"visual":{"modelName":"ViT-SO400M-16-SigLIP2-384__webli"}}}' \
  -F 'image=@/path/to/image.jpg'
```

**Text (CLIP textual) embedding request:**

```bash
curl http://localhost:8080/ml/predict \
  -H "Authorization: Bearer emb_your_token" \
  -F 'entries={"clip":{"textual":{"modelName":"ViT-SO400M-16-SigLIP2-384__webli"}}}' \
  -F 'text=a photo of a cat'
```

**Response** (from runner or cache):

```json
{ "clip": [0.0231, -0.0104, 0.0387, ...] }
```

Visual requests include `imageHeight` and `imageWidth` when served from the runner (not included on cache hits).

Requests with a single CLIP task are cached, and concurrent requests for the same input share one runner call. Anything else (e.g. facial recognition) is passed through to a runner uncached, so immich can use the proxy as its only ML endpoint.

The healthy runners are tried in strategy order. A runner that is unreachable, times out (30 s), answers 5xx or returns an unusable reply is marked down at once and the next one is tried; it rejoins after its next successful `/ping`. Replies are validated before caching.

**Error responses:**

| Code | Meaning |
|---|---|
| `401` | Missing or invalid API key |
| `400` | Malformed body (bad JSON in `entries`, missing fields), or a runner rejected the request (4xx, not retried on other runners) |
| `502` | Every runner failed or returned unusable data |
| `503` | No `IMMICH_ML_URLS` configured, or all runners unhealthy |
| `504` | The last runner tried timed out |

### Admin API

All admin endpoints require `Authorization: Bearer <ADMIN_KEY>`.

| Method | Path | Description |
|---|---|---|
| `GET` | `/admin/stats` | Usage totals, last 30 days and per model; cache summary; whether OpenRouter is configured; runner health; database size, free space and retention settings |
| `GET` | `/admin/tokens` | List all API keys with usage stats |
| `POST` | `/admin/tokens` | Create a new API key; returns `{id, key, prefix, name}` |
| `GET` | `/admin/tokens/:id` | Get a key with its totals, per-model breakdown and last 30 days |
| `PATCH` | `/admin/tokens/:id` | Update name, enabled status, or budget (`409` for managed keys) |
| `DELETE` | `/admin/tokens/:id` | Delete a key (cascades request history; `409` for managed keys) |
| `GET` | `/admin/cache` | Cache stats by model |
| `DELETE` | `/admin/cache` | Flush the entire embedding cache |
| `DELETE` | `/admin/cache?model=<id>` | Delete one model's entries (all `dimensions` variants) |
| `POST` | `/admin/cache/delete` | Delete the entries listed in `{"keys": [...]}` |
| `POST` | `/admin/maintenance` | Apply `REQUEST_RETENTION_DAYS` and `CACHE_MAX_ENTRIES` now instead of at the next hourly run; returns `{requests_pruned, cache_evicted}` |
| `POST` | `/admin/vacuum` | Compact the database file (SQLite `VACUUM`); returns `{before_bytes, after_bytes}`. Blocks other requests while it runs |

#### Create a key

```bash
curl -X POST http://localhost:8080/admin/tokens \
  -H "Authorization: Bearer $ADMIN_KEY" \
  -H "Content-Type: application/json" \
  -d '{"name": "my-app", "budget_usd": 5.00}'
```

`budget_usd` is optional. Omit it for an unlimited key. The raw key is only returned once at creation time.

## Managed keys

For deployments driven by configuration management (Ansible etc.), API keys can be declared in a file instead of being minted through the admin API. Set `MANAGED_KEYS_FILE` to the path of a JSON array:

```json
[
  { "name": "vulcan",   "key_sha256": "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08", "budget_usd": 5.0 },
  { "name": "notebook", "key_sha256": "60303ae22b998861bce3b28f33eec1be758a213c86c93c076dbe9f558c11c752" }
]
```

| Field | Type | Description |
|---|---|---|
| `name` | string, required | Unique, non-empty. Identifies the key across restarts. |
| `key_sha256` | string, required | SHA-256 of the full bearer token (e.g. `emb_…`), as 64 lowercase hex characters. The proxy never sees the plaintext. |
| `budget_usd` | number or null, optional | Spend limit in USD; omit or `null` for unlimited. |

Compute a hash with `printf %s "$KEY" | sha256sum`, or in Ansible with `key | trim | hash('sha256')`. Any string works as the key; the `emb_` prefix is only a convention.

On every startup the file is reconciled against the database, matching keys by `name`:

- a new name is inserted as an enabled managed key (its prefix is shown as `managed:<first 8 hex chars>`);
- an existing managed key gets the file's hash and budget and is re-enabled. Changing the hash rotates the key while keeping its history;
- a managed key whose name has left the file is **disabled, never deleted**, so its request history stays;
- keys created through the dashboard or admin API are never touched. A file entry whose name or hash collides with one of them is logged and skipped.

The file is validated strictly: invalid JSON, unknown fields, a malformed hash, a negative budget, or a duplicate name or hash makes the proxy log the problem and exit non-zero instead of running with a stale key set. An empty array is valid and disables every managed key. Restart the proxy after changing the file.

Managed keys appear in the admin API with `"managed": 1` and are read-only: `PATCH` and `DELETE` on them return `409 Conflict`, and the dashboard shows no edit controls for them.

## How caching works

Decision answers are cached per question, as described in [Decision models](#decision-models-openrouter). Each embedding is stored under the SHA-256 key described in [Cache API](#cache-api), so the same input always maps to the same entry, whichever client or device sends it. Cache hits cost nothing and never touch OpenRouter; misses are fetched, validated (one array of finite numbers per input, all the same length) and cached before the response is sent. Malformed upstream data is never cached.

Vectors are stored as little-endian float32, 4 bytes per dimension: a 4096-dimension vector takes 16 KB instead of about 85 KB as JSON text, and `base64` responses are those bytes as they are. Upstream vectors are float32 values to begin with, so nothing is lost; `float` responses print each value exactly, the same whether the vector was just fetched or came from the cache. Hit counts live in a separate table so that counting a hit doesn't rewrite the vector's row.

## Budget enforcement

If an API key has a `budget_usd` set, the proxy tracks cumulative upstream spend for that key. Once the budget is exceeded, further requests that require upstream calls return HTTP 429 (`insufficient_quota`). Requests that are fully served from cache, or by another request's in-flight fetch, always succeed, even over budget. Spend is recorded as soon as each upstream call returns, so it counts even if the request fails afterwards.

While a key's upstream call is in flight, its estimated cost (about four characters per token, at the average price paid for that model so far) counts against the key's budget, so parallel requests from a key near its limit can't all pass the check before the first is logged. A key can still go over its budget by the cost of the last request let through.

## Data model

SQLite database with these tables:

- **`api_keys`** — hashed key, name, enabled flag, optional USD budget, `managed` flag (declared in `MANAGED_KEYS_FILE`)
- **`requests`** — one row per API call: its kind (`embeddings`, `clip`, `decisions` or `extractions`), input count (texts, images, questions, or 1 for an extraction), cache hits, upstream tokens, cost in USD
- **`embeddings_cache`** — the actual cached vectors, as little-endian float32 BLOBs (JSON text before `user_version` 3; see [Converting the vector cache](#converting-the-vector-cache))
- **`results_cache`** — cached JSON results, an answer of a decision model or an extraction reply per row, with the dated model and provider that gave it
- **`cache_hits`** — hit count and last use per cache entry of either cache table (storing counts as a use), kept apart so counting a hit doesn't rewrite the vector's row; `CACHE_MAX_ENTRIES` evicts by last use
- **`usage_daily`** and **`cache_stats`** — running totals per key, model and day, and per cached model. SQLite triggers update them on every write; the dashboard and budget checks read them instead of scanning `requests` and `embeddings_cache`, so they stay instant as those grow

## Retention

Three tables grow without bound: `requests` gets a row per API call, `embeddings_cache` a vector (about 30 KB for 1536 dimensions) per distinct input, and `results_cache` an answer (a few hundred bytes) per distinct question or extraction request. Both limits are off by default:

- `REQUEST_RETENTION_DAYS` deletes old request rows. Nothing visible is lost: the dashboard, the per-key statistics and budgets read the daily totals in `usage_daily`, which are kept.
- `CACHE_MAX_ENTRIES` caps the cache, vectors and answers together. Entries are evicted least recently used first; an entry counts as used when it is stored and whenever it is served. Evicted inputs are fetched and paid for again when next requested.

Both run a few seconds after startup and then hourly, in small batches so requests keep being served, or at once via `POST /admin/maintenance`. Deleting rows leaves free pages inside the database file rather than shrinking it; the Cache page shows how much, and **Compact database** (`POST /admin/vacuum`) gives the space back. Compacting blocks every request while it runs (about 6 s for a 600 MB database) and needs free disk space about the size of the database.

## Converting the vector cache

Versions before float32 storage kept vectors as JSON text, about five times the size. The server doesn't read that format: on a database that still holds it, it exits at startup with a message pointing here. Convert it once, with the server stopped:

```bash
# Locally
DB_PATH=./data.db bun run convert-vectors

# With the container (stop the service first; same volume, same image)
podman run --rm -v /srv/embeddings:/data:Z ghcr.io/tionis/inference-cache:latest bun run /app/src/convert-vectors.ts
```

It converts every vector (entries whose text isn't a valid vector are dropped), then compacts the file. It refuses to run while anything else has the database open, and an interrupted run continues where it stopped. On a 5.5 GB database with 150,000 vectors it took 48 s to convert and 30 s to compact, ending at 1.3 GB; compacting needs free disk space about the database's size. A database without cached vectors needs no conversion.

## Docker

```bash
docker run -p 8080:8080 \
  -e ADMIN_KEY=your-secret \
  -e OPENROUTER_API_KEY=sk-or-... \
  -v /path/to/data:/data \
  inference-cache
```

Mount a volume at `/data` to persist the database across restarts.

- **Health check:** the image declares a `HEALTHCHECK` against `GET /health`, so `docker ps` and `podman ps` show whether the container is healthy. Images built locally with Podman need `podman build --format docker` to keep it; the published images have it.
- **User:** the proxy runs as the unprivileged `proxy` user, uid and gid 10001 (not the base image's `bun` user, uid 1000, which on hosts without user namespaces is usually a real login account). The entrypoint starts as root only to hand the database directory to that user if anything in it belongs to someone else, as volumes written by older images (which ran as root) do, and then drops root. It checks on every start. Give the host directory to `10001:10001`, or run with `--user 10001:10001` to skip that step.
- **Tags:** every push to `main` publishes `latest`, `main` and `sha-<commit>`; a `v1.2.3` tag also publishes `1.2.3`, `1.2` and `1`. Pin a version or a `sha-` tag to choose when to upgrade.
- **Stopping:** on SIGTERM the proxy finishes in-flight requests for up to `SHUTDOWN_TIMEOUT_MS` before exiting.

## Stack

- [Bun](https://bun.sh) — runtime, HTTP server, SQLite, bundler
- [OpenRouter](https://openrouter.ai) — upstream embedding provider
