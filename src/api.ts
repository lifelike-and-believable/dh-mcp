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

const TIMEOUT_MS = parseTimeout(process.env.DREAMHOST_TIMEOUT_MS);
/** Longest Retry-After we will sit through ourselves before handing the wait back to the caller. */
const MAX_RETRY_WAIT_S = 10;

/** An unset, empty or malformed value falls back to 30s rather than breaking every request. */
function parseTimeout(raw: string | undefined): number {
  const value = Number.parseInt(raw ?? "", 10);
  return Number.isFinite(value) && value >= 1000 ? value : 30_000;
}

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
 * domain, address or ID supplied by the caller can never add or remove path segments.
 *   path`/v1/dns/${domain}`
 */
export function path(strings: TemplateStringsArray, ...values: Array<string | number>): string {
  for (const value of values) {
    // "." and ".." survive percent-encoding and are collapsed by URL parsing, which would address a different resource.
    if (/^\.{1,2}$/.test(String(value))) throw new Error(`"${value}" is not a valid identifier.`);
  }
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
  if (code === "idempotency_key_in_progress") {
    return "DreamHost is still processing this same request, so it was most likely accepted. Do NOT send it again: list the resource to see whether the change has been applied.";
  }
  if (code === "idempotency_key_result_unavailable") {
    return "DreamHost received this request before but cannot report its outcome. Check the resource's current state before sending it again.";
  }
  if (code === "operation_in_progress") return "Another operation on this resource is still running. Wait for it to finish, then try again.";
  switch (status) {
    case 400:
      return "Fix the arguments named above and call again.";
    case 401:
      return `DreamHost rejected the API key. Check DREAMHOST_API_KEY. Keys from the retired pre-2026 API do not work; create a new one at ${PANEL_KEYS_URL}.`;
    case 403:
      return "DreamHost refused this. It did not name a missing key permission, so the cause may be a plan, product or account restriction; dreamhost_get_api_identity shows what the key holds.";
    case 404:
      return "Check the identifier. It must be a resource in this DreamHost account: use the matching list tool (dreamhost_list_websites, dreamhost_list_servers, ...) to see valid values.";
    case 409:
      return "The change conflicts with the resource's current state. List the resource to see what is there, then adjust the request.";
    case 429:
      return `Rate limit reached${retryAfter !== undefined ? `; wait ${retryAfter}s before retrying` : ""}. Limits are per account and shared by all its keys; some operations (server restarts, announcements, scans) have much lower limits of their own, given in the tool's description.`;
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

/** Wait, or reject as soon as the signal aborts. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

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
      // The API rejects repeated values in a filter.
      if (value.length > 0) url.searchParams.set(name, [...new Set(value)].join(","));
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

  let inProgressWaits = 0;
  for (let attempt = 1; ; attempt++) {
    const canRetry = repeatable && attempt === 1;
    const timeout = AbortSignal.timeout(TIMEOUT_MS);
    let response: Response;
    let raw: string;
    try {
      response = await fetch(url, {
        method,
        headers,
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
        signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout
      });
      // Reading the body can stall or reset too, so it shares the same handling.
      raw = response.status === 204 ? "" : await response.text();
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

    // Our own retry reached DreamHost while the first attempt was still being handled.
    // The spec says to ask again with the same key, which returns the original outcome.
    if (body.code === "idempotency_key_in_progress" && headers["Idempotency-Key"] && inProgressWaits < 3) {
      inProgressWaits++;
      await sleep(2000, options.signal);
      continue;
    }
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
  /** Extensible: scheduled | success | failure | died | killed | canceled | ... */
  status: string;
  createdAt: string;
  completedAt: string | null;
}

/** A task as last seen, plus the reason if its status could not be refreshed. */
export interface TrackedTask extends Task {
  checkError?: string;
}

const FAILED_STATUSES = new Set(["failure", "died", "killed", "canceled"]);

/** Statuses are an extensible enum: anything not known to be final is treated as still running. */
export function isFinished(task: Task): boolean {
  return task.status === "success" || FAILED_STATUSES.has(task.status);
}

export function getTask(taskId: string, signal?: AbortSignal): Promise<Task> {
  return api<Task>("GET", path`/v1/tasks/${taskId}`, { signal });
}

/**
 * Poll a task until it finishes or the wait runs out, and return the last status seen.
 *
 * Never throws for a failed status check: the operation behind the task has already
 * been accepted, and an error here would read as "the operation failed" and invite
 * a second restart or a duplicate change. The failure is carried in `checkError` instead.
 */
export async function waitForTask(task: Task, waitSeconds: number, signal?: AbortSignal): Promise<TrackedTask> {
  const deadline = Date.now() + waitSeconds * 1000;
  let current: Task = task;
  let delay = 1000;
  while (!isFinished(current) && Date.now() + delay <= deadline) {
    try {
      await sleep(delay, signal);
      current = await getTask(current.taskId, signal);
    } catch (error) {
      if (signal?.aborted) throw error;
      return { ...current, checkError: (error instanceof Error ? error.message : String(error)).split("\n")[0] };
    }
    delay = Math.min(delay * 1.5, 5000);
  }
  return current;
}

/** One or two sentences on where a task stands and what, if anything, to do about it. */
export function describeTask(task: TrackedTask): string {
  const check = `Check it with dreamhost_get_task (task_id="${task.taskId}").`;
  if (task.checkError) {
    return `DreamHost accepted the request as task ${task.taskId}, but its status could not be checked (${task.checkError}). The operation is probably still going ahead: do NOT send it again. ${check}`;
  }
  if (task.status === "success") return `Task ${task.taskId} completed successfully.`;
  if (FAILED_STATUSES.has(task.status)) {
    return `Task ${task.taskId} ended with status "${task.status}": the change was NOT applied cleanly. Look at the resource's actual state before trying again.`;
  }
  return `Task ${task.taskId} is still in progress (status "${task.status}"). Do not send the request again. ${check}`;
}
