/**
 * Websites: list and inspect websites, read access/error logs, and read traffic analytics.
 *
 * Everything here is read-only. Logs and traffic metrics exist only for fully hosted websites
 * (not VPS) and traffic metrics are unavailable while Bunny CDN is active (the API answers 409).
 */
import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { api, path } from "../api.js";
import { detailResult, listResult, markdownTable, pagingShape, responseFormat, slicePage, type Row } from "../format.js";
import { defineTool } from "../registry.js";

const domain = z
  .string()
  .min(1)
  .describe("Domain name of the website, e.g. 'example.com' (Unicode or Punycode; case-insensitive). Use dreamhost_list_websites to see valid values.");

const trafficType = z
  .enum(["visitors", "bots"])
  .describe("Which traffic to analyse: 'visitors' (human traffic) or 'bots' (crawlers and automated clients)");

const period2 = z.enum(["1d", "7d"]).describe("Analytics period: '1d' (last day) or '7d' (last 7 days)");

const logTime = (what: string, fallback: string) =>
  z.iso
    .datetime({ offset: true })
    .optional()
    .describe(`${what} (RFC 3339 timestamp with a zone, e.g. '2026-01-15T00:00:00Z'). ${fallback} The from-to interval must not exceed 7 days, and logs are kept for at most 7 days.`);

const logFrom = logTime("Inclusive start of the interval", "Defaults to 24 hours before 'to'.");
const logTo = logTime("Inclusive end of the interval", "Defaults to now, or to 7 days after 'from' if that is earlier.");

/** The API requires both ends; fill in the last 24 hours when the caller leaves them out. */
function logWindow(from: string | undefined, to: string | undefined): { from: string; to: string } {
  const DAY_MS = 24 * 60 * 60 * 1000;
  const now = Date.now();
  if (from && !to && Date.parse(from) >= now) throw new Error(`'from' (${from}) is in the future; logs only cover the past 7 days.`);
  // With only a start given, run up to now, held to the API's 7-day maximum span.
  const end = to ?? new Date(from ? Math.min(Date.parse(from) + 7 * DAY_MS, now) : now).toISOString();
  const start = from ?? new Date(Date.parse(end) - DAY_MS).toISOString();
  return { from: start, to: end };
}

const logPaging = {
  limit: z.number().int().min(1).max(200).default(50).describe("Maximum number of log entries to show from the (up to 200) fetched (1-200)"),
  offset: z.number().int().min(0).default(0).describe("Number of fetched log entries to skip, for paging through them")
};

// ---- Response types, from the OpenAPI spec ----

interface Website {
  domain: string;
  type: string;
  target?: string;
  hosting?: { type: string; server?: string };
  filesystem?: { serverUserId?: string; username?: string; documentRoot: string };
  runtime?: { phpVersion: string };
  application?: { type: string };
}

interface Series {
  total: number;
  trend?: number;
  points: Array<{ timestamp: string; count: number }>;
}

interface AccessLogEntry {
  timestamp: string;
  ip: string;
  path: string;
  statusCode: number;
  referrer: string | null;
  userAgent: string | null;
}

interface ErrorLogEntry {
  timestamp: string;
  severity: string;
  message: string;
}

interface VisitorTraffic {
  period: string;
  totalRequests: Series;
  uniqueVisitors: Series;
}

interface BotMetrics {
  period: string;
  totalRequests: Series;
  categories: Array<{ category: string; requests: Series }>;
  segments: Array<{ category: string; bots: Array<{ name: string; requestCount: number; percentage: number }> }>;
}

interface BrowserMetrics {
  period: string;
  browsers: Array<{ browser: string; requestCount: number; trend?: number }>;
}

interface DeviceMetrics {
  period: string;
  devices: Array<{ device: string; requestCount: number; trend?: number }>;
}

interface LocationMetrics {
  period: string;
  trafficType: string;
  countries: Array<{ region: string; country: string; countryCode: string; views: number; trend?: number }>;
  regions: Array<{ region: string; views: number }>;
}

interface PageMetrics {
  period: string;
  trafficType: string;
  pages: Array<{ page: string; views: number; trend?: number; points: Array<{ timestamp: string; views: number }> }>;
}

interface IpStatistics {
  period: string;
  trafficType: string;
  ips: Array<{ ip: string; organization: string; visits: number; lastVisited: string; countryCode: string | null }>;
}

// ---- Helpers ----

/** Percentage change against the comparison period, e.g. 25 -> "+25%". */
function trend(value: number | undefined): string {
  if (value === undefined) return "";
  return `${value > 0 ? "+" : ""}${value}%${value >= 1000 ? " (capped)" : ""}`;
}

function seriesLine(label: string, series: Series): string {
  const change = series.trend === undefined ? "" : `, ${trend(series.trend)} vs comparison period`;
  return `- **${label}**: ${series.total.toLocaleString("en-US")}${change}`;
}

/** Time series of several counts keyed by timestamp, as table rows. */
function seriesRows(columns: Record<string, Series>): Row[] {
  const byTime = new Map<string, Row>();
  for (const [column, series] of Object.entries(columns)) {
    for (const point of series.points) {
      const row = byTime.get(point.timestamp) ?? { time: point.timestamp };
      row[column] = point.count;
      byTime.set(point.timestamp, row);
    }
  }
  return [...byTime.values()].sort((a, b) => String(a.time).localeCompare(String(b.time)));
}

function websiteRow(site: Website): Row {
  return {
    domain: site.domain,
    type: site.type,
    hosting: site.hosting?.type ?? "",
    server: site.hosting?.server ?? "",
    username: site.filesystem?.username ?? "",
    php: site.runtime?.phpVersion ?? "",
    application: site.application?.type ?? "",
    target: site.target ?? ""
  };
}

const TRAFFIC_NOTE =
  "Requires the website-traffic:read permission. Only for fully hosted websites (not VPS); returns an error 409 while Bunny CDN is active or for unsupported configurations.";

export function registerWebsiteTools(server: McpServer): void {
  defineTool(server, {
    name: "dreamhost_list_websites",
    title: "List websites",
    description: `List the websites in the DreamHost account, with filters, sorting and pagination.

Each website has: domain, type (hosted, redirect, mirror, parked, dns_only, google_hosted), hosting {type, server}, filesystem {serverUserId, username, documentRoot}, runtime {phpVersion}, application {type} and, for redirects and mirrors, target. Fields that do not apply are absent. Filters combine with AND; several values inside one filter combine with OR.

Use dreamhost_get_website for one site. Requires the websites:read permission.

Examples:
  - "Which sites are on server vps61862?" -> servers=["vps61862"]
  - "Show all redirects, newest first" -> types=["redirect"], sort="createdAt:desc"`,
    operations: ["listWebsites"],
    kind: "read",
    input: z.strictObject({
      domains: z.array(z.string().min(1)).min(1).optional().describe("Only these exact domain names, e.g. ['example.com', 'example.org']"),
      servers: z.array(z.string().min(1).max(32)).min(1).optional().describe("Only websites on these hosting server names, e.g. ['vps61862']. Websites without a server are excluded."),
      usernames: z.array(z.string().min(1).max(32)).min(1).optional().describe("Only websites assigned to these server usernames"),
      hosting_types: z
        .array(z.enum(["shared", "web_hosting", "managed_vps", "dedicated", "vps", "dreampress"]))
        .min(1)
        .optional()
        .describe("Only websites with these hosting types. Websites without hosting information are excluded."),
      types: z
        .array(z.enum(["hosted", "redirect", "mirror", "parked", "dns_only", "google_hosted"]))
        .min(1)
        .optional()
        .describe("Only websites of these configuration types. 'google_hosted' is a legacy configuration that cannot be newly created."),
      sort: z
        .enum(["domain:asc", "domain:desc", "createdAt:desc", "createdAt:asc"])
        .default("domain:asc")
        .describe("Sort order; ties on creation date are broken by domain ascending"),
      ...pagingShape,
      response_format: responseFormat
    }),
    handler: async ({ domains, servers, usernames, hosting_types, types, sort, limit, offset, response_format }, signal) => {
      const result = await api<{ data: Website[]; meta: { limit: number; offset: number; total: number } }>("GET", "/v1/websites", {
        query: { domain: domains, server: servers, username: usernames, hostingType: hosting_types, type: types, limit, offset, sort },
        signal
      });
      const rows: Row[] = result.data.map(site => ({ ...site }));
      return listResult(response_format === "json" ? rows : result.data.map(websiteRow), {
        title: "Websites",
        columns: ["domain", "type", "hosting", "server", "username", "php", "application", "target"],
        total: result.meta.total,
        offset,
        response_format,
        emptyHint: "No websites match the filters."
      });
    }
  });

  defineTool(server, {
    name: "dreamhost_get_website",
    title: "Get a website",
    description: `Get one website by domain name: its type, hosting (type and server), filesystem (server username, document root), PHP version, application type and redirect/mirror target.

Use dreamhost_list_websites to find websites or to browse. Requires the websites:read permission. Returns 404 if the domain is not a website in this account.

Example: domain="example.com"`,
    operations: ["getWebsite"],
    kind: "read",
    input: z.strictObject({ domain, response_format: responseFormat }),
    handler: async ({ domain: site, response_format }, signal) => {
      const data = await api<Website>("GET", path`/v1/websites/${site}`, { signal });
      const lines = [
        `- **type**: ${data.type}`,
        data.target ? `- **target**: ${data.target}` : "",
        data.hosting ? `- **hosting**: ${data.hosting.type}${data.hosting.server ? ` on ${data.hosting.server}` : ""}` : "",
        data.filesystem
          ? `- **filesystem**: document root \`${data.filesystem.documentRoot}\`${data.filesystem.username ? `, user ${data.filesystem.username}` : ""}${data.filesystem.serverUserId ? ` (server user ID ${data.filesystem.serverUserId})` : ""}`
          : "",
        data.runtime ? `- **PHP version**: ${data.runtime.phpVersion}` : "",
        data.application ? `- **application**: ${data.application.type}` : ""
      ].filter(Boolean);
      return detailResult(data.domain, { ...data }, response_format, lines.join("\n"));
    }
  });

  defineTool(server, {
    name: "dreamhost_get_website_access_logs",
    title: "Get website access logs",
    description: `Get recent HTTP access log entries for a website in a time range (the last 24 hours unless from/to are given): timestamp, client IP, path, status code, referrer and user agent.

The API returns at most the 200 most recent matching entries; use limit/offset to page through them here. Logs are kept for 7 days and the from-to interval cannot exceed 7 days. Only for fully hosted websites (not VPS). Entries contain visitor IP addresses (personal data). Requires the website-logs:read permission.

For error-log lines use dreamhost_get_website_error_logs; for aggregated visitor numbers use dreamhost_get_website_visitor_traffic.

Example: find server errors in a window -> domain="example.com", from="2026-01-15T00:00:00Z", to="2026-01-15T12:00:00Z", status_code_categories=[500]`,
    operations: ["getWebsiteAccessLogs"],
    kind: "read",
    input: z.strictObject({
      domain,
      from: logFrom,
      to: logTo,
      status_code_categories: z
        .array(z.union([z.literal(100), z.literal(200), z.literal(300), z.literal(400), z.literal(500)]))
        .min(1)
        .optional()
        .describe("Only entries whose status code is in these classes: 100 (1xx), 200 (2xx), 300 (3xx), 400 (4xx), 500 (5xx)"),
      ...logPaging,
      response_format: responseFormat
    }),
    handler: async ({ domain: site, from, to, status_code_categories, limit, offset, response_format }, signal) => {
      const window = logWindow(from, to);
      const { data } = await api<{ data: AccessLogEntry[] }>("GET", path`/v1/websites/${site}/logs/access`, {
        query: { ...window, statusCodeCategory: status_code_categories?.map(String) },
        signal
      });
      const rows: Row[] = slicePage(data, limit, offset).map(entry => ({ ...entry }));
      return listResult(rows, {
        title: `Access log for ${site}, ${window.from} to ${window.to}`,
        columns: ["timestamp", "ip", "statusCode", "path", "referrer", "userAgent"],
        maxCellLength: 300,
        total: data.length,
        offset,
        response_format,
        emptyHint: "No access log entries in this range with these filters.",
        note: data.length >= 200 ? "The API caps results at the 200 most recent entries; narrow the time range or filters to see older ones." : undefined
      });
    }
  });

  defineTool(server, {
    name: "dreamhost_get_website_error_logs",
    title: "Get website error logs",
    description: `Get recent error log entries for a website in a time range (the last 24 hours unless from/to are given): timestamp, severity and message.

The API returns at most the 200 most recent matching entries; use limit/offset to page through them here. Logs are kept for 7 days and the from-to interval cannot exceed 7 days. Only for fully hosted websites (not VPS). Requires the website-logs:read permission.

For request-level logs use dreamhost_get_website_access_logs.

Examples:
  - "Any errors in the last day?" -> domain="example.com", severities=["error","critical"]
  - A specific window -> domain="example.com", from="2026-01-15T00:00:00Z", to="2026-01-16T00:00:00Z"`,
    operations: ["getWebsiteErrorLogs"],
    kind: "read",
    input: z.strictObject({
      domain,
      from: logFrom,
      to: logTo,
      severities: z
        .array(z.enum(["critical", "warning", "error", "alert", "notice", "security"]))
        .min(1)
        .optional()
        .describe("Only entries with one of these severities, e.g. ['error', 'critical']"),
      ...logPaging,
      response_format: responseFormat
    }),
    handler: async ({ domain: site, from, to, severities, limit, offset, response_format }, signal) => {
      const window = logWindow(from, to);
      const { data } = await api<{ data: ErrorLogEntry[] }>("GET", path`/v1/websites/${site}/logs/error`, {
        query: { ...window, severity: severities },
        signal
      });
      const rows: Row[] = slicePage(data, limit, offset).map(entry => ({ ...entry }));
      return listResult(rows, {
        title: `Error log for ${site}, ${window.from} to ${window.to}`,
        columns: ["timestamp", "severity", "message"],
        // The file and line that explain an error come at the end of the message.
        maxCellLength: 1000,
        total: data.length,
        offset,
        response_format,
        emptyHint: "No error log entries in this range with these filters.",
        note: data.length >= 200 ? "The API caps results at the 200 most recent entries; narrow the time range or severities to see older ones." : undefined
      });
    }
  });

  defineTool(server, {
    name: "dreamhost_get_website_visitor_traffic",
    title: "Get website visitor traffic",
    description: `Get total requests and visitor counts for a website over 1, 7 or 30 days: the period total, the percentage trend against the comparison period, and a time series for each. The visitor total is the sum of each interval's unique visitors, so someone who returns in a later interval is counted again: it overstates the number of distinct people across the period.

${TRAFFIC_NOTE}

Use dreamhost_get_website_bot_traffic for bot requests, and the page, browser, device, location and IP tools for breakdowns.

Example: domain="example.com", period="7d"`,
    operations: ["getWebsiteVisitorTraffic"],
    kind: "read",
    input: z.strictObject({
      domain,
      period: z.enum(["1d", "7d", "30d"]).describe("Analytics period: '1d', '7d' or '30d'"),
      response_format: responseFormat
    }),
    handler: async ({ domain: site, period, response_format }, signal) => {
      const data = await api<VisitorTraffic>("GET", path`/v1/websites/${site}/traffic/visitors`, { query: { period }, signal });
      const md = [
        seriesLine("Total requests", data.totalRequests),
        seriesLine("Visitors (sum of per-interval uniques, not de-duplicated across the period)", data.uniqueVisitors),
        "",
        markdownTable(seriesRows({ requests: data.totalRequests, visitors: data.uniqueVisitors }), ["time", "requests", "visitors"])
      ].join("\n");
      return detailResult(`Visitor traffic for ${site} (${data.period})`, { ...data }, response_format, md);
    }
  });

  defineTool(server, {
    name: "dreamhost_get_website_bot_traffic",
    title: "Get website bot traffic",
    description: `Get bot traffic for a website over 1 or 7 days: total bot requests with trend and time series, requests per bot category, and the individual bots (e.g. Googlebot) in each category with their share of that category.

${TRAFFIC_NOTE}

For bots broken down by page, country or IP use dreamhost_get_website_page_metrics, dreamhost_get_website_location_metrics or dreamhost_get_website_ip_statistics with traffic_type="bots".

Example: domain="example.com", period="1d"`,
    operations: ["getWebsiteBotMetrics"],
    kind: "read",
    input: z.strictObject({ domain, period: period2, response_format: responseFormat }),
    handler: async ({ domain: site, period, response_format }, signal) => {
      const data = await api<BotMetrics>("GET", path`/v1/websites/${site}/traffic/bots`, { query: { period }, signal });
      const categoryRows: Row[] = data.categories.map(c => ({ category: c.category, requests: c.requests.total, trend: trend(c.requests.trend) }));
      const botRows: Row[] = data.segments.flatMap(s =>
        s.bots.map(b => ({ category: s.category, bot: b.name, requests: b.requestCount, share: `${b.percentage}%` }))
      );
      const md = [
        seriesLine("Total bot requests", data.totalRequests),
        "",
        "## By category",
        categoryRows.length ? markdownTable(categoryRows, ["category", "requests", "trend"]) : "(none)",
        "",
        "## By bot (share within its category)",
        botRows.length ? markdownTable(botRows, ["category", "bot", "requests", "share"]) : "(none)"
      ].join("\n");
      return detailResult(`Bot traffic for ${site} (${data.period})`, { ...data }, response_format, md);
    }
  });

  defineTool(server, {
    name: "dreamhost_get_website_browser_metrics",
    title: "Get website browser metrics",
    description: `Get the distribution of a website's visitor requests by browser (Chrome, Safari, ...) over 1 or 7 days, with request counts and percentage trend against the comparison period.

${TRAFFIC_NOTE}

Example: domain="example.com", period="7d"`,
    operations: ["getWebsiteBrowserMetrics"],
    kind: "read",
    input: z.strictObject({ domain, period: period2, response_format: responseFormat }),
    handler: async ({ domain: site, period, response_format }, signal) => {
      const data = await api<BrowserMetrics>("GET", path`/v1/websites/${site}/traffic/browsers`, { query: { period }, signal });
      const rows: Row[] = data.browsers.map(b => ({ browser: b.browser, requests: b.requestCount, trend: trend(b.trend) }));
      const md = rows.length ? markdownTable(rows, ["browser", "requests", "trend"]) : "No browser data for this period.";
      return detailResult(`Browsers for ${site} (${data.period})`, { ...data }, response_format, md);
    }
  });

  defineTool(server, {
    name: "dreamhost_get_website_device_metrics",
    title: "Get website device metrics",
    description: `Get the split of a website's visitor requests between desktop and mobile over 1 or 7 days, with request counts (zero buckets included) and percentage trend. Tablet and unknown devices are not counted.

${TRAFFIC_NOTE}

Example: domain="example.com", period="7d"`,
    operations: ["getWebsiteDeviceMetrics"],
    kind: "read",
    input: z.strictObject({ domain, period: period2, response_format: responseFormat }),
    handler: async ({ domain: site, period, response_format }, signal) => {
      const data = await api<DeviceMetrics>("GET", path`/v1/websites/${site}/traffic/devices`, { query: { period }, signal });
      const rows: Row[] = data.devices.map(d => ({ device: d.device, requests: d.requestCount, trend: trend(d.trend) }));
      const md = rows.length ? markdownTable(rows, ["device", "requests", "trend"]) : "No device data for this period.";
      return detailResult(`Devices for ${site} (${data.period})`, { ...data }, response_format, md);
    }
  });

  defineTool(server, {
    name: "dreamhost_get_website_location_metrics",
    title: "Get website location metrics",
    description: `Get where a website's visitor or bot traffic comes from over 1 or 7 days: views per country (with region and trend) and per world region. Country level only; city data is not available, and unrecognised countries are excluded from the country list but counted under region "Others".

${TRAFFIC_NOTE}

Example: domain="example.com", period="7d", traffic_type="visitors"`,
    operations: ["getWebsiteLocationMetrics"],
    kind: "read",
    input: z.strictObject({ domain, period: period2, traffic_type: trafficType, response_format: responseFormat }),
    handler: async ({ domain: site, period, traffic_type, response_format }, signal) => {
      const data = await api<LocationMetrics>("GET", path`/v1/websites/${site}/traffic/locations`, {
        query: { period, trafficType: traffic_type },
        signal
      });
      const countryRows: Row[] = data.countries.map(c => ({ country: `${c.country} (${c.countryCode})`, region: c.region, views: c.views, trend: trend(c.trend) }));
      const regionRows: Row[] = data.regions.map(r => ({ ...r }));
      const md = [
        "## By region",
        markdownTable(regionRows, ["region", "views"]),
        "",
        "## By country",
        countryRows.length ? markdownTable(countryRows, ["country", "region", "views", "trend"]) : "(none)"
      ].join("\n");
      return detailResult(`${data.trafficType} locations for ${site} (${data.period})`, { ...data }, response_format, md);
    }
  });

  defineTool(server, {
    name: "dreamhost_get_website_page_metrics",
    title: "Get website page metrics",
    description: `Get the most viewed pages of a website over 1 or 7 days for visitor or bot traffic: decoded path, views, trend, and a per-page time series (JSON mode only; Markdown shows views and trend).

The API returns all popular pages at once; use limit/offset to page through them here. ${TRAFFIC_NOTE}

Example: domain="example.com", period="7d", traffic_type="visitors"`,
    operations: ["getWebsitePageMetrics"],
    kind: "read",
    input: z.strictObject({ domain, period: period2, traffic_type: trafficType, ...pagingShape, response_format: responseFormat }),
    handler: async ({ domain: site, period, traffic_type, limit, offset, response_format }, signal) => {
      const data = await api<PageMetrics>("GET", path`/v1/websites/${site}/traffic/pages`, { query: { period, trafficType: traffic_type }, signal });
      const page = slicePage(data.pages, limit, offset);
      const rows: Row[] = response_format === "json" ? page.map(p => ({ ...p })) : page.map(p => ({ page: p.page, views: p.views, trend: trend(p.trend) }));
      return listResult(rows, {
        title: `Top pages (${data.trafficType}) for ${site}, ${data.period}`,
        columns: ["page", "views", "trend"],
        total: data.pages.length,
        offset,
        response_format,
        emptyHint: "No page views recorded in this period."
      });
    }
  });

  defineTool(server, {
    name: "dreamhost_get_website_ip_statistics",
    title: "Get website IP statistics",
    description: `Get visit statistics per client IP address for a website over 1 or 7 days, for visitor or bot traffic: IP, owning organization, visit count, last visit time and country code. Contains individual IP addresses, which may be personal data.

The API returns all IPs at once; use limit/offset to page through them here. ${TRAFFIC_NOTE}

Example: find the noisiest bot IPs -> domain="example.com", period="1d", traffic_type="bots"`,
    operations: ["getWebsiteIpStatistics"],
    kind: "read",
    input: z.strictObject({ domain, period: period2, traffic_type: trafficType, ...pagingShape, response_format: responseFormat }),
    handler: async ({ domain: site, period, traffic_type, limit, offset, response_format }, signal) => {
      const data = await api<IpStatistics>("GET", path`/v1/websites/${site}/traffic/ips`, { query: { period, trafficType: traffic_type }, signal });
      const rows: Row[] = slicePage(data.ips, limit, offset).map(ip => ({ ...ip }));
      return listResult(rows, {
        title: `IP statistics (${data.trafficType}) for ${site}, ${data.period}`,
        columns: ["ip", "organization", "visits", "lastVisited", "countryCode"],
        total: data.ips.length,
        offset,
        response_format,
        emptyHint: "No traffic recorded in this period."
      });
    }
  });
}
