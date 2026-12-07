/**
 * The extension holds no credential: nothing under src/ may call the platform's key service (`kibo.`) or carry an
 * `Authorization` header. The platform adds the SendGrid credential to each request (`credentials.send`). function/config-reader.ts is
 * outside src/ on purpose: it carries the platform's own per-dispatch token to the platform's config route, not a SendGrid credential.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { manifest } from "../manifest.ts";

function sources(dir: URL): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const u = new URL(e.name + (e.isDirectory() ? "/" : ""), dir);
    if (e.isDirectory()) out.push(...sources(u));
    else if (/\.(tsx?|json)$/.test(e.name)) out.push(u.pathname);
  }
  return out;
}

describe("no token code in src/", () => {
  const files = sources(new URL("../src/", import.meta.url));

  test("the sweep reads files", () => {
    expect(files.length).toBeGreaterThan(5);
  });

  test("no file contains `kibo.`", () => {
    for (const f of files) expect([f, /kibo\./i.test(readFileSync(f, "utf8"))]).toEqual([f, false]);
  });

  test("no file carries an Authorization header", () => {
    for (const f of files) expect([f, /authorization/i.test(readFileSync(f, "utf8"))]).toEqual([f, false]);
  });

  // function/ is swept too. The one allowed header is the platform's own per-dispatch token on the read of this install's config
  // route (function/config-reader.ts): exactly one occurrence, and the request url is that config route and nothing else.
  test("function/ carries no SendGrid credential: the only Authorization header is the config read's", () => {
    const fnFiles = sources(new URL("../function/", import.meta.url));
    expect(fnFiles.length).toBeGreaterThan(1);
    for (const f of fnFiles) {
      const text = readFileSync(f, "utf8");
      expect([f, /kibo\./i.test(text)]).toEqual([f, false]);
      const n = (text.match(/authorization\s*:/gi) ?? []).length;
      expect([f, n]).toEqual([f, f.endsWith("/function/config-reader.ts") ? 1 : 0]);
    }
    const reader = readFileSync(new URL("../function/config-reader.ts", import.meta.url), "utf8");
    expect(reader).toContain("/extensions/${encodeURIComponent(client.extensionSlug)}/config`");
    expect((reader.match(/fetchFn\(/g) ?? []).length).toBe(1);
  });

  test("no file keeps a token cipher, a getToken or an OAuth exchange", () => {
    for (const f of files) {
      const text = readFileSync(f, "utf8");
      for (const w of ["TokenCipher", "getToken", "accessCt", "refreshCt", "exchangeCode", "refreshTokens", "decrypt(", "apiKey", "decryptApiKey", "rotateApiKey", "validateSendGridKey", "SENDGRID_API_KEY"]) expect([f, w, text.includes(w)]).toEqual([f, w, false]);
    }
  });

  test("the retired token modules are gone", () => {
    for (const n of ["auth.ts", "rotate.ts", "sync.ts", "campaigns.ts", "aggregation.ts", "suppressions.ts", "mail.ts", "main.ts"]) expect(existsSync(new URL(`../src/${n}`, import.meta.url))).toBe(false);
  });

  test("the console page has no key entry and the manifest no key setting", () => {
    const page = readFileSync(new URL("../src/console.tsx", import.meta.url), "utf8");
    expect(/type="password"|<input|<Field/.test(page)).toBe(false);
    expect(JSON.stringify((manifest as { install_config?: unknown }).install_config)).not.toMatch(/api_key|apikey|secret|token/i);
    expect((manifest as { feature_flags?: unknown }).feature_flags).toBeUndefined();
  });

  test("the sweep catches what it names", () => {
    expect(/kibo\./i.test("await k9o.kibo.decrypt(x)")).toBe(true);
    expect(/authorization/i.test("{ Authorization: `Bearer ${t}` }")).toBe(true);
  });
});
