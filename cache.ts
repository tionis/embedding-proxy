import { db } from "./db";
import { createHash } from "crypto";

export function cacheKey(model: string, input: string): string {
  return createHash("sha256").update(model + "\x00" + input).digest("hex");
}

/**
 * The model part of a text cache key. Requests without `dimensions` keep the plain
 * model ID (so existing keys stay valid); with it, `<model>#dimensions=<n>`.
 */
export function keyModel(model: string, dimensions?: number): string {
  return dimensions === undefined ? model : `${model}#dimensions=${dimensions}`;
}

/** Bare OpenAI model names that OpenRouter serves under the `openai/` prefix. */
const MODEL_ALIASES: Record<string, string> = {
  "text-embedding-ada-002": "openai/text-embedding-ada-002",
  "text-embedding-3-small": "openai/text-embedding-3-small",
  "text-embedding-3-large": "openai/text-embedding-3-large",
};

/** The canonical model ID used upstream and in cache keys. */
export function canonicalModel(model: string): string {
  return MODEL_ALIASES[model] ?? model;
}

// Vectors are stored as their compact JSON array text, so a cache hit can be
// spliced into a response without being parsed and re-serialised.
export type CachedEmbedding = { json: string; tokens: number; model: string };

export const JSON_HEADERS = { "Content-Type": "application/json;charset=utf-8" };

export type EncodingFormat = "float" | "base64";

/** OpenAI-compatible encoding_format: undefined/null mean "float"; anything else unknown is null. */
export function parseEncodingFormat(value: unknown): EncodingFormat | null {
  if (value === undefined || value === null || value === "float") return "float";
  if (value === "base64") return "base64";
  return null;
}

/**
 * Render a vector as a JSON value for the requested format: the stored array text
 * as-is for "float", or a quoted base64 string of little-endian float32 for "base64".
 */
export function renderEmbedding(json: string, format: EncodingFormat, vector?: number[]): string {
  if (format === "float") return json;
  const f32 = Float32Array.from(vector ?? (JSON.parse(json) as number[]));
  return '"' + Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength).toString("base64") + '"';
}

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
      const rows = db.query<{ cache_key: string; embedding: string; tokens: number; model: string }, string[]>(
        `SELECT cache_key, embedding, tokens, model FROM embeddings_cache
         WHERE cache_key IN (${chunk.map(() => "?").join(", ")})`
      ).all(...chunk);
      for (const r of rows) found.set(r.cache_key, { json: r.embedding, tokens: r.tokens, model: r.model });
    }

    const hitKeys = [...found.keys()];
    for (let i = 0; i < hitKeys.length; i += CHUNK) {
      const chunk = hitKeys.slice(i, i + CHUNK);
      db.run(
        `INSERT INTO cache_hits (cache_key, hit_count, last_hit)
         VALUES ${chunk.map(() => "(?, ?, datetime('now'))").join(", ")}
         ON CONFLICT(cache_key) DO UPDATE SET
           hit_count = hit_count + excluded.hit_count,
           last_hit  = excluded.last_hit`,
        chunk.flatMap(k => [k, occurrences.get(k)!])
      );
    }
  })();

  return found;
}

/** Single-key lookup returning the parsed vector; records the hit. */
export function getCached(key: string): { embedding: number[]; tokens: number } | null {
  const hit = getCachedMany([key]).get(key);
  return hit ? { embedding: JSON.parse(hit.json), tokens: hit.tokens } : null;
}

/** `json` is the vector's JSON.stringify text, stored verbatim. */
export type CacheEntry = { key: string; model: string; json: string; tokens: number };

/**
 * Insert many entries in one transaction; existing keys are left untouched.
 * Each new entry also gets its cache_hits row (no hits yet), whose last_hit is
 * the entry's last use: storing counts as a use, so CACHE_MAX_ENTRIES evicts
 * entries nobody has used for longest, not the newest.
 */
export function putCachedMany(entries: CacheEntry[]): void {
  const insert = db.prepare(
    `INSERT INTO embeddings_cache (cache_key, model, embedding, tokens)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(cache_key) DO NOTHING`
  );
  const used = db.prepare(
    `INSERT INTO cache_hits (cache_key, hit_count, last_hit) VALUES (?, 0, datetime('now'))
     ON CONFLICT(cache_key) DO NOTHING`
  );
  db.transaction(() => {
    for (const e of entries) {
      if (insert.run(e.key, e.model, e.json, e.tokens).changes > 0) used.run(e.key);
    }
  })();
}

export function putCached(key: string, model: string, embedding: number[], tokens: number): void {
  putCachedMany([{ key, model, json: JSON.stringify(embedding), tokens }]);
}

/** Which of `keys` are cached, without reading vectors or counting hits. */
export function existingKeys(keys: string[]): Set<string> {
  const unique = [...new Set(keys)];
  const found = new Set<string>();
  for (let i = 0; i < unique.length; i += CHUNK) {
    const chunk = unique.slice(i, i + CHUNK);
    const rows = db.query<{ cache_key: string }, string[]>(
      `SELECT cache_key FROM embeddings_cache WHERE cache_key IN (${chunk.map(() => "?").join(", ")})`
    ).all(...chunk);
    for (const r of rows) found.add(r.cache_key);
  }
  return found;
}
