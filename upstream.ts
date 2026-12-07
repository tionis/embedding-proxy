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

/** A failed upstream call, already mapped to the status the client should see. */
export class UpstreamError extends Error {
  constructor(message: string, public readonly status = 502) {
    super(message);
    this.name = "UpstreamError";
  }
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
    const text = await res.text();
    throw new UpstreamError(`OpenRouter ${res.status}: ${text}`);
  }

  // OpenRouter reports cost in the body under usage.cost (USD) and as the x-openrouter-cost header.
  const headerCost = parseFloat(res.headers.get("x-openrouter-cost") ?? "0") || 0;

  let body: {
    data?: { embedding?: unknown; index?: unknown }[];
    usage?: { total_tokens?: number; cost?: number };
  };
  try {
    body = await res.json();
  } catch {
    throw new UpstreamError("OpenRouter returned a non-JSON response");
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
