import { test, expect } from "bun:test";

const root = new URL("..", import.meta.url).pathname;

test("the Dockerfile uses the Bun version CI tests with", async () => {
  const pkg = await Bun.file(root + "package.json").json() as { packageManager?: string };
  const pinned = pkg.packageManager?.match(/^bun@(\d+\.\d+\.\d+)$/)?.[1];
  expect(pinned).toBeDefined();
  const dockerfile = await Bun.file(root + "Dockerfile").text();
  const base = dockerfile.match(/^FROM\s+\S*oven\/bun:(\S+?)-alpine/m)?.[1];
  expect(base).toBe(pinned!);
});
