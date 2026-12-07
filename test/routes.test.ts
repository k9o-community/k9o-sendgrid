/**
 * The direct send routes, through the real `k9o.bff` namespace: they never send. The declared list, openapi.yaml and the route
 * table agree, and a request body changes nothing.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createExtensionClient, type BffRequest, type DispatchContext } from "@k9o/extension-runtime";
import { manifest } from "../manifest.ts";
import { ROUTES, registerRoutes } from "../src/routes.ts";
import { credentialsFetch } from "../src/credentials.ts";
import { outboundCallPayload } from "../src/audit.ts";
import { parseSettings, type InstallSettings } from "../src/settings.ts";

const ctx: DispatchContext = { kind: "bff", client: {} };
const ADMIN = { sub: "usr_1", roles: ["PROJECT_ADMIN"], org_id: "o", project_id: "p", request_id: "r" };
const ON: InstallSettings = { transactionalSendEnabled: true, batchSendMaxRecipientsPerCall: 3, enabledEventTypes: ["delivered"], outboundApiRateLimitPerMinute: 60 };
const OFF: InstallSettings = { ...ON, transactionalSendEnabled: false };

function mount(settings: InstallSettings | undefined) {
  const bff = createExtensionClient({ context: { pluginToken: "t", baseUrl: "http://127.0.0.1:0", projectId: "p", projectSlug: "p" } }).bff;
  let reads = 0;
  registerRoutes(bff, ROUTES, () => ({ settings: { read: async () => (reads++, settings) } }));
  return { bff, reads: () => reads };
}
async function post(m: ReturnType<typeof mount>, path: string, body: unknown, operator: BffRequest["operator"] | null = ADMIN, method = "POST") {
  const req: BffRequest = { path, params: {}, method, query: {}, headers: {}, body, ...(operator !== null ? { operator } : {}) };
  return m.bff.dispatch(req, ctx);
}
const err = (r: { body: unknown }) => (r.body as { error: { code: string; context?: Record<string, unknown> } }).error;

describe("the route table, the manifest and openapi.yaml agree", () => {
  const openapi = readFileSync(new URL("../openapi.yaml", import.meta.url), "utf8");
  test("the two direct routes are declared as PROJECT_ADMIN operator routes and registered", () => {
    const declared = (manifest.external_endpoints ?? []).filter((e) => e.path.startsWith("/mail/"));
    expect(declared.map((e) => `${e.method} ${e.path} ${e.auth} ${e.min_role}`)).toEqual(ROUTES.map((r) => `${r.method} ${r.path} operator-jwt PROJECT_ADMIN`));
    const m = mount(ON);
    for (const r of ROUTES) expect(m.bff.registeredPaths()).toContain(r.path);
  });
  test("every declared path is in openapi.yaml, and no other operation is", () => {
    for (const e of manifest.external_endpoints ?? []) expect(openapi).toContain(`\n  ${e.path}:\n`);
    const paths = [...openapi.matchAll(/^  (\/[^\s:]*):$/gm)].map((x) => x[1]);
    expect(paths.sort()).toEqual(["/email-sender/verify", "/mail/batch", "/mail/send", "/sendgrid", "/state"]);
    expect(openapi).toContain('"https://{orgSlug}.{apiHost}/@{projectSlug}/extensions/sendgrid/v1"');
    expect(openapi).not.toMatch(/k9o\.io|default: "https?:/);
  });
});

describe("roles", () => {
  test("no operator is 401, a viewer is 403, and neither reads the settings", async () => {
    const m = mount(ON);
    expect((await post(m, "/mail/send", {}, null)).status).toBe(401);
    expect((await post(m, "/mail/send", {}, { ...ADMIN, roles: ["PROJECT_VIEWER"] })).status).toBe(403);
    expect(m.reads()).toBe(0);
  });
  test("a method other than POST is 405", async () => {
    expect((await post(mount(ON), "/mail/send", {}, ADMIN, "GET")).status).toBe(405);
  });
  test("a body over 1 MiB is 413", async () => {
    expect((await post(mount(ON), "/mail/send", { x: "a".repeat(1024 * 1024 + 1) })).status).toBe(413);
  });
});

describe("both routes refuse: a direct call has no sender", () => {
  for (const path of ["/mail/send", "/mail/batch"]) {
    test(`${path} with sending on is 409 K9O_STATE_CONFLICT sender_unavailable`, async () => {
      const r = await post(mount(ON), path, { recipients: [{ email: "a@b.co" }], to: ["a@b.co"], templateId: "d-" + "a".repeat(32) });
      expect(r.status).toBe(409);
      expect(err(r)).toMatchObject({ code: "K9O_STATE_CONFLICT", context: { reason: "sender_unavailable" } });
    });
    test(`${path} with sending off is 403 K9O_FEATURE_DISABLED`, async () => {
      const r = await post(mount(OFF), path, { recipients: [{ email: "a@b.co" }] });
      expect(r.status).toBe(403);
      expect(err(r)).toMatchObject({ code: "K9O_FEATURE_DISABLED", context: { setting: "transactional_send_enabled" } });
    });
    test(`${path} with unreadable settings is 503`, async () => {
      expect((await post(mount(undefined), path, { recipients: [{ email: "a@b.co" }] })).status).toBe(503);
    });
    test(`${path}: a body that names a from, a host, a url or a setting changes nothing`, async () => {
      const r = await post(mount(OFF), path, { recipients: [{ email: "a@b.co" }], from: "x@y.co", host: "evil.test", url: "https://evil.test", transactional_send_enabled: true, transactionalSendEnabled: true });
      expect(r.status).toBe(403);
    });
  }
  test("the batch route refuses a recipient list over the setting before the sender refusal", async () => {
    const m = mount(ON);
    const over = await post(m, "/mail/batch", { recipients: [1, 2, 3, 4].map((i) => ({ email: `a${i}@b.co` })) });
    expect(over.status).toBe(400);
    expect((await post(m, "/mail/batch", { recipients: [] })).status).toBe(400);
    expect((await post(m, "/mail/batch", {})).status).toBe(400);
    expect((await post(m, "/mail/batch", { recipients: [1, 2, 3].map((i) => ({ email: `a${i}@b.co` })) })).status).toBe(409);
  });
  test("src/routes.ts holds no fetch, no credentials client and no table: nothing can be sent or written", () => {
    const src = readFileSync(new URL("../src/routes.ts", import.meta.url), "utf8");
    expect(src).not.toMatch(/fetch\(|credentials|tables\.|upsert/);
  });
});

describe("settings, credentialsFetch and the audit payload", () => {
  test("parseSettings is closed: a missing or out-of-bounds value is undefined", () => {
    const v = { transactional_send_enabled: false, batch_send_max_recipients_per_call: 1000, enabled_event_types: ["bounce"], outbound_api_rate_limit_per_minute: -1 };
    expect(parseSettings(v)).toMatchObject({ transactionalSendEnabled: false, outboundApiRateLimitPerMinute: -1 });
    for (const bad of [{ transactional_send_enabled: "yes" }, { batch_send_max_recipients_per_call: 1001 }, { batch_send_max_recipients_per_call: 0 }, { enabled_event_types: ["nope"] }, { outbound_api_rate_limit_per_minute: 0 }, { outbound_api_rate_limit_per_minute: 100001 }]) {
      expect(parseSettings({ ...v, ...bad })).toBeUndefined();
    }
    const { transactional_send_enabled: _omit, ...rest } = v;
    expect(parseSettings(rest)).toBeUndefined();
  });
  test("credentialsFetch sends on the sendgrid-api role and adds no credential header", async () => {
    const seen: Array<{ role: string; headers?: Record<string, string> }> = [];
    const f = credentialsFetch({ send: async (role, req) => (seen.push({ role, ...(req.headers !== undefined ? { headers: req.headers } : {}) }), { status: 202, headers: { "x-message-id": "abc" }, body: new Uint8Array() }) });
    const res = await f("https://api.sendgrid.com/v3/mail/send", { method: "POST", headers: { accept: "application/json" }, body: "{}" });
    expect(res.status).toBe(202);
    expect(seen).toEqual([{ role: "sendgrid-api", headers: { accept: "application/json" } }]);
  });
  test("the audit payload is exactly the route name and the status class", () => {
    expect(outboundCallPayload({ route: "mail.send", status_class: "2xx", ...({ to: "a@b.co", subject: "s" } as object) })).toEqual({ route: "mail.send", status_class: "2xx" });
  });
});
