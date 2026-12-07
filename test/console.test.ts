/**
 * Console UI tests: route map, pure helpers, iframe route choice and the Console host bridge.
 * Bun test environment: no DOM, so views are not rendered here.
 */

import { describe, expect, test } from "bun:test";
import { InstallWizard, AccountStateDashboard, CONSOLE_ROUTES_MAP, _resolveRoute, _fmtMs, _retryAfter, _backfillPill } from "../src/console.tsx";
import { createHost, applyTheme, ApiError } from "../src/ui/host.ts";
import { manifest } from "../manifest.ts";

describe("CONSOLE_ROUTES_MAP", () => {
  test("keys match manifest.surfaces.console.routes (no drift)", () => {
    const declared = manifest.surfaces?.console?.routes ?? [];
    expect(Object.keys(CONSOLE_ROUTES_MAP).sort()).toEqual([...declared].sort());
  });
  test("routes map to their views", () => {
    expect(CONSOLE_ROUTES_MAP["/extensions-admin/sendgrid/install"]).toBe(InstallWizard);
    expect(CONSOLE_ROUTES_MAP["/extensions-admin/sendgrid/accounts/:account_id/state"]).toBe(AccountStateDashboard);
  });
  test("manifest points the Console at the iframe bundle", () => {
    expect((manifest.surfaces?.console as { iframe_path?: string }).iframe_path).toBe("iframe/console/index.html");
  });
});

describe("the connection page", () => {
  test("has no key entry: the Console binds the credential", () => {
    const html = renderToStaticMarkup(createElement(InstallWizard as never, { host: { api: async () => ({ data: {} }), toast: () => {} }, params: {} } as never));
    expect(html).not.toMatch(/<input/i);
    expect(html).not.toMatch(/<form/i);
    expect(html).toContain("Connect SendGrid");
  });
});

describe("formatting helpers", () => {
  test("_fmtMs shows a dash for a missing time", () => {
    expect(_fmtMs(null)).toBe("—");
    expect(_fmtMs(undefined)).toBe("—");
    expect(_fmtMs(0)).not.toBe("—");
  });
  test("_retryAfter reads the 503 context", () => {
    expect(_retryAfter(new ApiError("X", "m", 503, { retryAfter: "14:32" }))).toBe("14:32");
    expect(_retryAfter(new ApiError("X", "m", 503))).toBeUndefined();
  });
});

describe("_resolveRoute — view from the Console's route", () => {
  test("the state page carries its account id", () => {
    expect(_resolveRoute("accounts/acct_1/state")).toEqual({ view: "state", params: { account_id: "acct_1" } });
    expect(_resolveRoute("/accounts/acct%2F2/state/")).toEqual({ view: "state", params: { account_id: "acct/2" } });
  });
  test("install is the API-key install page", () => {
    expect(_resolveRoute("install").view).toBe("install");
    expect(_resolveRoute("/install/").view).toBe("install");
  });
  test("an empty, absent or unknown route is the state dashboard", () => {
    for (const r of ["", "/", undefined, null, "nope", "accounts//state", "accounts/a/b/state"]) {
      expect(_resolveRoute(r)).toEqual({ view: "state", params: {} });
    }
  });
});

type Listener = (e: { source: unknown; origin: string; data: unknown }) => void;
function fakeWindow() {
  const listeners: Listener[] = [];
  const sent: { msg: any; origin: string }[] = [];
  const parent = { postMessage: (msg: unknown, origin: string) => sent.push({ msg, origin }) };
  const win = {
    parent,
    document: { documentElement: { classList: { add() {}, remove() {} }, style: { setProperty() {} } } },
    addEventListener: (_: string, l: Listener) => listeners.push(l),
    removeEventListener: () => {},
  };
  const deliver = (origin: string, data: unknown, source: unknown = parent) => listeners.forEach((l) => l({ source, origin, data }));
  return { win: win as unknown as Window, sent, deliver };
}

describe("createHost — Console bridge", () => {
  test("acks the context, pins the Console origin and sends nothing to '*'", async () => {
    const { win, sent, deliver } = fakeWindow();
    const host = createHost(win);
    deliver("https://console.example", { type: "k9o:host:context", payload: { projectSlug: "p" } });
    await host.whenReady();
    expect(sent[0]).toEqual({ msg: { type: "k9o:ext:ack" }, origin: "https://console.example" });
    host.toast("success", "Done.");
    expect(sent[1]?.origin).toBe("https://console.example");
    expect(sent.every((s) => s.origin !== "*")).toBe(true);
  });

  test("reads a string route from the context, \"\" when absent, and notifies only on a change", async () => {
    const { win, deliver } = fakeWindow();
    const host = createHost(win);
    const seen: string[] = [];
    host.onRoute((r) => seen.push(r));
    deliver("https://console.example", { type: "k9o:host:context", payload: { projectSlug: "p" } });
    expect((await host.whenReady()).route).toBeUndefined();
    expect(host.route()).toBe("");
    deliver("https://console.example", { type: "k9o:host:context", payload: { route: "accounts/a1/state" } });
    expect(host.route()).toBe("accounts/a1/state");
    deliver("https://console.example", { type: "k9o:host:context", payload: { route: "accounts/a1/state" } });
    deliver("https://console.example", { type: "k9o:host:context", payload: { route: 5 } });
    expect(host.route()).toBe("");
    expect(seen).toEqual(["accounts/a1/state", ""]);
  });

  test("an api call resolves with the host's answer and rejects with its error", async () => {
    const { win, sent, deliver } = fakeWindow();
    const host = createHost(win);
    deliver("https://console.example", { type: "k9o:host:context", payload: {} });
    const ok = host.api("GET", "/state");
    const id = (sent.at(-1)!.msg.payload as { requestId: string }).requestId;
    deliver("https://console.example", { type: "k9o:host:api-response", payload: { requestId: id, ok: true, status: 200, data: { a: 1 } } });
    expect(await ok).toEqual({ status: 200, data: { a: 1 } });

    const bad = host.api("POST", "/x", {});
    const id2 = (sent.at(-1)!.msg.payload as { requestId: string }).requestId;
    deliver("https://console.example", { type: "k9o:host:api-response", payload: { requestId: id2, ok: false, status: 503, error: { code: "X", message: "down" } } });
    await expect(bad).rejects.toMatchObject({ code: "X", status: 503, message: "down" });
  });

  test("a reply from another origin or another window is ignored", async () => {
    const { win, sent, deliver } = fakeWindow();
    const host = createHost(win);
    deliver("https://console.example", { type: "k9o:host:context", payload: {} });
    const p = host.api("GET", "/x");
    const id = (sent.at(-1)!.msg.payload as { requestId: string }).requestId;
    const reply = { type: "k9o:host:api-response", payload: { requestId: id, ok: true, status: 200, data: {} } };
    deliver("https://evil.example", reply);
    deliver("https://console.example", reply, {});
    let settled = false;
    void p.then(() => (settled = true), () => (settled = true));
    await Promise.resolve();
    expect(settled).toBe(false);
    host.dispose();
    await expect(p).rejects.toBeInstanceOf(ApiError);
  });

  test("refuses to call before the Console has answered", async () => {
    const { win } = fakeWindow();
    await expect(createHost(win).api("GET", "/x")).rejects.toMatchObject({ code: "API_NO_HOST" });
  });
});

test("applyTheme writes only custom properties", () => {
  const set: Record<string, string> = {};
  const cls = new Set<string>();
  const root = { style: { setProperty: (k: string, v: string) => (set[k] = v) }, classList: { add: (c: string) => cls.add(c), remove: (c: string) => cls.delete(c) } } as unknown as HTMLElement;
  applyTheme(root, { tokens: { "--color-text-primary": "#fff", color: "red" }, theme: "dark" });
  expect(set).toEqual({ "--color-text-primary": "#fff" });
  expect(cls.has("dark")).toBe(true);
});

// ---------------------------------------------------------------------------
// Dashboard without an account id
// ---------------------------------------------------------------------------

import { _needsSelection } from "../src/console.tsx";
import { createElement } from "react";
// @ts-expect-error react-dom/server ships no types here (only used by this test)
import { renderToStaticMarkup } from "react-dom/server";

describe("AccountStateDashboard without an account id", () => {
  test("_needsSelection is true for undefined, empty and blank ids, false for a real id", () => {
    expect(_needsSelection(undefined)).toBe(true);
    expect(_needsSelection("")).toBe(true);
    expect(_needsSelection("  ")).toBe(true);
    expect(_needsSelection("acct_1")).toBe(false);
  });

  test("an empty id renders the empty state and issues no api() call", () => {
    const calls: unknown[][] = [];
    const host = { api: async (...a: unknown[]) => { calls.push(a); return { data: {} }; }, toast: () => {} };
    const html = renderToStaticMarkup(createElement(AccountStateDashboard as never, { host, params: {} } as never));
    expect(html).toContain("No account selected");
    expect(html).toContain("Open one from the Console to see its sync state.");
    expect(html).not.toContain("Rotate API key");
    expect(html).not.toContain("Refresh");
    expect(calls).toHaveLength(0);
  });

  test("with an id the dashboard renders its header (load path as before)", () => {
    const host = { api: async () => ({ data: {} }), toast: () => {} };
    const html = renderToStaticMarkup(createElement(AccountStateDashboard as never, { host, params: { account_id: "acct_1" } } as never));
    expect(html).not.toContain("No account selected");
    expect(html).toContain("acct_1");
  });

  test("the load call is guarded by the helper", async () => {
    const src = await Bun.file(new URL("../src/console.tsx", import.meta.url)).text();
    expect(src.match(/if \(_needsSelection\(accountId\)\) return;/g)?.length).toBe(1);
  });

  test("the dashboard has no Rotate or Backfill control (their routes have no handler)", async () => {
    const src = await Bun.file(new URL("../src/console.tsx", import.meta.url)).text();
    expect(src).not.toContain("rotate-key", );
    expect(src).not.toMatch(/Rotate (API )?key/);
    expect(src).not.toMatch(/\/backfill/);
  });
});

describe("the backfill pill", () => {
  test("is absent when the state route reports no backfill, never `Backfill undefined`", () => {
    expect(_backfillPill(undefined)).toBeNull();
  });
  test("labels a reported status", () => {
    expect(_backfillPill("running")?.label).toBeTruthy();
    expect(_backfillPill("running")?.label).not.toContain("undefined");
  });
});
