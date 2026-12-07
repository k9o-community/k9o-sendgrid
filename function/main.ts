/**
 * Packaged sandbox function for k9o-sendgrid (R18 signed function image).
 *
 * Serves:
 *   - the declared `webhook_ingress` path `/sendgrid` (`context.kind === "webhook"`). The gateway verifies the Ed25519 signature
 *     before it enqueues the frame; this function holds no key and verifies nothing. The install's `enabled_event_types`
 *     setting is read per delivery: an event whose type is not listed is acknowledged and dropped with a count, and a setting
 *     that cannot be read throws, so the gateway retries and nothing is written. Any normal return acknowledges.
 *   - the platform's email send: core calls the function `host` with a `messaging.send` frame (`messaging_provider` in the
 *     manifest), and one `k9o.credentials.send` on the `sendgrid-api` role makes the call (src/send.ts). It runs only for a
 *     dispatch context core minted as `messaging.send`. Core adds the credential; this function holds none.
 *   - the Console BFF route `GET /state` (src/bff.ts), which reads only the extension's own tables;
 *   - the check core runs when the From address is set (`POST /email-sender/verify`, src/sender-verify.ts): platform caller
 *     only, two read-only GETs;
 *   - the direct `POST /mail/send` and `POST /mail/batch`, which refuse: a direct call has no sender (src/routes.ts).
 *
 * The registry client below is built from an inert boot context and does no I/O; the plugin token is minted per dispatch and
 * arrives on the frame, so each handler call builds its own client from `ctx.client`.
 */
import { createExtensionClient, dispatchContextFromFrame, startInvokeServer } from "@k9o/extension-runtime";
import { registerBff } from "../src/bff.ts";
import { credentialsFetch, type CredentialsClient } from "../src/credentials.ts";
import { ingestWithSettings } from "../src/ingest.ts";
import { ROUTES, registerRoutes } from "../src/routes.ts";
import { SENDER_VERIFY_PATH, verifySender } from "../src/sender-verify.ts";
import { serveSend } from "../src/send.ts";
import { defaultSettingsFor, routeDepsFor, sendDepsFor } from "./wiring.ts";

const EXTENSION_SLUG = "sendgrid";

const registry = createExtensionClient({
  context: { pluginToken: "boot-inert", baseUrl: "http://127.0.0.1:0", projectId: "boot", projectSlug: "boot" },
});

const clientFromContext = (ctx: { client: Record<string, unknown> }) =>
  createExtensionClient({ context: { ...(ctx.client as object), extensionSlug: (ctx.client["extensionSlug"] as string | undefined) ?? EXTENSION_SLUG } as never });

registry.webhookIngress.handle("/sendgrid", async (delivery, ctx) => {
  const k9o = createExtensionClient({
    context: { ...ctx.client, extensionSlug: ctx.client.extensionSlug ?? EXTENSION_SLUG },
  });
  const settings = defaultSettingsFor(EXTENSION_SLUG)(ctx as never);
  return ingestWithSettings(
    { deliveryId: delivery.deliveryId, body: delivery.body, json: delivery.json },
    k9o.tables,
    async () => (await settings.read().catch(() => undefined))?.enabledEventTypes,
  );
});

// The platform's email send: reaches the function by name and runs only for a dispatch context core minted as `messaging.send`.
registry.functions.handle("host", async (req) =>
  serveSend(req, {
    depsFor: (context) => {
      const d = dispatchContextFromFrame(context);
      return sendDepsFor(clientFromContext(d as unknown as { client: Record<string, unknown> }), d);
    },
  }),
);

registerBff(registry.bff, EXTENSION_SLUG);

// The check core runs when the From address is set: platform caller only, read-only GETs to SendGrid.
registry.bff.handle(SENDER_VERIFY_PATH, async (req, ctx) => {
  const client = clientFromContext(ctx as unknown as { client: Record<string, unknown> });
  return verifySender(req, { fetch: credentialsFetch((client as unknown as { credentials: CredentialsClient }).credentials) });
});

// The direct send routes (src/routes.ts): they refuse.
registerRoutes(registry.bff, ROUTES, routeDepsFor());

startInvokeServer(registry.functions, {
  bff: registry.bff,
  hooks: registry.hooks,
  webhookIngress: registry.webhookIngress,
});
