import type { CallToolResult, McpServer, StandardSchemaWithJSON, ToolAnnotations, ToolCallback } from "@modelcontextprotocol/server";
import type { z } from "zod";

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

export function registerTools(server: McpServer, invoke?: InvokeTool, onRegister?: (name: string) => void): RegisterTool {
  return <Input extends z.ZodType>(name: string, config: ToolOptions<Input>, handler: ToolHandler<Input>) => {
    onRegister?.(name);
    const callback = (input: z.output<Input>) => invoke ? invoke(name, input, () => handler(input)) : handler(input);
    // The SDK infers the validated output through Standard Schema, which Zod supplies.
    server.registerTool<StandardSchemaWithJSON, Input>(name, config, callback as ToolCallback<Input>);
  };
}
