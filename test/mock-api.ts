/**
 * A stand-in DreamHost API for tests.
 *
 * Routes and response bodies come from spec/dreamhost-v1.openapi.json: each request
 * is matched to an operation and answered with a body synthesized from that
 * operation's success schema (using the spec's examples where it has them).
 * Tests can override any response and inspect every request the server received.
 */
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Schema = { [key: string]: unknown };

interface Operation {
  operationId: string;
  method: string;
  template: string;
  pattern: RegExp;
  status: number;
  schema?: Schema;
}

export interface RecordedRequest {
  method: string;
  path: string;
  query: Record<string, string>;
  headers: Record<string, string>;
  body: unknown;
  operationId?: string;
}

export interface MockResponse {
  status: number;
  body?: unknown;
  headers?: Record<string, string>;
}

export type Override = (request: RecordedRequest) => MockResponse | undefined;

const spec = JSON.parse(readFileSync(new URL("../spec/dreamhost-v1.openapi.json", import.meta.url), "utf8")) as {
  paths: Record<string, Record<string, Schema>>;
};

function deref(node: unknown): Schema {
  let current = node as Schema;
  while (current && typeof current.$ref === "string") {
    current = current.$ref
      .replace(/^#\//, "")
      .split("/")
      .reduce<unknown>((target, part) => (target as Record<string, unknown>)[part], spec) as Schema;
  }
  return current ?? {};
}

/** Build a value that conforms to a schema, preferring the spec's own examples. */
export function synthesize(node: unknown, depth = 0): Json {
  const schema = deref(node);
  if (depth > 12) return null;
  if ("const" in schema) return schema.const as Json;
  if (Array.isArray(schema.allOf)) {
    // allOf either composes objects, or wraps one scalar schema to attach a description to it.
    const merged: { [key: string]: Json } = {};
    let scalar: Json | undefined;
    for (const part of schema.allOf) {
      const value = synthesize(part, depth + 1);
      if (value && typeof value === "object" && !Array.isArray(value)) Object.assign(merged, value);
      else scalar ??= value;
    }
    if (Object.keys(merged).length > 0 || scalar === undefined) return merged;
    if (Array.isArray(schema.examples) && schema.examples.length > 0) return schema.examples[0] as Json;
    return scalar;
  }
  for (const key of ["oneOf", "anyOf"]) {
    const options = schema[key];
    if (Array.isArray(options) && options.length > 0) return synthesize(options[0], depth + 1);
  }
  const type = Array.isArray(schema.type) ? (schema.type as string[]).find(t => t !== "null") : (schema.type as string | undefined);
  if (type === "object" || schema.properties) {
    const out: { [key: string]: Json } = {};
    for (const [name, property] of Object.entries((schema.properties ?? {}) as Record<string, unknown>)) {
      out[name] = synthesize(property, depth + 1);
    }
    return out;
  }
  if (type === "array") return [synthesize(schema.items, depth + 1), synthesize(schema.items, depth + 1)];
  if ("example" in schema && schema.example !== null) return schema.example as Json;
  if (Array.isArray(schema.examples) && schema.examples.length > 0) return schema.examples[0] as Json;
  if (Array.isArray(schema.enum)) return schema.enum[0] as Json;
  switch (type) {
    case "string":
      if (schema.format === "date-time") return "2026-11-20T10:15:00.000Z";
      if (schema.format === "date") return "2026-11-20";
      if (schema.format === "uuid") return "550e8400-e29b-41d4-a716-446655440000";
      if (schema.format === "email") return "person@example.com";
      if (schema.format === "ipv4") return "192.0.2.10";
      if (schema.format === "uri") return "https://example.com/";
      return "sample";
    case "integer":
    case "number":
      return typeof schema.minimum === "number" ? schema.minimum : 1;
    case "boolean":
      return true;
    default:
      return null;
  }
}

const operations: Operation[] = [];
for (const [template, methods] of Object.entries(spec.paths)) {
  for (const [method, raw] of Object.entries(methods)) {
    if (!["get", "post", "put", "patch", "delete"].includes(method)) continue;
    const operation = raw as { operationId: string; responses: Record<string, unknown> };
    const status = Object.keys(operation.responses).find(code => code.startsWith("2")) ?? "200";
    const response = deref(operation.responses[status]) as { content?: Record<string, { schema?: Schema }> };
    operations.push({
      operationId: operation.operationId,
      method: method.toUpperCase(),
      template,
      pattern: new RegExp(`^${template.replace(/\{[^}]+\}/g, "[^/]+")}$`),
      status: Number(status),
      schema: response.content?.["application/json"]?.schema
    });
  }
}

/** Every operationId in the spec. */
export const specOperationIds = operations.map(operation => operation.operationId).sort();

export interface MockApi {
  url: string;
  requests: RecordedRequest[];
  /** Replace the override; pass nothing to clear it. */
  respond(override?: Override): void;
  close(): Promise<void>;
}

export async function startMockApi(): Promise<MockApi> {
  const requests: RecordedRequest[] = [];
  let override: Override | undefined;

  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", chunk => chunks.push(chunk as Buffer));
    req.on("end", () => {
      const url = new URL(req.url ?? "/", "http://mock");
      const rawBody = Buffer.concat(chunks).toString("utf8");
      // Literal '/' never appears inside a parameter: the client percent-encodes it.
      const operation = operations.find(candidate => candidate.method === req.method && candidate.pattern.test(url.pathname));
      const recorded: RecordedRequest = {
        method: req.method ?? "",
        path: url.pathname,
        query: Object.fromEntries(url.searchParams),
        headers: Object.fromEntries(Object.entries(req.headers).map(([name, value]) => [name, String(value)])),
        body: rawBody ? (JSON.parse(rawBody) as unknown) : undefined,
        operationId: operation?.operationId
      };
      requests.push(recorded);

      const send = ({ status, body, headers }: MockResponse) => {
        res.writeHead(status, { "Content-Type": "application/json", "Correlation-ID": "00000000-0000-4000-8000-000000000000", ...headers });
        res.end(body === undefined ? "" : JSON.stringify(body));
      };

      const custom = override?.(recorded);
      if (custom) return send(custom);
      if (req.headers.authorization !== "Bearer test-key") {
        return send({ status: 401, body: { code: "unauthorized", message: "Authentication is required.", correlationId: "c-401" } });
      }
      if (!operation) {
        return send({ status: 404, body: { code: "not_found", message: `No operation for ${req.method} ${url.pathname}`, correlationId: "c-404" } });
      }
      send({ status: operation.status, body: operation.schema ? synthesize(operation.schema) : undefined });
    });
  });

  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    respond(next) {
      override = next;
    },
    close: () => new Promise<void>((resolve, reject) => server.close(error => (error ? reject(error) : resolve())))
  };
}
