/**
 * ingestDelivery — the stateless webhook ingest the packaged function runs.
 *
 * Reached only for a delivery the platform gateway already verified
 * (`webhook_ingress[signature_scheme=sendgrid-v3-ed25519]`); no signature is checked
 * and no key is read here. The function keeps no module state (a process may
 * start cold): everything it needs is in the delivery and `tables`.
 *
 * One delivery is a JSON array of SendGrid events. Per event, in order:
 *   1. look the event up in the `sg_events` ledger; found -> `duplicate`, skip;
 *   2. upsert the entity rows (sg_messages / sg_bounces / sg_unsubscribes);
 *   3. advance the account's `sg_sync_state` row (events seen, last event time), only if one exists;
 *   4. write the `sg_events` ledger row LAST (it is the dedupe marker).
 * A throw mid-batch is retried from the gateway outbox: already-ledgered events
 * are skipped, the failed event re-applies (entity upserts are idempotent).
 *
 * Dedupe key: the existing `handleWebhook` keys on `sg_event_id`, falling back to
 * `sg_message_id|event|timestamp`. `sg_events` has no `sg_event_id` column; its
 * only durable uniqueness is (sg_message_id, event_type, timestamp_sg), so that
 * composite is what the ledger lookup and conflict target use. `sg_event_id`
 * is kept in the ledger `payload` (see `ledgerPayload`; the ledger has no recipient column). Two distinct events with the same message,
 * type and second therefore collapse to one, exactly as the table's unique index
 * already does.
 *
 * Sync state: SendGrid events name no account, and a project connects at most one (`max_accounts_per_project`), so the
 * event is attributed to the project's single `sg_sync_state` row. No row, or more than one row, or a row without an
 * `account_id` -> the sync state is left alone (never an invented row, never a guess between accounts). Ingest does not
 * create the row: the install flow that knows the account id does. `total_events_seen` is a read-modify-write held in
 * memory for the delivery, so two deliveries running at once can lose a count, and a throw between this write and the
 * ledger write counts that one event again on retry. `last_event_at` only moves forward.
 *
 * Not guaranteed here: ordering. Entity upserts are last-write-wins.
 * Not reproduced: the per-message engagement aggregate in `aggregation.ts`
 * (open_count, click_count, first/last open, ...) has no columns in `sg_messages`
 * and needs a read-modify-write on columns that do not exist.
 */
import { EVENT_TYPES } from "./settings.ts";
import {
  extractBounceRow,
  extractMessageRow,
  extractUnsubscribeRow,
  normaliseSingleEvent,
} from "./webhook.ts";

/** The slice of `k9o.tables` this ingest uses (structural, so tests inject a fake). */
export type IngestTables = {
  upsert(
    tableName: string,
    row: Record<string, unknown>,
    opts?: { conflictTarget?: string[] },
  ): Promise<{ rowCount: number }>;
  query(
    tableName: string,
    filter?: Record<string, unknown>,
    opts?: { limit?: number },
  ): Promise<{ rows: Array<Record<string, unknown>> }>;
};

export type IngestDelivery = {
  deliveryId: string;
  body: string;
  json?: unknown;
};

export type IngestResult = {
  applied: number;
  duplicate: number;
  ignored: number;
  /** Events acknowledged and dropped because their type is not in `enabled_event_types` (only from `ingestWithSettings`). */
  dropped?: number;
  /** Set only when the whole body was unusable. */
  reason?: string;
};

export function parseItems(delivery: IngestDelivery): unknown[] | null {
  let parsed: unknown = delivery.json;
  if (parsed === undefined || parsed === null || typeof parsed !== "object") {
    try {
      parsed = JSON.parse(delivery.body);
    } catch {
      return null;
    }
  }
  if (Array.isArray(parsed)) return parsed;
  if (parsed !== null && typeof parsed === "object") return [parsed];
  return null;
}

/**
 * What the dedupe ledger keeps of an event: ids, type and time only, never the body. The body holds the recipient
 * address, IP, user agent, the clicked URL (which can carry a reset or magic link), bounce reasons, categories and
 * unique_args. The entity tables keep the fields they need themselves; nothing reads the ledger payload back.
 */
export function ledgerPayload(event: Record<string, unknown>): Record<string, unknown> {
  const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
  const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
  return {
    sg_event_id: str(event["sg_event_id"]),
    event: str(event["event"]),
    sg_message_id: str(event["sg_message_id"]),
    timestamp: num(event["timestamp"]),
  };
}

/**
 * Pick the row a keyed lookup meant, without trusting the gateway to have filtered.
 * Tolerates a gateway that ignores the filter (it can only miss a duplicate, never invent one); a missed
 * duplicate is harmless because entity upserts are idempotent. Every filter column must equal the requested
 * value (String() coercion: BIGINT columns such as timestamp_sg / group_id can come back as strings).
 * With an ignored filter and `limit: 1` the returned row may be an unrelated one, which simply does not match.
 */
export function rowWithKey(
  rows: ReadonlyArray<Record<string, unknown>>,
  filter: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const entries = Object.entries(filter);
  return rows.find((r) => entries.every(([k, v]) => r[k] !== undefined && r[k] !== null && String(r[k]) === String(v)));
}

const iso = (ms: number): string => new Date(ms).toISOString();

/** The project's one sync-state row as ingest tracks it through a delivery. */
type SyncTracker = { accountId: string; total: number; lastMs: number | null };

/** Loads the single keyed sync-state row, or null when ingest must not write one (see the file header). */
async function loadSyncTracker(tables: IngestTables): Promise<SyncTracker | null> {
  const { rows } = await tables.query("sg_sync_state", {}, { limit: 2 });
  if (rows.length !== 1) return null;
  const row = rows[0]!;
  const accountId = row["account_id"];
  if (typeof accountId !== "string" || accountId === "") return null;
  const total = Number(row["total_events_seen"] ?? 0);
  const last = row["last_event_at"] === null || row["last_event_at"] === undefined ? NaN : Date.parse(String(row["last_event_at"]));
  return { accountId, total: Number.isFinite(total) ? total : 0, lastMs: Number.isFinite(last) ? last : null };
}

export async function ingestDelivery(
  delivery: IngestDelivery,
  tables: IngestTables,
  nowMs: number = Date.now(),
): Promise<IngestResult> {
  const items = parseItems(delivery);
  if (items === null) {
    return { applied: 0, duplicate: 0, ignored: 0, reason: "body is not a JSON array or object" };
  }

  const stamp = iso(nowMs);
  let applied = 0;
  let duplicate = 0;
  let ignored = 0;
  let sync: SyncTracker | null | undefined;

  for (const item of items) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
      ignored += 1;
      continue;
    }
    const event = { ...normaliseSingleEvent(item as Record<string, unknown>), receivedAtMs: nowMs };
    // No message id -> no identity the ledger or the entity tables can key on.
    if (event.sgMessageId === "") {
      ignored += 1;
      continue;
    }

    const ledgerKey = { sg_message_id: event.sgMessageId, event_type: event.eventType, timestamp_sg: event.timestamp };
    const seen = await tables.query("sg_events", ledgerKey, { limit: 1 });
    if (rowWithKey(seen.rows, ledgerKey) !== undefined) {
      duplicate += 1;
      continue;
    }

    const message = extractMessageRow(event);
    if (message !== null) {
      await tables.upsert(
        "sg_messages",
        {
          sg_message_id: message.sgMessageId,
          email: message.email,
          status: message.status,
          ip_address: message.ipAddress,
          user_agent: message.userAgent,
          timestamp_sg: message.timestampSg,
          last_event_at: stamp,
        },
        { conflictTarget: ["sg_message_id"] },
      );
    }

    const bounce = extractBounceRow(event);
    if (bounce !== null) {
      await tables.upsert(
        "sg_bounces",
        {
          sg_message_id: bounce.sgMessageId,
          email: bounce.email,
          bounce_type: bounce.bounceType,
          reason: bounce.reason,
          status: bounce.status,
          timestamp_sg: bounce.timestampSg,
          last_event_at: stamp,
        },
        { conflictTarget: ["sg_message_id"] },
      );
    }

    const unsub = extractUnsubscribeRow(event);
    if (unsub !== null && unsub.email !== "") {
      // The table's unique index is on lower(email): an expression index no plain
      // column conflict target can infer. So: look up by (lowercased email, type,
      // group), then upsert on the primary key `id`.
      const email = unsub.email.toLowerCase();
      const unsubKey = { email, unsubscribe_type: unsub.unsubscribeType, group_id: unsub.groupId };
      const found = await tables.query("sg_unsubscribes", unsubKey, { limit: 1 });
      const existing = rowWithKey(found.rows, unsubKey);
      const row: Record<string, unknown> = {
        sg_message_id: unsub.sgMessageId,
        email,
        unsubscribe_type: unsub.unsubscribeType,
        group_id: unsub.groupId,
        timestamp_sg: unsub.timestampSg,
        last_event_at: stamp,
      };
      if (existing === undefined) {
        await tables.upsert("sg_unsubscribes", row, { conflictTarget: ["id"] });
      } else if (existing["id"] !== undefined) {
        await tables.upsert("sg_unsubscribes", { ...row, id: existing["id"] }, { conflictTarget: ["id"] });
      }
    }

    // Sync state: only an existing keyed row is advanced; the row is not created here.
    if (sync === undefined) sync = await loadSyncTracker(tables);
    if (sync !== null) {
      const eventMs = Number.isFinite(event.timestamp) && event.timestamp > 0 ? event.timestamp * 1000 : null;
      const nextLast = eventMs !== null && (sync.lastMs === null || eventMs > sync.lastMs) ? eventMs : sync.lastMs;
      await tables.upsert(
        "sg_sync_state",
        {
          account_id: sync.accountId,
          total_events_seen: sync.total + 1,
          ...(nextLast !== null ? { last_event_at: iso(nextLast) } : {}),
        },
        { conflictTarget: ["account_id"] },
      );
      sync.total += 1;
      sync.lastMs = nextLast;
    }

    // The ledger row is the dedupe marker and goes last.
    await tables.upsert(
      "sg_events",
      {
        sg_message_id: event.sgMessageId,
        event_type: event.eventType,
        timestamp_sg: event.timestamp,
        payload: ledgerPayload(event.raw),
        received_at: stamp,
      },
      { conflictTarget: ["sg_message_id", "event_type", "timestamp_sg"] },
    );
    applied += 1;
  }

  return { applied, duplicate, ignored };
}

// ---------------------------------------------------------------------------------------------------------------------
// The `enabled_event_types` setting.

/** One row per event type: an integer count of events acknowledged and dropped. No row per delivery or per event, no content. */
export const DROPPED_TABLE = "sendgrid_dropped_counts";
/** The key for a label that is not one of the eleven event types, so the body's `event` field can never add a row per value. */
export const OTHER_EVENT_KEY = "other";

/** The install's enabled event types, or `undefined` when its settings could not be read. */
export type EnabledEventTypesReader = () => Promise<readonly string[] | undefined>;

/**
 * `ingestDelivery` behind the install's `enabled_event_types` setting. The gateway has already verified the signature; this
 * function holds no key. An event whose type is not listed is acknowledged and dropped: nothing is written to any table except the
 * integer count in `sendgrid_dropped_counts`. The type is the event's own `event` label, because that is the label the setting
 * names. When the setting cannot be read this throws before anything is written, so the gateway retries.
 */
export async function ingestWithSettings(
  delivery: IngestDelivery,
  tables: IngestTables,
  readEnabled: EnabledEventTypesReader,
  nowMs: number = Date.now(),
): Promise<IngestResult> {
  const enabled = await readEnabled();
  if (enabled === undefined) throw new Error("settings_unavailable: the install settings could not be read; the delivery was not recorded");
  const items = parseItems(delivery);
  if (items === null) return ingestDelivery(delivery, tables, nowMs);

  const kept: unknown[] = [];
  const counts = new Map<string, number>();
  for (const item of items) {
    const label = item !== null && typeof item === "object" && !Array.isArray(item) ? (item as Record<string, unknown>)["event"] : undefined;
    if (typeof label === "string" && enabled.includes(label)) {
      kept.push(item);
      continue;
    }
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
      kept.push(item); // not an event: ingest counts it as ignored
      continue;
    }
    const key = typeof label === "string" && (EVENT_TYPES as readonly string[]).includes(label) ? label : OTHER_EVENT_KEY;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }

  const result = kept.length > 0 || counts.size === 0 ? await ingestDelivery({ ...delivery, body: JSON.stringify(kept), json: kept }, tables, nowMs) : { applied: 0, duplicate: 0, ignored: 0 };
  let dropped = 0;
  for (const [key, n] of counts) {
    const { rows } = await tables.query(DROPPED_TABLE, { event_type: key }, { limit: 1 });
    const row = rowWithKey(rows, { event_type: key });
    const before = row === undefined ? 0 : Number(row["count"]);
    await tables.upsert(DROPPED_TABLE, { event_type: key, count: (Number.isInteger(before) && before >= 0 ? before : 0) + n }, { conflictTarget: ["event_type"] });
    dropped += n;
  }
  return { ...result, dropped };
}
