import { describe, expect, test } from "bun:test";
import { ingestDelivery, type IngestTables } from "../src/ingest.ts";

type Row = Record<string, unknown>;

/** Every table that stores a recipient address stores it trimmed and lower-cased, whatever the event carried. */
function fakeTables() {
  const store = new Map<string, Row[]>();
  let nextId = 1;
  const tables: IngestTables = {
    async upsert(name, row, o) {
      const rows = store.get(name) ?? [];
      const key = o?.conflictTarget ?? [];
      const i = rows.findIndex((r) => key.length > 0 && key.every((k) => r[k] !== undefined && r[k] === row[k]));
      if (i >= 0) rows[i] = { ...rows[i], ...row };
      else rows.push(name === "sg_unsubscribes" && row["id"] === undefined ? { ...row, id: nextId++ } : { ...row });
      store.set(name, rows);
      return { rowCount: 1 };
    },
    async query(name, filter) {
      return { rows: (store.get(name) ?? []).filter((r) => Object.entries(filter ?? {}).every(([k, v]) => r[k] === v)) };
    },
  };
  return { tables, store };
}

const PADDED = "  Mixed.Case@Example.COM \t";
const NORMAL = "mixed.case@example.com";
const NOW = 1_700_000_100_000;

async function ingest(event: string, extra: Row = {}) {
  const f = fakeTables();
  const events = [{ event, sg_event_id: `e_${event}`, sg_message_id: `m_${event}`, email: PADDED, timestamp: 1700000000, ...extra }];
  await ingestDelivery({ deliveryId: "d", body: JSON.stringify(events), json: events }, f.tables, NOW);
  return f.store;
}

describe("stored recipient addresses are trimmed and lower-cased", () => {
  test("sg_messages", async () => {
    const store = await ingest("delivered");
    expect(store.get("sg_messages")?.[0]?.["email"]).toBe(NORMAL);
  });
  test("sg_bounces", async () => {
    const store = await ingest("bounce", { reason: "550", status: "5.1.1", type: "blocked" });
    expect(store.get("sg_bounces")?.[0]?.["email"]).toBe(NORMAL);
  });
  test("sg_unsubscribes", async () => {
    const store = await ingest("unsubscribe");
    expect(store.get("sg_unsubscribes")?.[0]?.["email"]).toBe(NORMAL);
  });
});
