// Writes src/tool-schemas.generated.ts: each tool's input schema exactly as a freshly worked-out tool list states it.
// Run after any change to a tool's inputs; the test suite fails when the file is out of date.
import { writeFile } from "node:fs/promises";
import { unstable_dev } from "wrangler";

export async function listTools(vars) {
  const worker = await unstable_dev("src/public-worker.ts", { config: "wrangler.public.jsonc", ip: "127.0.0.1", port: 0,
    logLevel: "error", vars, experimental: { disableExperimentalWarning: true, disableDevRegistry: true } });
  try {
    const response = await worker.fetch("http://127.0.0.1/", { method: "POST",
      headers: { accept: "application/json, text/event-stream", "content-type": "application/json", "mcp-protocol-version": "2025-11-25" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }) });
    const body = await response.text();
    const message = response.headers.get("content-type")?.startsWith("text/event-stream")
      ? body.split(/\r?\n/).find((line) => line.startsWith("data: ")).slice(6) : body;
    return JSON.parse(message).result.tools;
  } finally {
    await worker.stop();
  }
}

/** The file's whole text: the schemas as JSON, held in one string. */
export function storedForm(schemas) {
  return "// Made by scripts/build_tool_schemas.mjs. Do not edit.\nexport default " + JSON.stringify(JSON.stringify(schemas)) + ";\n";
}

export async function freshSchemas() {
  const tools = await listTools({ MCP_FRESH_TOOL_LIST: "1" });
  return Object.fromEntries(tools.map(({ name, inputSchema }) => [name, inputSchema]).sort(([a], [b]) => a < b ? -1 : 1));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  await writeFile("src/tool-schemas.generated.ts", storedForm(await freshSchemas()));
}
