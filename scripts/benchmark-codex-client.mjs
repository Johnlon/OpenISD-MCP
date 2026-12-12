import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

export function codexClient(url) {
  const proc = spawn("codex", ["app-server", "-c", `mcp_servers.openisd.url=${JSON.stringify(url)}`,
    "-c", "mcp_servers.openisd.required=true"], { stdio: ["pipe", "pipe", "pipe"] });
  const pending = new Map();
  const turns = new Map();
  let sequence = 0;
  let stderr = "";
  proc.stderr.setEncoding("utf8").on("data", (chunk) => { stderr = (stderr + chunk).slice(-2000); });
  createInterface({ input: proc.stdout }).on("line", (line) => {
    const message = JSON.parse(line);
    if (message.method && message.id !== undefined) {
      write({ id: message.id, error: { code: -32601, message: "Interactive client requests are unavailable in this benchmark." } });
    } else if (message.id !== undefined) {
      const entry = pending.get(message.id);
      if (!entry) return;
      pending.delete(message.id);
      clearTimeout(entry.timer);
      if (message.error) entry.reject(new Error(message.error.message));
      else entry.resolve(message.result);
    } else {
      turns.get(message.params?.threadId)?.(message);
    }
  });
  proc.on("exit", () => {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(`Codex app-server exited. ${stderr}`));
    }
    pending.clear();
  });

  function write(message) {
    if (!proc.stdin.destroyed) proc.stdin.write(JSON.stringify(message) + "\n");
  }

  function call(method, params) {
    return new Promise((resolve, reject) => {
      const id = ++sequence;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Codex app-server request timed out: ${method}`));
      }, 60_000);
      pending.set(id, { resolve, reject, timer });
      write({ method, id, params });
    });
  }

  async function initialize() {
    await call("initialize", { clientInfo: { name: "openisd-mcp-benchmark", version: "1" }, capabilities: null });
    write({ method: "initialized" });
  }

  async function thread(cwd, model) {
    const { thread } = await call("thread/start", {
      cwd, model, ephemeral: true, sandbox: "read-only", approvalPolicy: "never",
      config: { "model_reasoning_effort": "low", "mcp_servers.openisd.url": url,
        "mcp_servers.openisd.required": true },
      developerInstructions: "Use only the connected OpenISD MCP for engineering data and calculations. Do not use shell commands, local project files, web tools, or external apps.",
    });
    return thread.id;
  }

  async function turn(threadId, text) {
    let timer;
    const started = Date.now();
    const calls = [];
    const messages = [];
    const otherTools = [];
    const serviceErrors = [];
    const completed = new Promise((resolve) => {
      timer = setTimeout(() => resolve({ status: "timed_out" }), 125_000);
      turns.set(threadId, (event) => {
        if (event.method === "error") serviceErrors.push(event.params.error?.message ?? "Unknown Codex service error");
        if (event.method === "item/completed") {
          const item = event.params.item;
          if (item.type === "mcpToolCall" && item.server === "openisd") calls.push(item);
          else if (item.type === "agentMessage") messages.push(item.text);
          else if (["mcpToolCall", "commandExecution", "webSearch", "dynamicToolCall"].includes(item.type)) otherTools.push(item.type);
        }
        if (event.method === "turn/completed") resolve(event.params.turn);
      });
    });
    try {
      await call("turn/start", { threadId, input: [{ type: "text", text, text_elements: [] }] });
      const final = await completed;
      return { status: final.status, error: final.error ?? null, serviceErrors, calls, messages, otherTools,
        duration_ms: Date.now() - started };
    } finally {
      clearTimeout(timer);
      turns.delete(threadId);
    }
  }

  return { initialize, thread, turn, close: () => proc.kill() };
}
