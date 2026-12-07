/**
 * k9o-sendgrid — webhook receiver.
 *
 * SendGrid signs Event Webhook payloads with Ed25519 (Twilio Signed Event
 * Webhook v3). The platform gateway verifies the signature
 * (`sendgrid-v3-ed25519`) before dispatch; this module never verifies and
 * must only be reached for a delivery the gateway has verified.
 *
 * SendGrid webhooks are batched — each POST body is a JSON array of event objects.
 * Each event carries `sg_event_id` (unique per event, inside the signed body),
 * which is the idempotency key: a redelivered batch yields one effect per event.
 */

export type SgEventType =
  | "processed"
  | "deferred"
  | "delivered"
  | "bounce"
  | "dropped"
  | "open"
  | "click"
  | "spamreport"
  | "unsubscribe"
  | "group_unsubscribe"
  | "group_resubscribe"
  | "unknown";

const KNOWN_SG_EVENT_TYPES = new Set<string>([
  "processed",
  "deferred",
  "delivered",
  "bounce",
  "dropped",
  "open",
  "click",
  "spamreport",
  "unsubscribe",
  "group_unsubscribe",
  "group_resubscribe",
]);

export type NormalisedEvent = {
  sgEventId: string;         // sg_event_id — idempotency key ("" when absent)
  sgMessageId: string;
  eventType: SgEventType;
  email: string;
  timestamp: number;         // unix seconds from SendGrid event
  ip: string;
  userAgent: string;
  url: string;               // populated for click events
  reason: string;            // populated for bounce/dropped
  status: string;            // SMTP status code for bounce/deferred
  bounceType: string;        // "bounce" | "blocked" for bounce events
  unsubscribeGroupId: number; // for group_unsubscribe/group_resubscribe
  raw: Record<string, unknown>;
  receivedAtMs: number;
};

export type MessageRow = {
  sgMessageId: string;
  email: string;
  status: "processed" | "deferred" | "delivered";
  ipAddress: string;
  userAgent: string;
  timestampSg: number;
  lastEventAtMs: number;
};

export type BounceRow = {
  sgMessageId: string;
  email: string;
  bounceType: string;  // "bounce" | "blocked" | "dropped"
  reason: string;
  status: string;      // SMTP status code
  timestampSg: number;
  lastEventAtMs: number;
};

export type UnsubscribeRow = {
  sgMessageId: string;
  email: string;
  unsubscribeType: string; // "unsubscribe" | "spamreport" | "group_unsubscribe" | "group_resubscribe"
  groupId: number;
  timestampSg: number;
  lastEventAtMs: number;
};

// ---------------------------------------------------------------------------
// Batch parsing
// ---------------------------------------------------------------------------

/**
 * normaliseSingleEvent — map a raw SendGrid event object to a NormalisedEvent.
 */
export function normaliseSingleEvent(item: Record<string, unknown>): NormalisedEvent {
  const typeStr = String(item["event"] ?? "");
  const eventType: SgEventType = (KNOWN_SG_EVENT_TYPES.has(typeStr) ? typeStr : "unknown") as SgEventType;
  const sgEventId = String(item["sg_event_id"] ?? "");
  const sgMessageId = String(item["sg_message_id"] ?? "");
  const email = String(item["email"] ?? "").trim().toLowerCase();
  const timestamp = Number(item["timestamp"] ?? 0);
  const ip = String(item["ip"] ?? "");
  const userAgent = String(item["useragent"] ?? "");
  const url = String(item["url"] ?? "");
  const reason = String(item["reason"] ?? "");
  const status = String(item["status"] ?? "");
  const bounceType = String(item["type"] ?? "");
  const unsubscribeGroupId = Number(item["asm_group_id"] ?? 0);

  return {
    sgEventId,
    sgMessageId,
    eventType,
    email,
    timestamp,
    ip,
    userAgent,
    url,
    reason,
    status,
    bounceType,
    unsubscribeGroupId,
    raw: item,
    receivedAtMs: Date.now(),
  };
}

/**
 * parseWebhookBatch — parse a raw JSON array body from SendGrid into an array
 * of NormalisedEvents. Returns an empty array if the body is malformed.
 */
export function parseWebhookBatch(rawBody: string): NormalisedEvent[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return (parsed as unknown[]).map((item) =>
    normaliseSingleEvent(item as Record<string, unknown>),
  );
}

/**
 * eventIdempotencyKey — `sg_event_id` when present; otherwise the composite the
 * sg_events unique index uses (sg_message_id + event_type + timestamp).
 */
export function eventIdempotencyKey(event: NormalisedEvent): string {
  return event.sgEventId
    ? `id:${event.sgEventId}`
    : `c:${event.sgMessageId}|${event.eventType}|${event.timestamp}`;
}

/**
 * dedupeEvents — return only events whose key is not in `seen`, adding each
 * returned key to `seen`. Dedupes within a batch and across redeliveries.
 */
export function dedupeEvents(
  events: readonly NormalisedEvent[],
  seen: Set<string>,
): NormalisedEvent[] {
  const fresh: NormalisedEvent[] = [];
  for (const event of events) {
    const key = eventIdempotencyKey(event);
    if (seen.has(key)) continue;
    seen.add(key);
    fresh.push(event);
  }
  return fresh;
}

// ---------------------------------------------------------------------------
// Entity extractors — produce row shapes for materialised table upserts
// ---------------------------------------------------------------------------

/**
 * extractMessageRow — for processed/deferred/delivered events.
 */
export function extractMessageRow(event: NormalisedEvent): MessageRow | null {
  if (event.eventType !== "processed" && event.eventType !== "deferred" && event.eventType !== "delivered") {
    return null;
  }
  return {
    sgMessageId: event.sgMessageId,
    email: event.email,
    status: event.eventType as "processed" | "deferred" | "delivered",
    ipAddress: event.ip,
    userAgent: event.userAgent,
    timestampSg: event.timestamp,
    lastEventAtMs: event.receivedAtMs,
  };
}

/**
 * extractBounceRow — for bounce/dropped events.
 */
export function extractBounceRow(event: NormalisedEvent): BounceRow | null {
  if (event.eventType !== "bounce" && event.eventType !== "dropped") return null;
  return {
    sgMessageId: event.sgMessageId,
    email: event.email,
    bounceType: event.eventType === "dropped" ? "dropped" : event.bounceType || "bounce",
    reason: event.reason,
    status: event.status,
    timestampSg: event.timestamp,
    lastEventAtMs: event.receivedAtMs,
  };
}

/**
 * extractUnsubscribeRow — for unsubscribe/spamreport/group_unsubscribe/group_resubscribe events.
 */
export function extractUnsubscribeRow(event: NormalisedEvent): UnsubscribeRow | null {
  const unsub = new Set(["unsubscribe", "spamreport", "group_unsubscribe", "group_resubscribe"]);
  if (!unsub.has(event.eventType)) return null;
  return {
    sgMessageId: event.sgMessageId,
    email: event.email,
    unsubscribeType: event.eventType,
    groupId: event.unsubscribeGroupId,
    timestampSg: event.timestamp,
    lastEventAtMs: event.receivedAtMs,
  };
}
