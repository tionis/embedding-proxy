import { db } from "./db";
import { apiError } from "./errors";
import { extractBearer, lookupApiKey, checkBudget } from "./auth";
import { fetchEmbeddings, upstreamConfigured, UpstreamError, type UpstreamResult } from "./upstream";
import { cacheKey, getCachedMany, putCachedMany, parseEncodingFormat, renderEmbedding, JSON_HEADERS } from "./cache";

/** Same limit as the OpenAI API. */
export const MAX_INPUTS = 2048;

/** Misses go upstream in chunks, a few at a time; mutable so tests can shrink them. */
export const embeddingOptions = { upstreamBatch: 256, concurrency: 4 };

/**
 * Run `task` over `items` with at most `limit` in flight. After the first failure
 * no new tasks start; running ones finish (their results are kept) and the first
 * error is rethrown.
 */
async function runLimited<T>(items: T[], limit: number, task: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  let failure: { err: unknown } | null = null;
  const worker = async () => {
    while (!failure && next < items.length) {
      const item = items[next++];
      try {
        await task(item);
      } catch (err) {
        failure ??= { err };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  if (failure) throw (failure as { err: unknown }).err;
}

function normalizeInput(input: unknown): string[] {
  if (typeof input === "string") return [input];
  if (Array.isArray(input) && input.every(x => typeof x === "string")) return input;
  throw new Error("input must be a string or an array of strings (token arrays are not supported)");
}

export async function handleEmbeddings(req: Request): Promise<Response> {
  // Auth
  const rawKey = extractBearer(req);
  if (!rawKey) return apiError(401, "Missing Authorization header");
  const apiKey = lookupApiKey(rawKey);
  if (!apiKey) return apiError(401, "Invalid or disabled API key");

  let body: { model?: string; input?: unknown; encoding_format?: string };
  try {
    body = await req.json();
  } catch {
    return apiError(400, "Invalid JSON body");
  }

  const model = body.model;
  if (!model) return apiError(400, "model is required");

  let inputs: string[];
  try {
    inputs = normalizeInput(body.input);
  } catch (e: any) {
    return apiError(400, e.message);
  }
  if (inputs.length === 0) return apiError(400, "input must not be empty");
  if (inputs.length > MAX_INPUTS) {
    return apiError(400, `input must contain at most ${MAX_INPUTS} items — split larger batches`);
  }

  const format = parseEncodingFormat(body.encoding_format);
  if (!format) return apiError(400, 'encoding_format must be "float" or "base64"');

  // One vector per distinct input; repeated inputs are looked up and fetched once.
  const keys = inputs.map(input => cacheKey(model, input));
  const cached = getCachedMany(keys);
  const missing = new Map<string, string>(); // cache key -> input text, first-occurrence order
  keys.forEach((k, i) => { if (!cached.has(k) && !missing.has(k)) missing.set(k, inputs[i]); });

  // Budget check — only matters if there are cache misses that need upstream
  if (missing.size > 0) {
    const budget = checkBudget(apiKey.id, apiKey.budget_usd);
    if (!budget.ok) {
      return apiError(
        429,
        `Upstream budget exceeded ($${budget.spent.toFixed(6)} spent / $${apiKey.budget_usd!.toFixed(2)} limit). ` +
        `Cached inputs are still served — retry with already-cached content.`,
        "insufficient_quota",
        "budget_exceeded",
      );
    }
    if (!upstreamConfigured()) return apiError(503, "No OPENROUTER_API_KEY configured");
  }

  // json: the vector's JSON array text (stored form); vector: parsed values, when at hand
  const fetched = new Map<string, { json: string; vector: number[]; tokens: number }>();
  let upstream_tokens = 0;
  let cost_usd = 0;
  let failure: UpstreamError | null = null;

  // Each chunk is cached and its cost counted as soon as it returns, and the request
  // is logged even if a later chunk fails, so nothing paid for is lost.
  try {
    const missKeys = [...missing.keys()];
    const chunks: string[][] = [];
    for (let i = 0; i < missKeys.length; i += embeddingOptions.upstreamBatch) {
      chunks.push(missKeys.slice(i, i + embeddingOptions.upstreamBatch));
    }
    await runLimited(chunks, embeddingOptions.concurrency, async (chunk) => {
      const upstream: UpstreamResult = await fetchEmbeddings(model, chunk.map(k => missing.get(k)!));
      upstream_tokens += upstream.tokens;
      cost_usd += upstream.cost_usd;
      // Distribute tokens evenly per cached entry (OpenRouter gives aggregate total)
      const tokensEach = Math.ceil(upstream.tokens / chunk.length);
      chunk.forEach((k, j) => {
        const vector = upstream.embeddings[j];
        fetched.set(k, { json: JSON.stringify(vector), vector, tokens: tokensEach });
      });
      putCachedMany(chunk.map(k => ({ key: k, model, json: fetched.get(k)!.json, tokens: tokensEach })));
    });
  } catch (e) {
    if (!(e instanceof UpstreamError)) throw e;
    failure = e;
  } finally {
    // Always log — cache hits included so we can track ratios over time.
    // Inputs neither cached nor fetched (after a failure) count as neither.
    const hits = keys.filter(k => cached.has(k)).length + (keys.filter(k => fetched.has(k)).length - fetched.size);
    db.run(
      `INSERT INTO requests (key_id, model, input_count, cache_hits, upstream_count, upstream_tokens, cost_usd)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [apiKey.id, model, inputs.length, hits, fetched.size, upstream_tokens, cost_usd]
    );
  }

  if (failure) {
    const e = failure;
    console.error(`OpenRouter call failed (model ${model}, ${missing.size} inputs): ${e.status} ${e.message}`);
    const partial = fetched.size > 0
      ? ` (${fetched.size} of ${missing.size} new inputs were embedded and cached; retrying fetches only the rest)`
      : "";
    return apiError(e.status, e.message + partial, e.type, e.code, e.retryAfter ? { "Retry-After": e.retryAfter } : {});
  }

  // Every input is either cached or fetched by now; repeats of a fetched input count as hits.
  const results = keys.map((k, index) => {
    const hit = cached.get(k);
    if (hit) return { index, json: hit.json, vector: undefined, tokens: hit.tokens };
    const f = fetched.get(k)!;
    return { index, json: f.json, vector: f.vector, tokens: f.tokens };
  });

  const totalTokens = results.reduce((s, r) => s + r.tokens, 0);

  // Built as a string so cached vectors are spliced in without being re-serialised.
  const data = results.map(r =>
    `{"object":"embedding","index":${r.index},"embedding":${renderEmbedding(r.json, format, r.vector)}}`
  );
  return new Response(
    `{"object":"list","data":[${data.join(",")}],"model":${JSON.stringify(model)},` +
    `"usage":{"prompt_tokens":${totalTokens},"total_tokens":${totalTokens}}}`,
    { headers: JSON_HEADERS },
  );
}

