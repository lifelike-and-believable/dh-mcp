/**
 * End-to-end tests: a real MCP client talks to the server over stdio, and the
 * server talks to the spec-driven mock DreamHost API.
 */
import { strict as assert } from "node:assert";
import { fileURLToPath } from "node:url";
import { after, before, beforeEach, describe, test } from "node:test";
import { Client } from "@modelcontextprotocol/client";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { startMockApi, specOperationIds, type MockApi } from "./mock-api.js";

const ENTRY = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const ROOT = fileURLToPath(new URL("..", import.meta.url));

interface ToolInfo {
  name: string;
  title?: string;
  description?: string;
  inputSchema: { properties?: Record<string, JsonSchema>; required?: string[] };
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
}
interface JsonSchema {
  type?: string;
  enum?: unknown[];
  minimum?: number;
  items?: JsonSchema;
  default?: unknown;
}
interface CallResult {
  isError?: boolean;
  content: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
}

async function connect(env: Record<string, string>): Promise<Client> {
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ["--import", "tsx", ENTRY],
      cwd: ROOT,
      env: { ...getDefaultEnvironment(), ...env },
      stderr: "ignore"
    })
  );
  return client;
}

const textOf = (result: CallResult) => result.content.map(part => part.text ?? "").join("\n");

let mock: MockApi;
let client: Client;
let tools: ToolInfo[];

async function call(name: string, args: Record<string, unknown> = {}): Promise<CallResult> {
  return (await client.callTool({ name, arguments: args })) as CallResult;
}

before(async () => {
  mock = await startMockApi();
  client = await connect({ DREAMHOST_API_KEY: "test-key", DREAMHOST_API_URL: mock.url, DREAMHOST_TIMEOUT_MS: "5000" });
  tools = (await client.listTools()).tools as ToolInfo[];
});

after(async () => {
  await client.close();
  await mock.close();
});

beforeEach(() => {
  mock.requests.length = 0;
  mock.respond();
});

/** Plausible arguments for a tool's required inputs, guessed from their names and schemas. */
const SAMPLE_VALUES: Record<string, unknown> = {
  domain: "example.com",
  server: "vps12345",
  server_user_id: "123",
  address: "news@example.com",
  email: "person@example.com",
  task_id: "1234567890",
  timestamp: "2026-11-20T10:15:00.000Z",
  batch_id: "550e8400-e29b-41d4-a716-446655440000"
};

function sampleArgs(tool: ToolInfo): Record<string, unknown> {
  const args: Record<string, unknown> = {};
  for (const name of tool.inputSchema.required ?? []) {
    const schema = tool.inputSchema.properties?.[name] ?? {};
    if (schema.default !== undefined) continue;
    if (name in SAMPLE_VALUES) args[name] = SAMPLE_VALUES[name];
    else if (schema.enum) args[name] = schema.enum[0];
    else if (schema.type === "integer" || schema.type === "number") args[name] = schema.minimum ?? 1;
    else if (schema.type === "boolean") args[name] = true;
    else if (schema.type === "array") args[name] = ["sample"];
    else args[name] = "sample";
  }
  return args;
}

describe("tool catalogue", () => {
  test("every operation in the DreamHost spec is covered by a tool", async () => {
    const { catalog } = await import("../src/registry.js");
    const { createServer } = await import("../src/server.js");
    createServer();
    const covered = new Set([...catalog.values()].flatMap(entry => entry.operations));
    assert.deepEqual(
      specOperationIds.filter(id => !covered.has(id)),
      [],
      "operations in the spec with no tool"
    );
    assert.deepEqual(
      [...covered].filter(id => !specOperationIds.includes(id)).sort(),
      [],
      "tools claiming operations that are not in the spec"
    );
  });

  test("tools are named, described and annotated consistently", () => {
    assert.ok(tools.length >= 30, `expected the full tool set, got ${tools.length}`);
    assert.equal(new Set(tools.map(tool => tool.name)).size, tools.length, "tool names are unique");
    for (const tool of tools) {
      assert.match(tool.name, /^dreamhost_[a-z0-9_]+$/, tool.name);
      assert.ok(tool.title, `${tool.name} has a title`);
      assert.ok((tool.description ?? "").length > 60, `${tool.name} has a real description`);
      assert.equal(typeof tool.annotations?.readOnlyHint, "boolean", `${tool.name} has annotations`);
      assert.ok(!(tool.annotations?.readOnlyHint && tool.annotations?.destructiveHint), `${tool.name} cannot be both read-only and destructive`);
    }
  });

  test("operations that interrupt, delete or send are marked destructive", () => {
    const destructive = tools.filter(tool => tool.annotations?.destructiveHint).map(tool => tool.name);
    for (const name of [
      "dreamhost_delete_dns_record",
      "dreamhost_update_dns_record",
      "dreamhost_restart_server",
      "dreamhost_power_cycle_server",
      "dreamhost_post_announcement",
      "dreamhost_remove_announcement_list_subscriber"
    ]) {
      assert.ok(destructive.includes(name), `${name} should be destructive`);
    }
  });

  test("read-only mode hides every tool that changes anything", async () => {
    const readOnly = await connect({ DREAMHOST_API_KEY: "test-key", DREAMHOST_API_URL: mock.url, DREAMHOST_READ_ONLY: "1" });
    try {
      const visible = (await readOnly.listTools()).tools as ToolInfo[];
      assert.ok(visible.length > 0);
      assert.deepEqual(
        visible.filter(tool => !tool.annotations?.readOnlyHint).map(tool => tool.name),
        []
      );
      assert.equal(visible.length, tools.filter(tool => tool.annotations?.readOnlyHint).length);
      const blocked = (await readOnly.callTool({ name: "dreamhost_delete_dns_record", arguments: { domain: "example.com", name: "www", type: "A", value: "192.0.2.10" } }).catch(
        (error: unknown) => ({ isError: true, content: [{ type: "text", text: String(error) }] })
      )) as CallResult;
      assert.equal(blocked.isError, true);
      assert.equal(mock.requests.length, 0, "nothing reached DreamHost");
    } finally {
      await readOnly.close();
    }
  });
});

describe("every read tool against spec-shaped responses", () => {
  test("returns Markdown and JSON without error, and only ever sends GETs", async () => {
    const readTools = tools.filter(tool => tool.annotations?.readOnlyHint);
    for (const tool of readTools) {
      const args = sampleArgs(tool);
      const markdown = await call(tool.name, args);
      assert.ok(!markdown.isError, `${tool.name} (markdown) failed: ${textOf(markdown)}`);
      assert.ok(textOf(markdown).trim().length > 0, `${tool.name} returned no text`);
      assert.ok(textOf(markdown).length <= 26_000, `${tool.name} markdown is over the size cap`);
      assert.doesNotMatch(textOf(markdown), /\[object Object\]|\bundefined\b|\bNaN\b|Invalid Date/, `${tool.name} markdown has an unrendered value`);

      if (tool.inputSchema.properties?.response_format) {
        const asJson = await call(tool.name, { ...args, response_format: "json" });
        assert.ok(!asJson.isError, `${tool.name} (json) failed: ${textOf(asJson)}`);
        assert.ok(asJson.structuredContent, `${tool.name} json mode returns structuredContent`);
        assert.deepEqual(JSON.parse(textOf(asJson)), asJson.structuredContent, `${tool.name} text matches structuredContent`);
      }
    }
    assert.ok(mock.requests.length >= readTools.length);
    for (const request of mock.requests) {
      assert.equal(request.method, "GET", `${request.method} ${request.path} sent by a read tool`);
      assert.ok(request.operationId, `${request.path} is not a path in the spec`);
      assert.equal(request.headers.authorization, "Bearer test-key");
    }
  });
});

describe("website logs", () => {
  test("default to the last 24 hours when no range is given", async () => {
    const result = await call("dreamhost_get_website_error_logs", { domain: "example.com", severities: ["error", "critical"] });
    assert.ok(!result.isError, textOf(result));
    const { from, to, severity } = mock.requests[0].query;
    assert.equal(severity, "error,critical");
    assert.equal(Date.parse(to) - Date.parse(from), 24 * 60 * 60 * 1000);
    assert.ok(Math.abs(Date.now() - Date.parse(to)) < 60_000);
  });

  test("an explicit range is sent as given", async () => {
    await call("dreamhost_get_website_access_logs", { domain: "example.com", from: "2026-11-20T00:00:00Z", to: "2026-11-21T00:00:00Z", status_code_categories: [400, 500] });
    assert.deepEqual(mock.requests[0].query, { from: "2026-11-20T00:00:00Z", to: "2026-11-21T00:00:00Z", statusCodeCategory: "400,500" });
  });
});

describe("DNS", () => {
  test("list passes filters to the API and marks protected records", async () => {
    mock.respond(() => ({
      status: 200,
      body: {
        data: [
          { name: "www", domain: "www.example.com", type: "A", value: "192.0.2.10", isProtected: false, managedBy: null, fields: { ip: "192.0.2.10" } },
          { name: "@", domain: "example.com", type: "A", value: "192.0.2.99", isProtected: true, managedBy: "hosting", fields: { ip: "192.0.2.99" } }
        ]
      }
    }));
    const result = await call("dreamhost_list_dns_records", { domain: "example.com", types: ["A", "AAAA"], names: ["www", "@"] });
    assert.ok(!result.isError, textOf(result));
    assert.deepEqual(mock.requests[0].query, { name: "www,@", type: "A,AAAA" });
    assert.equal(mock.requests[0].path, "/v1/dns/example.com");
    assert.match(textOf(result), /\| @ \| A \| 192\.0\.2\.99 \| yes \(hosting\) \|/);

    const editable = await call("dreamhost_list_dns_records", { domain: "example.com", editable_only: true, response_format: "json" });
    const page = editable.structuredContent as { total: number; items: Array<{ name: string }> };
    assert.equal(page.total, 1);
    assert.equal(page.items[0].name, "www");
  });

  test("create sends the records with a bearer key and an idempotency key, then follows the task", async () => {
    let polls = 0;
    mock.respond(request => {
      if (request.method === "POST") return { status: 202, body: { taskId: "42", status: "scheduled", createdAt: "2026-11-20T10:15:00.000Z", completedAt: null } };
      if (request.path === "/v1/tasks/42") {
        polls++;
        return { status: 200, body: { taskId: "42", status: "success", createdAt: "2026-11-20T10:15:00.000Z", completedAt: "2026-11-20T10:15:02.000Z" } };
      }
      return undefined;
    });
    const records = [{ type: "A", name: "api", fields: { ip: "192.0.2.10" } }];
    const result = await call("dreamhost_create_dns_records", { domain: "example.com", records });
    assert.ok(!result.isError, textOf(result));
    const post = mock.requests[0];
    assert.equal(post.method, "POST");
    assert.deepEqual(post.body, { records });
    assert.equal(post.headers.authorization, "Bearer test-key");
    assert.match(post.headers["idempotency-key"], /^[0-9a-f-]{36}$/);
    assert.equal(polls, 1);
    assert.match(textOf(result), /Created 1 record\(s\) in example\.com: A api/);
    assert.match(textOf(result), /Task 42 completed successfully/);
  });

  test("wait_seconds=0 returns the task without polling", async () => {
    mock.respond(request =>
      request.method === "DELETE" ? { status: 202, body: { taskId: "7", status: "scheduled", createdAt: "2026-11-20T10:15:00.000Z", completedAt: null } } : undefined
    );
    const result = await call("dreamhost_delete_dns_record", { domain: "example.com", name: "old", type: "TXT", value: '"v=spf1 -all"', wait_seconds: 0 });
    assert.ok(!result.isError, textOf(result));
    assert.equal(mock.requests.length, 1);
    assert.deepEqual(mock.requests[0].body, { record: { name: "old", type: "TXT", value: '"v=spf1 -all"' } });
    assert.match(textOf(result), /not yet applied/);
    assert.match(textOf(result), /dreamhost_get_task \(task_id="7"\)/);
  });

  test("a task that fails is reported as not applied", async () => {
    mock.respond(request =>
      request.method === "PUT" ? { status: 202, body: { taskId: "9", status: "failure", createdAt: "2026-11-20T10:15:00.000Z", completedAt: "2026-11-20T10:15:01.000Z" } } : undefined
    );
    const result = await call("dreamhost_update_dns_record", {
      domain: "example.com",
      current: { name: "www", type: "A", value: "192.0.2.10" },
      replacement: { type: "A", name: "www", fields: { ip: "192.0.2.20" } }
    });
    assert.deepEqual(mock.requests[0].body, {
      currentRecord: { name: "www", type: "A", value: "192.0.2.10" },
      newRecord: { type: "A", name: "www", fields: { ip: "192.0.2.20" } }
    });
    assert.match(textOf(result), /NOT applied/);
    assert.doesNotMatch(textOf(result), /^Updated/);
  });

  test("update refuses a type change before calling the API", async () => {
    const result = await call("dreamhost_update_dns_record", {
      domain: "example.com",
      current: { name: "www", type: "A", value: "192.0.2.10" },
      replacement: { type: "CNAME", name: "www", fields: { content: "host.example.net" } }
    });
    assert.equal(result.isError, true);
    assert.match(textOf(result), /type cannot be changed/);
    assert.equal(mock.requests.length, 0);
  });

  test("invalid records are rejected locally", async () => {
    for (const record of [
      { type: "A", name: "www", fields: { ip: "not-an-ip" } },
      { type: "MX", name: "@", fields: { priority: 10, content: "mail.example.com" } },
      { type: "A", name: "www", fields: { ip: "192.0.2.1" }, ttl: 300 }
    ]) {
      const result = await call("dreamhost_create_dns_records", { domain: "example.com", records: [record] });
      assert.equal(result.isError, true, JSON.stringify(record));
    }
    assert.equal(mock.requests.length, 0);
  });

  test("a domain cannot smuggle extra path segments", async () => {
    await call("dreamhost_list_dns_records", { domain: "example.com/../../v1/servers" });
    assert.equal(mock.requests[0].path, "/v1/dns/example.com%2F..%2F..%2Fv1%2Fservers");
  });
});

describe("errors", () => {
  test("a missing permission names the permission and where to grant it", async () => {
    mock.respond(() => ({
      status: 403,
      body: { code: "forbidden", message: "You do not have permission to perform this operation.", requiredPermissions: ["dns:read"], correlationId: "abc-123" }
    }));
    const result = await call("dreamhost_list_dns_records", { domain: "example.com" });
    assert.equal(result.isError, true);
    const message = textOf(result);
    assert.match(message, /403 \(forbidden\)/);
    assert.match(message, /dns:read/);
    assert.match(message, /panel\.dreamhost\.com/);
    assert.match(message, /abc-123/);
  });

  test("validation details are passed through", async () => {
    mock.respond(() => ({
      status: 400,
      body: { code: "invalid_parameter", message: "Invalid request parameters.", correlationId: "c", details: [{ field: "records[0].name", code: "invalid_value", message: "Must be a relative name." }] }
    }));
    const result = await call("dreamhost_create_dns_records", { domain: "example.com", records: [{ type: "A", name: "www.example.com", fields: { ip: "192.0.2.1" } }] });
    assert.equal(result.isError, true);
    assert.match(textOf(result), /records\[0\]\.name: Must be a relative name\. \[invalid_value\]/);
  });

  test("a protected record explains why it cannot be changed", async () => {
    mock.respond(() => ({ status: 403, body: { code: "dns_record_protected", message: "The DNS record is protected.", correlationId: "c" } }));
    const result = await call("dreamhost_delete_dns_record", { domain: "example.com", name: "@", type: "A", value: "192.0.2.99" });
    assert.equal(result.isError, true);
    assert.match(textOf(result), /managed by DreamHost/);
  });

  test("a GET is retried once after a short rate-limit wait", async () => {
    let calls = 0;
    mock.respond(() => {
      calls++;
      return calls === 1
        ? { status: 429, headers: { "Retry-After": "0" }, body: { code: "rate_limit_exceeded", message: "Too many requests.", correlationId: "c" } }
        : undefined;
    });
    const result = await call("dreamhost_get_api_identity");
    assert.ok(!result.isError, textOf(result));
    assert.equal(calls, 2);
  });

  test("a long rate-limit wait is handed back with the delay", async () => {
    mock.respond(() => ({ status: 429, headers: { "Retry-After": "120" }, body: { code: "rate_limit_exceeded", message: "Too many requests.", correlationId: "c" } }));
    const result = await call("dreamhost_get_api_identity");
    assert.equal(result.isError, true);
    assert.match(textOf(result), /wait 120s/);
    assert.equal(mock.requests.length, 1);
  });

  test("a write without an idempotency key is never retried", async () => {
    mock.respond(() => ({ status: 503, body: { code: "service_unavailable", message: "Unavailable.", correlationId: "c" } }));
    const result = await call("dreamhost_remove_announcement_list_subscriber", { address: "news@example.com", email: "person@example.com" });
    assert.equal(result.isError, true);
    assert.equal(mock.requests.length, 1);
    assert.equal(mock.requests[0].method, "DELETE");
    assert.equal(mock.requests[0].headers["idempotency-key"], undefined);
  });

  test("the API key never appears in an error", async () => {
    mock.respond(() => ({ status: 500, body: { code: "internal_error", message: "Failed while handling Bearer test-key", correlationId: "c" } }));
    const result = await call("dreamhost_get_api_identity");
    assert.equal(result.isError, true);
    assert.doesNotMatch(textOf(result), /test-key/);
    assert.match(textOf(result), /\[REDACTED\]/);
  });

  test("a rejected key says the old API's keys no longer work", async () => {
    const stranger = await connect({ DREAMHOST_API_KEY: "wrong", DREAMHOST_API_URL: mock.url });
    try {
      const result = (await stranger.callTool({ name: "dreamhost_get_api_identity", arguments: {} })) as CallResult;
      assert.equal(result.isError, true);
      assert.match(textOf(result), /401/);
      assert.match(textOf(result), /DREAMHOST_API_KEY/);
    } finally {
      await stranger.close();
    }
  });

  test("without a key the server still starts and every call says what is missing", async () => {
    const keyless = await connect({ DREAMHOST_API_URL: mock.url });
    try {
      assert.ok((await keyless.listTools()).tools.length > 0);
      const result = (await keyless.callTool({ name: "dreamhost_get_api_identity", arguments: {} })) as CallResult;
      assert.equal(result.isError, true);
      assert.match(textOf(result), /DREAMHOST_API_KEY is not set/);
      assert.equal(mock.requests.length, 0);
    } finally {
      await keyless.close();
    }
  });
});
