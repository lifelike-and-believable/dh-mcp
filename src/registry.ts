/**
 * One place where every tool is registered, so annotations, read-only mode and
 * the spec-coverage check are applied the same way everywhere.
 */
import type { McpServer } from "@modelcontextprotocol/server";
import type * as z from "zod/v4";
import type { ToolResult } from "./format.js";

/**
 * read        - changes nothing
 * write       - changes something, but nothing is lost and no one is disturbed (add a DNS record, start a scan)
 * destructive - deletes or overwrites data, interrupts a service, or sends email, which cannot be recalled
 */
export type ToolKind = "read" | "write" | "destructive";

export interface ToolDefinition<Shape extends z.ZodRawShape> {
  /** snake_case with the dreamhost_ prefix. */
  name: string;
  title: string;
  /** What it does, what it returns, when to use a sibling instead. */
  description: string;
  /** operationId(s) in spec/dreamhost-v1.openapi.json this tool calls. Empty for pure helpers. */
  operations: string[];
  kind: ToolKind;
  /** True when repeating the call with the same arguments has no further effect. Reads are always idempotent. */
  idempotent?: boolean;
  input: z.ZodObject<Shape>;
  handler: (args: z.infer<z.ZodObject<Shape>>, signal: AbortSignal) => Promise<ToolResult>;
}

export interface CatalogEntry {
  name: string;
  kind: ToolKind;
  operations: string[];
}

/** Every tool the server knows about, including those hidden by read-only mode. Used by tests and docs. */
export const catalog = new Map<string, CatalogEntry>();

/** DREAMHOST_READ_ONLY=1 hides every tool that changes anything. */
export function isReadOnly(): boolean {
  return /^(1|true|yes|on)$/i.test(process.env.DREAMHOST_READ_ONLY ?? "");
}

export function defineTool<Shape extends z.ZodRawShape>(server: McpServer, tool: ToolDefinition<Shape>): void {
  catalog.set(tool.name, { name: tool.name, kind: tool.kind, operations: tool.operations });
  if (tool.kind !== "read" && isReadOnly()) return;

  server.registerTool(
    tool.name,
    {
      title: tool.title,
      description: tool.description,
      inputSchema: tool.input,
      annotations: {
        readOnlyHint: tool.kind === "read",
        destructiveHint: tool.kind === "destructive",
        idempotentHint: tool.kind === "read" || tool.idempotent === true,
        openWorldHint: true
      }
    },
    // The SDK infers the handler's argument type from inputSchema; ours is the same schema's inferred type.
    (async (args: z.infer<z.ZodObject<Shape>>, ctx: { mcpReq: { signal: AbortSignal } }) => tool.handler(args, ctx.mcpReq.signal)) as never
  );
}
