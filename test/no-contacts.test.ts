import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { manifest } from "../manifest.ts";
import { ingestDelivery, type IngestTables } from "../src/ingest.ts";
import { migrationColumns } from "./migration-columns.ts";

type Row = Record<string, unknown>;

const EMAIL = "Recipient.Person@Example.com";
const NOW = 1_700_000_100_000;
const TYPES = ["processed", "delivered", "bounce", "dropped", "open", "click", "unsubscribe", "spamreport", "group_unsubscribe", "group_resubscribe"];
const events = TYPES.map((event, i) => ({
  event,
  sg_event_id: `e${i}`,
  sg_message_id: `m${i}`,
  email: EMAIL,
  timestamp: 1700000000 + i,
  ...(event.startsWith("group_") ? { asm_group_id: 3 } : {}),
}));

describe("sg_contacts is gone", () => {
  test("a verified event writes no sg_contacts row and no recipient address under that table", async () => {
    const writes: Array<{ name: string; row: Row }> = [];
    const tables: IngestTables = {
      async upsert(name, row) {
        writes.push({ name, row });
        return { rowCount: 1 };
      },
      async query() {
        return { rows: [] };
      },
    };
    const r = await ingestDelivery({ deliveryId: "d1", body: JSON.stringify(events), json: events }, tables, NOW);
    expect(r.applied).toBe(events.length);
    expect(writes.length).toBeGreaterThan(0);
    expect(writes.some((w) => w.name === "sg_contacts")).toBe(false);
    const inContacts = writes.filter((w) => w.name === "sg_contacts" && JSON.stringify(w.row).toLowerCase().includes(EMAIL.toLowerCase()));
    expect(inContacts).toEqual([]);
    // the ledger never carries the address
    for (const w of writes.filter((x) => x.name === "sg_events")) {
      expect(JSON.stringify(w.row).toLowerCase()).not.toContain(EMAIL.toLowerCase());
    }
  });

  test("the manifest's table list does not contain sg_contacts, nor its description", () => {
    expect(manifest.schema!.tables).not.toContain("sg_contacts");
    expect(JSON.stringify(manifest)).not.toContain("sg_contacts");
  });

  test("after every migration sg_contacts does not exist and the other tables do", () => {
    const cols = migrationColumns();
    expect(cols.has("sg_contacts")).toBe(false);
    for (const t of manifest.schema!.tables) expect(cols.has(t)).toBe(true);
    expect([...cols.keys()].sort()).toEqual([...manifest.schema!.tables].sort());
  });

  test("the drop migration exists as an up/down pair; down recreates the table empty", () => {
    const dir = new URL("../migrations/", import.meta.url);
    const up = readdirSync(dir).filter((f) => f.endsWith("_sendgrid_drop_contacts.up.sql"));
    expect(up.length).toBe(1);
    const down = up[0]!.replace(".up.sql", ".down.sql");
    expect(existsSync(new URL(down, dir))).toBe(true);
    const downSql = readFileSync(new URL(down, dir), "utf8");
    expect(downSql).toMatch(/CREATE TABLE (IF NOT EXISTS )?sg_contacts/);
    expect(downSql).not.toMatch(/INSERT|CREATE (OR REPLACE )?(FUNCTION|TRIGGER)/i);
  });

  test("src/ has no sg_contacts string", () => {
    const walk = (d: string): string[] =>
      readdirSync(d).flatMap((f) => {
        const p = join(d, f);
        return statSync(p).isDirectory() ? walk(p) : [p];
      });
    const root = new URL("../src", import.meta.url).pathname;
    for (const f of walk(root)) expect(readFileSync(f, "utf8")).not.toContain("sg_contacts");
  });
});
