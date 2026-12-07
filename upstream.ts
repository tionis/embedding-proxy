// OpenRouter embeddings client. Everything it returns has been validated.
import { vectorProblem } from "./vectors";

const OPENROUTER_URL = "https://openrouter.ai/api/v1/embeddings";

export function upstreamConfigured(): boolean {
  return !!process.env.OPENROUTER_API_KEY;
}

export type UpstreamResult = {
  embeddings: number[][];
  tokens: number;
  cost_usd: number;
};

import type { ErrorType } from "./errors";

/** A failed upstream call, already mapped to what the client should see. */
export class UpstreamError extends Error {
  constructor(
    message: string,
    public readonly status = 502,
    public readonly type: ErrorType = "upstream_error",
    public readonly code: string | null = "upstream_error",
    public readonly retryAfter: string | null = null,
  ) {
    super(message);
    this.name = "UpstreamError";
  }
}

/** Pull a short human-readable message out of an upstream error body. */
export function upstreamMessage(text: string): string {
  try {
    const j = JSON.parse(text);
    const m = j?.error?.message ?? j?.message ?? j?.error;
    if (typeof m === "string" && m.trim()) return trim(m);
  } catch {}
  if (/^\s*</.test(text)) return "(HTML error page)";
  return trim(text) || "(empty body)";
}

function trim(s: string): string {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > 300 ? one.slice(0, 300) + "…" : one;
}

/**
 * Map an OpenRouter failure status to the client-facing error:
 * the caller's fault → 400, rate limits → 429, the proxy's own account → 503,
 * anything else upstream → 502.
 */
export function mapUpstreamStatus(status: number, message: string, retryAfter: string | null = null): UpstreamError {
  if (status === 400 || status === 404 || status === 413 || status === 422) {
    return new UpstreamError(`OpenRouter rejected the request: ${message}`, 400, "invalid_request_error", "upstream_rejected_request");
  }
  if (status === 429) {
    return new UpstreamError(`OpenRouter rate limit: ${message}`, 429, "rate_limit_error", "upstream_rate_limited", retryAfter);
  }
  if (status === 402) {
    return new UpstreamError(`The proxy's OpenRouter credits are exhausted: ${message}`, 503, "insufficient_quota", "upstream_credits_exhausted");
  }
  if (status === 401 || status === 403) {
    return new UpstreamError(`OpenRouter rejected the proxy's credentials: ${message}`, 503, "upstream_error", "upstream_auth_failed");
  }
  return new UpstreamError(`OpenRouter error ${status}: ${message}`, 502);
}

export async function fetchEmbeddings(model: string, inputs: string[]): Promise<UpstreamResult> {
  let res: Response;
  try {
    res = await fetch(OPENROUTER_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${process.env.OPENROUTER_API_KEY ?? ""}`,
        "HTTP-Referer": "https://embeddings-nuj.sprites.app",
      },
      body: JSON.stringify({ model, input: inputs }),
    });
  } catch (err) {
    throw new UpstreamError(`OpenRouter unreachable: ${(err as Error).message}`);
  }

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw mapUpstreamStatus(res.status, upstreamMessage(text), res.headers.get("retry-after"));
  }

  // OpenRouter reports cost in the body under usage.cost (USD) and as the x-openrouter-cost header.
  const headerCost = parseFloat(res.headers.get("x-openrouter-cost") ?? "0") || 0;

  let body: {
    data?: { embedding?: unknown; index?: unknown }[];
    usage?: { total_tokens?: number; cost?: number };
    error?: { message?: string; code?: unknown };
  };
  try {
    body = await res.json();
  } catch {
    throw new UpstreamError("OpenRouter returned a non-JSON response");
  }

  // OpenRouter may report a failure inside a 200 response.
  if (body?.error && !Array.isArray(body.data)) {
    const code = Number(body.error.code);
    throw mapUpstreamStatus(Number.isInteger(code) ? code : 502, upstreamMessage(JSON.stringify(body)));
  }

  const cost_usd = body?.usage?.cost ?? headerCost;
  const tokens = body?.usage?.total_tokens ?? 0;
  return { embeddings: parseData(body?.data, inputs.length), tokens, cost_usd };
}

/** Check the data array: one valid vector per input, indexed 0..n-1, all the same length. */
function parseData(data: unknown, count: number): number[][] {
  if (!Array.isArray(data)) throw new UpstreamError("OpenRouter response has no data array");
  if (data.length !== count) {
    throw new UpstreamError(`OpenRouter returned ${data.length} embeddings for ${count} inputs`);
  }
  const out: number[][] = new Array(count);
  let dim: number | undefined;
  for (const item of data) {
    const index = item?.index;
    if (!Number.isInteger(index) || index < 0 || index >= count || out[index] !== undefined) {
      throw new UpstreamError(`OpenRouter returned an invalid or duplicate index: ${JSON.stringify(index)}`);
    }
    const problem = vectorProblem(item.embedding, dim);
    if (problem) throw new UpstreamError(`OpenRouter returned a malformed embedding at index ${index}: ${problem}`);
    out[index] = item.embedding as number[];
    dim = out[index].length;
  }
  return out;
}
