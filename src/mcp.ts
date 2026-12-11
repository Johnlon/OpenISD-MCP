import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { catalogueInfo, searchDrivers, searchInput } from "./catalogue";
import { registerDeviceTools, type Assets } from "./devices";
import { registerEngineeringTools } from "./engineering";
import { registerPhysicsTools, result } from "./physics";
import { registerProjectTools } from "./projects";
import { registerRadiatorFinder } from "./radiator-finder";
import { registerTools, type RegisterTool } from "./register-tool";

function createServer(assets: Assets, registrar: (server: McpServer) => RegisterTool) {
  const server = new McpServer({ name: "openisd-acoustics-mcp", version: "0.1.0" });
  const registerTool = registrar(server);
  registerTool("search_drivers", {
    description: "Search the OpenISD driver catalogue. All supplied filters must match. Ranges are inclusive and exclude records missing the requested figure. Use nextOffset to retrieve the next page.",
    inputSchema: searchInput,
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, (input) => result(searchDrivers(input)));
  registerPhysicsTools(registerTool);
  registerDeviceTools(registerTool, assets);
  registerEngineeringTools(registerTool);
  registerProjectTools(registerTool, assets);
  registerRadiatorFinder(registerTool, assets);
  return server;
}

const hosts = ["mcp.openisd.app", "localhost", "127.0.0.1", "[::1]"];
const mcpOptions = {
  route: "/",
  corsOptions: false as const,
  responseMode: "json" as const,
};

export type WorkerContext = Parameters<ReturnType<typeof createMcpHandler>>[2];

export interface Env {
  ASSETS: Assets;
  MCP_PREVIEW_HOST?: string;
}

function wantsHelp(request: Request) {
  const acceptedTypes = (request.headers.get("Accept") ?? "").split(",").flatMap((range) => {
    const [type, ...parameters] = range.toLowerCase().split(";").map((part) => part.trim());
    return parameters.some((parameter) => /^q\s*=\s*0(?:\.0*)?$/.test(parameter)) ? [] : [type];
  });
  return acceptedTypes.includes("text/html") && !acceptedTypes.includes("text/event-stream");
}

type ProtocolHandler<Bindings extends Env> =
  (request: Request, env: Bindings, ctx: WorkerContext) => Promise<Response>;

export async function handleProtocol<Bindings extends Env>(
  request: Request,
  env: Bindings,
  ctx: WorkerContext,
  registrar = registerTools,
  onerror?: (error: unknown) => void,
) {
  const allowed = env.MCP_PREVIEW_HOST ? [...hosts, env.MCP_PREVIEW_HOST] : hosts;
  const handleMcp = createMcpHandler(() => createServer(env.ASSETS, registrar), {
    ...mcpOptions,
    allowedHostnames: allowed,
    allowedOriginHostnames: allowed,
    onerror,
  });
  return handleMcp(request, env, ctx);
}

export function createWorker<Bindings extends Env>(
  serveMcp: ProtocolHandler<Bindings>,
  extraRoute?: (path: string, request: Request, env: Bindings) => Promise<Response> | undefined,
) {
  return {
    async fetch(request: Request, env: Bindings, ctx: WorkerContext) {
      const path = new URL(request.url).pathname;
      if (path === "/") {
        if (request.method !== "GET" && request.method !== "HEAD") {
          return serveMcp(request, env, ctx);
        }
        const response = wantsHelp(request)
          ? await env.ASSETS.fetch(request)
          : await serveMcp(request, env, ctx);
        const negotiatedResponse = new Response(response.body, response);
        negotiatedResponse.headers.append("Vary", "Accept");
        return negotiatedResponse;
      }
      if (path === "/health") {
        if (request.method !== "GET" && request.method !== "HEAD") {
          return new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });
        }
        const headers = { "Content-Type": "application/json", "Cache-Control": "no-store" };
        const body = request.method === "HEAD" ? null : JSON.stringify({ status: "ok", ...catalogueInfo });
        return new Response(body, { headers });
      }
      return extraRoute?.(path, request, env) ?? env.ASSETS.fetch(request);
    },
  };
}
