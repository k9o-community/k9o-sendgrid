import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { manifest } from "../manifest.ts";

/**
 * The manifest declares the personal data of every table. The columns each table has are read from the
 * migrations' SQL text: CREATE TABLE, ALTER TABLE ... ADD COLUMN / DROP COLUMN, DROP TABLE. Nothing here is a database.
 */
const KINDS = ["end_user", "member", "contact", "external"];
const CLASSES = ["contact", "content", "identifier", "health", "financial"];
// The gateway's COVERED_COLUMN_TYPES (personal-data.ts): a reviewed column must be one of these types, or the gateway refuses it (reviewed_column_invalid).
const COVERED_TYPE = /^(citext|email|email_address|phone|phone_number|jsonb?|inet|cidr|macaddr8?|money)\b/i;
const COVERED_NAME = /email|phone/i;
const NOT_COLUMN = /^(PRIMARY|UNIQUE|CHECK|FOREIGN|CONSTRAINT|EXCLUDE)$/i;

type Entry = {
  table?: string;
  no_personal_data?: boolean;
  subject_kind?: string;
  subject_column?: string;
  erase_route?: string;
  columns?: { name: string; class: string }[];
  reviewed_columns?: { name: string; reason: string }[];
};

function ddl(): Map<string, Map<string, string>> {
  const dir = new URL("../migrations/", import.meta.url);
  const tables = new Map<string, Map<string, string>>();
  for (const f of readdirSync(dir).filter((n) => n.endsWith(".up.sql")).sort()) {
    const sql = readFileSync(new URL(f, dir), "utf8").replace(/--[^\n]*/g, "");
    for (const raw of sql.split(";")) {
      const s = raw.trim();
      let m = /^CREATE TABLE (?:IF NOT EXISTS )?(\w+)\s*\(([\s\S]*)\)$/i.exec(s);
      if (m) {
        const cols = new Map<string, string>();
        let depth = 0, cur = "";
        const parts: string[] = [];
        for (const ch of m[2]!) {
          if (ch === "(") depth++;
          if (ch === ")") depth--;
          if (ch === "," && depth === 0) { parts.push(cur); cur = ""; } else cur += ch;
        }
        parts.push(cur);
        for (const p of parts) {
          const [name, ...type] = p.trim().split(/\s+/);
          if (name && !NOT_COLUMN.test(name)) cols.set(name, type.join(" "));
        }
        tables.set(m[1]!, cols);
        continue;
      }
      m = /^DROP TABLE (?:IF EXISTS )?(\w+)$/i.exec(s);
      if (m) { tables.delete(m[1]!); continue; }
      m = /^ALTER TABLE (\w+)\s+([\s\S]*)$/i.exec(s);
      if (m) {
        const t = tables.get(m[1]!);
        if (!t) continue;
        for (const add of m[2]!.matchAll(/ADD COLUMN (?:IF NOT EXISTS )?(\w+)\s+([A-Za-z0-9_]+)/gi)) t.set(add[1]!, add[2]!);
        for (const drop of m[2]!.matchAll(/DROP COLUMN (?:IF EXISTS )?(\w+)/gi)) t.delete(drop[1]!);
      }
    }
  }
  return tables;
}

const m = manifest as unknown as { schema?: { tables: string[] }; personal_data?: Entry[] };
const entries: Entry[] = m.personal_data ?? [];
const schemaTables: string[] = m.schema?.tables ?? [];
const columns = ddl();

describe("personal_data", () => {
  test("every table in schema.tables has exactly one entry, and every entry names a table in schema.tables", () => {
    expect(schemaTables.length).toBeGreaterThan(0);
    for (const t of schemaTables) expect(entries.filter((e) => e.table === t).length).toBe(1);
    for (const e of entries) {
      expect(typeof e.table).toBe("string");
      expect(schemaTables).toContain(e.table!);
    }
    expect(entries.length).toBe(schemaTables.length);
  });

  test("every schema table exists in the migrations", () => {
    for (const t of schemaTables) expect(columns.has(t)).toBe(true);
  });

  test("a no_personal_data entry carries no columns, subject or erase route", () => {
    for (const e of entries.filter((x) => x.no_personal_data === true)) {
      expect(e.columns).toBeUndefined();
      expect(e.subject_kind).toBeUndefined();
      expect(e.subject_column).toBeUndefined();
      expect(e.erase_route).toBeUndefined();
    }
  });

  test("a subject entry has an allowed kind, a subject column and classed columns, and uses no external kind without an erase route", () => {
    for (const e of entries.filter((x) => x.no_personal_data !== true)) {
      expect(KINDS).toContain(e.subject_kind!);
      if (e.subject_kind !== "external") {
        expect(typeof e.subject_column).toBe("string");
        expect(e.erase_route).toBeUndefined();
      } else {
        expect(typeof e.erase_route).toBe("string");
      }
      expect((e.columns ?? []).length).toBeGreaterThan(0);
      for (const c of e.columns!) expect(CLASSES).toContain(c.class);
    }
  });

  test("every declared, reviewed and subject column exists in that table's migration DDL", () => {
    for (const e of entries) {
      const cols = columns.get(e.table!);
      expect(cols).toBeDefined();
      for (const c of e.columns ?? []) expect(cols!.has(c.name)).toBe(true);
      for (const c of e.reviewed_columns ?? []) {
        expect(cols!.has(c.name)).toBe(true);
        expect(c.reason.length).toBeGreaterThan(0);
        expect(c.reason.length).toBeLessThanOrEqual(200);
      }
      if (e.subject_column !== undefined) expect(cols!.has(e.subject_column)).toBe(true);
    }
  });

  test("a reviewed column is a column of a covered type (the gateway refuses any other: reviewed_column_invalid)", () => {
    for (const e of entries) {
      for (const c of e.reviewed_columns ?? []) {
        const type = columns.get(e.table!)!.get(c.name);
        expect(type, `${e.table}.${c.name} exists`).toBeDefined();
        expect(COVERED_TYPE.test(type!), `${e.table}.${c.name} has type ${type}`).toBe(true);
      }
    }
  });

  test("a column in no table is listed twice, and a covered-type column (json, network address, email, phone, money) is declared or reviewed", () => {
    for (const e of entries) {
      const named = [...(e.columns ?? []).map((c) => c.name), ...(e.reviewed_columns ?? []).map((c) => c.name)];
      expect(new Set(named).size).toBe(named.length);
      for (const [name, type] of columns.get(e.table!)!) {
        if (COVERED_TYPE.test(type) || COVERED_NAME.test(name)) expect(named).toContain(name);
      }
    }
  });
});

describe("sendgrid_send_claims", () => {
  test("is declared no_personal_data and its table has only a key, a message id and a time", () => {
    expect(entries.find((e) => e.table === "sendgrid_send_claims")).toMatchObject({ no_personal_data: true });
    expect([...(columns.get("sendgrid_send_claims")?.keys() ?? [])].sort()).toEqual(["created_at", "message_id", "send_key"]);
  });
});
