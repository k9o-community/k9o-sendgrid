/**
 * k9o-sendgrid: BFF handler for the Console iframe: `GET /state?account_id=`.
 *
 * ONE path serves the page, the OpenAPI spec and the manifest's `external_endpoints`: `/state` (the page already called
 * it; the spec's `/sync/status` was the stale name).
 *
 * The handler calls no SendGrid API and touches no key. It reads `sg_sync_state` and counts rows in the project's own
 * tables. The response is built field by field from an allowlist. Query strings are never logged.
 *
 * Counts are approximate by construction: `tables.query` has no count and returns at most 1000 rows, so each count is
 * the number of matching rows read, capped at `COUNT_CAP`. The response carries `count_cap` and `approximate` (true when
 * any count reached the cap), so a reader knows a 1000 means "1000 or more".
 *
 * Backfill fields (`backfillStatus`, `backfillEventsProcessed`, `backfillLastCursor`) are absent: nothing in this
 * extension runs or records a backfill.
 *
 * `dropped_by_type` is the integer count per event type in `sendgrid_dropped_counts`: events acknowledged and dropped because their type
 * is not in the install's Recorded event types setting.
 */
import type { BffHandler, BffNamespace } from "@k9o/extension-runtime";
import { createExtensionClient } from "@k9o/extension-runtime";
import { DROPPED_TABLE, type IngestTables } from "./ingest.ts";

export const STATE_PATH = "/state";

const SYNC_STATE = "sg_sync_state";
/** A count never reads more than this many rows per query. */
export const COUNT_CAP = 1000;

function reply(status: number, code: string, message: string) {
  return { status, body: { code, message } };
}

function firstQuery(v: string | string[] | undefined): string {
  const s = Array.isArray(v) ? v[0] : v;
  return typeof s === "string" ? s.trim() : "";
}

function epochMs(v: unknown): number | undefined {
  if (typeof v !== "string" && typeof v !== "number") return undefined;
  const ms = typeof v === "number" ? v : Date.parse(v);
  return Number.isFinite(ms) && ms > 0 ? Math.floor(ms) : undefined;
}

type Counter = { count: (table: string, where: Record<string, string>) => Promise<number>; capped: () => boolean };

/** Counts matching rows up to the cap, re-checking the filter on each row in case the gateway ignored it. */
function counter(tables: IngestTables): Counter {
  let capped = false;
  return {
    async count(table, where) {
      const { rows } = await tables.query(table, where, { limit: COUNT_CAP });
      if (rows.length >= COUNT_CAP) capped = true;
      return rows.filter((r) => Object.entries(where).every(([k, v]) => r[k] === v)).length;
    },
    capped: () => capped,
  };
}

/** Allowlisted sync state in the shape the page reads (`AccountSyncState`), backfill fields absent. */
export function toSyncState(row: Record<string, unknown>, accountId: string) {
  const total = Number(row["total_events_seen"] ?? 0);
  const out: Record<string, unknown> = {
    account_id: accountId,
    total_events_seen: Number.isFinite(total) ? total : 0,
    last_event_at: epochMs(row["last_event_at"]) ?? null,
  };
  const installed = epochMs(row["installed_at"]);
  if (installed !== undefined) out["installed_at"] = installed;
  return out;
}

export type BffDeps = {
  /** Builds the tables client for one dispatch from its `ctx.client`. */
  tablesFor: (ctx: Parameters<BffHandler>[1]) => IngestTables;
};

export function makeBffHandlers(deps: BffDeps): { state: BffHandler } {
  const state: BffHandler = async (req, ctx) => {
    const id = firstQuery(req.query["account_id"]);
    if (id === "") return reply(400, "invalid_request", "account_id is required.");
    const tables = deps.tablesFor(ctx);
    const { rows } = await tables.query(SYNC_STATE, { account_id: id }, { limit: 2 });
    // A gateway that ignores the filter must not hand back another account's row.
    // No row yet is a fresh install: nothing writes one until an event is attributed to it, so answer with an empty state and the
    // counts of what the project's tables hold, not a 404 the page shows as an error.
    const row = rows.find((r) => r["account_id"] === id) ?? {};

    const c = counter(tables);
    const total_messages = await c.count("sg_messages", {});
    const total_delivered = await c.count("sg_messages", { status: "delivered" });
    const total_opened = await c.count("sg_events", { event_type: "open" });
    const total_clicked = await c.count("sg_events", { event_type: "click" });
    const total_bounced = await c.count("sg_events", { event_type: "bounce" });
    const unsubscribed = (await c.count("sg_unsubscribes", { unsubscribe_type: "unsubscribe" })) +
      (await c.count("sg_unsubscribes", { unsubscribe_type: "group_unsubscribe" }));
    const spam = await c.count("sg_unsubscribes", { unsubscribe_type: "spamreport" });
    const bounceRows = await c.count("sg_bounces", {});
    const dropped: Array<[string, number]> = [];
    for (const r of (await tables.query(DROPPED_TABLE, {}, { limit: 20 })).rows) {
      const n = Number(r["count"]);
      if (typeof r["event_type"] === "string" && /^[a-z_]{1,32}$/.test(r["event_type"]) && Number.isInteger(n) && n >= 0) dropped.push([r["event_type"], n]);
    }
    const dropped_by_type = Object.fromEntries(dropped);

    return {
      status: 200,
      body: {
        sync_state: toSyncState(row, id),
        engagement: { total_messages, total_delivered, total_opened, total_clicked, total_bounced, total_unsubscribed: unsubscribed },
        suppressions: { bounce: bounceRows, unsubscribe: unsubscribed, spam_report: spam },
        dropped_by_type,
        count_cap: COUNT_CAP,
        approximate: c.capped(),
      },
    };
  };
  return { state };
}

/** Registers the Console BFF handlers. The paths are exactly the manifest's declared external endpoints. */
export function registerBff(bff: BffNamespace, extensionSlug: string): void {
  const { state } = makeBffHandlers({
    tablesFor: (ctx) =>
      createExtensionClient({
        context: { ...ctx.client, extensionSlug: ctx.client.extensionSlug ?? extensionSlug },
      }).tables,
  });
  bff.handle(STATE_PATH, state);
}
