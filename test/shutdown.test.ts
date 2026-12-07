import { test, expect, afterEach } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

async function startServer(env: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), "ep-shutdown-"));
  dirs.push(dir);
  const port = 20000 + Math.floor(Math.random() * 20000);
  const proc = Bun.spawn(["bun", join(import.meta.dir, "fixtures/slow-upstream-server.ts")], {
    env: { ...process.env, DB_PATH: join(dir, "db"), PORT: String(port), ADMIN_KEY: "a", OPENROUTER_API_KEY: "x", ...env },
    stdout: "pipe", stderr: "pipe",
  });
  // Wait until it listens.
  const reader = proc.stdout.getReader();
  let out = "";
  while (!out.includes("running on port")) {
    const { value, done } = await reader.read();
    if (done) throw new Error("server exited early: " + out + await new Response(proc.stderr).text());
    out += new TextDecoder().decode(value);
  }
  reader.releaseLock();
  const request = fetch(`http://localhost:${port}/v1/embeddings`, {
    method: "POST",
    headers: { Authorization: "Bearer emb_shutdown" },
    body: JSON.stringify({ model: "m", input: "x" }),
  });
  return { proc, request, dbPath: join(dir, "db") };
}

function counts(dbPath: string) {
  const db = new Database(dbPath, { readonly: true });
  const n = (sql: string) => (db.query(sql).get() as { n: number }).n;
  const result = { cached: n("SELECT COUNT(*) n FROM embeddings_cache"), logged: n("SELECT COUNT(*) n FROM requests") };
  db.close();
  return result;
}

test("SIGTERM lets an in-flight request finish, cache and log before exiting", async () => {
  const { proc, request, dbPath } = await startServer({ UPSTREAM_DELAY_MS: "1000" });
  await Bun.sleep(200);
  proc.kill("SIGTERM");
  const res = await request;
  expect(res.status).toBe(200);
  expect(await proc.exited).toBe(0);
  expect(counts(dbPath)).toEqual({ cached: 1, logged: 1 });
}, 15000);

test("a request outlasting SHUTDOWN_TIMEOUT_MS is abandoned", async () => {
  const { proc, request } = await startServer({ UPSTREAM_DELAY_MS: "5000", SHUTDOWN_TIMEOUT_MS: "300" });
  const settled = request.then(() => "answered", () => "dropped");
  await Bun.sleep(200);
  const t = performance.now();
  proc.kill("SIGTERM");
  expect(await proc.exited).toBe(1);
  expect(performance.now() - t).toBeLessThan(3000);
  expect(await settled).toBe("dropped");
}, 15000);
