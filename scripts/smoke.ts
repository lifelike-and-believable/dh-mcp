/**
 * Live check against your real DreamHost account. Read-only by construction:
 * the server is started in read-only mode, so no tool that changes anything exists.
 *
 *   npm run build && DREAMHOST_API_KEY=... npm run smoke
 *
 * It reports who the key is, then tries one listing per permission the key holds.
 */
import { Client } from "@modelcontextprotocol/client";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/client/stdio";

interface Result {
  isError?: boolean;
  content: Array<{ text?: string }>;
  structuredContent?: Record<string, unknown>;
}

const key = process.env.DREAMHOST_API_KEY;
if (!key) {
  console.error("Set DREAMHOST_API_KEY to run the live smoke test.");
  process.exit(2);
}

const client = new Client({ name: "dreamhost-smoke", version: "1.0.0" });
await client.connect(
  new StdioClientTransport({
    command: process.execPath,
    args: ["dist/index.js"],
    env: {
      ...getDefaultEnvironment(),
      DREAMHOST_API_KEY: key,
      DREAMHOST_READ_ONLY: "1",
      // The server gets a clean environment; hand on the settings that decide how it reaches the network.
      ...Object.fromEntries(
        ["DREAMHOST_API_URL", "HTTPS_PROXY", "https_proxy", "NO_PROXY", "no_proxy", "NODE_USE_ENV_PROXY", "NODE_EXTRA_CA_CERTS", "NODE_OPTIONS"]
          .filter(name => process.env[name])
          .map(name => [name, process.env[name] as string])
      )
    }
  })
);

const call = async (name: string, args: Record<string, unknown> = {}) =>
  (await client.callTool({ name, arguments: { ...args, response_format: "json" } })) as Result;
const firstLine = (result: Result) => (result.content[0]?.text ?? "").split("\n")[0];

let failures = 0;
const report = (label: string, result: Result, summary: (data: Record<string, unknown>) => string) => {
  if (result.isError) {
    failures++;
    console.log(`FAIL  ${label}: ${firstLine(result)}`);
  } else {
    console.log(`ok    ${label}: ${summary(result.structuredContent ?? {})}`);
  }
};
const counted = (noun: string) => (data: Record<string, unknown>) => `${String(data.total)} ${noun}`;

const { tools } = await client.listTools();
console.log(`${tools.length} read-only tools available\n`);

const identity = await call("dreamhost_get_api_identity");
report("identity", identity, data => {
  const apiKey = data.apiKey as { name: string; permissions: string[] };
  return `key "${apiKey.name}" with ${apiKey.permissions.join(", ") || "no permissions"}`;
});
if (identity.isError) {
  await client.close();
  process.exit(1);
}
const permissions = new Set((identity.structuredContent?.apiKey as { permissions: string[] }).permissions);
const skip = (label: string, permission: string) => console.log(`skip  ${label}: key lacks ${permission}`);

let firstWebsite: string | undefined;
if (permissions.has("websites:read")) {
  const websites = await call("dreamhost_list_websites", { limit: 5 });
  report("websites", websites, counted("website(s)"));
  const items = (websites.structuredContent?.items ?? []) as Array<{ domain?: string }>;
  firstWebsite = items[0]?.domain;
} else skip("websites", "websites:read");

if (permissions.has("servers:read")) report("servers", await call("dreamhost_list_servers", { limit: 5 }), counted("server(s)"));
else skip("servers", "servers:read");

if (permissions.has("server-users:read")) report("server users", await call("dreamhost_list_server_users", { limit: 5 }), counted("user(s)"));
else skip("server users", "server-users:read");

if (permissions.has("announcement-lists:read")) report("announcement lists", await call("dreamhost_list_announcement_lists", { limit: 5 }), counted("list(s)"));

const zone = process.env.DREAMHOST_SMOKE_DOMAIN ?? firstWebsite;
if (!permissions.has("dns:read")) skip("dns", "dns:read");
else if (!zone) console.log("skip  dns: no domain to try; set DREAMHOST_SMOKE_DOMAIN=example.com");
else report(`dns (${zone})`, await call("dreamhost_list_dns_records", { domain: zone, limit: 5 }), counted("record(s)"));

await client.close();
console.log(failures ? `\n${failures} check(s) failed` : "\nAll checks passed");
process.exit(failures ? 1 : 0);
