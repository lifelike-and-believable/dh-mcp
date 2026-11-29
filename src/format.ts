/**
 * Shared result shaping: Markdown/JSON rendering, pagination and the size cap.
 */
import * as z from "zod/v4";

export const CHARACTER_LIMIT = 25_000;

export const responseFormat = z
  .enum(["markdown", "json"])
  .default("markdown")
  .describe("'markdown' for readable output, 'json' for complete structured data");

export type Format = z.infer<typeof responseFormat>;

/** limit/offset as DreamHost's paginated collections accept them (1-100, default 50). */
export const pagingShape = {
  limit: z.number().int().min(1).max(100).default(50).describe("Maximum number of items to return (1-100)"),
  offset: z.number().int().min(0).default(0).describe("Number of items to skip, for pagination")
};

export type Row = Record<string, unknown>;

export interface ToolResult {
  [key: string]: unknown;
  content: Array<{ type: "text"; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

export function text(message: string): ToolResult {
  return { content: [{ type: "text", text: message }] };
}

/** Complete JSON results get more room than Markdown, but not unlimited: a huge result would swamp the caller. */
export const JSON_CHARACTER_LIMIT = 100_000;

export function json(data: Record<string, unknown>): ToolResult {
  let body = JSON.stringify(data, null, 2);
  if (body.length > JSON_CHARACTER_LIMIT) body = JSON.stringify(data);
  if (body.length > JSON_CHARACTER_LIMIT) {
    return text(
      `The complete JSON result is ${body.length} characters, too large to return in one piece. ` +
        `Use response_format="markdown" for a summary, or narrow the request (a shorter period, filters, or a smaller limit).`
    );
  }
  return { content: [{ type: "text", text: body }], structuredContent: data };
}

/** Render any value compactly for a table cell or a bullet. */
export function show(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "boolean") return value ? "yes" : "no";
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

/** Bytes as a human-readable size, e.g. 1536 -> "1.5 KB". */
export function bytes(value: number | null | undefined): string {
  if (value === null || value === undefined) return "";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let n = value;
  let unit = 0;
  while (n >= 1024 && unit < units.length - 1) {
    n /= 1024;
    unit++;
  }
  return `${unit === 0 ? n : n.toFixed(1)} ${units[unit]}`;
}

function cell(value: unknown, maxLength: number): string {
  const flat = show(value).replace(/\r?\n/g, " ").replace(/\|/g, "\\|");
  return flat.length > maxLength ? `${flat.slice(0, maxLength - 3)}...` : flat;
}

/** Cells longer than maxCellLength are cut with "..."; raise it where the text is the point, as in log lines. */
export function markdownTable(rows: Row[], columns: string[], maxCellLength = 160): string {
  const head = `| ${columns.join(" | ")} |`;
  const rule = `| ${columns.map(() => "---").join(" | ")} |`;
  const body = rows.map(row => `| ${columns.map(column => cell(row[column], maxCellLength)).join(" | ")} |`);
  return [head, rule, ...body].join("\n");
}

/** Nested object as an indented bullet list. */
export function bullets(value: unknown, indent = 0): string {
  const pad = "  ".repeat(indent);
  if (Array.isArray(value)) {
    if (value.length === 0) return `${pad}- (none)`;
    return value
      .map(item => (item && typeof item === "object" ? `${pad}-\n${bullets(item, indent + 1)}` : `${pad}- ${show(item)}`))
      .join("\n");
  }
  if (value && typeof value === "object") {
    return Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .map(([key, v]) => (v && typeof v === "object" ? `${pad}- **${key}**:\n${bullets(v, indent + 1)}` : `${pad}- **${key}**: ${show(v)}`))
      .join("\n");
  }
  return `${pad}- ${show(value)}`;
}

/**
 * A single object. JSON mode returns it whole; Markdown mode uses `markdown`
 * when given, else a bullet list of every field.
 */
export function detailResult(title: string, data: Record<string, unknown>, format: Format, markdown?: string): ToolResult {
  if (format === "json") return json(data);
  return text(`# ${title}\n\n${markdown ?? bullets(data)}`);
}

export interface ListOptions {
  /** Heading for the Markdown output, e.g. "DNS records for example.com". */
  title: string;
  /** Columns shown in Markdown; JSON always carries every field. Defaults to the first row's keys. */
  columns?: string[];
  /** Total matching items across all pages. */
  total: number;
  offset: number;
  response_format: Format;
  /** Shown when there is nothing at all to list. */
  emptyHint?: string;
  /** Extra lines placed under the Markdown heading, and merged into the JSON page as `note`. */
  note?: string;
  /** Longest Markdown table cell before it is cut; default 160. */
  maxCellLength?: number;
}

/**
 * Render one page of rows.
 * Stays under CHARACTER_LIMIT by returning fewer rows, never by cutting text,
 * so next_offset always points at the first row left out.
 */
export function listResult(pageRows: Row[], options: ListOptions): ToolResult {
  const { title, total, offset, response_format } = options;

  const render = (rows: Row[]) => {
    const nextOffset = offset + rows.length;
    const hasMore = total > nextOffset;
    const page = {
      total,
      count: rows.length,
      offset,
      items: rows,
      has_more: hasMore,
      ...(hasMore ? { next_offset: nextOffset } : {}),
      ...(options.note ? { note: options.note } : {})
    };
    if (response_format === "json") return { page, body: JSON.stringify(page, null, 2) };
    const columns = options.columns ?? Object.keys(rows[0] ?? {});
    const lines = [`# ${title}`, `Showing ${rows.length} of ${total}${offset ? ` (from offset ${offset})` : ""}.`];
    if (options.note) lines.push(options.note);
    lines.push("", markdownTable(rows, columns, options.maxCellLength));
    if (hasMore) lines.push("", `More results: call again with offset=${nextOffset}.`);
    return { page, body: lines.join("\n") };
  };

  let rows = pageRows;
  let rendered = render(rows);
  while (rows.length > 1 && rendered.body.length > CHARACTER_LIMIT) {
    rows = rows.slice(0, Math.ceil(rows.length / 2));
    rendered = render(rows);
  }

  if (response_format === "json") {
    return { content: [{ type: "text", text: rendered.body }], structuredContent: rendered.page };
  }
  if (rows.length === 0) {
    if (total > 0) return text(`# ${title}\nNo items at offset ${offset}; there are ${total} in all.`);
    return text(`# ${title}\nNothing found.${options.emptyHint ? ` ${options.emptyHint}` : ""}`);
  }
  return text(rendered.body);
}

/** Page an in-memory array, for endpoints that return everything at once. */
export function slicePage<T>(all: T[], limit: number, offset: number): T[] {
  return all.slice(offset, offset + limit);
}
