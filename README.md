# embedding-proxy

An embedding proxy with SQLite caching, API key management, and a web dashboard. Sits in front of [OpenRouter](https://openrouter.ai) for text embeddings and [immich-machine-learning](https://immich.app) runners for image/CLIP embeddings. Cached results are served instantly with no upstream call.

## Features

- **Drop-in OpenAI replacement** — compatible with any client that calls `/v1/embeddings` (Obsidian, LangChain, llama-index, etc.)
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
bun run index.ts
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
| `MANAGED_KEYS_FILE` | No | — | JSON file of API keys declared by SHA-256 hash, reconciled on startup (see [Managed keys](#managed-keys)) |

## API

All endpoints require an API key issued via the admin panel:

```
Authorization: Bearer emb_<key>
```

### Text embeddings (OpenRouter)

```
POST /v1/embeddings
POST /api/v1/embeddings
```

**Request** — identical to the OpenAI API:

```json
{
  "model": "text-embedding-3-small",
  "input": "your text here"
}
```

`input` can be a string or an array of strings. Each input is looked up in the cache independently, so a batch request may be partially served from cache.

`encoding_format` may be `"float"` (the default) or `"base64"`, which returns each vector as base64-encoded little-endian float32, as in the OpenAI API. Base64 responses are about 4× smaller.

**Response** — identical to the OpenAI API format.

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

**Error responses:**

| Code | Meaning |
|---|---|
| `401` | Missing or invalid API key |
| `400` | Malformed body (bad JSON in `entries`, missing fields) |
| `502` | Runner returned an error |
| `503` | No `IMMICH_ML_URLS` configured, or all runners unhealthy |

### Admin API

All admin endpoints require `Authorization: Bearer <ADMIN_KEY>`.

| Method | Path | Description |
|---|---|---|
| `GET` | `/admin/stats` | Global usage stats + cache summary |
| `GET` | `/admin/tokens` | List all API keys with usage stats |
| `POST` | `/admin/tokens` | Create a new API key |
| `GET` | `/admin/tokens/:id` | Get a key with per-model breakdown |
| `PATCH` | `/admin/tokens/:id` | Update name, enabled status, or budget (`409` for managed keys) |
| `DELETE` | `/admin/tokens/:id` | Delete a key (cascades request history; `409` for managed keys) |
| `GET` | `/admin/cache` | Cache stats by model |
| `DELETE` | `/admin/cache` | Flush the entire embedding cache |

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

Each embedding is stored under `SHA-256(model + "\x00" + input_text)`. When a request arrives:

1. Every input string is looked up in the cache.
2. Cache hits are returned immediately (no upstream call, no cost).
3. Cache misses are batched and sent to OpenRouter.
4. Results from OpenRouter are written back to the cache before responding.

The response is always a correctly ordered, complete OpenAI-format embeddings list regardless of the cache hit/miss mix.

## Budget enforcement

If an API key has a `budget_usd` set, the proxy tracks cumulative upstream spend for that key. Once the budget is exceeded, further requests that require upstream calls return HTTP 429. Requests that are fully served from cache always succeed, even over budget.

## Data model

SQLite database with four tables:

- **`api_keys`** — hashed key, name, enabled flag, optional USD budget, `managed` flag (declared in `MANAGED_KEYS_FILE`)
- **`requests`** — one row per API call: input count, cache hits, upstream tokens, cost in USD
- **`embeddings_cache`** — the actual cached vectors, as compact JSON text
- **`cache_hits`** — hit count and last-hit time per cache entry, kept apart so counting a hit doesn't rewrite the vector's row

## Docker

```bash
docker run -p 8080:8080 \
  -e ADMIN_KEY=your-secret \
  -e OPENROUTER_API_KEY=sk-or-... \
  -v /path/to/data:/data \
  embedding-proxy
```

Mount a volume at `/data` to persist the database across restarts.

## Stack

- [Bun](https://bun.sh) — runtime, HTTP server, SQLite, bundler
- [OpenRouter](https://openrouter.ai) — upstream embedding provider
