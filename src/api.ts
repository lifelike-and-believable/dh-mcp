/**
 * DreamHost API v1 client.
 *
 * REST over HTTPS at https://api.dreamhost.com/v1, authenticated with
 * `Authorization: Bearer <key>`. Errors are HTTP statuses with a JSON body:
 * { code, message, correlationId, details?, requiredPermissions? }.
 *
 * Reference: spec/dreamhost-v1.openapi.json (from https://developers.dreamhost.com/).
 */
import { randomUUID } from "node:crypto";

export const API_BASE_URL = (process.env.DREAMHOST_API_URL ?? "https://api.dreamhost.com").replace(/\/+$/, "");
export const PANEL_KEYS_URL = "https://panel.dreamhost.com/?tree=api.dashboard";

const TIMEOUT_MS = Number(process.env.DREAMHOST_TIMEOUT_MS ?? 30_000);
/** Longest Retry-After we will sit through ourselves before handing the wait back to the caller. */
const MAX_RETRY_WAIT_S = 10;

export type Method = "GET" | "POST" | "PUT" | "DELETE";
export type QueryValue = string | number | boolean | readonly string[] | undefined;

export interface RequestOptions {
  query?: Record<string, QueryValue>;
  body?: unknown;
  /**
   * Send an Idempotency-Key with this write. Only for operations whose spec accepts one.
   * With a key, a request that timed out or hit a gateway error is retried once safely.
   */
  idempotent?: boolean;
  signal?: AbortSignal;
}

interface ErrorDetail {
  field?: string;
  code: string;
  message: string;
}

interface ErrorBody {
  code?: string;
  message?: string;
  correlationId?: string;
  details?: ErrorDetail[];
  requiredPermissions?: string[];
}

/** A failed DreamHost request. `message` is written for the model: what went wrong and what to do next. */
export class DreamHostError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly extra: {
      correlationId?: string;
      requiredPermissions?: string[];
      details?: ErrorDetail[];
      retryAfterSeconds?: number;
    } = {}
  ) {
    super(message);
    this.name = "DreamHostError";
  }
}

/**
 * Build a request path with every interpolated value percent-encoded, so a
 * domain, address or ID supplied by the caller can never add path segments.
 *   path`/v1/dns/${domain}`
 */
export function path(strings: TemplateStringsArray, ...values: Array<string | number>): string {
  return strings.reduce((out, part, i) => out + part + (i < values.length ? encodeURIComponent(String(values[i])) : ""), "");
}

function getKey(): string {
  const key = process.env.DREAMHOST_API_KEY?.trim();
  if (!key) {
    throw new DreamHostError(
      0,
      "no_api_key",
      `DREAMHOST_API_KEY is not set. Create a key at ${PANEL_KEYS_URL} and pass it to this server as an environment variable.`
    );
  }
  return key;
}

/** Remove the API key from any text before it can reach a log or the model. */
export function redact(text: string): string {
  const key = process.env.DREAMHOST_API_KEY?.trim();
  return key ? text.split(key).join("[REDACTED]") : text;
}

/** Advice keyed by DreamHost's stable error `code`; falls back to the HTTP status. */
function hint(status: number, body: ErrorBody, retryAfter?: number): string {
  const code = body.code ?? "";
  if (body.requiredPermissions?.length) {
    return (
      `This API key lacks the permission(s): ${body.requiredPermissions.join(", ")}. ` +
      `Read and write are granted separately. Edit the key's permissions at ${PANEL_KEYS_URL} (changes apply immediately), ` +
      `or call dreamhost_get_api_identity to see what this key can do.`
    );
  }
  if (code === "dns_record_protected") {
    return "That DNS record is managed by DreamHost (isProtected=true) and cannot be changed through the API. Change the hosting or mail setting that owns it in the panel instead.";
  }
  if (code === "idempotency_key_in_progress") return "The same request is still being processed. Wait a few seconds, then check the resource before retrying.";
  if (code === "idempotency_key_conflict") return "Retry the call; a fresh idempotency key will be used.";
  switch (status) {
    case 400:
      return "Fix the arguments named above and call again.";
    case 401:
      return `DreamHost rejected the API key. Check DREAMHOST_API_KEY. Keys from the retired pre-2026 API do not work; create a new one at ${PANEL_KEYS_URL}.`;
    case 403:
      return "The account is not allowed to do this (plan, product or account restriction rather than a missing key permission).";
    case 404:
      return "Check the identifier. It must be a resource in this DreamHost account: use the matching list tool (dreamhost_list_websites, dreamhost_list_servers, ...) to see valid values.";
    case 409:
      return "The change conflicts with the resource's current state. List the resource to see what is there, then adjust the request.";
    case 429:
      return `Rate limit reached${retryAfter !== undefined ? `; wait ${retryAfter}s before retrying` : ""}. Limits are per account: 500 GET/min, 300 POST or PUT/hour, 100 DELETE/hour.`;
    default:
      return status >= 500 ? "This is a DreamHost-side failure. Retry shortly; for a write, check the resource first to see whether the change was applied." : "";
  }
}

function describe(method: Method, url: URL, status: number, body: ErrorBody, retryAfter?: number): string {
  const lines = [`DreamHost API error ${status}${body.code ? ` (${body.code})` : ""} on ${method} ${url.pathname}: ${body.message ?? "no message"}`];
  for (const detail of body.details ?? []) {
    lines.push(`- ${detail.field ? `${detail.field}: ` : ""}${detail.message} [${detail.code}]`);
  }
  const advice = hint(status, body, retryAfter);
  if (advice) lines.push(advice);
  if (body.correlationId) lines.push(`Correlation ID for DreamHost support: ${body.correlationId}`);
  return lines.join("\n");
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(signal.reason);
      },
      { once: true }
    );
  });

/**
 * Call the DreamHost API and return the parsed JSON body (undefined for 204).
 *
 * Retries once, and only when a repeat is safe: GETs, and writes carrying an
 * idempotency key. Retried conditions are network failures, timeouts, 502/503/504,
 * and 429 with a short Retry-After.
 */
export async function api<T = unknown>(method: Method, pathname: string, options: RequestOptions = {}): Promise<T> {
  const key = getKey();
  const url = new URL(API_BASE_URL + pathname);
  for (const [name, value] of Object.entries(options.query ?? {})) {
    if (value === undefined || value === "") continue;
    if (typeof value === "object") {
      if (value.length > 0) url.searchParams.set(name, value.join(","));
    } else {
      url.searchParams.set(name, String(value));
    }
  }

  const headers: Record<string, string> = {
    Authorization: `Bearer ${key}`,
    Accept: "application/json",
    "User-Agent": "dreamhost-mcp-server"
  };
  if (options.body !== undefined) headers["Content-Type"] = "application/json";
  if (options.idempotent && method !== "GET") headers["Idempotency-Key"] = randomUUID();
  const repeatable = method === "GET" || Boolean(headers["Idempotency-Key"]);

  for (let attempt = 1; ; attempt++) {
    const canRetry = repeatable && attempt === 1;
    const timeout = AbortSignal.timeout(TIMEOUT_MS);
    let response: Response;
    try {
      response = await fetch(url, {
        method,
        headers,
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
        signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout
      });
    } catch (error) {
      if (options.signal?.aborted) throw error;
      if (canRetry) {
        await sleep(1000, options.signal);
        continue;
      }
      const timedOut = error instanceof DOMException && error.name === "TimeoutError";
      const what = timedOut ? `did not answer within ${TIMEOUT_MS / 1000}s` : `could not be reached (${error instanceof Error ? error.message : String(error)})`;
      const after = method === "GET" ? "Try again shortly." : "The change may or may not have been applied: check the resource before retrying.";
      throw new DreamHostError(0, timedOut ? "timeout" : "network_error", redact(`DreamHost ${what} on ${method} ${url.pathname}. ${after}`));
    }

    if (response.status === 204) return undefined as T;
    const raw = await response.text();

    if (response.ok) {
      if (!raw) return undefined as T;
      try {
        return JSON.parse(raw) as T;
      } catch {
        throw new DreamHostError(response.status, "bad_response", redact(`DreamHost returned a non-JSON body on ${method} ${url.pathname}: ${raw.slice(0, 200)}`));
      }
    }

    const retryHeader = Number(response.headers.get("Retry-After"));
    const retryAfter = response.headers.has("Retry-After") && Number.isFinite(retryHeader) ? retryHeader : undefined;
    const transient = [502, 503, 504].includes(response.status);
    const shortLimit = response.status === 429 && retryAfter !== undefined && retryAfter <= MAX_RETRY_WAIT_S;
    if (canRetry && (transient || shortLimit)) {
      await sleep(shortLimit ? retryAfter * 1000 + 250 : 1500, options.signal);
      continue;
    }

    let body: ErrorBody = {};
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === "object") body = parsed as ErrorBody;
    } catch {
      body = { message: raw.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 200) || response.statusText };
    }
    body.correlationId ??= response.headers.get("Correlation-ID") ?? undefined;
    throw new DreamHostError(response.status, body.code ?? `http_${response.status}`, redact(describe(method, url, response.status, body, retryAfter)), {
      correlationId: body.correlationId,
      requiredPermissions: body.requiredPermissions,
      details: body.details,
      retryAfterSeconds: retryAfter
    });
  }
}

// ---- Tasks: the tracking handle returned by asynchronous writes (DNS changes, server operations) ----

export interface Task {
  taskId: string;
  /** Extensible: scheduled | success | failure | died | killed | ... */
  status: string;
  createdAt: string;
  completedAt: string | null;
}

export function getTask(taskId: string, signal?: AbortSignal): Promise<Task> {
  return api<Task>("GET", path`/v1/tasks/${taskId}`, { signal });
}

/** Poll a task until it leaves `scheduled` or the wait runs out. Returns the last status seen. */
export async function waitForTask(task: Task, waitSeconds: number, signal?: AbortSignal): Promise<Task> {
  const deadline = Date.now() + waitSeconds * 1000;
  let current = task;
  let delay = 1000;
  while (current.status === "scheduled" && Date.now() + delay <= deadline) {
    await sleep(delay, signal);
    current = await getTask(current.taskId, signal);
    delay = Math.min(delay * 1.5, 5000);
  }
  return current;
}

/** One sentence on where a task stands and what, if anything, to do about it. */
export function describeTask(task: Task): string {
  switch (task.status) {
    case "success":
      return `Task ${task.taskId} completed successfully.`;
    case "scheduled":
      return `Task ${task.taskId} is still in progress. Check it later with dreamhost_get_task (task_id="${task.taskId}").`;
    default:
      return `Task ${task.taskId} ended with status "${task.status}": the change was NOT applied cleanly. List the resource to see its actual state before retrying.`;
  }
}
