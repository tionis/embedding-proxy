import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { fetchEmbeddings, UpstreamError } from "../upstream";
import { vectorProblem } from "../vectors";
import { handleEmbeddings } from "../embeddings";
import { db } from "../db";
import { hashKey } from "../auth";
import { resetDb } from "./setup";

let savedFetch: typeof fetch;
beforeEach(() => { savedFetch = globalThis.fetch; resetDb(); });
afterEach(() => { globalThis.fetch = savedFetch; });

const respond = (body: unknown, init?: ResponseInit) => {
  globalThis.fetch = (async () =>
    typeof body === "string" ? new Response(body, init) : Response.json(body, init)) as unknown as typeof fetch;
};
const item = (index: number, embedding: unknown) => ({ index, embedding });

describe("vectorProblem", () => {
  test("accepts finite number arrays", () => {
    expect(vectorProblem([0.1, -2, 3e-8])).toBeNull();
    expect(vectorProblem([1, 2], 2)).toBeNull();
  });
  test("rejects everything else", () => {
    expect(vectorProblem("AAAA")).toMatch(/array/);
    expect(vectorProblem(42)).toMatch(/array/);
    expect(vectorProblem(null)).toMatch(/null/);
    expect(vectorProblem([])).toMatch(/empty/);
    expect(vectorProblem([1, null])).toMatch(/element 1/);
    expect(vectorProblem([1, "2"])).toMatch(/element 1/);
    expect(vectorProblem([1, Infinity])).toMatch(/element 1/);
    expect(vectorProblem([1, 2], 3)).toMatch(/3 dimensions/);
  });
});

describe("fetchEmbeddings validation", () => {
  test("returns vectors ordered by index", async () => {
    respond({ data: [item(1, [2]), item(0, [1])], usage: { total_tokens: 4, cost: 0.5 } });
    expect(await fetchEmbeddings("m", ["a", "b"])).toEqual({ embeddings: [[1], [2]], tokens: 4, cost_usd: 0.5 });
  });

  const bad: [string, unknown][] = [
    ["no data array", { error: { message: "No endpoints found" } }],
    ["fewer embeddings than inputs", { data: [item(0, [1])] }],
    ["more embeddings than inputs", { data: [item(0, [1]), item(1, [2]), item(2, [3])] }],
    ["a string embedding (e.g. base64)", { data: [item(0, "AAAA"), item(1, "AAAA")] }],
    ["a null element", { data: [item(0, [1, null]), item(1, [1, 2])] }],
    ["inconsistent dimensions", { data: [item(0, [1, 2]), item(1, [1])] }],
    ["a duplicate index", { data: [item(0, [1]), item(0, [2])] }],
    ["a missing index", { data: [{ embedding: [1] }, item(1, [2])] }],
  ];
  for (const [label, body] of bad) {
    test(`rejects ${label}`, async () => {
      respond(body);
      await expect(fetchEmbeddings("m", ["a", "b"])).rejects.toBeInstanceOf(UpstreamError);
    });
  }

  test("rejects a non-JSON 200", async () => {
    respond("<html>cloudflare</html>");
    await expect(fetchEmbeddings("m", ["a"])).rejects.toThrow(/non-JSON/);
  });

  test("wraps network errors", async () => {
    globalThis.fetch = (async () => { throw new TypeError("ECONNRESET"); }) as unknown as typeof fetch;
    await expect(fetchEmbeddings("m", ["a"])).rejects.toThrow(/unreachable.*ECONNRESET/);
  });
});

describe("malformed upstream data is never cached", () => {
  test("returns 502 and caches nothing", async () => {
    db.run("INSERT INTO api_keys (key_hash, key_prefix, name) VALUES (?, 'p', 't')", [hashKey("emb_v")]);
    respond({ data: [item(0, "AAAA"), item(1, [1])] });
    const res = await handleEmbeddings(new Request("http://x/v1/embeddings", {
      method: "POST",
      headers: { Authorization: "Bearer emb_v" },
      body: JSON.stringify({ model: "m", input: ["a", "b"] }),
    }));
    expect(res.status).toBe(502);
    expect(db.query("SELECT COUNT(*) AS n FROM embeddings_cache").get()).toEqual({ n: 0 });
  });
});
