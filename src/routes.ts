/**
 * k9o-sendgrid: the direct send routes, which never send.
 *
 *   POST /mail/send      POST /mail/batch
 *
 * A direct call has no sender address: the From address is the install's `email_sender` setting, which core puts on each email
 * frame and never serves through the config read. So both routes refuse with 409 `K9O_STATE_CONFLICT`, reason `sender_unavailable`,
 * and the platform's messaging API (src/send.ts) is the only way mail is sent. Neither route holds a SendGrid client, a fetch or a
 * counter: nothing is sent and nothing is written. A request body is read for nothing but the batch size check, and no field of it
 * (a `from`, a host, a url, a setting name) changes anything.
 *
 * Order: verified operator with an admin role (the host enforces the manifest's `min_role`; the handler checks again and fails
 * closed), the install settings (unreadable refuses 503), `transactional_send_enabled` (off refuses 403 `K9O_FEATURE_DISABLED`),
 * for the batch route a recipient count within `batch_send_max_recipients_per_call` (400), then the sender refusal.
 */
import type { BffNamespace, BffRequest, BffResponse, DispatchContext } from "@k9o/extension-runtime";
import type { SettingsReader } from "./settings.ts";

export type RouteDeps = { settings: SettingsReader };
export type DepsFor = (ctx: DispatchContext) => RouteDeps | Promise<RouteDeps>;

export type Route = {
  method: "POST";
  /** The declared path template, exactly as in the manifest. */
  path: string;
  run: (req: BffRequest, deps: RouteDeps) => Promise<BffResponse>;
};

/** The verified roles that may use these routes. */
export const ADMIN_ROLES: ReadonlySet<string> = new Set(["PROJECT_ADMIN", "ORG_ADMIN", "ORG_OWNER"]);
/** An operator's POST to the BFF carries at most 1 MiB. */
export const OPERATOR_BFF_MAX_BYTES = 1024 * 1024;

const refuse = (status: number, code: string, message: string, context?: Record<string, unknown>): BffResponse => ({
  status,
  body: { error: { code, message, ...(context !== undefined ? { context } : {}) } },
});

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

async function refuseDirectSend(req: BffRequest, deps: RouteDeps, batch: boolean): Promise<BffResponse> {
  const settings = await deps.settings.read().catch(() => undefined);
  if (settings === undefined) return refuse(503, "settings_unavailable", "The install settings could not be read. Nothing was sent.");
  if (!settings.transactionalSendEnabled) {
    return refuse(403, "K9O_FEATURE_DISABLED", "Sending is turned off for this install. Nothing was sent.", { setting: "transactional_send_enabled" });
  }
  if (batch) {
    const r = isObj(req.body) ? req.body["recipients"] : undefined;
    if (!Array.isArray(r) || r.length < 1 || r.length > settings.batchSendMaxRecipientsPerCall) {
      return refuse(400, "INVALID_REQUEST_BODY", `recipients must be a list of 1 to ${settings.batchSendMaxRecipientsPerCall} entries`);
    }
  }
  return refuse(409, "K9O_STATE_CONFLICT", "No email sender is configured. Nothing was sent.", { reason: "sender_unavailable" });
}

export const ROUTES: readonly Route[] = [
  { method: "POST", path: "/mail/send", run: (req, deps) => refuseDirectSend(req, deps, false) },
  { method: "POST", path: "/mail/batch", run: (req, deps) => refuseDirectSend(req, deps, true) },
];

/** One handler per path (`k9o.bff` keys by path only). Every route first needs a verified operator with an admin role. */
export function registerRoutes(bff: BffNamespace, routes: readonly Route[], depsFor: DepsFor): void {
  for (const route of routes) {
    bff.handle(route.path, async (req, ctx): Promise<BffResponse> => {
      if (req.method.toUpperCase() !== route.method) return refuse(405, "METHOD_NOT_ALLOWED", `${req.method} is not served on ${route.path}`);
      if (req.operator === undefined) return refuse(401, "OPERATOR_REQUIRED", "this route needs a signed-in operator");
      if (!req.operator.roles.some((r) => ADMIN_ROLES.has(r))) return refuse(403, "FORBIDDEN", "this route needs the project role PROJECT_ADMIN");
      if (req.body !== null && req.body !== undefined && Buffer.byteLength(JSON.stringify(req.body), "utf8") > OPERATOR_BFF_MAX_BYTES) {
        return refuse(413, "REQUEST_TOO_LARGE", "the request body is over the 1 MiB limit for a request to this route");
      }
      try {
        return await route.run(req, await depsFor(ctx));
      } catch {
        // Never echo what was thrown: it could hold a body.
        return refuse(500, "INTERNAL_ERROR", "the request could not be completed");
      }
    });
  }
}
