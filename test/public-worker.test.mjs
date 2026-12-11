import assert from "node:assert/strict";
import { test } from "node:test";
import { unstable_dev } from "wrangler";

test("the standalone Worker serves browser help and MCP tools", async () => {
  const worker = await unstable_dev("src/public-worker.ts", {
    config: "wrangler.public.jsonc",
    ip: "127.0.0.1",
    port: 0,
    logLevel: "error",
    experimental: { disableExperimentalWarning: true, disableDevRegistry: true },
  });
  try {
    const help = await worker.fetch("/", { headers: { accept: "text/html" } });
    assert.match(await help.text(), /https:\/\/github\.com\/Johnlon\/OpenISD-MCP/);
    const response = await worker.fetch("http://127.0.0.1/", {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        "mcp-protocol-version": "2025-11-25",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    const body = await response.text();
    assert.equal(response.status, 200, body);
    const message = response.headers.get("content-type")?.startsWith("text/event-stream")
      ? body.split(/\r?\n/).find(line => line.startsWith("data: "))?.slice(6)
      : body;
    assert.ok(message, body);
    const { result } = JSON.parse(message);
    for (const name of ["search_drivers", "get_driver", "design_box", "sweep"]) {
      assert.ok(result.tools.some(tool => tool.name === name), name);
    }
    assert.equal((await worker.fetch("/stats")).status, 404);
  } finally {
    await worker.stop();
  }
});
