import { describe, expect, test } from "bun:test";
import { manifest } from "../manifest.ts";
import { parseWebhookBatch, extractMessageRow, extractBounceRow, extractUnsubscribeRow, type NormalisedEvent } from "../src/webhook.ts";

describe("parseWebhookBatch", () => {
  test("parses array of 1 event correctly", () => {
    const body = JSON.stringify([{ event: "delivered", email: "x@y.com", sg_message_id: "msg1", timestamp: 100 }]);
    const events = parseWebhookBatch(body);
    expect(events).toHaveLength(1);
    expect(events[0]?.eventType).toBe("delivered");
    expect(events[0]?.email).toBe("x@y.com");
  });

  test("parses array of 3 events", () => {
    const body = JSON.stringify([
      { event: "processed" },
      { event: "delivered" },
      { event: "click" },
    ]);
    const events = parseWebhookBatch(body);
    expect(events).toHaveLength(3);
  });

  test("maps event field to eventType", () => {
    const body = JSON.stringify([{ event: "bounce", sg_message_id: "m1" }]);
    const events = parseWebhookBatch(body);
    expect(events[0]?.eventType).toBe("bounce");
  });

  test("maps sg_message_id from payload", () => {
    const body = JSON.stringify([{ event: "open", sg_message_id: "SG.abc123" }]);
    const events = parseWebhookBatch(body);
    expect(events[0]?.sgMessageId).toBe("SG.abc123");
  });

  test("returns empty array for malformed JSON", () => {
    expect(parseWebhookBatch("{not an array}")).toHaveLength(0);
    expect(parseWebhookBatch("invalid")).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// 5. normaliseSingleEvent + entity extractors
// ---------------------------------------------------------------------------

function makeEvent(overrides: Partial<NormalisedEvent>): NormalisedEvent {
  return {
    sgEventId: "",
    sgMessageId: "sg_msg_001",
    eventType: "delivered",
    email: "user@example.com",
    timestamp: 1716000000,
    ip: "1.2.3.4",
    userAgent: "Mozilla/5.0",
    url: "",
    reason: "",
    status: "",
    bounceType: "",
    unsubscribeGroupId: 0,
    raw: {},
    receivedAtMs: 1716000000000,
    ...overrides,
  };
}

describe("entity extractors", () => {
  test("delivered event → messageRow populated; bounceRow null; unsubscribeRow null", () => {
    const ev = makeEvent({ eventType: "delivered" });
    expect(extractMessageRow(ev)).not.toBeNull();
    expect(extractBounceRow(ev)).toBeNull();
    expect(extractUnsubscribeRow(ev)).toBeNull();
  });

  test("messageRow has correct status for 'processed'", () => {
    const ev = makeEvent({ eventType: "processed" });
    const row = extractMessageRow(ev);
    expect(row?.status).toBe("processed");
  });

  test("bounce event → bounceRow populated; messageRow null", () => {
    const ev = makeEvent({ eventType: "bounce", bounceType: "bounce", reason: "550 User unknown" });
    expect(extractBounceRow(ev)).not.toBeNull();
    expect(extractMessageRow(ev)).toBeNull();
    const row = extractBounceRow(ev);
    expect(row?.reason).toBe("550 User unknown");
  });

  test("dropped event → bounceRow with bounceType='dropped'", () => {
    const ev = makeEvent({ eventType: "dropped", reason: "Spam Content Detected" });
    const row = extractBounceRow(ev);
    expect(row).not.toBeNull();
    expect(row?.bounceType).toBe("dropped");
  });

  test("spamreport event → unsubscribeRow with correct type", () => {
    const ev = makeEvent({ eventType: "spamreport" });
    const row = extractUnsubscribeRow(ev);
    expect(row).not.toBeNull();
    expect(row?.unsubscribeType).toBe("spamreport");
  });

  test("group_unsubscribe event → unsubscribeRow with groupId", () => {
    const ev = makeEvent({ eventType: "group_unsubscribe", unsubscribeGroupId: 42 });
    const row = extractUnsubscribeRow(ev);
    expect(row?.groupId).toBe(42);
    expect(row?.unsubscribeType).toBe("group_unsubscribe");
  });

  test("group_resubscribe event → unsubscribeRow with correct type", () => {
    const ev = makeEvent({ eventType: "group_resubscribe", unsubscribeGroupId: 7 });
    const row = extractUnsubscribeRow(ev);
    expect(row?.unsubscribeType).toBe("group_resubscribe");
    expect(row?.groupId).toBe(7);
  });

  test("unknown event type → eventType is 'unknown'", () => {
    const body = JSON.stringify([{ event: "not_a_real_event", sg_message_id: "m1" }]);
    const events = parseWebhookBatch(body);
    expect(events[0]?.eventType).toBe("unknown");
  });
});


describe("the public webhook URL", () => {
  test("no declared webhook path starts with /webhooks/: the gateway serves <ext>/webhooks/<path>, so that would read webhooks twice", () => {
    const decl = (manifest as unknown as { webhook_ingress?: Array<{ path: string }> }).webhook_ingress ?? [];
    expect(decl.length).toBeGreaterThan(0);
    for (const w of decl) expect(w.path.startsWith("/webhooks/"), w.path).toBe(false);
  });
});

describe("manifest basics", () => {
  test("slug, name and version", () => {
    expect(manifest.slug).toBe("sendgrid");
    expect(manifest.name).toBe("SendGrid");
    expect(manifest.version).toBe("1.4.4");
  });

  test("runtime_api declares no prefix: the platform fixes the mount", () => {
    expect(JSON.stringify(manifest)).not.toContain('"prefix"');
  });

  test("the webhook ingress is declared with the gateway scheme; hooks stay undeclared", () => {
    const m = manifest as unknown as { webhook_ingress?: Record<string, unknown>[]; hooks?: unknown };
    expect(m.webhook_ingress).toEqual([
      {
        path: "/sendgrid",
        signature_scheme: "sendgrid-v3-ed25519",
        signature_header: "X-Twilio-Email-Event-Webhook-Signature",
        timestamp_header: "X-Twilio-Email-Event-Webhook-Timestamp",
        signing_secret_ref: "kibo://webhook-secrets/sendgrid",
        replay_protection_window_secs: 300,
        enabled: true,
      },
    ]);
    expect(m.hooks).toBeUndefined();
  });

  test("webhook qualifiers list exactly 12 entries", () => {
    const perm = manifest.permissions.find((p) => p.domain === "webhooks" && p.action === "subscribe");
    expect((perm?.qualifier as string[]).length).toBe(12);
  });

  test("the Console declares its two routes and the bundle", () => {
    const c = (manifest.surfaces as unknown as { console: { routes: string[]; bundle: string } }).console;
    expect(c.routes).toEqual(["/extensions-admin/sendgrid/install", "/extensions-admin/sendgrid/accounts/:account_id/state"]);
    expect(c.bundle).toBe("./dist/console.js");
  });
});
