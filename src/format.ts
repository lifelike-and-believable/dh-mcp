/**
 * Shared result shaping: filtering, pagination, Markdown/JSON rendering and the size cap.
 */
import * as z from "zod/v4";
import type { Row } from "./api.js";

export const CHARACTER_LIMIT = 25_000;

export const responseFormat = z
  .enum(["markdown", "json"])
  .default("markdown")
  .describe("'markdown' for a readable table, 'json' for complete structured data");

export const pagingShape = {
  limit: z.number().int().min(1).max(500).default(50).describe("Maximum number of rows to return"),
  offset: z.number().int().min(0).default(0).describe("Number of matching rows to skip, for pagination"),
  response_format: responseFormat
};

export interface ToolResult {
  [key: string]: unknown;
  content: Array<{ type: "text"; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

export function text(message: string): ToolResult {
  return { content: [{ type: "text", text: message }] };
}

export function json(data: Record<string, unknown>): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }], structuredContent: data };
}

/** Case-insensitive substring match; an undefined needle matches everything. */
export function contains(haystack: string | undefined, needle: string | undefined): boolean {
  if (!needle) return true;
  return (haystack ?? "").toLowerCase().includes(needle.toLowerCase());
}

/** Case-insensitive equality; an undefined expected value matches everything. */
export function equals(actual: string | undefined, expected: string | undefined): boolean {
  if (!expected) return true;
  return (actual ?? "").toLowerCase() === expected.toLowerCase();
}

function cell(value: string | undefined): string {
  const flat = (value ?? "").replace(/\r?\n/g, " ").replace(/\|/g, "\\|");
  return flat.length > 120 ? `${flat.slice(0, 117)}...` : flat;
}

export function markdownTable(rows: Row[], columns: string[]): string {
  const head = `| ${columns.join(" | ")} |`;
  const rule = `| ${columns.map(() => "---").join(" | ")} |`;
  const body = rows.map(row => `| ${columns.map(column => cell(row[column])).join(" | ")} |`);
  return [head, rule, ...body].join("\n");
}

export interface ListOptions {
  /** Heading for the Markdown output, e.g. "DNS records". */
  title: string;
  /** Columns shown in Markdown; JSON always carries every field. Defaults to the first row's keys. */
  columns?: string[];
  limit: number;
  offset: number;
  response_format: "markdown" | "json";
  /** Shown when nothing matches. */
  emptyHint?: string;
}

/**
 * Render one page of already-filtered rows.
 * Stays under CHARACTER_LIMIT by returning fewer rows, never by cutting text,
 * so next_offset always points at the first row left out.
 */
export function listResult(all: Row[], options: ListOptions): ToolResult {
  const { title, limit, offset, response_format } = options;
  const total = all.length;

  const render = (rows: Row[]) => {
    const nextOffset = offset + rows.length;
    const hasMore = total > nextOffset;
    const page = {
      total,
      count: rows.length,
      offset,
      items: rows,
      has_more: hasMore,
      ...(hasMore ? { next_offset: nextOffset } : {})
    };
    if (response_format === "json") return { page, body: JSON.stringify(page, null, 2) };
    const columns = options.columns ?? Object.keys(rows[0] ?? {});
    const lines = [`# ${title}`, `Showing ${rows.length} of ${total}${offset ? ` (from offset ${offset})` : ""}.`, ""];
    lines.push(markdownTable(rows, columns));
    if (hasMore) lines.push("", `More results: call again with offset=${nextOffset}.`);
    return { page, body: lines.join("\n") };
  };

  let rows = all.slice(offset, offset + limit);
  let rendered = render(rows);
  while (rows.length > 1 && rendered.body.length > CHARACTER_LIMIT) {
    rows = rows.slice(0, Math.ceil(rows.length / 2));
    rendered = render(rows);
  }

  if (response_format === "json") {
    return { content: [{ type: "text", text: rendered.body }], structuredContent: rendered.page };
  }
  if (rows.length === 0) {
    const where = total > 0 ? `No rows at offset ${offset}; there are ${total} in all.` : `No ${title.toLowerCase()} found.`;
    return text(options.emptyHint && total === 0 ? `${where} ${options.emptyHint}` : where);
  }
  return text(rendered.body);
}
