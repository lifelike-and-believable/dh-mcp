/**
 * Announcement lists: list the lists, list subscribers, invite and remove subscribers,
 * and post an announcement.
 *
 * Invitations and announcements answer 202 with no tracking ID: they are queued, and
 * acceptance does not guarantee delivery.
 */
import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { api, path } from "../api.js";
import { listResult, pagingShape, responseFormat, text, type Row } from "../format.js";
import { defineTool } from "../registry.js";

const listAddress = z
  .string()
  .min(3)
  .max(161)
  .describe("Full ASCII email address of the announcement list, e.g. 'news@example.com' (use Punycode for international domains). Trimmed and lowercased by the API.");

const subscriberEmail = z.string().min(3).max(64).describe("Subscriber's ASCII email address, e.g. 'reader@example.net' (use Punycode for international domains)");

interface Meta {
  limit: number;
  offset: number;
  total: number;
}

interface AnnouncementList {
  address: string;
  name: string;
  createdAt: string | null;
  maximumBounces: number;
  subscriberCount: number;
}

interface Subscriber {
  email: string;
  name: string | null;
  status: string;
  subscribedAt: string | null;
  bounceCount: number | null;
}

export function registerAnnouncementListTools(server: McpServer): void {
  defineTool(server, {
    name: "dreamhost_list_announcement_lists",
    title: "List announcement lists",
    description: `List the announcement (mailing) lists on the account. Each has: address (the list's email address, used by the other announcement tools), name, createdAt, maximumBounces (bounces before a subscriber is removed automatically) and subscriberCount (confirmed subscribers only; pending invitations are not counted). Requires the announcement-lists:read permission.

Use dreamhost_list_announcement_list_subscribers to see who is on a list.`,
    operations: ["listAnnouncementLists"],
    kind: "read",
    input: z.strictObject({ ...pagingShape, response_format: responseFormat }),
    handler: async ({ limit, offset, response_format }, signal) => {
      const { data, meta } = await api<{ data: AnnouncementList[]; meta: Meta }>("GET", "/v1/announcement-lists", { query: { limit, offset }, signal });
      return listResult(data.map(l => ({ ...l })) as Row[], {
        title: "Announcement lists",
        columns: ["address", "name", "subscriberCount", "maximumBounces", "createdAt"],
        total: meta.total,
        offset,
        response_format,
        emptyHint: "This account has no announcement lists."
      });
    }
  });

  defineTool(server, {
    name: "dreamhost_list_announcement_list_subscribers",
    title: "List announcement list subscribers",
    description: `List the confirmed subscribers and the pending invitations of one announcement list. Each has: email, name, status (subscribed or pending confirmation), subscribedAt and bounceCount (both null while pending). Requires the announcement-lists:read permission.

Examples:
  - "Who is on the news list?" -> address="news@example.com"
  - "Did new-reader confirm?" -> look for their email and its status`,
    operations: ["listAnnouncementListSubscribers"],
    kind: "read",
    input: z.strictObject({ address: listAddress, ...pagingShape, response_format: responseFormat }),
    handler: async ({ address, limit, offset, response_format }, signal) => {
      const { data, meta } = await api<{ data: Subscriber[]; meta: Meta }>("GET", path`/v1/announcement-lists/${address}/subscribers`, {
        query: { limit, offset },
        signal
      });
      return listResult(data.map(s => ({ ...s })) as Row[], {
        title: `Subscribers of ${address}`,
        columns: ["email", "name", "status", "subscribedAt", "bounceCount"],
        total: meta.total,
        offset,
        response_format,
        emptyHint: "The list has no subscribers or pending invitations."
      });
    }
  });

  defineTool(server, {
    name: "dreamhost_invite_announcement_list_subscriber",
    title: "Invite an announcement list subscriber",
    description: `Queue an opt-in invitation email asking someone to join an announcement list. They become a subscriber only after they confirm it. The API replies 202 with no tracking ID: acceptance does not guarantee the email is delivered; check dreamhost_list_announcement_list_subscribers later for the status.

Fails with 409 if the person is already subscribed, an invitation is already queued, or a confirmation request for the same person and list was created in the previous two days. Rate limit: 100 per hour and 500 per 24 hours per account across all lists. Requires the announcement-lists:write permission.

Example: address="news@example.com", email="new-reader@example.net", name="Reader"`,
    operations: ["inviteAnnouncementListSubscriber"],
    // Sends an email to a third party that cannot be recalled.
    kind: "destructive",
    input: z.strictObject({
      address: listAddress,
      email: subscriberEmail.describe("Email address of the person to invite, ASCII, at most 64 characters, e.g. 'new-reader@example.net'"),
      name: z
        .string()
        .refine(value => Buffer.byteLength(value, "utf8") <= 64, "name must be at most 64 UTF-8 bytes")
        .optional().describe("Optional subscriber name, at most 64 UTF-8 bytes; no control characters or whitespace other than plain spaces"),
      notify_when_complete: z
        .boolean()
        .default(false)
        .describe("Notify the list address once the person confirms. Does not affect the confirmation email itself.")
    }),
    handler: async ({ address, email, name, notify_when_complete }, signal) => {
      await api<void>("POST", path`/v1/announcement-lists/${address}/subscriber-invitations`, {
        body: { email, ...(name ? { name } : {}), notifyWhenComplete: notify_when_complete },
        idempotent: true,
        signal
      });
      return text(
        `Invitation for ${email} to ${address} accepted and queued. Acceptance does not guarantee delivery of the email, and ${email} becomes a subscriber only after confirming. ` +
          "Check dreamhost_list_announcement_list_subscribers later to see whether the status changed to subscribed."
      );
    }
  });

  defineTool(server, {
    name: "dreamhost_remove_announcement_list_subscriber",
    title: "Remove an announcement list subscriber",
    description: `Remove a subscriber from an announcement list. DESTRUCTIVE: the person stops receiving announcements immediately, and they can only return by being invited again and confirming. This cannot be undone. Confirm with the user before calling.

Fails with 404 if the list or the subscriber does not exist. Rate limit: 500 per 24 hours per account across all lists. Requires the announcement-lists:write permission.

Example: address="news@example.com", email="reader@example.net"`,
    operations: ["removeAnnouncementListSubscriber"],
    kind: "destructive",
    idempotent: true,
    input: z.strictObject({ address: listAddress, email: subscriberEmail }),
    handler: async ({ address, email }, signal) => {
      await api<void>("DELETE", path`/v1/announcement-lists/${address}/subscribers/${email}`, { signal });
      return text(`Removed ${email} from ${address}.`);
    }
  });

  defineTool(server, {
    name: "dreamhost_post_announcement",
    title: "Post an announcement",
    description: `Queue an announcement email for delivery to EVERY subscriber of an announcement list. DESTRUCTIVE: sent mail cannot be recalled, edited or unsent, and HTML content is not sanitized. Show the user the subject, message and list, and get their explicit confirmation before calling.

The API replies 202 with no tracking ID: acceptance does not guarantee delivery. Delivery may be scheduled with scheduled_at; otherwise it becomes eligible as soon as possible. Content identical to a queued or archived announcement of the same list is rejected with 409 unless allow_duplicate is true. Rate limit: 50 per hour and 250 per 24 hours per account across all lists. Requires the announcement-lists:write permission.

Example: address="news@example.com", subject="Monthly news", message="Hello subscribers!"`,
    operations: ["postAnnouncement"],
    kind: "destructive",
    input: z.strictObject({
      address: listAddress,
      message: z.string().min(1).regex(/\S/, "message must not be empty or whitespace-only").describe("Announcement content. Whitespace and line breaks are preserved. With type 'html' it is sent as given, unsanitized."),
      subject: z
        .string()
        .refine(value => Buffer.byteLength(value, "utf8") <= 128, "subject must be at most 128 UTF-8 bytes")
        .regex(/^[^\x00-\x1F\x7F]*$/, "subject must not contain control characters")
        .optional()
        .describe("Subject, at most 128 UTF-8 bytes, no control characters. Omit or leave empty to use the list's default subject."),
      type: z.enum(["text", "html"]).default("text").describe("Content type of the message"),
      scheduled_at: z.iso
        .datetime({ offset: true })
        .optional()
        .describe("Earliest delivery time as an ISO 8601 date-time with a timezone offset or Z, e.g. '2026-11-15T10:30:00Z'. Omitted or in the past means as soon as possible."),
      charset: z.string().max(32).optional().describe("Character encoding of the message, e.g. 'UTF-8'. Defaults to the list's character set; no conversion is applied."),
      allow_duplicate: z
        .boolean()
        .default(false)
        .describe("Allow reposting a message body identical to one already queued or archived for this list (compared without a time window)")
    }),
    handler: async ({ address, message, subject, type, scheduled_at, charset, allow_duplicate }, signal) => {
      await api<void>("POST", path`/v1/announcement-lists/${address}/announcements`, {
        body: {
          message,
          ...(subject ? { subject } : {}),
          type,
          ...(scheduled_at ? { scheduledAt: scheduled_at } : {}),
          ...(charset ? { charset } : {}),
          allowDuplicate: allow_duplicate
        },
        idempotent: true,
        signal
      });
      return text(
        `Announcement for ${address} accepted and queued${scheduled_at ? ` for delivery no earlier than ${scheduled_at}` : ""}. ` +
          "Acceptance does not guarantee delivery, and there is no tracking ID to check progress."
      );
    }
  });
}
