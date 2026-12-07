/**
 * k9o-sendgrid: the install's own settings and how a read of them is judged. A request body never supplies one of them.
 *
 * The read itself (`GET /@<project>/extensions/<slug>/config`, function/config-reader.ts) fails closed: any non-200 answer,
 * malformed or missing value, timeout or `needsReview` is `undefined`, and the caller refuses. There is no fallback to the
 * declared default. The `email_sender` setting is never part of this read: core puts it on each email frame as `from`.
 */

/** The SendGrid Event Webhook event types the `enabled_event_types` setting may list (src/webhook.ts KNOWN_SG_EVENT_TYPES). */
export const EVENT_TYPES = [
  "processed", "deferred", "delivered", "bounce", "dropped", "open", "click", "spamreport", "unsubscribe", "group_unsubscribe", "group_resubscribe",
] as const;
export type EventTypeName = (typeof EVENT_TYPES)[number];

/** The declared defaults. Shown to the operator by the Console; never used when a read fails. */
export const DEFAULT_ENABLED_EVENT_TYPES: readonly EventTypeName[] = ["processed", "delivered", "bounce", "dropped", "open", "click", "unsubscribe", "spamreport"];
export const DEFAULT_RATE_LIMIT_PER_MINUTE = 600;
/** The bounds of `outbound_api_rate_limit_per_minute`; -1 means no ceiling. */
export const RATE_LIMIT_MIN = 1;
export const RATE_LIMIT_MAX = 100_000;
/** The bounds of `batch_send_max_recipients_per_call`. 1000 is the most personalizations SendGrid takes in one mail send (from SendGrid's documentation; not re-checked against the live service). */
export const BATCH_MIN = 1;
export const BATCH_MAX = 1000;

export type InstallSettings = {
  readonly transactionalSendEnabled: boolean;
  readonly batchSendMaxRecipientsPerCall: number;
  readonly enabledEventTypes: readonly string[];
  /** -1 = no ceiling. */
  readonly outboundApiRateLimitPerMinute: number;
};

export interface SettingsReader {
  read(): Promise<InstallSettings | undefined>;
}

/** The settings in an answer's `values`, or `undefined` when any one is missing or out of its declared bounds. */
export function parseSettings(v: Record<string, unknown>): InstallSettings | undefined {
  const send = v["transactional_send_enabled"];
  const batch = v["batch_send_max_recipients_per_call"];
  const types = v["enabled_event_types"];
  const rate = v["outbound_api_rate_limit_per_minute"];
  if (typeof send !== "boolean") return undefined;
  if (typeof batch !== "number" || !Number.isInteger(batch) || batch < BATCH_MIN || batch > BATCH_MAX) return undefined;
  if (!Array.isArray(types) || types.length > EVENT_TYPES.length || !types.every((t) => typeof t === "string" && (EVENT_TYPES as readonly string[]).includes(t))) return undefined;
  if (typeof rate !== "number" || !Number.isInteger(rate) || !(rate === -1 || (rate >= RATE_LIMIT_MIN && rate <= RATE_LIMIT_MAX))) return undefined;
  return { transactionalSendEnabled: send, batchSendMaxRecipientsPerCall: batch, enabledEventTypes: [...(types as string[])], outboundApiRateLimitPerMinute: rate };
}
