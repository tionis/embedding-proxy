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
- [x] ~~Maybe: store vectors as float32 blobs~~ — measured and decided against (2048 × 1536-dim vectors): blobs are 5× smaller (6 KB vs 32 KB) and make `base64` responses 28× faster (43 ms vs 1.2 s), but `float` responses 190× slower (3.4 s vs 18 ms, because 17-digit number formatting replaces a string splice), and immich's `/ml/predict` needs the JSON text too. Lossless for OpenAI vectors (they are float32 values). Worth revisiting only if logs show clients mostly ask for `base64`; `CACHE_MAX_ENTRIES` and compaction now bound the size instead
