/**
 * Website performance: Lighthouse scores, report history and on-demand scans.
 *
 * Available only for fully hosted websites (not VPS-hosted). Starting a scan
 * returns a batch ID rather than a Task; the scan runs for a while and is
 * tracked with the scan-status operation.
 */
import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { api, path, sleep } from "../api.js";
import { detailResult, json, markdownTable, responseFormat, show, text, type Row, type ToolResult } from "../format.js";
import { defineTool } from "../registry.js";

const DEVICES = ["desktop", "mobile"] as const;
const LOCATIONS = ["us_west_2", "ap_southeast_1", "us_east_1", "eu_central_1"] as const;

const domain = z
  .string()
  .min(1)
  .describe("Domain name of the website, e.g. 'example.com'. Must be a fully hosted website (not VPS-hosted).");

const device = z.enum(DEVICES).describe("Device profile used for the Lighthouse scan: 'desktop' or 'mobile'");

interface Scores {
  performance?: number;
  accessibility?: number;
  bestPractices?: number;
  seo?: number;
}

interface SeriesPoint {
  timestamp: string;
  score: number;
}

interface Series {
  metricName: string;
  points: SeriesPoint[];
}

interface HistoryEntry {
  timestamp: string;
  location: string;
  reportType: string;
  scores: Scores;
}

interface PerformanceOverview {
  locations: string[];
  overview: { overallScore: Scores; trends: Scores };
  scoreOverTime: { series: Series[] };
  locationOverTime: { series: Series[] };
  history: HistoryEntry[];
}

interface ReportSummary {
  timestamp: string;
  reportType: string;
  location: string;
  device: string;
  scores: Scores;
}

interface ReportList {
  reports: ReportSummary[];
  nextCursor: string | null;
}

interface Audit {
  id: string;
  title?: string;
  description?: string;
  numericValue: number | null;
  displayValue: string | null;
  [key: string]: unknown;
}

interface PerformanceReport {
  timestamp: string;
  device: string;
  location: string;
  scores: Scores;
  lighthouseVersion: string;
  audits: {
    metrics: Audit[];
    insights: Audit[];
    diagnostic: Audit[];
    passedAudits: Audit[];
    notApplicable: Audit[];
  };
  reportType: string;
}

interface ScanAccepted {
  batchId: string;
  status: string;
  triggeredAt: string;
}

interface ScanStatus extends ScanAccepted {
  totalScans: number;
  completedScans: number;
  failedScans: number;
}

interface ScanAvailability {
  available: boolean;
  nextAvailableAt: string | null;
}

/** Scan statuses that mean "still working". The enum is extensible, so anything else is treated as finished. */
const IN_PROGRESS = new Set(["pending", "running"]);

function getScanStatus(zone: string, batchId: string, signal?: AbortSignal): Promise<ScanStatus> {
  return api<ScanStatus>("GET", path`/v1/websites/${zone}/performance/scans/${batchId}`, { signal });
}

/** Poll scan status until it leaves pending/running or the wait runs out. Returns the last status seen. */
async function waitForScan(zone: string, first: ScanAccepted, waitSeconds: number, signal?: AbortSignal): Promise<ScanAccepted | ScanStatus> {
  const deadline = Date.now() + waitSeconds * 1000;
  let current: ScanAccepted | ScanStatus = first;
  let delay = 3000;
  while (IN_PROGRESS.has(current.status) && Date.now() + delay <= deadline) {
    await sleep(delay, signal);
    current = await getScanStatus(zone, first.batchId, signal);
    delay = Math.min(delay * 1.5, 10_000);
  }
  return current;
}

const score = (value: number | undefined): string => (value === undefined ? "n/a" : String(Math.round(value)));
const trend = (value: number | undefined): string => (value === undefined ? "" : `${value > 0 ? "+" : ""}${Math.round(value * 10) / 10}%`);

function scoreRow(label: string, scores: Scores): Row {
  return {
    scan: label,
    performance: score(scores.performance),
    accessibility: score(scores.accessibility),
    "best practices": score(scores.bestPractices),
    seo: score(scores.seo)
  };
}

const SCORE_COLUMNS = ["scan", "performance", "accessibility", "best practices", "seo"];

function clip(value: string | undefined, max: number): string {
  if (!value) return "";
  const flat = value.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 3)}...` : flat;
}

function auditLines(audits: Audit[], max: number): string[] {
  const shown = audits.slice(0, max).map(audit => {
    const value = audit.displayValue ? `: ${audit.displayValue}` : "";
    return `- **${audit.title ?? audit.id}**${value} (\`${audit.id}\`)`;
  });
  if (audits.length > max) shown.push(`- ... and ${audits.length - max} more (use response_format="json" for all)`);
  return shown;
}

const statusLine = (status: ScanAccepted | ScanStatus): string => {
  const progress =
    "totalScans" in status ? ` ${status.completedScans}/${status.totalScans} tests done, ${status.failedScans} failed.` : "";
  return `Status: ${status.status}.${progress}`;
};

function statusAdvice(zone: string, status: ScanAccepted | ScanStatus): string {
  const check = `Check progress with dreamhost_get_website_performance_scan_status (domain="${zone}", batch_id="${status.batchId}").`;
  switch (status.status) {
    case "completed":
      return "All tests succeeded. See the results with dreamhost_list_website_performance_reports or dreamhost_get_website_performance.";
    case "partial_success":
      return "All tests have finished, but some failed. The successful reports are available in report history (dreamhost_list_website_performance_reports).";
    case "failed":
      return "Every test failed and no report was produced. Check dreamhost_get_website_performance_scan_availability before trying again.";
    case "pending":
    case "running":
      return `The scan is still in progress; it tests desktop and mobile from several regions and can take a few minutes. ${check}`;
    default:
      return check;
  }
}

export function registerPerformanceTools(server: McpServer): void {
  defineTool(server, {
    name: "dreamhost_get_website_performance",
    title: "Get website performance overview",
    description: `Get the Lighthouse performance overview of a website for one device: category scores (performance, accessibility, best practices, SEO; 0-100, higher is better), percentage trends against the previous scans, score history over time, per-location history and the list of recent scans.

Scores come from automated Google Lighthouse scans, not real-user measurements. Only fully hosted websites are supported (not VPS-hosted; those return a 409). Requires the website-performance:read permission.

Use dreamhost_list_website_performance_reports to page through individual reports and dreamhost_get_website_performance_report for the detailed audits of one report. To trigger a fresh scan use dreamhost_start_website_performance_scan.

Example: "How fast is example.com on mobile?" -> domain="example.com", device="mobile"`,
    operations: ["getWebsitePerformanceOverview"],
    kind: "read",
    input: z.strictObject({
      domain,
      device,
      response_format: responseFormat
    }),
    handler: async ({ domain: zone, device: deviceProfile, response_format }, signal) => {
      const data = await api<PerformanceOverview>("GET", path`/v1/websites/${zone}/performance`, { query: { device: deviceProfile }, signal });
      if (response_format === "json") return json({ ...data });

      const { overallScore, trends } = data.overview;
      const parts = [
        `Scores are Lighthouse category scores from 0 to 100 (higher is better), device: ${deviceProfile}. Locations tested: ${data.locations.join(", ") || "none"}.`,
        "",
        "## Current scores",
        markdownTable(
          [
            scoreRow("score", overallScore),
            {
              scan: "trend vs previous scans",
              performance: trend(trends.performance),
              accessibility: trend(trends.accessibility),
              "best practices": trend(trends.bestPractices),
              seo: trend(trends.seo)
            }
          ],
          SCORE_COLUMNS
        )
      ];

      const history = data.history.slice(0, 15);
      if (history.length > 0) {
        parts.push(
          "",
          `## Recent scans (${history.length} of ${data.history.length})`,
          markdownTable(
            history.map(entry => ({ ...scoreRow(entry.timestamp, entry.scores), location: entry.location, type: entry.reportType })),
            ["scan", "location", "type", "performance", "accessibility", "best practices", "seo"]
          ),
          "",
          "Open one with dreamhost_get_website_performance_report (timestamp, device and location)."
        );
      } else {
        parts.push("", "No scans yet. Start one with dreamhost_start_website_performance_scan.");
      }
      if (data.scoreOverTime.series.length > 0) {
        parts.push(
          "",
          "## Score over time",
          ...data.scoreOverTime.series.map(series => {
            const points = series.points;
            const first = points[0];
            const last = points[points.length - 1];
            return first && last
              ? `- **${series.metricName}**: ${score(first.score)} (${first.timestamp}) -> ${score(last.score)} (${last.timestamp}), ${points.length} points`
              : `- **${series.metricName}**: no data`;
          }),
          "(use response_format=\"json\" for every point and the per-location series)"
        );
      }
      return detailResult(`Performance of ${zone} (${deviceProfile})`, { ...data }, "markdown", parts.join("\n"));
    }
  });

  defineTool(server, {
    name: "dreamhost_list_website_performance_reports",
    title: "List website performance reports",
    description: `List a website's Lighthouse reports, newest first, across both devices and all test locations. Each entry has the timestamp, device, location, report type (origin of the scan) and the four category scores.

Pagination uses an opaque cursor and page sizes vary: pass the returned next_cursor unchanged as cursor to get older reports; next_cursor is null on the last page. Reports have no ID: timestamp + device + location identify one, and are what dreamhost_get_website_performance_report needs to open it. Only fully hosted websites are supported. Requires the website-performance:read permission.

Example: "Show the latest scans for example.com" -> domain="example.com"`,
    operations: ["listWebsitePerformanceReports"],
    kind: "read",
    input: z.strictObject({
      domain,
      cursor: z
        .string()
        .min(1)
        .optional()
        .describe("Opaque cursor from a previous call's next_cursor, to get older reports. Omit for the newest reports. Pass it unchanged."),
      response_format: responseFormat
    }),
    handler: async ({ domain: zone, cursor, response_format }, signal) => {
      const data = await api<ReportList>("GET", path`/v1/websites/${zone}/performance/reports`, { query: { cursor }, signal });
      const nextCursor = data.nextCursor ?? null;
      if (response_format === "json") {
        return json({ count: data.reports.length, reports: data.reports, has_more: nextCursor !== null, next_cursor: nextCursor });
      }
      if (data.reports.length === 0) {
        return text(`# Performance reports for ${zone}\nNo reports found. Start a scan with dreamhost_start_website_performance_scan.`);
      }
      const rows: Row[] = data.reports.map(report => ({
        timestamp: report.timestamp,
        device: report.device,
        location: report.location,
        type: report.reportType,
        performance: score(report.scores.performance),
        accessibility: score(report.scores.accessibility),
        "best practices": score(report.scores.bestPractices),
        seo: score(report.scores.seo)
      }));
      const lines = [
        `# Performance reports for ${zone}`,
        `Showing ${rows.length} reports, newest first. Scores are 0-100, higher is better.`,
        "",
        markdownTable(rows, ["timestamp", "device", "location", "type", "performance", "accessibility", "best practices", "seo"])
      ];
      if (nextCursor) lines.push("", `More reports: call again with cursor=${nextCursor}`);
      return text(lines.join("\n"));
    }
  });

  defineTool(server, {
    name: "dreamhost_get_website_performance_report",
    title: "Get a website performance report",
    description: `Get the detailed Lighthouse report for one scan: category scores plus the audits grouped as metrics (FCP, LCP, TBT, CLS, Speed Index ...), insights, diagnostics, passed audits and not-applicable audits.

A report is identified by timestamp + device + location, copied exactly from dreamhost_list_website_performance_reports or dreamhost_get_website_performance. Results are lab data, not real-user measurements. Markdown shows the scores, the core metrics and the top insights and diagnostics; JSON returns every audit in full. Only fully hosted websites are supported. Requires the website-performance:read permission.

Example: domain="example.com", timestamp="2026-03-01T04:12:09Z", device="mobile", location="us_east_1"`,
    operations: ["getWebsitePerformanceReport"],
    kind: "read",
    input: z.strictObject({
      domain,
      timestamp: z.iso.datetime({ offset: true }).describe("Exact scan timestamp (ISO 8601 date-time) of the report, as listed in the report history"),
      device,
      location: z.enum(LOCATIONS).describe("Region the test ran from: us_west_2, ap_southeast_1, us_east_1 or eu_central_1"),
      response_format: responseFormat
    }),
    handler: async ({ domain: zone, timestamp, device: deviceProfile, location, response_format }, signal) => {
      const report = await api<PerformanceReport>("GET", path`/v1/websites/${zone}/performance/reports/${timestamp}`, {
        query: { device: deviceProfile, location },
        signal
      });
      if (response_format === "json") return json({ ...report });

      const { audits } = report;
      const parts = [
        `Lighthouse ${report.lighthouseVersion}, ${report.device}, from ${report.location}, scanned ${report.timestamp} (${report.reportType}). Lab data, not real-user measurements.`,
        "",
        "## Scores (0-100, higher is better)",
        markdownTable([scoreRow("score", report.scores)], SCORE_COLUMNS)
      ];
      if (audits.metrics.length > 0) {
        parts.push(
          "",
          "## Core metrics",
          markdownTable(
            audits.metrics.map(metric => ({ metric: metric.title ?? metric.id, value: metric.displayValue ?? show(metric.numericValue) })),
            ["metric", "value"]
          )
        );
      }
      if (audits.insights.length > 0) {
        parts.push("", `## Insights (${audits.insights.length})`, ...auditLines(audits.insights, 12));
      }
      if (audits.diagnostic.length > 0) {
        parts.push("", `## Diagnostics (${audits.diagnostic.length})`, ...auditLines(audits.diagnostic, 10));
      }
      parts.push(
        "",
        `Also: ${audits.passedAudits.length} passed audits, ${audits.notApplicable.length} not applicable. Use response_format="json" for every audit with descriptions and values.`
      );
      const top = audits.insights[0];
      if (top?.description) parts.push("", `Top insight: ${clip(top.description, 300)}`);
      return detailResult(`Performance report for ${zone}`, { ...report }, "markdown", parts.join("\n"));
    }
  });

  defineTool(server, {
    name: "dreamhost_get_website_performance_scan_availability",
    title: "Check whether a performance scan can start",
    description: `Check whether a new manual performance scan can be started right now for a website. Manual scans are limited to one per website per hour and five per account per hour; scans started from the DreamHost Panel and the API share these limits, scheduled scans do not count. Returns available (boolean) and next_available_at (when both limits are expected to have expired, null if available now).

Always call this before dreamhost_start_website_performance_scan. Availability can still change between this check and the start call. Only fully hosted websites are supported. Requires the website-performance:read permission.

Example: domain="example.com"`,
    operations: ["getWebsitePerformanceScanAvailability"],
    kind: "read",
    input: z.strictObject({
      domain,
      response_format: responseFormat
    }),
    handler: async ({ domain: zone, response_format }, signal) => {
      const data = await api<ScanAvailability>("GET", path`/v1/websites/${zone}/performance/scans/availability`, { signal });
      const summary = data.available
        ? `A new performance scan can be started for ${zone} now (dreamhost_start_website_performance_scan).`
        : `A new performance scan cannot be started for ${zone} yet. Earliest expected time: ${data.nextAvailableAt ?? "unknown"} (one scan per website per hour, five per account per hour).`;
      if (response_format === "json") return json({ available: data.available, next_available_at: data.nextAvailableAt, summary });
      return text(`# Scan availability for ${zone}\n${summary}`);
    }
  });

  defineTool(server, {
    name: "dreamhost_start_website_performance_scan",
    title: "Start a website performance scan",
    description: `Start a new Lighthouse performance scan of a website. The scan tests desktop and mobile from several geographic regions and produces new reports in the website's report history.

This uses scan quota: manual scans are limited to one per website per hour and five per account per hour (shared with the DreamHost Panel; scheduled scans do not count). Call dreamhost_get_website_performance_scan_availability first and do not start a scan unless it says available. Only fully hosted websites are supported (not VPS-hosted). Requires the website-performance:write permission.

Returns a batch ID, not a task. With wait_seconds > 0 this tool polls the scan status for up to that long; a scan usually takes a few minutes, so it is normal to return with the scan still running. Check on it later with dreamhost_get_website_performance_scan_status, and read results with dreamhost_list_website_performance_reports once it has completed.

Example: domain="example.com", wait_seconds=60`,
    operations: ["startWebsitePerformanceScan", "getWebsitePerformanceScanStatus"],
    kind: "write",
    input: z.strictObject({
      domain,
      wait_seconds: z
        .number()
        .int()
        .min(0)
        .max(120)
        .default(0)
        .describe("How long to wait for the scan to finish before returning (0-120). 0 returns immediately with the batch ID.")
    }),
    handler: async ({ domain: zone, wait_seconds }, signal) => {
      const accepted = await api<ScanAccepted>("POST", path`/v1/websites/${zone}/performance/scans`, { idempotent: true, signal });
      const started = `Started performance scan ${accepted.batchId} for ${zone} (triggered ${accepted.triggeredAt}).`;
      let latest: ScanAccepted | ScanStatus;
      try {
        latest = await waitForScan(zone, accepted, wait_seconds, signal);
      } catch (error) {
        // The scan is already running and has used quota; a failed status check must not read as a failed start.
        if (signal.aborted) throw error;
        const reason = (error instanceof Error ? error.message : String(error)).split("\n")[0];
        return text(
          [
            started,
            `Its status could not be checked (${reason}). The scan is still going ahead: do NOT start another.`,
            `Check it with dreamhost_get_website_performance_scan_status (domain="${zone}", batch_id="${accepted.batchId}").`
          ].join("\n")
        );
      }
      return text([started, statusLine(latest), statusAdvice(zone, latest)].join("\n"));
    }
  });

  defineTool(server, {
    name: "dreamhost_get_website_performance_scan_status",
    title: "Get performance scan status",
    description: `Get the progress of a performance scan started earlier: status (pending, running, completed, partial_success, failed), triggered time and counters for total, completed and failed tests (one test per device and location).

completed means every test succeeded; partial_success means all finished with a mix of successes and failures (successful reports are still in report history); failed means all tests failed. Counters can change because failed tests are retried automatically. Scan tracking is temporary: an unknown or expired batch ID returns 404, which does not necessarily mean the scan never ran. Requires the website-performance:read permission.

Use the batch_id returned by dreamhost_start_website_performance_scan. Example: domain="example.com", batch_id="3f2b8c1e-5a7d-4e29-9c0b-1a2b3c4d5e6f"`,
    operations: ["getWebsitePerformanceScanStatus"],
    kind: "read",
    input: z.strictObject({
      domain,
      batch_id: z.guid().describe("Batch ID of the scan, as returned when it was started"),
      response_format: responseFormat
    }),
    handler: async ({ domain: zone, batch_id, response_format }, signal): Promise<ToolResult> => {
      const status = await getScanStatus(zone, batch_id, signal);
      if (response_format === "json") return json({ ...status });
      return text([`# Performance scan ${status.batchId} for ${zone}`, `Triggered ${status.triggeredAt}.`, statusLine(status), statusAdvice(zone, status)].join("\n"));
    }
  });
}
