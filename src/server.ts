/**
 * The server factory: a fresh McpServer with every tool registered.
 */
import { McpServer } from "@modelcontextprotocol/server";
import { registerAnnouncementListTools } from "./tools/announcement-lists.js";
import { registerCoreTools } from "./tools/core.js";
import { registerDnsTools } from "./tools/dns.js";
import { registerPerformanceTools } from "./tools/performance.js";
import { registerServerTools } from "./tools/servers.js";
import { registerWebsiteTools } from "./tools/websites.js";

export const SERVER_NAME = "dreamhost-mcp-server";
export const SERVER_VERSION = "0.1.0";

export function createServer(): McpServer {
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    {
      instructions:
        "Tools for one DreamHost account: DNS records, websites (details, logs, traffic, performance), servers, server users and announcement lists. " +
        "Each tool needs a matching API-key permission; dreamhost_get_api_identity shows which the key holds. " +
        "DNS changes and server operations are asynchronous and report a task; check it with dreamhost_get_task if it has not finished. " +
        "Before changing or deleting a DNS record, list the zone and copy the record's exact value."
    }
  );

  registerCoreTools(server);
  registerDnsTools(server);
  registerWebsiteTools(server);
  registerPerformanceTools(server);
  registerServerTools(server);
  registerAnnouncementListTools(server);

  return server;
}
