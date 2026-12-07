import { describe, expect, test } from "bun:test";
import { ingestDelivery, ledgerPayload, rowWithKey, type IngestTables } from "../src/ingest.ts";

type Row = Record<string, unknown>;

/**
 * In-memory `tables` honouring the conflict target, with an injectable failure:
 * `failWhen(name, row)` returns true to make that upsert throw.
 */
function fakeTables(failWhen?: (name: string, row: Row) => boolean) {
  const store = new Map<string, Row[]>();
  const calls: string[] = [];
  let nextId = 1;
  const tables: IngestTables = {
    async upsert(name, row, o) {
      calls.push(name);
      if (failWhen?.(name, row)) throw new Error(`boom:${name}`);
      const rows = store.get(name) ?? [];
      const key = o?.conflictTarget ?? [];
      const i = rows.findIndex((r) => key.length > 0 && key.every((k) => r[k] !== undefined && r[k] === row[k]));
      if (i >= 0) rows[i] = { ...rows[i], ...row };
      else rows.push(name === "sg_unsubscribes" && row["id"] === undefined ? { ...row, id: nextId++ } : { ...row });
      store.set(name, rows);
      return { rowCount: 1 };
    },
    async query(name, filter) {
      const rows = (store.get(name) ?? []).filter((r) => Object.entries(filter ?? {}).every(([k, v]) => r[k] === v));
      return { rows };
    },
  };
  return { tables, store, calls };
}

const ev = (event: string, id: string, extra: Row = {}): Row => ({
  event,
  sg_event_id: id,
  sg_message_id: `msg_${id}`,
  email: "User@Example.com",
  timestamp: 1700000000,
  ...extra,
});
const batch = (events: unknown[], deliveryId = "d1") => ({ deliveryId, body: JSON.stringify(events), json: events });
const NOW = 1_700_000_100_000;

const ALL_TYPES: Row[] = [
  ev("processed", "e1"),
  ev("delivered", "e2", { ip: "1.2.3.4", useragent: "UA" }),
  ev("deferred", "e3"),
  ev("bounce", "e4", { reason: "550 no", status: "5.1.1", type: "blocked" }),
  ev("dropped", "e5", { reason: "Bounced Address" }),
  ev("open", "e6"),
  ev("click", "e7", { url: "https://x.co" }),
  ev("unsubscribe", "e8"),
  ev("spamreport", "e9"),
  ev("group_unsubscribe", "e10", { asm_group_id: 42 }),
  ev("group_resubscribe", "e11", { asm_group_id: 42 }),
  ev("somethingnew", "e12"),
];

describe("ingestDelivery", () => {
  test("applies each event type in a batch to its tables, ledger row last per event", async () => {
    const { tables, store, calls } = fakeTables();
    const r = await ingestDelivery(batch(ALL_TYPES), tables, NOW);
    expect(r).toEqual({ applied: 12, duplicate: 0, ignored: 0 });

    expect(store.get("sg_events")?.length).toBe(12);
    expect(store.get("sg_events")?.[0]).toMatchObject({
      sg_message_id: "msg_e1",
      event_type: "processed",
      timestamp_sg: 1700000000,
    });
    expect((store.get("sg_events")?.[0]?.["payload"] as Row)["sg_event_id"]).toBe("e1");
    expect(store.get("sg_events")?.[11]).toMatchObject({ event_type: "unknown" });

    const msgs = store.get("sg_messages") ?? [];
    expect(msgs.map((m) => m["status"])).toEqual(["processed", "delivered", "deferred"]);
    expect(msgs[1]).toMatchObject({ sg_message_id: "msg_e2", ip_address: "1.2.3.4", user_agent: "UA" });

    const bounces = store.get("sg_bounces") ?? [];
    expect(bounces.map((b) => b["bounce_type"])).toEqual(["blocked", "dropped"]);
    expect(bounces[0]).toMatchObject({ reason: "550 no", status: "5.1.1" });

    const unsubs = store.get("sg_unsubscribes") ?? [];
    expect(unsubs.map((u) => u["unsubscribe_type"])).toEqual([
      "unsubscribe",
      "spamreport",
      "group_unsubscribe",
      "group_resubscribe",
    ]);
    expect(unsubs[2]).toMatchObject({ group_id: 42, email: "user@example.com" });

    // per event, the ledger write is the last call of that event
    const ledgerIdx = calls.map((c, i) => (c === "sg_events" ? i : -1)).filter((i) => i >= 0);
    expect(ledgerIdx.length).toBe(12);
    expect(calls[calls.length - 1]).toBe("sg_events");
    // ...and per event on its own: the ledger write is the last call, with entity writes (if any) before it
    for (const one of ALL_TYPES) {
      const solo = fakeTables();
      await ingestDelivery(batch([one]), solo.tables, NOW);
      expect(solo.calls[solo.calls.length - 1]).toBe("sg_events");
      expect(solo.calls.filter((c) => c === "sg_events").length).toBe(1);
    }
  });

  test("the same batch twice has one effect", async () => {
    const { tables, store } = fakeTables();
    await ingestDelivery(batch(ALL_TYPES), tables, NOW);
    const snapshot = JSON.stringify([...store.entries()]);
    const second = await ingestDelivery(batch(ALL_TYPES, "d2-other"), tables, NOW + 5000);
    expect(second).toEqual({ applied: 0, duplicate: 12, ignored: 0 });
    expect(JSON.stringify([...store.entries()])).toBe(snapshot);
  });

  test("a batch with one already-ledgered event applies only the rest", async () => {
    const { tables, store } = fakeTables();
    await ingestDelivery(batch([ev("delivered", "e2")]), tables, NOW);
    const r = await ingestDelivery(batch([ev("processed", "e1"), ev("delivered", "e2"), ev("open", "e6")]), tables, NOW);
    expect(r).toEqual({ applied: 2, duplicate: 1, ignored: 0 });
    expect(store.get("sg_events")?.length).toBe(3);
  });

  test("a failed ledger write leaves that event unledgered, its effects written; the retry completes", async () => {
    const events = [ev("processed", "a"), ev("bounce", "b", { reason: "r" }), ev("delivered", "c")];
    let armed = true;
    const f = fakeTables((name, row) => armed && name === "sg_events" && row["sg_message_id"] === "msg_b");
    await expect(ingestDelivery(batch(events), f.tables, NOW)).rejects.toThrow("boom:sg_events");
    // a ledgered, b effects written but not ledgered, c never reached
    expect((f.store.get("sg_events") ?? []).map((r) => r["sg_message_id"])).toEqual(["msg_a"]);
    expect(f.store.get("sg_bounces")?.length).toBe(1);
    expect(f.store.get("sg_messages")?.length).toBe(1);

    armed = false;
    const r = await ingestDelivery(batch(events), f.tables, NOW);
    expect(r).toEqual({ applied: 2, duplicate: 1, ignored: 0 });
    expect(f.store.get("sg_events")?.length).toBe(3);
    expect(f.store.get("sg_bounces")?.length).toBe(1);
    expect(f.store.get("sg_messages")?.length).toBe(2);
  });

  test("a failure on an entity write leaves the event unledgered so the retry applies it", async () => {
    const events = [ev("bounce", "b", { reason: "r" })];
    let armed = true;
    const f = fakeTables((name) => armed && name === "sg_bounces");
    await expect(ingestDelivery(batch(events), f.tables, NOW)).rejects.toThrow("boom:sg_bounces");
    expect(f.store.get("sg_events")).toBeUndefined();

    armed = false;
    const r = await ingestDelivery(batch(events), f.tables, NOW);
    expect(r).toEqual({ applied: 1, duplicate: 0, ignored: 0 });
    expect(f.store.get("sg_bounces")?.length).toBe(1);
    expect(f.store.get("sg_events")?.length).toBe(1);
  });

  test("a redelivered unsubscribe updates the one row instead of adding a second", async () => {
    const { tables, store } = fakeTables();
    await ingestDelivery(batch([ev("unsubscribe", "u1", { timestamp: 100 })]), tables, NOW);
    await ingestDelivery(batch([ev("unsubscribe", "u2", { timestamp: 200, email: "USER@example.com" })]), tables, NOW);
    expect(store.get("sg_unsubscribes")?.length).toBe(1);
    expect(store.get("sg_unsubscribes")?.[0]).toMatchObject({ timestamp_sg: 200 });
  });

  test("a non-JSON or non-array/non-object body is acknowledged and ignored, never thrown", async () => {
    const { tables, calls } = fakeTables();
    for (const d of [
      { deliveryId: "d", body: "not json" },
      { deliveryId: "d", body: "42" },
      { deliveryId: "d", body: '"str"' },
      { deliveryId: "d", body: "null" },
      { deliveryId: "d", body: "" },
    ]) {
      expect(await ingestDelivery(d, tables, NOW)).toMatchObject({ applied: 0, duplicate: 0, ignored: 0, reason: expect.any(String) });
    }
    expect(calls).toEqual([]);
  });

  test("array items that are not objects, or have no sg_message_id, are counted ignored; the rest apply", async () => {
    const { tables, store } = fakeTables();
    const r = await ingestDelivery(batch([null, 7, "x", { event: "open" }, ev("open", "ok")]), tables, NOW);
    expect(r).toEqual({ applied: 1, duplicate: 0, ignored: 4 });
    expect(store.get("sg_events")?.length).toBe(1);
  });

  test("only this repo's sg_* tables are touched", async () => {
    const { tables, calls } = fakeTables();
    await ingestDelivery(batch(ALL_TYPES), tables, NOW);
    expect(calls.length).toBeGreaterThan(0);
    const allowed = new Set(["sg_events", "sg_messages", "sg_bounces", "sg_unsubscribes"]);
    expect(calls.every((c) => allowed.has(c))).toBe(true);
  });
});

/** A gateway whose `query` ignores the filter: returns every stored row (capped by limit) of the table. */
function filterIgnoringTables() {
  const f = fakeTables();
  const tables: IngestTables = {
    upsert: f.tables.upsert,
    async query(name, _filter, o) {
      const rows = f.store.get(name) ?? [];
      return { rows: o?.limit ? rows.slice(0, o.limit) : rows };
    },
  };
  return { ...f, tables };
}

describe("ingestDelivery against a gateway that ignores the query filter", () => {
  test("a brand-new event is applied and ledgered, not reported duplicate", async () => {
    const { tables, store } = filterIgnoringTables();
    await ingestDelivery(batch([ev("delivered", "old")]), tables, NOW);
    const r = await ingestDelivery(batch([ev("processed", "new")]), tables, NOW);
    expect(r).toEqual({ applied: 1, duplicate: 0, ignored: 0 });
    expect(store.get("sg_events")?.length).toBe(2);
    expect(store.get("sg_messages")?.map((m) => m["sg_message_id"])).toEqual(["msg_old", "msg_new"]);
  });

  test("an already-ledgered event is a duplicate only when its key is among the returned rows", async () => {
    const { tables, store } = filterIgnoringTables();
    await ingestDelivery(batch([ev("delivered", "a")]), tables, NOW);
    // key present in what query returned (single stored row) -> duplicate
    expect(await ingestDelivery(batch([ev("delivered", "a")]), tables, NOW)).toEqual({ applied: 0, duplicate: 1, ignored: 0 });
    // a second stored row hides it behind limit 1 -> missed duplicate, re-applied idempotently, never dropped
    store.set("sg_events", [{ sg_message_id: "msg_other", event_type: "open", timestamp_sg: 1 }, ...(store.get("sg_events") ?? [])]);
    const again = await ingestDelivery(batch([ev("delivered", "a")]), tables, NOW);
    expect(again).toEqual({ applied: 1, duplicate: 0, ignored: 0 });
    expect(store.get("sg_events")?.length).toBe(2);
    expect(store.get("sg_messages")?.length).toBe(1);
  });

  test("an unsubscribe never overwrites another subscriber's row when the filter is ignored", async () => {
    const { tables, store } = filterIgnoringTables();
    await ingestDelivery(batch([ev("unsubscribe", "u1", { email: "a@x.co" })]), tables, NOW);
    await ingestDelivery(batch([ev("unsubscribe", "u2", { email: "b@x.co" })]), tables, NOW);
    expect(store.get("sg_unsubscribes")?.map((u) => u["email"])).toEqual(["a@x.co", "b@x.co"]);
  });
});

describe("rowWithKey", () => {
  test("requires every filter column to match; coerces BIGINT strings", () => {
    const rows = [{ a: "x", n: "5" }, { a: "y", n: 5 }];
    expect(rowWithKey(rows, { a: "y", n: 5 })).toBe(rows[1]);
    expect(rowWithKey(rows, { a: "x", n: 5 })).toBe(rows[0]);
    expect(rowWithKey(rows, { a: "z", n: 5 })).toBeUndefined();
    expect(rowWithKey([], { a: "x" })).toBeUndefined();
  });
});

describe("ledgerPayload", () => {
  test("keeps exactly sg_event_id, event, sg_message_id, timestamp", () => {
    expect(ledgerPayload({ sg_event_id: "e1", event: "click", sg_message_id: "m1", timestamp: 5, url: "x" })).toEqual({
      sg_event_id: "e1",
      event: "click",
      sg_message_id: "m1",
      timestamp: 5,
    });
    expect(ledgerPayload({})).toEqual({ sg_event_id: null, event: null, sg_message_id: null, timestamp: null });
  });

  test("the written sg_events row carries none of the body's personal data", async () => {
    const { tables, store } = fakeTables();
    const event = {
      event: "click",
      sg_event_id: "e1",
      sg_message_id: "msg_1",
      timestamp: 1700000000,
      email: "zz-recipient-marker@example.com",
      ip: "203.0.113.77",
      useragent: "zz-useragent-marker",
      url: "https://x.example/reset?token=zz-url-marker",
      reason: "zz-reason-marker",
      category: ["zz-category-marker"],
      unique_args: { k: "zz-uniqueargs-marker" },
    };
    await ingestDelivery(batch([event]), tables, NOW);
    const rows = store.get("sg_events") ?? [];
    expect(rows.length).toBe(1);
    const text = JSON.stringify(rows);
    for (const m of ["zz-recipient-marker", "203.0.113.77", "zz-useragent-marker", "zz-url-marker", "zz-reason-marker", "zz-category-marker", "zz-uniqueargs-marker"]) {
      expect(text).not.toContain(m);
    }
    expect(rows[0]?.["payload"]).toEqual({ sg_event_id: "e1", event: "click", sg_message_id: "msg_1", timestamp: 1700000000 });
  });
});

describe("ingestDelivery sync state", () => {
  const seed = (rows: Row[]) => {
    const f = fakeTables();
    f.store.set("sg_sync_state", rows.map((r) => ({ ...r })));
    return f;
  };
  const row = (extra: Row = {}): Row => ({ account_id: "acct_1", installed_at: "2026-10-01T00:00:00Z", total_events_seen: 0, last_event_at: null, ...extra });

  test("advances the keyed row by the events applied and moves last_event_at to the newest event", async () => {
    const { tables, store } = seed([row()]);
    await ingestDelivery(batch([ev("processed", "e1", { timestamp: 1700000010 }), ev("delivered", "e2", { timestamp: 1700000050 }), ev("open", "e3", { timestamp: 1700000020 })]), tables, NOW);
    const s = store.get("sg_sync_state") ?? [];
    expect(s.length).toBe(1);
    expect(s[0]).toMatchObject({ account_id: "acct_1", total_events_seen: 3, installed_at: "2026-10-01T00:00:00Z" });
    expect(s[0]?.["last_event_at"]).toBe(new Date(1700000050 * 1000).toISOString());
  });

  test("a redelivered batch changes nothing, and last_event_at never moves back", async () => {
    const { tables, store } = seed([row({ last_event_at: new Date(1800000000 * 1000).toISOString() })]);
    const events = [ev("processed", "e1"), ev("delivered", "e2")];
    await ingestDelivery(batch(events), tables, NOW);
    const after = JSON.stringify(store.get("sg_sync_state"));
    expect((store.get("sg_sync_state") ?? [])[0]).toMatchObject({ total_events_seen: 2, last_event_at: new Date(1800000000 * 1000).toISOString() });
    const r = await ingestDelivery(batch(events, "d2"), tables, NOW + 1000);
    expect(r).toMatchObject({ applied: 0, duplicate: 2 });
    expect(JSON.stringify(store.get("sg_sync_state"))).toBe(after);
  });

  test("a string BIGINT total from the gateway is counted on", async () => {
    const { tables, store } = seed([row({ total_events_seen: "41" })]);
    await ingestDelivery(batch([ev("processed", "e1")]), tables, NOW);
    expect(store.get("sg_sync_state")?.[0]?.["total_events_seen"]).toBe(42);
  });

  test("no row -> no row is invented", async () => {
    const { tables, store, calls } = fakeTables();
    const r = await ingestDelivery(batch([ev("processed", "e1")]), tables, NOW);
    expect(r.applied).toBe(1);
    expect(store.get("sg_sync_state")).toBeUndefined();
    expect(calls).not.toContain("sg_sync_state");
  });

  test("two rows, or a row with no account_id, are left alone", async () => {
    for (const rows of [[row(), row({ account_id: "acct_2" })], [row({ account_id: null })], [row({ account_id: "" })]]) {
      const { tables, store, calls } = seed(rows);
      const before = JSON.stringify(store.get("sg_sync_state"));
      const r = await ingestDelivery(batch([ev("processed", "e1")]), tables, NOW);
      expect(r.applied).toBe(1);
      expect(calls).not.toContain("sg_sync_state");
      expect(JSON.stringify(store.get("sg_sync_state"))).toBe(before);
    }
  });

  test("the sync row is written before the ledger row, and a ledger failure retries to a completed ledger", async () => {
    let fail = true;
    const { tables, store, calls } = fakeTables((name) => name === "sg_events" && fail);
    store.set("sg_sync_state", [row()]);
    await expect(ingestDelivery(batch([ev("processed", "e1")]), tables, NOW)).rejects.toThrow("boom:sg_events");
    expect(calls.lastIndexOf("sg_sync_state")).toBeLessThan(calls.indexOf("sg_events"));
    expect(store.get("sg_events")).toBeUndefined();
    fail = false;
    const r = await ingestDelivery(batch([ev("processed", "e1")]), tables, NOW);
    expect(r.applied).toBe(1);
    expect(store.get("sg_events")?.length).toBe(1);
    // Documented window: the failed attempt's increment is counted again on retry.
    expect(store.get("sg_sync_state")?.[0]?.["total_events_seen"]).toBe(2);
  });

  test("only the keyed counters are written: no body field reaches the sync row", async () => {
    const { tables, store } = seed([row()]);
    await ingestDelivery(batch([ev("click", "e1", { url: "https://x.example/?t=zz-secret", ip: "203.0.113.9" })]), tables, NOW);
    expect(Object.keys(store.get("sg_sync_state")?.[0] ?? {}).sort()).toEqual(["account_id", "installed_at", "last_event_at", "total_events_seen"]);
    expect(JSON.stringify(store.get("sg_sync_state"))).not.toMatch(/zz-secret|203\.0\.113\.9|example\.com/);
  });
});
