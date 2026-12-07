/**
 * k9o-sendgrid: the check core runs when an operator sets the From address (the install setting `email_sender`, declared with
 * `verify: "POST:/email-sender/verify"`).
 *
 * Core POSTs `{ value, installId }`, where `value` is the full sender address, with the caller `{ kind: "platform", purpose:
 * "setting_verify" }`. The answer is exactly `{ "result": "verified" }` or `{ "result": "not_verified" }` on a 200; anything else
 * (another status, another field) reads as "could not tell". Nothing of SendGrid's text is put in the answer.
 *
 * Two read-only GETs, one call each, through the platform's egress (which adds the key). No retry, no paging. The address
 * passes on EITHER signal:
 *   1. `GET /v3/verified_senders?limit=100`: an entry whose `from_email` equals the address (case-insensitive) and whose
 *      `verified` is `true` (a single sender identity).
 *   2. `GET /v3/whitelabel/domains?limit=100`: an entry whose `domain` equals the address's domain (case-insensitive) and whose
 *      `valid` is `true` (an authenticated domain). Exact match only; a subdomain of an authenticated domain is not treated as covered.
 * Neither signal: `not_verified`, but only when both calls answered 200 with a list shorter than the limit asked for. A call that
 * answers 429, a 5xx, any other status (a restricted key may lack the scope for one of the two), a transport error, an answer over
 * 64 KiB, an answer that is not the expected list, or a list as long as the limit (there may be more entries than were read) is
 * "could not tell" (502), never `not_verified`.
 *
 * NOT VERIFIED against the live service (taken from SendGrid's published reference pages, read 2026-11-25): the two endpoint
 * paths, the field names above, that `limit` is accepted up to 100, and the API-key scopes each endpoint needs (the pages name
 * none). The domain-authentication list is a bare JSON array; the verified-senders answer is `{ "results": [...] }`.
 */
import type { BffRequest, BffResponse } from "@k9o/extension-runtime";

export const SENDER_VERIFY_PATH = "/email-sender/verify";
export const SENDER_URL = "https://api.sendgrid.com/v3/verified_senders";
export const DOMAINS_URL = "https://api.sendgrid.com/v3/whitelabel/domains";
export const LIST_LIMIT = 100;

const ADDR_SPEC = /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){1,4}$/;
const DOMAIN = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.){1,5}[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const INSTALL_ID = /^[A-Za-z0-9_-]{1,100}$/;
const TIMEOUT_MS = 8000;
/** The most of SendGrid's answer that is read; a longer one reads as could-not-check. */
export const MAX_ANSWER_BYTES = 65536;

export type VerifyDeps = {
  fetch: (url: string, init: RequestInit) => Promise<Response>;
};

const answer = (result: "verified" | "not_verified"): BffResponse => ({ status: 200, body: { result } });
const cannotTell = (): BffResponse => ({ status: 502, body: { error: "could_not_check" } });
const refuse = (status: number, error: string): BffResponse => ({ status, body: { error } });

/** The address, lowercased, when it is one plain address; undefined for anything else. */
export function plainAddress(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 254 || !ADDR_SPEC.test(value)) return undefined;
  return value.toLowerCase();
}

/** The domain of a plain, lowercased address; undefined when it is not a well-formed name. */
export function senderDomain(address: string): string | undefined {
  const d = address.slice(address.lastIndexOf("@") + 1);
  return DOMAIN.test(d) ? d : undefined;
}

/** Reads at most `max` bytes of the body, within the time limit; undefined when the body is longer. */
async function readCapped(res: Response, max: number): Promise<string | undefined> {
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > max) return undefined;
  if (res.body === null) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  const timer = setTimeout(() => void reader.cancel().catch(() => undefined), TIMEOUT_MS);
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > max) {
        await reader.cancel().catch(() => undefined);
        return undefined;
      }
      chunks.push(value);
    }
  } finally {
    clearTimeout(timer);
  }
  const all = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.byteLength;
  }
  return new TextDecoder().decode(all);
}

/** One list read: the entries, or undefined when the call could not be read as a list (a status other than 200, transport, size, shape). */
async function readList(deps: VerifyDeps, url: string, key: "results" | null): Promise<unknown[] | undefined> {
  let res: Response;
  try {
    res = await Promise.race([
      deps.fetch(`${url}?limit=${LIST_LIMIT}`, { method: "GET", headers: { accept: "application/json" } }),
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error("timeout")), TIMEOUT_MS)),
    ]);
  } catch {
    return undefined;
  }
  if (res.status !== 200) return undefined;
  try {
    const text = await readCapped(res, MAX_ANSWER_BYTES);
    if (text === undefined) return undefined;
    const json: unknown = JSON.parse(text);
    const list = key === null ? json : typeof json === "object" && json !== null && !Array.isArray(json) ? (json as Record<string, unknown>)[key] : undefined;
    return Array.isArray(list) ? list : undefined;
  } catch {
    return undefined;
  }
}

const obj = (v: unknown): Record<string, unknown> | undefined => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);
const lower = (v: unknown): string | undefined => (typeof v === "string" ? v.toLowerCase() : undefined);

export const hasVerifiedSender = (list: unknown[], address: string): boolean =>
  list.some((e) => obj(e) !== undefined && lower(obj(e)!["from_email"]) === address && obj(e)!["verified"] === true);

export const hasValidDomain = (list: unknown[], domain: string): boolean =>
  list.some((e) => obj(e) !== undefined && lower(obj(e)!["domain"]) === domain && obj(e)!["valid"] === true);

export async function verifySender(req: BffRequest, deps: VerifyDeps): Promise<BffResponse> {
  const caller = req.caller as { kind?: unknown; purpose?: unknown } | undefined;
  if (req.operator !== undefined || caller === undefined || caller.kind !== "platform" || caller.purpose !== "setting_verify") {
    return refuse(403, "platform_only");
  }
  const b = req.body;
  if (typeof b !== "object" || b === null || Array.isArray(b)) return refuse(400, "bad_body");
  const body = b as Record<string, unknown>;
  const address = plainAddress(body["value"]);
  const domain = address === undefined ? undefined : senderDomain(address);
  if (address === undefined || domain === undefined || typeof body["installId"] !== "string" || !INSTALL_ID.test(body["installId"])) return refuse(400, "bad_body");

  const senders = await readList(deps, SENDER_URL, "results");
  if (senders !== undefined && hasVerifiedSender(senders, address)) return answer("verified");
  const domains = await readList(deps, DOMAINS_URL, null);
  if (domains !== undefined && hasValidDomain(domains, domain)) return answer("verified");
  // Neither signal. "Not verified" only when both lists were read whole.
  if (senders === undefined || domains === undefined) return cannotTell();
  if (senders.length >= LIST_LIMIT || domains.length >= LIST_LIMIT) return cannotTell();
  return answer("not_verified");
}
