import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import type { z } from "zod";
import { catalogueInfo, driverSearchGuidance, normalizedDriverTravel, searchDrivers, searchInput } from "./catalogue";
import { readDeviceRecords, registerDeviceTools, toolError, type Assets } from "./devices";
import { registerEngineeringTools } from "./engineering";
import { registerInverseDesignTools } from "./inverse-design";
import { registerPhysicsTools, result } from "./physics";
import { registerProjectTools } from "./projects";
import { registerRadiatorFinder } from "./radiator-finder";
import { registerTools, type RegisterTool } from "./register-tool";
import { registerSubwooferTools, subwooferGuidance } from "./subwoofers";

type Mode = Env["MCP_SUBWOOFER_BENCHMARK_MODE"];

/** Every tool's description, input schema and handler. They never change between requests. */
function defineTools(assets: Assets, mode: Mode) {
  const guided = !mode || mode === "guided";
  const definitions: ((register: RegisterTool) => void)[] = [];
  const registerTool: RegisterTool = (name, config, handler) => {
    definitions.push((register) => register(name, config, handler));
  };
  registerTool("search_drivers", {
    description: "Search the OpenISD driver catalogue and return all stored specs for each match. Supports ranking and hard filters using one-way travel and displacement. Use nextOffset to retrieve the next page."
      + (guided ? " " + driverSearchGuidance : ""),
    inputSchema: searchInput,
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async (input) => {
    const page = searchDrivers(input);
    const records = await readDeviceRecords(assets, page.drivers.map((row) => row.uuid));
    const drivers = [];
    for (const [index, row] of page.drivers.entries()) {
      const specs = records[index]?.specs.woofer;
      if (!specs) return toolError([`Driver specifications are unavailable for ${row.name} (${row.uuid}).`]);
      drivers.push({ ...row, specs, ...normalizedDriverTravel(row) });
    }
    return result({ ...page, drivers });
  });
  registerPhysicsTools(registerTool, guided);
  registerDeviceTools(registerTool, assets);
  registerEngineeringTools(registerTool);
  registerInverseDesignTools(registerTool);
  registerProjectTools(registerTool, assets);
  registerRadiatorFinder(registerTool, assets);
  if (mode !== "baseline") registerSubwooferTools(registerTool, assets, guided);
  return definitions;
}

const toolDefinitions = new WeakMap<Assets, Map<Mode, ReturnType<typeof defineTools>>>();

/** The definitions, built on the first request that needs them and reused after. */
function definedTools(assets: Assets, mode: Mode) {
  let byMode = toolDefinitions.get(assets);
  if (!byMode) toolDefinitions.set(assets, byMode = new Map());
  let definitions = byMode.get(mode);
  if (!definitions) byMode.set(mode, definitions = defineTools(assets, mode));
  return definitions;
}

/** Protocol revisions whose tool list is the plain `{ tools }` this file prepares; any other goes to the library. */
const preparedListRevisions = new Set(["2025-03-26", "2025-06-18", "2025-11-25"]);
const preparedLists = new WeakMap<Assets, Map<Mode, string>>();

/** The whole tool list as reply text. It is the same for every request, so it is made once: the registrar
 *  runs against a recorder in place of a server, and each tool states the input schema the library would list. */
function preparedToolList(assets: Assets, registrar: (server: McpServer) => RegisterTool, mode: Mode) {
  let byMode = preparedLists.get(assets);
  if (!byMode) preparedLists.set(assets, byMode = new Map());
  let text = byMode.get(mode);
  if (text === undefined) {
    const tools: object[] = [];
    const recorder = { registerTool(name: string, config: { description: string; inputSchema: z.ZodType; annotations: object }) {
      const listed = config.inputSchema["~standard"] as unknown as { jsonSchema: { input(options: { target: string }): object } };
      tools.push({ name, description: config.description,
        inputSchema: { type: "object", ...listed.jsonSchema.input({ target: "draft-2020-12" }) }, annotations: config.annotations });
    } };
    const register = registrar(recorder as unknown as McpServer);
    for (const define of definedTools(assets, mode)) define(register);
    byMode.set(mode, text = JSON.stringify({ tools }));
  }
  return text;
}

/** The reply to a plain tool-list request, or `null` when the library must answer: any doubt about the
 *  request (another method, a cursor, an origin or revision this does not recognise) leaves it to the library. */
async function preparedListReply(request: Request, allowed: readonly string[], list: () => string) {
  if (request.method !== "POST" || !(request.headers.get("Accept") ?? "").includes("application/json")) return null;
  const revision = request.headers.get("MCP-Protocol-Version");
  if (revision !== null && !preparedListRevisions.has(revision)) return null;
  if (!allowed.includes(new URL(request.url).hostname)) return null;
  const origin = request.headers.get("Origin");
  if (origin !== null && !(URL.canParse(origin) && allowed.includes(new URL(origin).hostname))) return null;
  let message: { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: Record<string, unknown> };
  try {
    message = await request.clone().json();
  } catch {
    return null;
  }
  const { id, params } = message;
  if (message.jsonrpc !== "2.0" || message.method !== "tools/list" || (typeof id !== "string" && typeof id !== "number")) return null;
  if (params !== undefined && (params === null || typeof params !== "object" || Object.keys(params).length > 0)) return null;
  return new Response(`{"jsonrpc":"2.0","id":${JSON.stringify(id)},"result":${list()}}`,
    { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
}

/** One server per request: a server holds one connection, so requests cannot share one. */
function createServer(assets: Assets, registrar: (server: McpServer) => RegisterTool, mode: Mode) {
  const guided = !mode || mode === "guided";
  const instructions = subwooferGuidance + " " + driverSearchGuidance;
  const server = new McpServer({ name: "openisd-acoustics-mcp", version: "0.2.0" }, guided ? { instructions } : undefined);
  const register = registrar(server);
  for (const define of definedTools(assets, mode)) define(register);
  if (guided) {
    server.registerPrompt("design_a_subwoofer", {
      title: "Design a subwoofer",
      description: "Guide a sealed, ported or passive-radiator design and check the limiting constraints.",
    }, () => ({
      messages: [{ role: "user", content: { type: "text", text: instructions } }],
    }));
  }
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
  MCP_SUBWOOFER_BENCHMARK_MODE?: "baseline" | "calculators" | "guided";
  /** Local runs only: work the tool list out afresh, as the release script and its test do. */
  MCP_FRESH_TOOL_LIST?: string;
  /** Local runs only: let the library answer the tool list, for the test that compares the two. */
  MCP_LIBRARY_TOOL_LIST?: string;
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
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(new URL(request.url).hostname);
  const mode = local ? env.MCP_SUBWOOFER_BENCHMARK_MODE : undefined;
  const register = local && env.MCP_FRESH_TOOL_LIST ? (server: McpServer) => registerTools(server, undefined, undefined, () => ({})) : registrar;
  if (!(local && (env.MCP_FRESH_TOOL_LIST || env.MCP_LIBRARY_TOOL_LIST)) && (!mode || mode === "guided")) {
    const prepared = await preparedListReply(request, allowed, () => preparedToolList(env.ASSETS, registrar, mode));
    if (prepared) return prepared;
  }
  const handleMcp = createMcpHandler(() => createServer(env.ASSETS, register, mode), {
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
