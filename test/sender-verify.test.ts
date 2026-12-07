/** The sender check core runs when the From address is saved: platform only, two read-only GETs, two result words. */
import { describe, expect, test } from "bun:test";
import { DOMAINS_URL, LIST_LIMIT, MAX_ANSWER_BYTES, SENDER_URL, verifySender } from "../src/sender-verify.ts";

const PLATFORM = { kind: "platform", purpose: "setting_verify" };
const req = (body: unknown, caller: unknown, operator?: unknown) => ({ path: "/email-sender/verify", params: {}, method: "POST", query: {}, headers: {}, body, caller, ...(operator !== undefined ? { operator } : {}) }) as never;
const good = { value: "Sender@Example.com", installId: "inst_1" };
const ok = (b: unknown) => new Response(JSON.stringify(b), { status: 200 });
const senders = (...e: Array<Record<string, unknown>>) => ok({ results: e });
const domains = (...e: Array<Record<string, unknown>>) => ok(e);

function run(map: { senders: Response | Error; domains: Response | Error }, body: unknown = good, caller: unknown = PLATFORM, operator?: unknown) {
  const c = caller === "none" ? undefined : caller;
  const calls: Array<{ url: string; method: string | undefined }> = [];
  const fetch = async (url: string, init: RequestInit) => {
    calls.push({ url, method: init.method });
    const a = url.startsWith(SENDER_URL) ? map.senders : map.domains;
    if (a instanceof Error) throw a;
    return a.clone();
  };
  return verifySender(req(body, c, operator), { fetch }).then((r) => ({ r, calls }));
}
const MATCH_SENDER = senders({ from_email: "sender@example.com", verified: true });
const NO_SENDER = senders({ from_email: "other@example.com", verified: true }, { from_email: "sender@example.com", verified: false });
const MATCH_DOMAIN = domains({ domain: "Example.com", valid: true });
const NO_DOMAIN = domains({ domain: "example.com", valid: false }, { domain: "other.com", valid: true });

describe("the two signals", () => {
  test("a verified sender passes, with one call (the domain list is not asked)", async () => {
    const { r, calls } = await run({ senders: MATCH_SENDER, domains: MATCH_DOMAIN });
    expect(r).toEqual({ status: 200, body: { result: "verified" } });
    expect(calls).toEqual([{ url: `${SENDER_URL}?limit=${LIST_LIMIT}`, method: "GET" }]);
  });
  test("an authenticated domain that matches the address's domain passes", async () => {
    const { r, calls } = await run({ senders: NO_SENDER, domains: MATCH_DOMAIN });
    expect(r).toEqual({ status: 200, body: { result: "verified" } });
    expect(calls.map((c) => c.url)).toEqual([`${SENDER_URL}?limit=${LIST_LIMIT}`, `${DOMAINS_URL}?limit=${LIST_LIMIT}`]);
    expect(calls.every((c) => c.method === "GET")).toBe(true);
  });
  test("an unverified sender and an invalid or different domain read as not_verified", async () => {
    expect((await run({ senders: NO_SENDER, domains: NO_DOMAIN })).r).toEqual({ status: 200, body: { result: "not_verified" } });
  });
  test("a subdomain of an authenticated domain is not treated as covered", async () => {
    expect((await run({ senders: senders(), domains: domains({ domain: "example.com", valid: true }) }, { value: "a@mail.example.com", installId: "i" })).r.body).toEqual({ result: "not_verified" });
  });
});

describe("could not check is 502, never not_verified", () => {
  const cases: Array<[string, Response | Error]> = [
    ["429", new Response("", { status: 429 })],
    ["500", new Response("", { status: 500 })],
    ["403", new Response("", { status: 403 })],
    ["transport", new Error("down")],
    ["not a list", ok({ nope: 1 })],
    ["bad json", new Response("{", { status: 200 })],
    ["over 64 KiB", new Response("[" + '"x",'.repeat(MAX_ANSWER_BYTES) + '"y"]', { status: 200 })],
    ["declared over 64 KiB", new Response("[]", { status: 200, headers: { "content-length": String(MAX_ANSWER_BYTES + 1) } })],
  ];
  for (const [name, bad] of cases) {
    test(`the sender list answers ${name}`, async () => {
      const { r } = await run({ senders: bad, domains: NO_DOMAIN });
      expect(r).toEqual({ status: 502, body: { error: "could_not_check" } });
    });
    test(`the domain list answers ${name}`, async () => {
      const { r } = await run({ senders: NO_SENDER, domains: bad });
      expect(r).toEqual({ status: 502, body: { error: "could_not_check" } });
    });
  }
  test("a list as long as the limit may be cut short: no match there is could-not-check", async () => {
    const full = domains(...Array.from({ length: LIST_LIMIT }, (_, i) => ({ domain: `d${i}.com`, valid: true })));
    expect((await run({ senders: NO_SENDER, domains: full })).r.status).toBe(502);
  });
  test("a verified sender wins even when the domain list could not be read", async () => {
    expect((await run({ senders: MATCH_SENDER, domains: new Response("", { status: 500 }) })).r.status).toBe(200);
  });
  test("nothing of SendGrid's text is in the answer", async () => {
    const { r } = await run({ senders: new Response("secret vendor text", { status: 500 }), domains: NO_DOMAIN });
    expect(JSON.stringify(r)).not.toContain("vendor");
  });
});

describe("who may call, and what", () => {
  test("only the platform's setting_verify caller; an operator or another purpose is 403 with no call", async () => {
    for (const [caller, operator] of [["none", undefined], [{ kind: "platform", purpose: "other" }, undefined], [{ kind: "user" }, undefined], [PLATFORM, { sub: "u" }]] as const) {
      const { r, calls } = await run({ senders: MATCH_SENDER, domains: MATCH_DOMAIN }, good, caller, operator);
      expect(r.status).toBe(403);
      expect(calls).toEqual([]);
    }
  });
  test("a body that is not one plain address and an install id is 400 with no call", async () => {
    for (const body of [null, [], { value: "A <a@b.co>", installId: "i" }, { value: "a@b.co,c@d.co", installId: "i" }, { value: "a@b.co" }, { value: "a@b.co", installId: "bad id" }, { value: 5, installId: "i" }]) {
      const { r, calls } = await run({ senders: MATCH_SENDER, domains: MATCH_DOMAIN }, body);
      expect(r.status).toBe(400);
      expect(calls).toEqual([]);
    }
  });
});
