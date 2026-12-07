/**
 * k9o-sendgrid: the platform's email send. The only way mail leaves this extension.
 *
 * Core calls the extension's function with a `messaging.send` frame (one recipient per frame) and the extension makes one
 * `POST /v3/mail/send` through the platform's egress on the `sendgrid-api` role. Core adds the credential; nothing here holds a
 * secret or sets a credential header. The `from` address is the frame's: it is the install's `email_sender` setting, which core
 * re-checks and puts on the frame, and it is never served through the config read and never taken from an operator's request.
 *
 * A frame is served only when the dispatch context says `messaging.send` (core mints it; a direct caller cannot set it). Before
 * any call, in this order: the frame is checked, the install settings are read (unreadable refuses), `transactional_send_enabled`
 * must be on, an earlier attempt with the same send key is looked up, and the per-minute ceiling is counted. No call is made on
 * any refusal. One call, no retry; a send whose outcome is not known is never sent again.
 *
 * Answers: `{ result: "accepted", providerMessageId }` or `{ result: "failed", code, reason }`. SendGrid's own text is never
 * passed on; codes come from the HTTP status alone.
 *   - 429                                            -> SENDGRID_API_RATE_LIMITED
 *   - 400                                            -> K9O_VALIDATION_ERROR
 *   - the role is not bound (core refuses the send)  -> credential_not_bound
 *   - any other failure                              -> K9O_MESSAGING_PROVIDER_UNAVAILABLE
 *
 * LOCAL TYPES: the SDK carries no `messaging.send` frame type yet; the shapes follow infobip 0.3.8 (src/send-wiring.ts).
 */
import type { EgressFetch } from "./credentials.ts";
import { SENDGRID_ERROR_CODE } from "./errors.ts";
import type { SettingsReader } from "./settings.ts";

export const SENDGRID_API = "https://api.sendgrid.com";
export const MAIL_SEND_PATH = "/v3/mail/send";
export const RATE_TABLE = "sendgrid_rate_counters";
export const CLAIM_TABLE = "sendgrid_send_claims";
/**
 * A send record is kept for 7 days so a repeated delivery of the same message is not sent twice, then deleted. The record
 * is keyed by the frame's message id (`<sendId>-r<recipientIndex>`) and holds only that key, SendGrid's message id (or null)
 * and a timestamp: no address, subject or text. Each send first deletes the records older than this window (best effort).
 */
export const REDELIVERY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/** One plain address: no display name, no comma, semicolon, space or control character. Core checks it first; this is the second check. */
export const ADDR_SPEC = /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){1,4}$/;
const SEND_ID = /^[A-Za-z0-9._:~/-]{1,128}$/;
const CODE_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
/** The id SendGrid gives a send (the `X-Message-Id` header). */
export const MESSAGE_ID_RE = /^[A-Za-z0-9._-]{1,100}$/;
const MAX_RECIPIENT_INDEX = 100_000;
/** Caps of our own. SendGrid's own limits are wider. */
export const CAPS = { subject: 255, text: 100_000 } as const;

export type SendTables = {
  query(table: string, filter?: Record<string, unknown>, opts?: { limit?: number }): Promise<{ rows: Array<Record<string, unknown>> }>;
  upsert(table: string, row: Record<string, unknown>, opts?: { conflictTarget?: string[] }): Promise<{ rowCount: number }>;
  delete?(table: string, filter: Record<string, unknown> | Array<{ field: string; op: "lt"; value: unknown }>): Promise<unknown>;
};

export type ProviderAnswer =
  | { readonly result: "accepted"; readonly providerMessageId: string }
  | { readonly result: "failed"; readonly code: string; readonly reason?: string };

export type SendDeps = {
  fetch: EgressFetch;
  tables: SendTables;
  settings: SettingsReader;
  nowMs?: () => number;
  /** Best effort: a rejection is swallowed. */
  audit?: (event: { route: string; status_class: string }) => Promise<void>;
};

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const fail = (code: string, reason: string): ProviderAnswer => ({ result: "failed", code, reason });
const safeCode = (code: string): string => (CODE_RE.test(code) ? code : "K9O_MESSAGING_PROVIDER_UNAVAILABLE");

/** The dispatch context's own `kind`, set by core when it dispatches a provider send. */
export function isPlatformSend(context: unknown): boolean {
  return isObj(context) && context["kind"] === "messaging.send";
}

/** The per-recipient key: the claim row's key. The send id is shared by every recipient of one send. */
export function recipientKey(sendId: string, recipientIndex: number): string {
  return `${sendId}-r${recipientIndex}`;
}

export type EmailRequest = { key: string; to: string; from: string; subject: string; text: string };
type Mapped = { ok: true; request: EmailRequest } | { ok: false; code: string; reason: string };

/** A `messaging.send` frame as one email request, or the refusal. Only plain text with a subject is sent; a template is refused. */
export function frameToRequest(raw: unknown): Mapped {
  const bad = (reason: string, code = "K9O_MESSAGING_PROVIDER_UNAVAILABLE"): Mapped => ({ ok: false, code, reason });
  if (!isObj(raw) || raw["kind"] !== "messaging.send") return bad("frame_malformed");
  const { channel, sendId, recipientIndex, to } = raw;
  if (typeof sendId !== "string" || !SEND_ID.test(sendId)) return bad("frame_malformed");
  if (typeof recipientIndex !== "number" || !Number.isInteger(recipientIndex) || recipientIndex < 0 || recipientIndex > MAX_RECIPIENT_INDEX) return bad("frame_malformed");
  if (channel !== "email") return bad("channel_unsupported", "channel_unsupported");
  if (raw["template"] !== undefined) return bad("template_unsupported", "template_unsupported");
  if (raw["approval"] !== undefined) return bad("approval_unsupported", "approval_unsupported");
  if (typeof to !== "string" || to.length > 254 || !ADDR_SPEC.test(to)) return bad("frame_malformed");
  const from = raw["from"];
  if (typeof from !== "string" || from.length > 254 || !ADDR_SPEC.test(from)) return bad("sender_not_set", "sender_not_set");
  const subject = raw["subject"];
  const text = raw["text"];
  if (typeof subject !== "string" || subject.trim() === "" || [...subject].length > CAPS.subject) return bad("frame_malformed");
  if (typeof text !== "string" || text.trim() === "" || [...text].length > CAPS.text) return bad("frame_malformed");
  return { ok: true, request: { key: recipientKey(sendId, recipientIndex), to, from, subject, text } };
}

/** The one SendGrid request body of a frame: one personalization, plain text content. */
export function mailBody(r: EmailRequest): Record<string, unknown> {
  return {
    personalizations: [{ to: [{ email: r.to }] }],
    from: { email: r.from },
    subject: r.subject,
    content: [{ type: "text/plain", value: r.text }],
  };
}

/** Whether a thrown send error is core saying the role has no credential bound to this install. */
export function isNotBound(e: unknown): boolean {
  return e instanceof Error && (e as { code?: unknown }).code === "K9O_CREDENTIAL_ROLE_UNBOUND";
}

/** One more call in this minute, or the refusal answer. A counter that cannot be read or written refuses (fail closed). */
async function countCall(deps: SendDeps, limit: number): Promise<ProviderAnswer | undefined> {
  if (limit === -1) return undefined;
  const bucket = Math.floor((deps.nowMs ?? Date.now)() / 60_000);
  try {
    const { rows } = await deps.tables.query(RATE_TABLE, { minute_bucket: bucket }, { limit: 1 });
    const row = rows.find((r) => Number(r["minute_bucket"]) === bucket);
    const used = row === undefined ? 0 : Number(row["count"]);
    if (!Number.isInteger(used) || used < 0) return fail("rate_counter_unavailable", "rate_counter_unavailable");
    if (used >= limit) return fail("K9O_RATE_LIMITED", "per_minute_limit_reached");
    await deps.tables.upsert(RATE_TABLE, { minute_bucket: bucket, count: used + 1 }, { conflictTarget: ["minute_bucket"] });
  } catch {
    return fail("rate_counter_unavailable", "rate_counter_unavailable");
  }
  // Housekeeping only: the minute before this one is no longer needed. A failure here changes nothing.
  try {
    await deps.tables.delete?.(RATE_TABLE, { minute_bucket: bucket - 1 });
  } catch {
    // ignored
  }
  return undefined;
}

/** Deletes send records older than the redelivery window. Best effort: a failure here never blocks or fails a send. */
export async function purgeOldClaims(deps: SendDeps): Promise<void> {
  const cutoff = new Date((deps.nowMs ?? Date.now)() - REDELIVERY_WINDOW_MS).toISOString();
  try {
    await deps.tables.delete?.(CLAIM_TABLE, [{ field: "created_at", op: "lt", value: cutoff }]);
  } catch {
    // ignored: the next send tries again
  }
}

async function release(deps: SendDeps, key: string): Promise<void> {
  try {
    await deps.tables.delete?.(CLAIM_TABLE, { send_key: key });
  } catch {
    // A claim left behind makes a later attempt read as "state unknown": it is never sent twice.
  }
}

/** Sends one frame. Never throws. */
export async function sendOne(deps: SendDeps, r: EmailRequest): Promise<ProviderAnswer> {
  const settings = await deps.settings.read().catch(() => undefined);
  if (settings === undefined) return fail("settings_unavailable", "the install settings could not be read");
  if (!settings.transactionalSendEnabled) return fail("K9O_FEATURE_DISABLED", "transactional_send_enabled");

  // Records past the redelivery window go first, so a record older than the window is never read as an earlier attempt.
  await purgeOldClaims(deps);

  // An earlier attempt with this key: its answer, or "state unknown" when it recorded none. Never sent again.
  // A claim that cannot be read or written refuses the send: no SendGrid call is made.
  try {
    const { rows } = await deps.tables.query(CLAIM_TABLE, { send_key: r.key }, { limit: 1 });
    const prior = rows.find((x) => x["send_key"] === r.key);
    if (prior !== undefined) {
      const id = prior["message_id"];
      return typeof id === "string" && MESSAGE_ID_RE.test(id) ? { result: "accepted", providerMessageId: id } : fail("send_state_unknown", "an earlier attempt with this send key has no recorded answer");
    }
  } catch {
    return fail("claim_unavailable", "claim_unavailable");
  }

  const limited = await countCall(deps, settings.outboundApiRateLimitPerMinute);
  if (limited !== undefined) return limited;

  try {
    await deps.tables.upsert(CLAIM_TABLE, { send_key: r.key, message_id: null, created_at: new Date((deps.nowMs ?? Date.now)()).toISOString() }, { conflictTarget: ["send_key"] });
  } catch {
    return fail("claim_unavailable", "claim_unavailable");
  }

  let statusClass = "unsent";
  let answer: ProviderAnswer;
  try {
    const res = await deps.fetch(`${SENDGRID_API}${MAIL_SEND_PATH}`, {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/json" },
      body: JSON.stringify(mailBody(r)),
    });
    statusClass = `${Math.floor(res.status / 100)}xx`;
    if (res.status === 202) {
      const header = res.headers.get("x-message-id");
      const id = header !== null && MESSAGE_ID_RE.test(header) ? header : r.key.replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 100);
      try {
        await deps.tables.upsert(CLAIM_TABLE, { send_key: r.key, message_id: id }, { conflictTarget: ["send_key"] });
      } catch {
        // The send is accepted; a claim that stays unanswered only makes a repeat read as "state unknown".
      }
      answer = { result: "accepted", providerMessageId: id };
    } else if (res.status === 429) {
      await release(deps, r.key);
      answer = fail(SENDGRID_ERROR_CODE.API_RATE_LIMITED, "provider_rate_limited");
    } else if (res.status === 400) {
      await release(deps, r.key);
      answer = fail("K9O_VALIDATION_ERROR", "provider_refused");
    } else if (res.status >= 400 && res.status < 500) {
      await release(deps, r.key);
      answer = fail("K9O_MESSAGING_PROVIDER_UNAVAILABLE", "provider_refused");
    } else {
      // 5xx or an unexpected 2xx or 3xx: the outcome is not known, so the claim stays and nothing is sent again.
      answer = fail("K9O_MESSAGING_PROVIDER_UNAVAILABLE", "provider_error");
    }
  } catch (e) {
    // Never echo what was thrown: it could hold a body.
    if (isNotBound(e)) {
      await release(deps, r.key);
      answer = fail("credential_not_bound", "credential_not_bound");
    } else {
      answer = fail("K9O_MESSAGING_PROVIDER_UNAVAILABLE", "send_error");
    }
  }
  try {
    await deps.audit?.({ route: "mail.send", status_class: statusClass });
  } catch {
    // Best effort: the audit's failure never fails the send.
  }
  return answer;
}

export type ServeDeps = {
  /** Built per dispatch from the frame's context (the plugin token is minted per call). */
  depsFor: (context: unknown) => SendDeps;
};

/** The function handler: a send only for a platform dispatch; anything else sends nothing and reads nothing. */
export async function serveSend(req: { payload: unknown; context?: unknown }, deps: ServeDeps): Promise<ProviderAnswer> {
  if (!isPlatformSend(req.context)) return fail("K9O_MESSAGING_PROVIDER_UNAVAILABLE", "not_a_platform_dispatch");
  const mapped = frameToRequest(req.payload);
  if (!mapped.ok) return fail(safeCode(mapped.code), mapped.reason);
  try {
    return await sendOne(deps.depsFor(req.context), mapped.request);
  } catch {
    return fail("K9O_MESSAGING_PROVIDER_UNAVAILABLE", "send_error");
  }
}
