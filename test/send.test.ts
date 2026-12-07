/**
 * The platform's email send (src/send.ts): the frame, the checks before any call, the one SendGrid request, and the answers.
 */
import { describe, expect, test } from "bun:test";
import { frameToRequest, mailBody, sendOne, serveSend, CLAIM_TABLE, RATE_TABLE, REDELIVERY_WINDOW_MS, type SendDeps } from "../src/send.ts";
import type { InstallSettings } from "../src/settings.ts";

const NOW = Date.parse("2026-11-26T12:00:30.000Z");
const BUCKET = Math.floor(NOW / 60_000);
const ON: InstallSettings = { transactionalSendEnabled: true, batchSendMaxRecipientsPerCall: 1000, enabledEventTypes: [], outboundApiRateLimitPerMinute: 2 };
const frame = (over: Record<string, unknown> = {}) => ({ kind: "messaging.send", channel: "email", sendId: "s1", recipientIndex: 0, to: "to@example.com", from: "from@example.com", subject: "Hi", text: "Hello", ...over });
const CTX = { kind: "messaging.send" };

class KErr extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}
type Row = Record<string, unknown>;

function mount(answers: Array<Response | Error> = [new Response(null, { status: 202, headers: { "x-message-id": "mid.1" } })], settings: InstallSettings | null = ON, seed: { claims?: Row[]; rate?: number } = {}) {
  const sent: Array<{ url: string; init: { method: string; headers?: Record<string, string>; body?: string } }> = [];
  const claims: Row[] = [...(seed.claims ?? [])];
  const rate = new Map<number, number>(seed.rate !== undefined ? [[BUCKET, seed.rate]] : []);
  const writes: string[] = [];
  let i = 0;
  const deps: SendDeps = {
    fetch: async (url, init) => {
      sent.push({ url, init });
      const a = answers[Math.min(i++, answers.length - 1)]!;
      if (a instanceof Error) throw a;
      return a.clone();
    },
    tables: {
      async query(t, f) {
        if (t === RATE_TABLE) return { rows: rate.has(Number(f?.["minute_bucket"])) ? [{ minute_bucket: BUCKET, count: rate.get(BUCKET) }] : [] };
        return { rows: claims.filter((c) => c["send_key"] === f?.["send_key"]) };
      },
      async upsert(t, row) {
        writes.push(t);
        if (t === RATE_TABLE) rate.set(Number(row["minute_bucket"]), Number(row["count"]));
        else {
          const k = claims.findIndex((c) => c["send_key"] === row["send_key"]);
          if (k >= 0) claims[k] = { ...claims[k], ...row };
          else claims.push(row);
        }
        return { rowCount: 1 };
      },
      async delete(t, f) {
        writes.push(`delete:${t}`);
        if (t === CLAIM_TABLE) {
          if (Array.isArray(f)) {
            const cond = f[0]!;
            claims.splice(0, claims.length, ...claims.filter((c) => !(cond.op === "lt" && String(c[cond.field]) < String(cond.value))));
          } else claims.splice(0, claims.length, ...claims.filter((c) => c["send_key"] !== f["send_key"]));
        }
        return {};
      },
    },
    settings: { read: async () => settings ?? undefined },
    nowMs: () => NOW,
  };
  return { deps, sent, claims, rate, writes };
}
const run = (m: ReturnType<typeof mount>, f: unknown = frame(), context: unknown = CTX) => serveSend({ payload: f, context }, { depsFor: () => m.deps });

describe("the frame", () => {
  test("a good email frame becomes one request with the frame's from, and the SendGrid body is built from it alone", () => {
    const r = frameToRequest(frame());
    expect(r).toMatchObject({ ok: true, request: { key: "s1-r0", to: "to@example.com", from: "from@example.com" } });
    if (r.ok) expect(mailBody(r.request)).toEqual({ personalizations: [{ to: [{ email: "to@example.com" }] }], from: { email: "from@example.com" }, subject: "Hi", content: [{ type: "text/plain", value: "Hello" }] });
  });
  test("refusals: not email, a template, an approval, no from, a from that is not one plain address, an empty subject or text", () => {
    const code = (o: Record<string, unknown>) => { const r = frameToRequest(frame(o)); return r.ok ? "ok" : r.code; };
    expect(code({ channel: "sms" })).toBe("channel_unsupported");
    expect(code({ template: { name: "a", values: {} } })).toBe("template_unsupported");
    expect(code({ approval: {} })).toBe("approval_unsupported");
    expect(code({ from: undefined })).toBe("sender_not_set");
    for (const from of ["A <a@b.co>", "a@b.co, c@d.co", "a b@c.co", "a@b.co\r\nBcc: x@y.co"]) expect(code({ from })).toBe("sender_not_set");
    expect(code({ to: "a@b.co,c@d.co" })).toBe("K9O_MESSAGING_PROVIDER_UNAVAILABLE");
    expect(code({ subject: "  " })).toBe("K9O_MESSAGING_PROVIDER_UNAVAILABLE");
    expect(code({ text: "" })).toBe("K9O_MESSAGING_PROVIDER_UNAVAILABLE");
    expect(code({ sendId: "bad id" })).toBe("K9O_MESSAGING_PROVIDER_UNAVAILABLE");
  });
});

describe("serveSend", () => {
  test("a dispatch context core did not mint as messaging.send sends and reads nothing", async () => {
    const m = mount();
    const a = await run(m, frame(), { kind: "bff" });
    expect(a).toMatchObject({ result: "failed", reason: "not_a_platform_dispatch" });
    expect(m.sent).toEqual([]);
    expect(m.writes).toEqual([]);
  });
  test("one POST to /v3/mail/send, no credential header, the answer carries SendGrid's message id", async () => {
    const m = mount();
    const a = await run(m);
    expect(a).toEqual({ result: "accepted", providerMessageId: "mid.1" });
    expect(m.sent).toHaveLength(1);
    expect(m.sent[0]!.url).toBe("https://api.sendgrid.com/v3/mail/send");
    expect(m.sent[0]!.init.method).toBe("POST");
    expect(Object.keys(m.sent[0]!.init.headers ?? {}).map((k) => k.toLowerCase())).not.toContain("authorization");
    expect(m.claims).toEqual([expect.objectContaining({ send_key: "s1-r0", message_id: "mid.1" })]);
    expect(m.rate.get(BUCKET)).toBe(1);
  });
  test("sending off refuses before any call, claim or counter write", async () => {
    const m = mount(undefined, { ...ON, transactionalSendEnabled: false });
    expect(await run(m)).toMatchObject({ result: "failed", code: "K9O_FEATURE_DISABLED" });
    expect(m.sent).toEqual([]);
    expect(m.writes).toEqual([]);
  });
  test("unreadable settings refuse before any call", async () => {
    const m = mount(undefined, null);
    expect(await run(m)).toMatchObject({ result: "failed", code: "settings_unavailable" });
    expect(m.sent).toEqual([]);
  });
  test("the per-minute ceiling: the third call in a minute is refused unsent; -1 turns it off", async () => {
    const m = mount(undefined, ON, { rate: 2 });
    expect(await run(m)).toMatchObject({ result: "failed", code: "K9O_RATE_LIMITED" });
    expect(m.sent).toEqual([]);
    const free = mount(undefined, { ...ON, outboundApiRateLimitPerMinute: -1 }, { rate: 99 });
    expect((await run(free)).result).toBe("accepted");
    expect(free.writes.filter((w) => w === RATE_TABLE)).toEqual([]);
  });
  test("a counter that cannot be written refuses the call", async () => {
    const m = mount();
    m.deps.tables.upsert = async () => { throw new Error("db down"); };
    expect(await run(m)).toMatchObject({ result: "failed", code: "rate_counter_unavailable" });
    expect(m.sent).toEqual([]);
  });
  test("a repeat of an answered send returns the first answer and sends nothing; an unanswered claim is never sent again", async () => {
    const done = mount(undefined, ON, { claims: [{ send_key: "s1-r0", message_id: "first.id" }] });
    expect(await run(done)).toEqual({ result: "accepted", providerMessageId: "first.id" });
    expect(done.sent).toEqual([]);
    const unknown = mount(undefined, ON, { claims: [{ send_key: "s1-r0", message_id: null }] });
    expect(await run(unknown)).toMatchObject({ result: "failed", code: "send_state_unknown" });
    expect(unknown.sent).toEqual([]);
  });
  test("a claim that cannot be read or written refuses the send: no SendGrid call", async () => {
    const readFails = mount();
    const q = readFails.deps.tables.query;
    readFails.deps.tables.query = async (t, f, o) => { if (t === CLAIM_TABLE) throw new Error("db down"); return q(t, f, o); };
    expect(await run(readFails)).toMatchObject({ result: "failed", code: "claim_unavailable" });
    expect(readFails.sent).toEqual([]);
    const writeFails = mount();
    const u = writeFails.deps.tables.upsert;
    writeFails.deps.tables.upsert = async (t, row, o) => { if (t === CLAIM_TABLE) throw new Error("db down"); return u(t, row, o); };
    expect(await run(writeFails)).toMatchObject({ result: "failed", code: "claim_unavailable" });
    expect(writeFails.sent).toEqual([]);
  });
  test("each send deletes only records older than the redelivery window; a purge failure does not stop the send", async () => {
    expect(REDELIVERY_WINDOW_MS).toBe(7 * 86_400_000);
    const old = new Date(NOW - REDELIVERY_WINDOW_MS - 1000).toISOString();
    const fresh = new Date(NOW - REDELIVERY_WINDOW_MS + 60_000).toISOString();
    const m = mount(undefined, ON, { claims: [{ send_key: "old-r0", message_id: "a", created_at: old }, { send_key: "fresh-r0", message_id: "b", created_at: fresh }] });
    expect(await run(m)).toEqual({ result: "accepted", providerMessageId: "mid.1" });
    expect(m.claims.map((c) => c["send_key"]).sort()).toEqual(["fresh-r0", "s1-r0"]);
    const broken = mount();
    broken.deps.tables.delete = async () => { throw new Error("no delete"); };
    expect(await run(broken)).toMatchObject({ result: "accepted" });
  });
  test("a claim row holds only the message key, SendGrid's id and a time: no address, subject or text", async () => {
    const m = mount();
    await run(m);
    expect(Object.keys(m.claims[0]!).sort()).toEqual(["created_at", "message_id", "send_key"]);
    expect(JSON.stringify(m.claims)).not.toMatch(/example\.com|Hello|Hi"/);
  });
  test("two recipients of one send have two keys", async () => {
    const m = mount();
    await run(m, frame({ recipientIndex: 0 }));
    await run(m, frame({ recipientIndex: 1 }));
    expect(m.claims.map((c) => c["send_key"])).toEqual(["s1-r0", "s1-r1"]);
  });
});

describe("answers come from the status alone", () => {
  const status = (s: number, headers: Record<string, string> = {}) => new Response(JSON.stringify({ errors: [{ message: "Template not found; recipient suppressed" }] }), { status: s, headers });
  test("429, 400, other 4xx, 5xx, transport: one call, no retry, no SendGrid text in the answer", async () => {
    const table: Array<[number | Error, string]> = [[429, "SENDGRID_API_RATE_LIMITED"], [400, "K9O_VALIDATION_ERROR"], [403, "K9O_MESSAGING_PROVIDER_UNAVAILABLE"], [503, "K9O_MESSAGING_PROVIDER_UNAVAILABLE"], [new Error("boom: Bearer SG.secret"), "K9O_MESSAGING_PROVIDER_UNAVAILABLE"]];
    for (const [a, code] of table) {
      const m = mount([a instanceof Error ? a : status(a)]);
      const out = await run(m);
      expect(out).toMatchObject({ result: "failed", code });
      expect(m.sent).toHaveLength(1);
      expect(JSON.stringify(out)).not.toMatch(/Template|suppressed|SG\.secret/);
    }
  });
  test("a definite refusal frees the claim; an unknown outcome (5xx, transport) keeps it", async () => {
    const refused = mount([status(400)]);
    await run(refused);
    expect(refused.claims).toEqual([]);
    const unknown = mount([status(502)]);
    await run(unknown);
    expect(unknown.claims).toHaveLength(1);
    expect(await run(unknown)).toMatchObject({ code: "send_state_unknown" });
  });
  test("an unbound role is core's K9O_CREDENTIAL_ROLE_UNBOUND, answered credential_not_bound after one attempt", async () => {
    const m = mount([new KErr("K9O_CREDENTIAL_ROLE_UNBOUND")]);
    expect(await run(m)).toMatchObject({ result: "failed", code: "credential_not_bound" });
    expect(m.sent).toHaveLength(1);
    expect(m.claims).toEqual([]);
  });
  test("a message id header that is not a plain id is replaced by the send key", async () => {
    const m = mount([new Response(null, { status: 202, headers: { "x-message-id": "bad id!" } })]);
    expect(await run(m)).toEqual({ result: "accepted", providerMessageId: "s1-r0" });
  });
  test("the audit event carries the route and status class only, and its failure never fails the send", async () => {
    const m = mount();
    const events: unknown[] = [];
    m.deps.audit = async (e) => { events.push(e); throw new Error("audit down"); };
    expect((await run(m)).result).toBe("accepted");
    expect(events).toEqual([{ route: "mail.send", status_class: "2xx" }]);
  });
});
