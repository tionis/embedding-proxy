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
- [ ] `X-Cache-Hits` / `X-Cache-Misses` response headers (exposed to CORS)

## Cache API

- [ ] `encoding_format` on `/v1/cache/lookup`
- [ ] Log lookup hits against the API key
- [ ] `POST /v1/cache/check`: keys-only existence check with a higher limit
- [ ] Admin: delete cache entries by model or by key list

## Immich ML

- [ ] Validate runner vectors before caching; non-JSON or malformed runner replies become 502
- [ ] Runner failover: on network error, 5xx or timeout mark the runner down and retry the next healthy one
- [ ] Pass non-CLIP tasks (e.g. facial recognition) through to the runners uncached

## Docs

- [ ] `POST /admin/tokens` returns `id` as documented
- [ ] Document that the cache is shared across API keys, and all the changes above (README, `/docs.md`, `/openapi.json`)
