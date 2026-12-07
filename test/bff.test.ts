import { describe, expect, test } from "bun:test";
import { createExtensionClient } from "@k9o/extension-runtime";
import { manifest } from "../manifest.ts";
import { COUNT_CAP, STATE_PATH, makeBffHandlers, registerBff } from "../src/bff.ts";
import { ingestDelivery, type IngestTables } from "../src/ingest.ts";

type Row = Record<string, unknown>;
const CTX = { client: { pluginToken: "tok_secret_value", baseUrl: "http://x", projectId: "p", projectSlug: "p" } } as never;

function stub(data: Record<string, Row[]>) {
  const writes: unknown[] = [];
  const tables: IngestTables = {
    async query(t, filter, opts) {
      const rows = (data[t] ?? []).filter((r) => Object.entries(filter ?? {}).every(([k, v]) => r[k] === v));
      return { rows: rows.slice(0, opts?.limit ?? rows.length) };
    },
    async upsert(...a) {
      writes.push(a);
      return { rowCount: 1 };
    },
  };
  return { tables, writes };
}

const INSTALLED = "2026-10-01T00:00:00.000Z";
const LAST = "2026-11-04T10:00:00.000Z";
const syncRow = (id = "acct_1"): Row => ({
  id: 1, account_id: id, installed_at: INSTALLED, last_event_at: LAST, total_events_seen: 7,
  api_key: "SG.SECRET-KEY", secret_extra: "SECRET-EXTRA",
});

function setup(extra: Record<string, Row[]> = {}) {
  const s = stub({
    sg_sync_state: [syncRow(), syncRow("acct_other")],
    sg_messages: [{ status: "delivered" }, { status: "delivered" }, { status: "processed" }],
    sg_events: [{ event_type: "open" }, { event_type: "open" }, { event_type: "click" }, { event_type: "bounce" }, { event_type: "delivered" }],
    sg_bounces: [{ bounce_type: "blocked" }, { bounce_type: "dropped" }],
    sg_unsubscribes: [{ unsubscribe_type: "unsubscribe" }, { unsubscribe_type: "group_unsubscribe" }, { unsubscribe_type: "spamreport" }, { unsubscribe_type: "group_resubscribe" }],
    ...extra,
  });
  const h = makeBffHandlers({ tablesFor: () => s.tables });
  const req = (query: Record<string, string>) => ({ path: "", params: {}, method: "GET", query, headers: {}, body: null }) as never;
  return { ...s, h, req };
}

describe("GET /state", () => {
  test("found: the page's shape, counts from the tables, backfill fields absent, no secrets", async () => {
    const { h, req, writes } = setup();
    const r = await h.state(req({ account_id: "acct_1" }), CTX);
    expect(r.status).toBe(200);
    const b = r.body as Record<string, any>;
    expect(b["sync_state"]).toEqual({ account_id: "acct_1", installed_at: Date.parse(INSTALLED), last_event_at: Date.parse(LAST), total_events_seen: 7 });
    expect(b["engagement"]).toEqual({ total_messages: 3, total_delivered: 2, total_opened: 2, total_clicked: 1, total_bounced: 1, total_unsubscribed: 2 });
    expect(b["suppressions"]).toEqual({ bounce: 2, unsubscribe: 2, spam_report: 1 });
    expect(b["dropped_by_type"]).toEqual({});
    expect(b["count_cap"]).toBe(COUNT_CAP);
    expect(b["approximate"]).toBe(false);
    for (const k of ["backfillStatus", "backfillEventsProcessed", "backfillLastCursor"]) expect(k in b["sync_state"]).toBe(false);
    expect(Object.keys(b).sort()).toEqual(["approximate", "count_cap", "dropped_by_type", "engagement", "suppressions", "sync_state"]);
    expect(JSON.stringify(r.body)).not.toMatch(/SECRET|tok_secret|SG\./);
    expect(writes).toHaveLength(0);
  });
  test("a row never seen an event reports last_event_at null", async () => {
    const { h, req } = setup({ sg_sync_state: [{ ...syncRow(), last_event_at: null }] });
    const b = (await h.state(req({ account_id: "acct_1" }), CTX)).body as { sync_state: Row };
    expect(b.sync_state["last_event_at"]).toBeNull();
  });
  test("counts stop at the cap and the response says so", async () => {
    const many = Array.from({ length: COUNT_CAP + 5 }, () => ({ status: "delivered" }));
    const { h, req } = setup({ sg_messages: many });
    const b = (await h.state(req({ account_id: "acct_1" }), CTX)).body as { engagement: Row; approximate: boolean };
    expect(b.engagement["total_messages"]).toBe(COUNT_CAP);
    expect(b.engagement["total_delivered"]).toBe(COUNT_CAP);
    expect(b.approximate).toBe(true);
  });
  test("a gateway that ignores the filter does not inflate a count or return another account", async () => {
    const data: Record<string, Row[]> = {
      sg_sync_state: [syncRow("acct_other"), syncRow("acct_1")],
      sg_messages: [{ status: "delivered" }, { status: "processed" }],
    };
    const tables: IngestTables = {
      async query(t) { return { rows: data[t] ?? [] }; },
      async upsert() { return { rowCount: 0 }; },
    };
    const h = makeBffHandlers({ tablesFor: () => tables });
    const r = await h.state({ query: { account_id: "acct_1" } } as never, CTX);
    const b = r.body as { sync_state: Row; engagement: Row };
    expect(b.sync_state["account_id"]).toBe("acct_1");
    expect(b.engagement["total_delivered"]).toBe(1);
  });
  test("an account with no sync row is an empty state, not a 404", async () => {
    const { h, req } = setup();
    const r = await h.state(req({ account_id: "nope" }), CTX);
    expect(r.status).toBe(200);
    const b = r.body as { sync_state: Record<string, unknown> };
    expect(b.sync_state).toEqual({ account_id: "nope", total_events_seen: 0, last_event_at: null });
    expect(b.sync_state["installed_at"]).toBeUndefined();
  });
  test("missing or blank id is 400 and nothing is read or written", async () => {
    const { h, req, writes } = setup();
    expect((await h.state(req({}), CTX)).status).toBe(400);
    expect((await h.state(req({ account_id: "  " }), CTX)).status).toBe(400);
    expect(writes).toHaveLength(0);
  });
  test("ingest round trip: events ingested into a keyed row show up in /state", async () => {
    const store = new Map<string, Row[]>([["sg_sync_state", [{ account_id: "acct_1", installed_at: INSTALLED, last_event_at: null, total_events_seen: 0 }]]]);
    const tables: IngestTables = {
      async upsert(name, row, o) {
        const rows = store.get(name) ?? [];
        const key = o?.conflictTarget ?? [];
        const i = rows.findIndex((r) => key.length > 0 && key.every((k) => r[k] !== undefined && r[k] === row[k]));
        if (i >= 0) rows[i] = { ...rows[i], ...row };
        else rows.push({ ...row });
        store.set(name, rows);
        return { rowCount: 1 };
      },
      async query(name, filter) {
        return { rows: (store.get(name) ?? []).filter((r) => Object.entries(filter ?? {}).every(([k, v]) => r[k] === v)) };
      },
    };
    const e = (event: string, id: string, ts: number) => ({ event, sg_event_id: id, sg_message_id: `m_${id}`, email: "a@b.co", timestamp: ts });
    const events = [e("delivered", "1", 1700000000), e("open", "2", 1700000100), e("click", "3", 1700000200), e("bounce", "4", 1700000300), e("spamreport", "5", 1700000400)];
    await ingestDelivery({ deliveryId: "d", body: JSON.stringify(events), json: events }, tables, 1_700_000_500_000);
    await ingestDelivery({ deliveryId: "d2", body: JSON.stringify(events), json: events }, tables, 1_700_000_600_000);
    const h = makeBffHandlers({ tablesFor: () => tables });
    const r = await h.state({ query: { account_id: "acct_1" } } as never, CTX);
    const b = r.body as { sync_state: Row; engagement: Row; suppressions: Row };
    expect(b.sync_state).toMatchObject({ total_events_seen: 5, last_event_at: 1700000400 * 1000 });
    expect(b.engagement).toMatchObject({ total_messages: 1, total_delivered: 1, total_opened: 1, total_clicked: 1, total_bounced: 1 });
    expect(b.suppressions).toEqual({ bounce: 1, unsubscribe: 0, spam_report: 1 });
  });
});

describe("registration", () => {
  test("registers exactly the manifest's declared endpoint path, and the spec and the page use it", async () => {
    const bff = createExtensionClient({ context: { pluginToken: "t", baseUrl: "http://127.0.0.1:0", projectId: "p", projectSlug: "p" } }).bff;
    registerBff(bff, "sendgrid");
    const declared = (manifest.external_endpoints ?? []).map((e) => e.path).sort();
    // The other declared endpoints are registered by the routes and the sender check (test/routes.test.ts).
    expect([...bff.registeredPaths()].sort()).toEqual([STATE_PATH]);
    expect(declared).toContain(STATE_PATH);
    const state = (manifest.external_endpoints ?? []).find((e) => e.path === STATE_PATH);
    expect(state).toMatchObject({ auth: "operator-jwt", min_role: "PROJECT_VIEWER" });
    const spec = await Bun.file(new URL("../openapi.yaml", import.meta.url)).text();
    expect(spec).toContain(`\n  ${STATE_PATH}:\n`);
    expect(spec).not.toContain("/sync/status");
    const page = await Bun.file(new URL("../src/console.tsx", import.meta.url)).text();
    expect(page).toContain("`/state?account_id=");
  });
});
