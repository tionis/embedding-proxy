import { db } from "./db";
import { apiError } from "./errors";
import { extractBearer, lookupApiKey, checkBudget } from "./auth";
import { fetchEmbeddings, upstreamConfigured, UpstreamError, type UpstreamResult } from "./upstream";
import { cacheKey, getCachedMany, putCachedMany, parseEncodingFormat, renderEmbedding, JSON_HEADERS } from "./cache";

function normalizeInput(input: unknown): string[] {
  if (typeof input === "string") return [input];
  if (Array.isArray(input)) return input.map(String);
  throw new Error("input must be a string or array of strings");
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

  const format = parseEncodingFormat(body.encoding_format);
  if (!format) return apiError(400, 'encoding_format must be "float" or "base64"');

  // Per-input cache lookup
  // json: the vector's JSON array text (stored form); vector: parsed values, when at hand
  const results: { index: number; json: string; vector?: number[]; tokens: number; hit: boolean }[] = [];
  const missIndices: number[] = [];

  const keys = inputs.map(input => cacheKey(model, input));
  const cachedByKey = getCachedMany(keys);
  for (let i = 0; i < inputs.length; i++) {
    const cached = cachedByKey.get(keys[i]);
    if (cached) {
      results.push({ index: i, json: cached.json, tokens: cached.tokens, hit: true });
    } else {
      missIndices.push(i);
    }
  }

  // Budget check — only matters if there are cache misses that need upstream
  if (missIndices.length > 0) {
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
  }

  // Fetch misses from upstream
  let upstream_tokens = 0;
  let cost_usd = 0;

  if (missIndices.length > 0) {
    if (!upstreamConfigured()) return apiError(503, "No OPENROUTER_API_KEY configured");

    const missInputs = missIndices.map(i => inputs[i]);
    let upstream: UpstreamResult;
    try {
      upstream = await fetchEmbeddings(model, missInputs);
    } catch (e) {
      if (!(e instanceof UpstreamError)) throw e;
      console.error(`OpenRouter call failed (model ${model}, ${missInputs.length} inputs): ${e.status} ${e.message}`);
      return apiError(e.status, e.message, e.type, e.code, e.retryAfter ? { "Retry-After": e.retryAfter } : {});
    }

    upstream_tokens = upstream.tokens;
    cost_usd = upstream.cost_usd;

    // Distribute tokens evenly per cached entry (OpenRouter gives aggregate total)
    const tokensEach = missInputs.length > 0 ? Math.ceil(upstream_tokens / missInputs.length) : 0;

    const fresh = missIndices.map((origIdx, j) => ({
      index: origIdx, json: JSON.stringify(upstream.embeddings[j]), vector: upstream.embeddings[j],
      tokens: tokensEach, hit: false,
    }));
    putCachedMany(fresh.map(r => ({ key: keys[r.index], model, json: r.json, tokens: r.tokens })));
    results.push(...fresh);
  }

  results.sort((a, b) => a.index - b.index);

  // Always log — cache hits included so we can track ratios over time
  db.run(
    `INSERT INTO requests (key_id, model, input_count, cache_hits, upstream_count, upstream_tokens, cost_usd)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      apiKey.id, model,
      inputs.length,
      results.filter(r => r.hit).length,
      missIndices.length,
      upstream_tokens,
      cost_usd,
    ]
  );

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

