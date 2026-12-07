import { expect, test } from "bun:test";

const boot = process.env.QA_BOOT === "1" ? test : test.skip;

boot("isolated Home Base boots, health hides the key, and MCP tools/list answers", async () => {
  const { startQa, containsKey, stopQa } = await import("./harness");
  const { catalogs } = await import("./adapter");
  const hb = await startQa();
  const health = await hb.app.request(new Request("http://127.0.0.1/api/health"));
  const text = await health.text();
  expect(health.status).toBe(200);
  expect(containsKey(text)).toBe(false);
  const cat = await catalogs();
  expect(Array.isArray(cat.http) || Array.isArray(cat.mcp)).toBe(true);
  await stopQa();
});
