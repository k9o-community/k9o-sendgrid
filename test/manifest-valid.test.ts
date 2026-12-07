/**
 * The manifest against the signer's own validator. The validator lives in the framework repository; point
 * K9O_MANIFEST_VALIDATOR at its `validate.ts` (the module that exports `validateManifest`) to run this. Without it the test is skipped.
 */
import { describe, expect, test } from "bun:test";
import { manifest } from "../manifest.ts";

const path = process.env["K9O_MANIFEST_VALIDATOR"];
const PROTECTED = ["transactional_send_enabled", "batch_send_max_recipients_per_call", "outbound_api_rate_limit_per_minute", "enabled_event_types"] as const;
type Setting = { key: string; label: string; description: string; type: string; default?: unknown; protected?: boolean; required?: boolean; sink?: string; verify?: string };
const settings = (manifest.install_config ?? []) as unknown as Setting[];
const by = (k: string) => settings.find((c) => c.key === k);

describe("manifest validates", () => {
  (path === undefined || path === "" ? test.skip : test)("validateManifest accepts the manifest", async () => {
    const v = (await import(path as string)) as { validateManifest: (m: unknown) => { ok: boolean; error?: unknown; value?: { requires?: unknown; install_config?: unknown } } };
    const r = v.validateManifest(manifest);
    expect(r.error).toBeUndefined();
    expect(r.ok).toBe(true);
    expect(r.value?.requires).toBeDefined();
    const emitted = (r.value?.install_config ?? []) as Setting[];
    for (const k of PROTECTED) expect([k, emitted.find((c) => c.key === k)?.protected]).toEqual([k, true]);
    expect(emitted.find((c) => c.key === "email_sender")?.protected).not.toBe(true);
    expect(emitted.find((c) => c.key === "email_sender")?.required).toBe(true);
  });

  test("the credential role: a bearer key for issuer sendgrid, one host, and the matching egress grant", () => {
    expect(manifest.requires).toEqual([{ role: "sendgrid-api", shape: "bearer", issuer: "sendgrid", destination_hosts: ["api.sendgrid.com"] }]);
    expect(manifest.permissions).toContainEqual({ domain: "egress", action: "authenticated_send", qualifier: ["sendgrid-api"] });
  });

  test("the four settings that guard a control are protected, so a change needs a fresh step-up", () => {
    for (const k of PROTECTED) expect([k, by(k)?.protected]).toEqual([k, true]);
    expect(settings.map((c) => c.key).sort()).toEqual(["email_sender", ...PROTECTED].sort());
  });

  test("no key is both required and protected: the sender is required and not protected", () => {
    for (const c of settings) expect([c.key, c.required === true && c.protected === true]).toEqual([c.key, false]);
    expect(by("email_sender")).toMatchObject({ type: "email_address", sink: "email_from", required: true, default: null, verify: "POST:/email-sender/verify" });
    expect(by("email_sender")?.protected).toBeUndefined();
  });

  test("the sender setting grammar equals infobip 0.3.8's", () => {
    const s = by("email_sender")!;
    expect({ key: s.key, type: s.type, sink: s.sink, default: s.default, required: s.required, verify: s.verify }).toEqual({
      key: "email_sender", type: "email_address", sink: "email_from", default: null, required: true, verify: "POST:/email-sender/verify",
    });
  });

  test("the declared messaging provider is email only, one function, no templates", () => {
    const m = manifest as unknown as { messaging_provider: unknown; surfaces: { background_logic: { functions: Array<{ name: string }> } } };
    expect(m.messaging_provider).toEqual({ channels: ["email"], send_function: "host", limits: { templates: false } });
    expect(m.surfaces.background_logic.functions.map((f) => f.name)).toContain("host");
  });

  test("the install settings avoid the words the validator reserves for destinations and credentials", () => {
    const re = /\b(urls?|uris?|hosts?|hostnames?|domains?|endpoints?|origins?|secrets?|tokens?|passwords?|credentials?|bearer)\b/i;
    for (const c of settings) expect([c.key, re.test(`${c.key} ${c.label} ${c.description}`.replace(/_/g, " "))]).toEqual([c.key, false]);
  });

  test("the send flag is off, the rate ceiling and batch cap are the delta's, and the sentinel is -1", () => {
    expect(by("transactional_send_enabled")?.default).toBe(false);
    expect(by("batch_send_max_recipients_per_call")).toMatchObject({ default: 1000, min: 1, max: 1000 });
    expect(by("outbound_api_rate_limit_per_minute")).toMatchObject({ default: 600, min: 1, max: 100000, sentinels: [-1] });
    expect(by("enabled_event_types")?.default).toEqual(["processed", "delivered", "bounce", "dropped", "open", "click", "unsubscribe", "spamreport"]);
  });

  test("feature_flags are gone, and so are the settings no served route reads", () => {
    expect((manifest as { feature_flags?: unknown }).feature_flags).toBeUndefined();
    const text = JSON.stringify(manifest);
    for (const k of ["marketing_campaign_enabled", "auto_suppression_sync_enabled", "pre_send_suppression_check_enabled", "suppression_writes_enabled", "transparency_anchor_emit_enabled", "custody_mode_mandatory", "mc_marketing_blast_always_gated", "max_accounts_per_project", "backfill_max_events_per_day"]) expect(text).not.toContain(k);
  });

  test("the declared endpoints and their roles", () => {
    const e = (manifest.external_endpoints ?? []).map((x) => `${x.method} ${x.path} ${x.auth} ${(x as { min_role?: string }).min_role ?? "-"}`);
    expect(e).toEqual([
      "GET /state operator-jwt PROJECT_VIEWER",
      "POST /email-sender/verify platform -",
      "POST /mail/send operator-jwt PROJECT_ADMIN",
      "POST /mail/batch operator-jwt PROJECT_ADMIN",
    ]);
  });
});
