/**
 * Servers: list and inspect servers, read usage metrics, restart / power cycle /
 * reload the web server, and look up server users (SFTP, shell, FTP logins).
 *
 * The three operations are asynchronous: DreamHost answers 202 with a task. The tools
 * wait briefly for it and report where it stands.
 */
import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { api, describeTask, isFinished, path, waitForTask, type Task } from "../api.js";
import { bullets, bytes, detailResult, json, listResult, pagingShape, responseFormat, text, type Format, type Row } from "../format.js";
import { defineTool } from "../registry.js";

const SERVER_TYPES = ["shared", "web_hosting", "managed_vps", "vps", "managed_vsql", "dedicated", "dreampress"] as const;
const SERVER_USER_TYPES = ["sftp", "shell", "admin", "ftp", "anonftp"] as const;

const serverName = z
  .string()
  .min(1)
  .max(32)
  .describe("Server name as listed by dreamhost_list_servers, e.g. 'vps61862'");

const waitSeconds = z
  .number()
  .int()
  .min(0)
  .max(120)
  .default(30)
  .describe("How long to wait for DreamHost to finish the operation before returning. 0 returns immediately with the task ID.");

interface Resources {
  cpuCount: number | null;
  ramBytes: number | null;
  diskBytes: number | null;
}

interface Server {
  name: string;
  type: string;
  status: string;
  serviceInstanceId: string;
  ip: string | null;
  location: string | null;
  resources: Resources;
}

interface Meta {
  limit: number;
  offset: number;
  total: number;
}

interface Protocol {
  type: string;
  port: number;
}

interface ServerUser {
  id: string;
  username: string;
  type: string;
  shell: string | null;
  server: string;
  homeDirectory: string | null;
  connection: { host: string; protocols: Protocol[] };
}

interface CpuReading {
  timestamp: string;
  usagePercent: number;
}

interface UsedReading {
  timestamp: string;
  usedBytes: number | null;
}

interface ServerMetrics {
  server: string;
  period: string;
  metrics: { cpu?: CpuReading[]; memory?: UsedReading[]; disk?: UsedReading[] };
}

function serverRow(server: Server): Row {
  return {
    name: server.name,
    type: server.type,
    ip: server.ip,
    location: server.location,
    cpus: server.resources.cpuCount,
    ram: bytes(server.resources.ramBytes),
    disk: bytes(server.resources.diskBytes)
  };
}

function userRow(user: ServerUser): Row {
  return {
    id: user.id,
    username: user.username,
    type: user.type,
    server: user.server,
    shell: user.shell,
    host: user.connection.host,
    protocols: user.connection.protocols.map(p => `${p.type}:${p.port}`).join(", ")
  };
}

/** Run a server operation that returns a Task, wait briefly, and describe the outcome. */
async function operate(pathname: string, wait: number, started: string, signal: AbortSignal) {
  const accepted = await api<Task>("POST", pathname, { idempotent: true, signal });
  const task = await waitForTask(accepted, wait, signal);
  const outcome = task.status === "success" ? `${started} completed.` : !isFinished(task) && !task.checkError ? `${started} accepted and in progress.` : "";
  return text([outcome, describeTask(task)].filter(Boolean).join("\n"));
}

interface Summary {
  readings: number;
  from: string | null;
  to: string | null;
  latest: number | null;
  min: number | null;
  max: number | null;
  average: number | null;
}

function summarize(points: Array<{ timestamp: string; value: number | null }>): Summary {
  const sorted = [...points].sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  const values = sorted.map(p => p.value).filter((v): v is number => v !== null);
  const latest = [...sorted].reverse().find(p => p.value !== null)?.value ?? null;
  return {
    readings: sorted.length,
    from: sorted[0]?.timestamp ?? null,
    to: sorted[sorted.length - 1]?.timestamp ?? null,
    latest,
    min: values.length ? Math.min(...values) : null,
    max: values.length ? Math.max(...values) : null,
    average: values.length ? values.reduce((a, b) => a + b, 0) / values.length : null
  };
}

function metricsMarkdown(data: ServerMetrics): string {
  const pct = (v: number | null) => (v === null ? "" : `${v.toFixed(1)}%`);
  const rows: Row[] = [];
  const add = (metric: string, points: Array<{ timestamp: string; value: number | null }> | undefined, fmt: (v: number | null) => string) => {
    if (!points) return;
    const s = summarize(points);
    rows.push({
      metric,
      readings: s.readings,
      from: s.from,
      to: s.to,
      latest: fmt(s.latest),
      min: fmt(s.min),
      max: fmt(s.max),
      average: fmt(s.average)
    });
  };
  add("cpu", data.metrics.cpu?.map(p => ({ timestamp: p.timestamp, value: p.usagePercent })), pct);
  add("memory", data.metrics.memory?.map(p => ({ timestamp: p.timestamp, value: p.usedBytes })), v => (v === null ? "" : bytes(Math.round(v))));
  add("disk", data.metrics.disk?.map(p => ({ timestamp: p.timestamp, value: p.usedBytes })), v => (v === null ? "" : bytes(Math.round(v))));
  if (rows.length === 0) return "No metrics are available for this server type.";
  const columns = ["metric", "readings", "from", "to", "latest", "min", "max", "average"];
  const head = `| ${columns.join(" | ")} |`;
  const rule = `| ${columns.map(() => "---").join(" | ")} |`;
  const body = rows.map(r => `| ${columns.map(c => String(r[c] ?? "")).join(" | ")} |`);
  return [head, rule, ...body].join("\n");
}

function serverMarkdown(server: Server): string {
  return bullets({
    name: server.name,
    type: server.type,
    status: server.status,
    serviceInstanceId: server.serviceInstanceId,
    ip: server.ip,
    location: server.location,
    cpus: server.resources.cpuCount,
    ram: bytes(server.resources.ramBytes),
    disk: bytes(server.resources.diskBytes)
  });
}

export function registerServerTools(server: McpServer): void {
  defineTool(server, {
    name: "dreamhost_list_servers",
    title: "List servers",
    description: `List the servers on the DreamHost account (shared, VPS, managed VPS, dedicated, DreamPress and so on). Only servers with status 'up' are included; servers still being provisioned are not.

Each server has: name (the identifier other tools take), type, status, serviceInstanceId, ip, location and resources (cpuCount, ramBytes, diskBytes; may be null, especially on shared hosting). Requires the servers:read permission.

Use dreamhost_get_server for one server, dreamhost_get_server_metrics for usage.

Examples:
  - "Which VPS servers do I have?" -> types=["vps","managed_vps"]
  - "List dedicated servers by name" -> types=["dedicated"], sort="name:asc"`,
    operations: ["listServers"],
    kind: "read",
    input: z.strictObject({
      types: z.array(z.enum(SERVER_TYPES)).min(1).optional().describe("Only servers of these types (OR logic)"),
      sort: z.enum(["name:asc", "name:desc", "type:asc", "type:desc"]).default("name:asc").describe("Sort order; type sorting breaks ties by name ascending"),
      ...pagingShape,
      response_format: responseFormat
    }),
    handler: async ({ types, sort, limit, offset, response_format }, signal) => {
      const { data, meta } = await api<{ data: Server[]; meta: Meta }>("GET", "/v1/servers", { query: { type: types, sort, limit, offset }, signal });
      const rows: Row[] = response_format === "json" ? data.map(s => ({ ...s })) : data.map(serverRow);
      return listResult(rows, {
        title: "Servers",
        columns: ["name", "type", "ip", "location", "cpus", "ram", "disk"],
        total: meta.total,
        offset,
        response_format,
        emptyHint: "Check the type filter. Servers that are not 'up' are not listed."
      });
    }
  });

  defineTool(server, {
    name: "dreamhost_get_server",
    title: "Get a server",
    description: `Get one server by name: type, status, IP address, location, service instance ID and allocated resources (CPU count, RAM, disk). Only servers with status 'up' are returned; otherwise the API answers 404. Requires the servers:read permission.

Use dreamhost_list_servers to find names, dreamhost_get_server_metrics for current usage.

Example: name="vps61862"`,
    operations: ["getServer"],
    kind: "read",
    input: z.strictObject({ name: serverName, response_format: responseFormat }),
    handler: async ({ name, response_format }, signal) => {
      const data = await api<Server>("GET", path`/v1/servers/${name}`, { signal });
      return detailResult(`Server ${data.name}`, { ...data }, response_format, serverMarkdown(data));
    }
  });

  defineTool(server, {
    name: "dreamhost_get_server_metrics",
    title: "Get server usage metrics",
    description: `Get CPU, memory and disk usage readings for a server over a period: 'latest' (default, the most recent reading), '1d', '7d' or '14d'. Available metrics vary by server type (unsupported ones are omitted). On shared hosting the numbers describe your account's users on the shared server, not the whole machine. Requires the servers:read permission.

Markdown output summarizes each metric (readings, time range, latest, min, max, average). JSON output returns the readings themselves: cpu as usagePercent, memory and disk as usedBytes (null when unavailable). Long series are thinned to max_points evenly spaced readings per metric; the Markdown summary is always computed from all of them.

Examples:
  - "Is vps61862 running hot?" -> name="vps61862", period="1d"
  - "How full is the disk right now?" -> name="vps61862"`,
    operations: ["getServerMetrics"],
    kind: "read",
    input: z.strictObject({
      name: serverName,
      period: z.enum(["latest", "1d", "7d", "14d"]).default("latest").describe("Time period to report"),
      max_points: z.number().int().min(2).max(2000).default(200).describe("JSON mode only: the most readings to return per metric; longer series are thinned evenly"),
      response_format: responseFormat
    }),
    handler: async ({ name, period, max_points, response_format }, signal) => {
      const data = await api<ServerMetrics>("GET", path`/v1/servers/${name}/metrics`, { query: { period }, signal });
      if (response_format === "json") {
        const thinned: Record<string, unknown[]> = {};
        const readingsAvailable: Record<string, number> = {};
        for (const [metric, series] of Object.entries(data.metrics) as Array<[string, unknown[] | undefined]>) {
          if (!series) continue;
          readingsAvailable[metric] = series.length;
          // Keep the first and last reading and spread the rest evenly between them.
          thinned[metric] =
            series.length <= max_points ? series : Array.from({ length: max_points }, (_, i) => series[Math.round((i * (series.length - 1)) / (max_points - 1))]);
        }
        return json({ server: data.server, period: data.period, readingsAvailable, metrics: thinned });
      }
      return text(`# Metrics for ${data.server} (${data.period})\n\n${metricsMarkdown(data)}`);
    }
  });

  defineTool(server, {
    name: "dreamhost_restart_server",
    title: "Restart a server",
    description: `Restart a Managed VPS, VPS or Dedicated server (other types are not supported). DESTRUCTIVE: every service on the server, including all websites and mail hosted there, is unavailable while it restarts, and in-flight work is interrupted. This cannot be undone. Confirm with the user before calling.

Rate limit: 10 requests per hour per account across all servers. Requires the servers:write permission. Returns a task; the tool waits up to wait_seconds for it. A 409 means the server is not in a state that allows a restart.

For a lighter touch after a web server config change use dreamhost_reload_server_http. For a hard reset of a Dedicated server use dreamhost_power_cycle_server.

Example: name="vps61862"`,
    operations: ["restartServer"],
    kind: "destructive",
    input: z.strictObject({ name: serverName, wait_seconds: waitSeconds }),
    handler: ({ name, wait_seconds }, signal) => operate(path`/v1/servers/${name}/restart`, wait_seconds, `Restart of ${name}`, signal)
  });

  defineTool(server, {
    name: "dreamhost_power_cycle_server",
    title: "Power cycle a server",
    description: `Power cycle a Dedicated server through its power controls (Dedicated servers only). DESTRUCTIVE: like pulling the power, it interrupts all running processes, can cause downtime and may lose unsaved data. This cannot be undone. Confirm with the user before calling, and prefer dreamhost_restart_server unless the server is unresponsive.

Rate limit: 5 requests per hour per account across all servers. Requires the servers:write permission. Returns a task; the tool waits up to wait_seconds for it. A 409 means the server is not in a state that allows it.

Example: name="dedicated12345"`,
    operations: ["powerCycleServer"],
    kind: "destructive",
    input: z.strictObject({ name: serverName, wait_seconds: waitSeconds }),
    handler: ({ name, wait_seconds }, signal) => operate(path`/v1/servers/${name}/power-cycle`, wait_seconds, `Power cycle of ${name}`, signal)
  });

  defineTool(server, {
    name: "dreamhost_reload_server_http",
    title: "Reload a server's web server",
    description: `Reload the Apache or NGINX web server on a Managed VPS or Dedicated server without restarting the server. Active connections may be briefly interrupted. This cannot be undone, but it is the least disruptive of the server operations; mention it to the user before calling.

Rate limit: 30 requests per hour per account across all servers. Requires the servers:write permission. Returns a task; the tool waits up to wait_seconds for it.

Use it to apply web server configuration changes. For a full restart use dreamhost_restart_server.

Example: name="vps61862"`,
    operations: ["reloadServerHttpService"],
    kind: "destructive",
    input: z.strictObject({ name: serverName, wait_seconds: waitSeconds }),
    handler: ({ name, wait_seconds }, signal) =>
      operate(path`/v1/servers/${name}/http/reload`, wait_seconds, `Web server reload on ${name}`, signal)
  });

  defineTool(server, {
    name: "dreamhost_list_server_users",
    title: "List server users",
    description: `List server users (the SFTP, shell, FTP and admin logins) on the account, sorted by username. Each has: id, username, type, shell (null without interactive access), server, homeDirectory and connection (host and protocols with ports). Connection protocols show what is configured, not whether the server is reachable right now; 'ftp' means unencrypted FTP. Requires the server-users:read permission.

Filters combine with AND; values within one filter are OR.

Examples:
  - "SFTP logins on vps61862" -> servers=["vps61862"], types=["sftp"]
  - "Which user owns example.com?" -> domains=["example.com"]`,
    operations: ["listServerUsers"],
    kind: "read",
    input: z.strictObject({
      usernames: z.array(z.string().min(1)).min(1).optional().describe("Username substrings, case-insensitive (OR logic)"),
      types: z.array(z.enum(SERVER_USER_TYPES)).min(1).optional().describe("Exact server-user types (OR logic)"),
      servers: z.array(z.string().min(1)).min(1).optional().describe("Exact server names (OR logic)"),
      domains: z
        .array(z.string().min(1))
        .min(1)
        .optional()
        .describe("Exact domains of associated websites (OR logic). Unicode or Punycode; case-insensitive."),
      ...pagingShape,
      response_format: responseFormat
    }),
    handler: async ({ usernames, types, servers, domains, limit, offset, response_format }, signal) => {
      const { data, meta } = await api<{ data: ServerUser[]; meta: Meta }>("GET", "/v1/server-users", {
        query: { username: usernames, type: types, server: servers, domain: domains, limit, offset },
        signal
      });
      const rows: Row[] = response_format === "json" ? data.map(u => ({ ...u })) : data.map(userRow);
      return listResult(rows, {
        title: "Server users",
        columns: ["id", "username", "type", "server", "shell", "host", "protocols"],
        total: meta.total,
        offset,
        response_format,
        emptyHint: "Check the filters."
      });
    }
  });

  defineTool(server, {
    name: "dreamhost_get_server_user",
    title: "Get a server user",
    description: `Get one server user by its ID (from dreamhost_list_server_users): username, type, shell, server, home directory and the host and ports to connect with. Passwords are never returned. Requires the server-users:read permission.

Example: server_user_id="3801899493"`,
    operations: ["getServerUser"],
    kind: "read",
    input: z.strictObject({
      server_user_id: z.string().regex(/^\d+$/).describe("Server user ID, digits only, e.g. '3801899493'"),
      response_format: responseFormat
    }),
    handler: async ({ server_user_id, response_format }, signal) => {
      const data = await api<ServerUser>("GET", path`/v1/server-users/${server_user_id}`, { signal });
      return detailResult(`Server user ${data.username}`, { ...data }, response_format as Format);
    }
  });
}
