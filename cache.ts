import { db } from "./db";
import { createHash } from "crypto";
import { extractBearer, lookupApiKey } from "./auth";

export function cacheKey(model: string, input: string): string {
  return createHash("sha256").update(model + "\x00" + input).digest("hex");
}

export type CachedEmbedding = { embedding: number[]; tokens: number };

// Keeps each IN (...) list well under SQLite's bound-parameter limit.
const CHUNK = 500;

/**
 * Look up many cache keys at once and record the hits, in one transaction.
 * A key listed n times counts as n hits, as if it were looked up n times.
 */
export function getCachedMany(keys: string[]): Map<string, CachedEmbedding> {
  const found = new Map<string, CachedEmbedding>();
  const occurrences = new Map<string, number>();
  for (const k of keys) occurrences.set(k, (occurrences.get(k) ?? 0) + 1);
  const unique = [...occurrences.keys()];
  if (unique.length === 0) return found;

  db.transaction(() => {
    for (let i = 0; i < unique.length; i += CHUNK) {
      const chunk = unique.slice(i, i + CHUNK);
      const rows = db.query<{ cache_key: string; embedding: string; tokens: number }, string[]>(
        `SELECT cache_key, embedding, tokens FROM embeddings_cache
         WHERE cache_key IN (${chunk.map(() => "?").join(", ")})`
      ).all(...chunk);
      for (const r of rows) found.set(r.cache_key, { embedding: JSON.parse(r.embedding), tokens: r.tokens });
    }

    // One UPDATE per distinct repeat count (almost always just n = 1).
    const byCount = new Map<number, string[]>();
    for (const k of found.keys()) {
      const n = occurrences.get(k)!;
      byCount.set(n, [...(byCount.get(n) ?? []), k]);
    }
    for (const [n, hitKeys] of byCount) {
      for (let i = 0; i < hitKeys.length; i += CHUNK) {
        const chunk = hitKeys.slice(i, i + CHUNK);
        db.run(
          `UPDATE embeddings_cache SET hit_count = hit_count + ?, last_hit = datetime('now')
           WHERE cache_key IN (${chunk.map(() => "?").join(", ")})`,
          [n, ...chunk]
        );
      }
    }
  })();

  return found;
}

export function getCached(key: string): CachedEmbedding | null {
  return getCachedMany([key]).get(key) ?? null;
}

export type CacheEntry = { key: string; model: string; embedding: number[]; tokens: number };

/** Insert many entries in one transaction; existing keys are left untouched. */
export function putCachedMany(entries: CacheEntry[]): void {
  const insert = db.prepare(
    `INSERT INTO embeddings_cache (cache_key, model, embedding, tokens)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(cache_key) DO NOTHING`
  );
  db.transaction(() => {
    for (const e of entries) insert.run(e.key, e.model, JSON.stringify(e.embedding), e.tokens);
  })();
}

export function putCached(key: string, model: string, embedding: number[], tokens: number): void {
  putCachedMany([{ key, model, embedding, tokens }]);
}

export async function handleCacheLookup(req: Request): Promise<Response> {
  const rawKey = extractBearer(req);
  if (!rawKey) return jsonErr("Missing Authorization header", 401);
  const apiKey = lookupApiKey(rawKey);
  if (!apiKey) return jsonErr("Invalid or disabled API key", 401);

  let body: { keys?: unknown };
  try {
    body = await req.json();
  } catch {
    return jsonErr("Invalid JSON body", 400);
  }

  if (!Array.isArray(body.keys) || body.keys.length === 0) {
    return jsonErr("keys must be a non-empty array of cache key strings", 400);
  }
  if (body.keys.length > 999) {
    return jsonErr("keys must contain at most 999 entries — split into smaller batches", 400);
  }
  const keys: string[] = body.keys.map(String);

  const placeholders = keys.map(() => "?").join(", ");
  const rows = db.query<{ cache_key: string; embedding: string }, string[]>(
    `SELECT cache_key, embedding FROM embeddings_cache WHERE cache_key IN (${placeholders})`
  ).all(...keys);

  // Bump hit counts for matched keys
  if (rows.length > 0) {
    const hitPlaceholders = rows.map(() => "?").join(", ");
    db.run(
      `UPDATE embeddings_cache SET hit_count = hit_count + 1, last_hit = datetime('now') WHERE cache_key IN (${hitPlaceholders})`,
      rows.map(r => r.cache_key)
    );
  }

  const hitMap = new Map(rows.map(r => [r.cache_key, JSON.parse(r.embedding) as number[]]));
  const hits: Record<string, { object: string; embedding: number[] }> = {};
  const misses: string[] = [];

  for (const key of keys) {
    const embedding = hitMap.get(key);
    if (embedding) {
      hits[key] = { object: "embedding", embedding };
    } else {
      misses.push(key);
    }
  }

  return Response.json({ hits, misses });
}

function jsonErr(message: string, status: number): Response {
  return Response.json({ error: message }, { status });
}
