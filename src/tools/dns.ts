/**
 * DNS: list, create, update and delete records in a zone.
 *
 * Writes are asynchronous: DreamHost answers 202 with a task, and nameservers
 * serve the change once that task succeeds. The write tools wait briefly for it.
 */
import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { api, describeTask, isFinished, path, waitForTask, type Task } from "../api.js";
import { listResult, pagingShape, responseFormat, slicePage, text, type Row } from "../format.js";
import { defineTool } from "../registry.js";

const WRITABLE_TYPES = ["A", "AAAA", "CNAME", "NAPTR", "PTR", "SRV", "TXT", "NS", "ALIAS", "CAA"] as const;
const LISTABLE_TYPES = [...WRITABLE_TYPES, "MX"] as const;

const domain = z
  .string()
  .min(1)
  .describe("Domain name of the DNS zone, e.g. 'example.com' (the registered domain, not a subdomain)");

const name = z
  .string()
  .min(1)
  .max(255)
  .describe("Record name relative to the zone: 'www', 'api.staging', or '@' for the zone apex. Not a fully qualified name.");

const hostname = (what: string) => z.string().min(1).describe(what);
const uint16 = (what: string) => z.number().int().min(0).max(65535).describe(what);
const label = (what: string) =>
  z
    .string()
    .regex(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/)
    .describe(what);

/** One record to write. The shape of `fields` depends on `type`, exactly as the DreamHost API defines it. */
const recordInput = z
  .discriminatedUnion("type", [
    z.strictObject({ type: z.literal("A"), name, fields: z.strictObject({ ip: z.ipv4().describe("IPv4 address, e.g. '192.0.2.10'") }) }),
    z.strictObject({ type: z.literal("AAAA"), name, fields: z.strictObject({ ip: z.ipv6().describe("IPv6 address, e.g. '2001:db8::1'") }) }),
    z.strictObject({
      type: z.literal("CNAME"),
      name: name.describe("Record name relative to the zone, e.g. 'www'. A CNAME cannot be placed at the apex ('@'); use ALIAS there."),
      fields: z.strictObject({ content: hostname("Target hostname, e.g. 'target.example.com'") })
    }),
    z.strictObject({
      type: z.literal("ALIAS"),
      name,
      fields: z.strictObject({ content: hostname("Target hostname. ALIAS works at the apex ('@') where CNAME cannot.") })
    }),
    z.strictObject({
      type: z.literal("TXT"),
      name,
      fields: z.strictObject({
        content: z.string().min(1).max(512).describe("Raw TXT content without surrounding quotes, e.g. 'v=spf1 include:example.com ~all'")
      })
    }),
    z.strictObject({ type: z.literal("NS"), name, fields: z.strictObject({ content: hostname("Nameserver hostname, e.g. 'ns1.example.com'") }) }),
    z.strictObject({ type: z.literal("PTR"), name, fields: z.strictObject({ content: hostname("PTR target hostname") }) }),
    z.strictObject({
      type: z.literal("CAA"),
      name,
      fields: z.strictObject({
        flag: z.number().int().min(0).max(255).describe("CAA flag, normally 0"),
        tag: z.enum(["issue", "issuewild", "issuemail", "iodef"]).describe("CAA property tag"),
        value: z.string().min(1).describe("CAA property value, e.g. 'letsencrypt.org'")
      })
    }),
    z.strictObject({
      type: z.literal("SRV"),
      fields: z.strictObject({
        symbolicName: label("Service label without the leading underscore, e.g. 'sip'"),
        protocol: label("Protocol label without the leading underscore, e.g. 'tcp'"),
        sub: z.string().optional().describe("Optional subdomain the service lives under; '@' or omitted for the apex"),
        priority: uint16("SRV priority"),
        weight: uint16("SRV weight"),
        port: uint16("Service port"),
        content: hostname("Target hostname, or '.' to say the service is unavailable")
      })
    }).describe("SRV takes no 'name': it is built from symbolicName, protocol and sub."),
    z.strictObject({
      type: z.literal("NAPTR"),
      name,
      fields: z.strictObject({
        order: uint16("NAPTR order"),
        preference: uint16("NAPTR preference"),
        flag: z.string().regex(/^[apsu]+$/).describe("One or more of the lowercase flags a, p, s, u"),
        service: z.string().min(1).describe("NAPTR service, e.g. 'SIP+D2U'"),
        regex: z.string().describe("NAPTR regular expression; may be empty"),
        content: hostname("NAPTR replacement, or '.'")
      })
    })
  ])
  .describe(
    "A DNS record. Examples: {type:'A', name:'www', fields:{ip:'192.0.2.10'}}; {type:'CNAME', name:'blog', fields:{content:'host.example.net'}}; " +
      "{type:'TXT', name:'@', fields:{content:'v=spf1 -all'}}. MX records cannot be written through the API yet."
  );

/** How an existing record is pointed at: the API matches on all three, with `value` exactly as listed. */
const existingRecordShape = {
  name: z.string().min(1).describe("Name of the existing record as listed, e.g. 'www' or '@'"),
  type: z.enum(WRITABLE_TYPES).describe("Type of the existing record"),
  value: z
    .string()
    .describe("The record's exact 'value' as returned by dreamhost_list_dns_records. Copy it verbatim; do not rebuild it from fields.")
};

const waitSeconds = z
  .number()
  .int()
  .min(0)
  .max(120)
  .default(20)
  .describe("How long to wait for DreamHost to finish applying the change before returning. 0 returns immediately with the task ID.");

interface DnsRecord {
  name: string;
  domain: string;
  type: string;
  value: string;
  isProtected: boolean;
  managedBy: string | null;
  fields: Record<string, unknown>;
}

async function submit(method: "POST" | "PUT" | "DELETE", zone: string, body: unknown, wait: number, done: string, signal: AbortSignal) {
  const accepted = await api<Task>(method, path`/v1/dns/${zone}`, { body, idempotent: true, signal });
  const task = await waitForTask(accepted, wait, signal);
  const outcome = task.status === "success" ? done : !isFinished(task) && !task.checkError ? `${done.replace(/\.$/, "")} (accepted, not yet applied).` : "";
  return text([outcome, describeTask(task)].filter(Boolean).join("\n"));
}

function recordLabel(record: { type: string; name?: string; fields?: Record<string, unknown> }): string {
  if (record.type === "SRV" && record.fields) {
    const sub = record.fields.sub && record.fields.sub !== "@" ? `.${String(record.fields.sub)}` : "";
    return `SRV _${String(record.fields.symbolicName)}._${String(record.fields.protocol)}${sub}`;
  }
  return `${record.type} ${record.name ?? ""}`.trim();
}

export function registerDnsTools(server: McpServer): void {
  defineTool(server, {
    name: "dreamhost_list_dns_records",
    title: "List DNS records",
    description: `List the DNS records of a zone hosted at DreamHost.

Each record has: name (relative, '@' = apex), domain (fully qualified), type, value (canonical string), fields (the value broken into parts), isProtected and managedBy. Protected records are managed by DreamHost (hosting, mail) and cannot be edited through the API.

To update or delete a record you need its exact name, type and value from this list. Requires the dns:read permission.

Examples:
  - "What does www.example.com point to?" -> domain="example.com", names=["www"]
  - "Show the SPF/DKIM records" -> domain="example.com", types=["TXT"]`,
    operations: ["listDnsRecords"],
    kind: "read",
    input: z.strictObject({
      domain,
      names: z.array(z.string().min(1)).min(1).optional().describe("Only records with one of these names, e.g. ['www', '@']"),
      types: z.array(z.enum(LISTABLE_TYPES)).min(1).optional().describe("Only records of these types, e.g. ['A', 'AAAA']"),
      value_contains: z.string().optional().describe("Only records whose value contains this text (case-insensitive)"),
      editable_only: z.boolean().default(false).describe("Leave out records protected by DreamHost"),
      ...pagingShape,
      response_format: responseFormat
    }),
    handler: async ({ domain: zone, names, types, value_contains, editable_only, limit, offset, response_format }, signal) => {
      const { data } = await api<{ data: DnsRecord[] }>("GET", path`/v1/dns/${zone}`, { query: { name: names, type: types }, signal });
      const needle = value_contains?.toLowerCase();
      const matches = data.filter(
        record => (!needle || record.value.toLowerCase().includes(needle)) && (!editable_only || !record.isProtected)
      );
      const rows: Row[] = slicePage(matches, limit, offset).map(record => ({ ...record }));
      const mdRows = rows.map(row => ({ ...row, protected: row.isProtected ? `yes (${String(row.managedBy ?? "DreamHost")})` : "no" }));
      return listResult(response_format === "json" ? rows : mdRows, {
        title: `DNS records for ${zone}`,
        columns: ["name", "type", "value", "protected"],
        total: matches.length,
        offset,
        response_format,
        emptyHint: "Check the filters, or that the zone has records."
      });
    }
  });

  defineTool(server, {
    name: "dreamhost_create_dns_records",
    title: "Create DNS records",
    description: `Add one or more DNS records to a zone. All records are validated together: if any one is invalid, none are created.

Limits: 1-38 records per call, at most 30 of one type, no duplicates. MX records are not supported by the API yet. A CNAME cannot share a name with other records or sit at the apex (use ALIAS).

To change an existing record use dreamhost_update_dns_record instead of creating a second one. Requires the dns:write permission.

Example: point api.example.com at an IP -> domain="example.com", records=[{type:"A", name:"api", fields:{ip:"192.0.2.10"}}]`,
    operations: ["createDnsRecords"],
    kind: "write",
    input: z.strictObject({
      domain,
      records: z.array(recordInput).min(1).max(38).describe("Records to create"),
      wait_seconds: waitSeconds
    }),
    handler: async ({ domain: zone, records, wait_seconds }, signal) =>
      submit(
        "POST",
        zone,
        { records },
        wait_seconds,
        `Created ${records.length} record(s) in ${zone}: ${records.map(recordLabel).join(", ")}.`,
        signal
      )
  });

  defineTool(server, {
    name: "dreamhost_update_dns_record",
    title: "Update a DNS record",
    description: `Change one existing DNS record in place (its value, its name, or both). The record type cannot be changed: to switch type, delete the record and create the new one.

Identify the existing record by its name, type and exact value from dreamhost_list_dns_records. Protected records (isProtected=true) and MX records cannot be updated. Requires the dns:write permission.

Example: move www from 192.0.2.10 to 192.0.2.20 -> domain="example.com", current={name:"www", type:"A", value:"192.0.2.10"}, replacement={type:"A", name:"www", fields:{ip:"192.0.2.20"}}`,
    operations: ["updateDnsRecord"],
    kind: "destructive",
    idempotent: true,
    input: z.strictObject({
      domain,
      current: z.strictObject(existingRecordShape).describe("The record as it exists now"),
      replacement: recordInput.describe("The record as it should be. Must have the same type as 'current'."),
      wait_seconds: waitSeconds
    }),
    handler: async ({ domain: zone, current, replacement, wait_seconds }, signal) => {
      if (current.type !== replacement.type) {
        throw new Error(
          `The record type cannot be changed by an update (current is ${current.type}, replacement is ${replacement.type}). ` +
            "Delete the existing record with dreamhost_delete_dns_record, then add the new one with dreamhost_create_dns_records."
        );
      }
      return submit(
        "PUT",
        zone,
        { currentRecord: current, newRecord: replacement },
        wait_seconds,
        `Updated ${current.type} ${current.name} in ${zone} (was "${current.value}").`,
        signal
      );
    }
  });

  defineTool(server, {
    name: "dreamhost_delete_dns_record",
    title: "Delete a DNS record",
    description: `Permanently delete one DNS record from a zone. Anything relying on the record (a site, mail delivery, a domain verification) stops resolving once the change is applied.

Identify the record by its name, type and exact value from dreamhost_list_dns_records. Protected records (isProtected=true) and MX records cannot be deleted. Requires the dns:write permission.

Example: domain="example.com", name="old", type="A", value="192.0.2.10"`,
    operations: ["deleteDnsRecord"],
    kind: "destructive",
    input: z.strictObject({ domain, ...existingRecordShape, wait_seconds: waitSeconds }),
    handler: async ({ domain: zone, name: recordName, type, value, wait_seconds }, signal) =>
      submit(
        "DELETE",
        zone,
        { record: { name: recordName, type, value } },
        wait_seconds,
        `Deleted ${type} ${recordName} ("${value}") from ${zone}.`,
        signal
      )
  });
}
