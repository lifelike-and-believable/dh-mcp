/**
 * DreamHost API client.
 *
 * The whole API is one endpoint. Every call names a command (`cmd`), carries the
 * API key, and gets back an envelope: {"result":"success","data":...} or
 * {"result":"error","data":"<error_code>", "reason"?: "..."}.
 */
import { randomUUID } from "node:crypto";

export const API_URL = process.env.DREAMHOST_API_URL ?? "https://api.dreamhost.com/";
const TIMEOUT_MS = Number(process.env.DREAMHOST_TIMEOUT_MS ?? 30_000);

export type ParamValue = string | number | boolean | undefined;
export type Params = Record<string, ParamValue>;

/** An error reported by DreamHost (or by the transport), with a message written for the model. */
export class DreamHostError extends Error {
  constructor(
    readonly code: string,
    readonly cmd: string,
    message: string
  ) {
    super(message);
    this.name = "DreamHostError";
  }
}

/** Recovery advice for error codes DreamHost is known to return. Matched by prefix/substring. */
const ERROR_HINTS: Array<[RegExp, string]> = [
  [/^no_key$/, "No API key was sent. Set the DREAMHOST_API_KEY environment variable."],
  [
    /^invalid_api_key$/,
    "DreamHost rejected the API key. Check DREAMHOST_API_KEY; keys are created at https://panel.dreamhost.com/?tree=home.api"
  ],
  [
    /^(this_key_cannot_access_this_cmd|unknown_cmd|invalid_cmd)/,
    "This API key is not allowed to run that command, or the command does not exist. " +
      "Keys are granted access per command when created. Run dreamhost_list_accessible_commands to see what this key can do; " +
      "to add access, create a new key at https://panel.dreamhost.com/?tree=home.api with the needed functions ticked."
  ],
  [/^no_cmd$/, "No command was sent."],
  [/^no_unique_id|unique_id_already_used|unique_id_too_long/, "Problem with the request's unique_id. Retry the call."],
  [
    /rate_limit|slow_down|too_many/,
    "DreamHost's rate limit was hit. Limits are per key and per command (hourly and daily). Wait before retrying, and avoid repeating list calls."
  ],
  [/^no_such_zone/, "That domain's DNS is not managed in this DreamHost account. Use dreamhost_list_domains to see the domains available."],
  [/^no_record$|^no_such_record/, "No DNS record matches exactly. record, type and value must all match an existing record; check with dreamhost_list_dns_records."],
  [/^record_already_exists/, "An identical record already exists, so nothing was changed."],
  [/^CNAME_already_on_record|^CNAME_must_be_only_record/, "A CNAME cannot share a name with other records. Remove the conflicting record(s) first."],
  [/^not_editable/, "That record is managed by DreamHost (editable=0) and cannot be changed through the API; change the hosting or mail settings in the panel instead."],
  [/^invalid_(record|type|value)/, "DreamHost rejected the record name, type or value. Check the format expected for that record type."],
  [/^internal_error/, "DreamHost reported an internal error. Retry in a moment."]
];

function describeError(code: string, cmd: string, reason?: string): string {
  const hint = ERROR_HINTS.find(([pattern]) => pattern.test(code))?.[1];
  const parts = [`DreamHost API error for ${cmd}: ${code}`];
  if (reason) parts.push(`(${reason})`);
  return hint ? `${parts.join(" ")}. ${hint}` : `${parts.join(" ")}.`;
}

function getKey(): string {
  const key = process.env.DREAMHOST_API_KEY?.trim();
  if (!key) {
    throw new DreamHostError(
      "no_key",
      "-",
      "DREAMHOST_API_KEY is not set. Create a key at https://panel.dreamhost.com/?tree=home.api and pass it to the server as an environment variable."
    );
  }
  return key;
}

/** Remove the API key from any text before it can reach a log or the model. */
function redact(text: string): string {
  const key = process.env.DREAMHOST_API_KEY?.trim();
  return key ? text.split(key).join("[REDACTED]") : text;
}

/**
 * Run one DreamHost API command and return its `data`.
 *
 * Sent as a POST form body so the key never appears in a URL. A fresh unique_id
 * goes with every request; DreamHost uses it to refuse accidental replays.
 */
export async function dreamhost<T = unknown>(cmd: string, params: Params = {}, signal?: AbortSignal): Promise<T> {
  const body = new URLSearchParams({ key: getKey(), cmd, format: "json", unique_id: randomUUID() });
  if (process.env.DREAMHOST_ACCOUNT) body.set("account", process.env.DREAMHOST_ACCOUNT);
  for (const [name, value] of Object.entries(params)) {
    if (value === undefined || value === "") continue;
    body.set(name, typeof value === "boolean" ? (value ? "1" : "0") : String(value));
  }

  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetch(API_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
        "User-Agent": "dreamhost-mcp-server"
      },
      body,
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === "TimeoutError") {
      throw new DreamHostError(
        "timeout",
        cmd,
        `DreamHost did not answer ${cmd} within ${TIMEOUT_MS / 1000}s. A change may or may not have been applied; list the resource to check before retrying.`
      );
    }
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    const detail = error instanceof Error ? error.message : String(error);
    throw new DreamHostError("network_error", cmd, redact(`Could not reach the DreamHost API for ${cmd}: ${detail}`));
  }

  const text = await response.text();
  let envelope: { result?: string; data?: unknown; reason?: string };
  try {
    envelope = JSON.parse(text) as typeof envelope;
  } catch {
    throw new DreamHostError(
      "bad_response",
      cmd,
      redact(`DreamHost returned HTTP ${response.status} with a non-JSON body for ${cmd}: ${text.slice(0, 200)}`)
    );
  }

  if (envelope.result !== "success") {
    const code = typeof envelope.data === "string" && envelope.data ? envelope.data : `http_${response.status}`;
    throw new DreamHostError(code, cmd, redact(describeError(code, cmd, envelope.reason)));
  }
  return envelope.data as T;
}

/** Most list commands return an array of flat string-valued rows. */
export type Row = Record<string, string>;

export async function dreamhostRows(cmd: string, params: Params = {}, signal?: AbortSignal): Promise<Row[]> {
  const data = await dreamhost<unknown>(cmd, params, signal);
  if (!Array.isArray(data)) return [];
  return data.map(item => {
    const row: Row = {};
    if (item && typeof item === "object") {
      for (const [key, value] of Object.entries(item)) row[key] = value == null ? "" : String(value);
    }
    return row;
  });
}
