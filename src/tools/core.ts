/**
 * Account-level helpers: who this API key is, and the status of asynchronous tasks.
 */
import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { api, describeTask, getTask, waitForTask } from "../api.js";
import { detailResult, responseFormat } from "../format.js";
import { defineTool, isReadOnly } from "../registry.js";

interface Identity {
  account: { id: string };
  apiKey: { name: string; createdAt: string; permissions: string[] };
}

export function registerCoreTools(server: McpServer): void {
  defineTool(server, {
    name: "dreamhost_get_api_identity",
    title: "Get API identity and permissions",
    description: `Show which DreamHost account this server is connected to, the API key's name, and the permissions the key holds (e.g. dns:read, dns:write, websites:read).

Call this first when unsure what is possible, or after a permission error: every other tool needs a specific permission, and read and write are granted separately. Needs a valid key but no particular permission.`,
    operations: ["getCurrentApiIdentity"],
    kind: "read",
    input: z.strictObject({ response_format: responseFormat }),
    handler: async ({ response_format }, signal) => {
      const identity = await api<Identity>("GET", "/v1/me", { signal });
      const data = { ...identity, serverReadOnlyMode: isReadOnly() };
      const permissions = identity.apiKey.permissions;
      const markdown = [
        `- **Account ID**: ${identity.account.id}`,
        `- **API key**: ${identity.apiKey.name} (created ${identity.apiKey.createdAt})`,
        `- **Permissions**: ${permissions.length ? permissions.join(", ") : "(none)"}`,
        ...(isReadOnly() ? ["- **Read-only mode**: on. This server hides every tool that changes anything, whatever the key allows."] : [])
      ].join("\n");
      return detailResult("DreamHost API identity", data, response_format, markdown);
    }
  });

  defineTool(server, {
    name: "dreamhost_get_task",
    title: "Get task status",
    description: `Check an asynchronous operation started by a DNS change or a server operation (restart, power cycle, HTTP reload). Those tools return a task ID when the work had not finished by the time they returned.

Status is 'scheduled' while in progress, 'success' when applied, and 'failure', 'died', 'killed' or 'canceled' when it did not complete. Set wait_seconds to keep checking until it finishes.`,
    operations: ["getTask"],
    kind: "read",
    input: z.strictObject({
      task_id: z.string().regex(/^[1-9][0-9]{0,18}$/).describe("Task ID as returned by the tool that started the operation, e.g. '1234567890'"),
      wait_seconds: z.number().int().min(0).max(120).default(0).describe("Keep polling for up to this many seconds while the task is still scheduled"),
      response_format: responseFormat
    }),
    handler: async ({ task_id, wait_seconds, response_format }, signal) => {
      const task = await waitForTask(await getTask(task_id, signal), wait_seconds, signal);
      const markdown = [
        describeTask(task),
        "",
        `- **Status**: ${task.status}`,
        `- **Created**: ${task.createdAt}`,
        `- **Completed**: ${task.completedAt ?? "not yet"}`
      ].join("\n");
      return detailResult(`Task ${task.taskId}`, { ...task }, response_format, markdown);
    }
  });
}
