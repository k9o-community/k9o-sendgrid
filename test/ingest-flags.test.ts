/**
 * The `enabled_event_types` setting at the ingest: an event of an unlisted type is acknowledged and dropped, and the only write is
 * an integer count per event type. A setting that cannot be read throws before anything is written, so the gateway retries.
 */
import { describe, expect, test } from "bun:test";
import { DROPPED_TABLE, OTHER_EVENT_KEY, ingestWithSettings, type IngestTables } from "../src/ingest.ts";
import { configSettingsReader } from "../function/config-reader.ts";

type Row = Record<string, unknown>;

function fakeTables(opts: { failQuery?: boolean } = {}) {
  const store = new Map<string, Row[]>();
  const writes: Array<{ table: string; row: Row }> = [];
  const tables: IngestTables = {
    async upsert(name, row, o) {
      writes.push({ table: name, row });
      const rows = store.get(name) ?? [];
      const key = o?.conflictTarget ?? [];
      const i = rows.findIndex((r) => key.length > 0 && key.every((k) => r[k] === row[k]));
      if (i >= 0) rows[i] = row;
      else rows.push(row);
      store.set(name, rows);
      return { rowCount: 1 };
    },
    async query(name, filter) {
      if (opts.failQuery) throw new Error("db down");
      return { rows: (store.get(name) ?? []).filter((r) => Object.entries(filter ?? {}).every(([k, v]) => r[k] === v)) };
    },
  };
  return { tables, store, writes };
}

const ev = (event: string, n = 0) => ({ event, sg_event_id: `e${event}${n}`, sg_message_id: `m${event}${n}`, email: "a@b.co", timestamp: 1700000000 + n });
const delivery = (events: unknown[]) => ({ deliveryId: "gw", body: JSON.stringify(events), json: events });
const enabled = (...t: string[]) => async () => t;

describe("ingestWithSettings", () => {
  test("a listed type is ingested as before", async () => {
    const { tables, store } = fakeTables();
    const r = await ingestWithSettings(delivery([ev("delivered")]), tables, enabled("delivered"));
    expect(r).toMatchObject({ applied: 1, dropped: 0 });
    expect(store.get("sg_messages")?.length).toBe(1);
    expect(store.has(DROPPED_TABLE)).toBe(false);
  });

  test("an unlisted type is acknowledged and dropped: the only write is the integer count", async () => {
    const { tables, store, writes } = fakeTables();
    const r = await ingestWithSettings(delivery([ev("open")]), tables, enabled("delivered"));
    expect(r).toMatchObject({ applied: 0, dropped: 1 });
    expect(writes).toEqual([{ table: DROPPED_TABLE, row: { event_type: "open", count: 1 } }]);
    expect([...store.keys()]).toEqual([DROPPED_TABLE]);
  });

  test("a mixed batch ingests the listed events and counts the others, one row per type", async () => {
    const { tables, store } = fakeTables();
    const r = await ingestWithSettings(delivery([ev("delivered"), ev("open", 1), ev("open", 2), ev("click")]), tables, enabled("delivered"));
    expect(r).toMatchObject({ applied: 1, dropped: 3 });
    expect(store.get(DROPPED_TABLE)).toEqual([{ event_type: "open", count: 2 }, { event_type: "click", count: 1 }]);
    expect(store.has("sg_bounces")).toBe(false);
  });

  test("the count is incremented across deliveries, never a row per delivery", async () => {
    const { tables, store } = fakeTables();
    for (let i = 0; i < 3; i++) await ingestWithSettings(delivery([ev("open", i)]), tables, enabled());
    expect(store.get(DROPPED_TABLE)).toEqual([{ event_type: "open", count: 3 }]);
  });

  test("an unknown or missing event label counts under `other`: the body cannot create rows", async () => {
    const { tables, store } = fakeTables();
    await ingestWithSettings(delivery([{ event: "x1" }, { event: "x2" }, { event: "__proto__" }, { nothing: 1 }, { event: 5 }]), tables, enabled("delivered"));
    expect(store.get(DROPPED_TABLE)).toEqual([{ event_type: OTHER_EVENT_KEY, count: 5 }]);
  });

  test("an entry that is not an event is ignored by ingest, not counted as dropped", async () => {
    const { tables } = fakeTables();
    const r = await ingestWithSettings(delivery([null, 7, ev("delivered")]), tables, enabled("delivered"));
    expect(r).toMatchObject({ applied: 1, ignored: 2, dropped: 0 });
  });

  test("settings that cannot be read throw before anything is written", async () => {
    const { tables, writes } = fakeTables();
    await expect(ingestWithSettings(delivery([ev("delivered")]), tables, async () => undefined)).rejects.toThrow(/settings_unavailable/);
    expect(writes).toEqual([]);
  });
});

describe("the settings read fails closed", () => {
  const ok = (values: Record<string, unknown>, extra: Record<string, unknown> = {}) => async () => ({ status: 200, json: async () => ({ data: { values, ...extra } }) });
  const client = { baseUrl: "https://x.test", projectSlug: "p", extensionSlug: "sendgrid", pluginToken: "t" };
  const V = { transactional_send_enabled: true, batch_send_max_recipients_per_call: 10, enabled_event_types: ["bounce"], outbound_api_rate_limit_per_minute: 5 };
  test("a good read, then needsReview, a non-200, a throw and a missing value are all refused", async () => {
    expect(await configSettingsReader(client, ok(V) as never).read()).toMatchObject({ enabledEventTypes: ["bounce"] });
    expect(await configSettingsReader(client, ok(V, { needsReview: true }) as never).read()).toBeUndefined();
    expect(await configSettingsReader(client, (async () => ({ status: 503, json: async () => ({}) })) as never).read()).toBeUndefined();
    expect(await configSettingsReader(client, (async () => { throw new Error("x"); }) as never).read()).toBeUndefined();
    expect(await configSettingsReader(client, ok({ ...V, enabled_event_types: undefined }) as never).read()).toBeUndefined();
  });
  test("the read goes to this install's config route only", async () => {
    const urls: string[] = [];
    await configSettingsReader(client, (async (u: string) => (urls.push(u), { status: 200, json: async () => ({ data: { values: V } }) })) as never).read();
    expect(urls).toEqual(["https://x.test/@p/extensions/sendgrid/config"]);
  });
});
