import type { CallToolResult, McpServer, StandardSchemaWithJSON, ToolAnnotations, ToolCallback } from "@modelcontextprotocol/server";
import type { z } from "zod";
import listedSchemas from "./tool-schemas.generated.ts";

/** Each tool's input schema as the tool list states it, made at release by scripts/build_tool_schemas.mjs.
 *  The list is the same for every request, so it is not worked out again for each one. */
type ListedSchemas = Readonly<Record<string, object | undefined>>;
let parsedSchemas: ListedSchemas | undefined;
/** The file holds the schemas as one string, so starting the server does not build them; they are parsed
 *  when a tool list first needs them. */
export const prebuiltSchemas = (): ListedSchemas => parsedSchemas ??= JSON.parse(listedSchemas);

/** `schema` as the server registers it: it checks input exactly as before, and states its listed form from
 *  `listed` when that holds one. */
function withListedForm<Input extends z.ZodType>(schema: Input, listed: () => object | undefined): Input {
  const standard = schema?.["~standard"];
  if (!standard) return schema;
  const converted = (standard as unknown as { jsonSchema: { input(options: object): object } }).jsonSchema;
  return new Proxy(schema, {
    get(target, key, receiver) {
      if (key !== "~standard") return Reflect.get(target, key, receiver);
      return { ...standard, jsonSchema: { ...converted, input: (options: object) => listed() ?? converted.input(options) } };
    },
  });
}

interface ToolOptions<Input> {
  description: string;
  inputSchema: Input;
  annotations: ToolAnnotations;
}

type ToolHandler<Input extends z.ZodType> = (input: z.output<Input>) => CallToolResult | Promise<CallToolResult>;

export type RegisterTool = <Input extends z.ZodType>(name: string, config: ToolOptions<Input>, handler: ToolHandler<Input>
) => void;

type InvokeTool = (name: string, input: unknown, handler: () => ReturnType<ToolHandler<z.ZodType>>) =>
  ReturnType<ToolHandler<z.ZodType>>;

export function registerTools(server: McpServer, invoke?: InvokeTool, onRegister?: (name: string) => void,
  listed: () => ListedSchemas = prebuiltSchemas): RegisterTool {
  return <Input extends z.ZodType>(name: string, config: ToolOptions<Input>, handler: ToolHandler<Input>) => {
    onRegister?.(name);
    const callback = (input: z.output<Input>) => invoke ? invoke(name, input, () => handler(input)) : handler(input);
    // The SDK infers the validated output through Standard Schema, which Zod supplies.
    server.registerTool<StandardSchemaWithJSON, Input>(name,
      { ...config, inputSchema: withListedForm(config.inputSchema, () => listed()[name]) }, callback as ToolCallback<Input>);
  };
}
