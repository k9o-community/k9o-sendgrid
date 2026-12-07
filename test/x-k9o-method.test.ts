/**
 * Every operation in openapi.yaml declares a handle method name, `x-k9o-method: "<group>.<verb>"`, that is valid and unique.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const FORBIDDEN = new Set(["then", "constructor", "prototype", "toString", "valueOf", "hasOwnProperty", "__proto__", "toJSON"]);
const METHODS = new Set(["get", "put", "post", "delete", "options", "head", "patch", "trace"]);
const NAME = /^[a-z][A-Za-z0-9]*\.[a-z][A-Za-z0-9]*$/;

type Op = { path: string; method: string; operationId?: string; name?: string };

function operations(): Op[] {
  const lines = readFileSync(new URL("../openapi.yaml", import.meta.url), "utf8").split("\n");
  const ops: Op[] = [];
  let inPaths = false;
  let path = "";
  let cur: Op | undefined;
  for (const line of lines) {
    if (/^\S/.test(line)) { inPaths = line.startsWith("paths:"); path = ""; cur = undefined; continue; }
    if (!inPaths) continue;
    const p = /^  (\/[^\s:]*):\s*$/.exec(line);
    if (p) { path = p[1]!; cur = undefined; continue; }
    const m = /^    ([a-z]+):\s*$/.exec(line);
    if (m && path !== "" && METHODS.has(m[1]!)) { cur = { path, method: m[1]! }; ops.push(cur); continue; }
    if (cur === undefined) continue;
    const id = /^      operationId:\s*(\S+)\s*$/.exec(line);
    if (id) cur.operationId = id[1]!;
    const x = /^      x-k9o-method:\s*"?([^"\s]*)"?\s*$/.exec(line);
    if (x) cur.name = x[1]!;
  }
  return ops;
}

describe("x-k9o-method", () => {
  const ops = operations();

  test("the spec has operations", () => {
    expect(ops.length).toBeGreaterThan(0);
  });

  test("every operation declares one that matches the grammar and avoids the forbidden words", () => {
    for (const o of ops) {
      const label = `${o.method.toUpperCase()} ${o.path}`;
      expect([label, o.name !== undefined]).toEqual([label, true]);
      expect([label, NAME.test(o.name!)]).toEqual([label, true]);
      for (const part of o.name!.split(".")) expect([label, FORBIDDEN.has(part)]).toEqual([label, false]);
    }
  });

  test("no two operations share a name", () => {
    const names = ops.map((o) => o.name).filter((n): n is string => n !== undefined);
    expect(new Set(names).size).toBe(names.length);
  });
});
