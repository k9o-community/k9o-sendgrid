/**
 * k9o-sendgrid: SendGrid events in, and the platform's email send out.
 *
 * Inbound: the platform gateway verifies the Ed25519 signature (Twilio Signed Event Webhook v3) and the extension records message
 * status, bounces and drops, and unsubscribe, spam report and group events in the project's own tables. The install's
 * `enabled_event_types` setting decides which event types are recorded; the others are acknowledged and counted.
 *
 * Outbound: the platform's messaging API sends email through this extension's function (`messaging_provider`): one SendGrid call per
 * recipient through the platform's egress on the `sendgrid-api` role. The credential is bound to the install in the Console and added
 * by the platform; the extension holds none. The From address is the required `email_sender` setting, checked when it is saved. The
 * direct `POST /mail/send` and `POST /mail/batch` refuse, because a direct call has no sender.
 *
 * Surfaces:
 *   - Runtime API `/@{projectSlug}/extensions/sendgrid/v1`: the webhook receiver, `GET /state`, the two direct send routes and the
 *     platform-only sender check.
 *   - Console UI: the connection page and the per-account state page (Console-framed iframe, `iframe_path`).
 *   - Sandbox function `host`: serves all of the above.
 *
 * Schema (k9o_<proj_id>_ext_sendgrid):
 *   - sg_events: event ledger (ids, event type and time only)
 *   - sg_messages, sg_bounces, sg_unsubscribes: the recorded events
 *   - sg_sync_state: account key, running event total and times
 *   - sendgrid_rate_counters: calls made in a minute, for `outbound_api_rate_limit_per_minute`
 *   - sendgrid_dropped_counts: one integer per event type that was acknowledged and dropped
 *   - sendgrid_send_claims: one row per platform email send, keyed by the message id (no personal data); kept for 7 days so a repeated delivery is not sent twice, then deleted
 */

import type { Manifest, WebhookIngressDeclaration } from "@k9o/extension-manifest";
import { MANIFEST_VERSION_V2_LAUNCH } from "@k9o/extension-manifest";

type SendgridManifest = Omit<Manifest, "requires"> & {
  readonly requires: ReadonlyArray<{
    readonly role: string;
    readonly shape: "bearer";
    readonly issuer: "sendgrid";
    readonly destination_hosts: readonly string[];
  }>;
  readonly messaging_provider: {
    readonly channels: readonly ["email"];
    readonly send_function: string;
    readonly limits: { readonly templates: boolean };
  };
  readonly webhook_ingress?: readonly WebhookIngressDeclaration[];
};

export const SENDGRID_ROLE = "sendgrid-api";

export const manifest: SendgridManifest = {
  manifest_version: MANIFEST_VERSION_V2_LAUNCH,
  slug: "sendgrid",
  name: "SendGrid",
  version: "1.4.4",

  publisher: {
    name: "Kilimanjaro",
    url: "https://kilimanjaro.dev"
  },

  description:
    "Sends email through your SendGrid account for the platform's messaging API, and records message status, bounce, drop and unsubscribe events in your project's own tables.",

  // One send per recipient: core calls this extension's function, and the function makes one `authenticated_send` to SendGrid.
  messaging_provider: { channels: ["email"], send_function: "host", limits: { templates: false } },

  // A bearer API key, bound to the install by the operator in the Console. The extension names the request url and sets no credential header.
  requires: [{ role: SENDGRID_ROLE, shape: "bearer", issuer: "sendgrid", destination_hosts: ["api.sendgrid.com"] }],

  // Read per call from this install's own settings (`GET /config`); a setting that cannot be read refuses the call.
  // The four settings that guard a control are protected. `email_sender` is required, so it is not protected (no key is both),
  // and it is never served through the config read: core re-checks it and puts it on each email frame as `from`.
  install_config: [
    {
      key: "email_sender",
      label: "Email From address",
      description: "The address your emails are sent from, written as name@example.com. Your SendGrid account must already be set up to send from it, as a verified sender or as part of an authenticated sending address; the address is checked when you save it.",
      type: "email_address",
      sink: "email_from",
      default: null,
      required: true,
      verify: "POST:/email-sender/verify",
    },
    {
      key: "transactional_send_enabled",
      label: "Email sending",
      description: "Allow this extension to send email. Off by default; while it is off, a send is refused before anything is sent to SendGrid.",
      type: "boolean",
      default: false,
      protected: true,
    },
    {
      key: "batch_send_max_recipients_per_call",
      label: "Recipients per batch",
      description: "The most recipients one batch request may list. A request over the limit is refused.",
      type: "integer",
      default: 1000,
      min: 1,
      max: 1000,
      protected: true,
    },
    {
      key: "outbound_api_rate_limit_per_minute",
      label: "SendGrid calls per minute",
      description: "The most SendGrid calls this install makes in one minute. Calls over the limit are refused without being sent. -1 turns the limit off.",
      type: "integer",
      default: 600,
      min: 1,
      max: 100000,
      sentinels: [-1],
      protected: true,
    },
    {
      key: "enabled_event_types",
      label: "Recorded event types",
      description: "The SendGrid event types this extension records. An event of any other type is acknowledged and counted, and nothing is stored.",
      type: "list",
      default: ["processed", "delivered", "bounce", "dropped", "open", "click", "unsubscribe", "spamreport"],
      values: ["processed", "deferred", "delivered", "bounce", "dropped", "open", "click", "spamreport", "unsubscribe", "group_unsubscribe", "group_resubscribe"],
      value_labels: {
        processed: "Accepted for sending",
        deferred: "Delivery delayed",
        delivered: "Delivered to the recipient's server",
        bounce: "Bounced emails",
        dropped: "Emails not sent",
        open: "Emails opened",
        click: "Links clicked",
        spamreport: "Marked as spam",
        unsubscribe: "Unsubscribed from all emails",
        group_unsubscribe: "Unsubscribed from a group",
        group_resubscribe: "Re-subscribed to a group",
      },
      max_items: 11,
      protected: true,
    },
  ],

  permissions: [
    // The outbound calls: core adds the credential and checks the destination.
    { domain: "egress", action: "authenticated_send", qualifier: [SENDGRID_ROLE] },
    {
      domain: "webhooks",
      action: "subscribe",
      qualifier: [
        "sendgrid.email.processed",
        "sendgrid.email.delivered",
        "sendgrid.email.deferred",
        "sendgrid.email.bounce",
        "sendgrid.email.dropped",
        "sendgrid.email.open",
        "sendgrid.email.click",
        "sendgrid.email.spamreport",
        "sendgrid.email.unsubscribe",
        "sendgrid.email.group_unsubscribe",
        "sendgrid.email.group_resubscribe",
        "sendgrid.email.unknown",
      ],
    },
    { domain: "tables", action: "read", qualifier: "_self" },
    { domain: "tables", action: "write", qualifier: "_self" },
    { domain: "tables", action: "schema", qualifier: "_self" },
  ],

  // The gateway verifies Ed25519 before dispatch; the extension never verifies.
  // Signature: X-Twilio-Email-Event-Webhook-Signature; timestamp: X-Twilio-Email-Event-Webhook-Timestamp.
  // signing_secret_ref is the default `kibo://webhook-secrets/<slug>`; nothing resolves it. The SPKI public key
  // is supplied to the platform by the project admin (write-only PUT), never to this extension.
  webhook_ingress: [
    {
      path: "/sendgrid",
      signature_scheme: "sendgrid-v3-ed25519",
      signature_header: "X-Twilio-Email-Event-Webhook-Signature",
      timestamp_header: "X-Twilio-Email-Event-Webhook-Timestamp",
      signing_secret_ref: "kibo://webhook-secrets/sendgrid",
      replay_protection_window_secs: 300,
      enabled: true,
    },
  ],

  external_endpoints: [
    {
      method: "GET",
      path: "/state",
      auth: "operator-jwt",
      min_role: "PROJECT_VIEWER",
      description:
        "Account state: sync state, engagement and suppression counts read from the project's tables (approximate, capped at 1000 rows each), and dropped_by_type, the events dropped because their type is not enabled. Makes no SendGrid call.",
    },
    // Called by core when the From address is set: checks the address against the SendGrid account. Platform only.
    {
      method: "POST",
      path: "/email-sender/verify",
      auth: "platform",
      description: "Checks that the From address is a verified sender or sits on an authenticated domain of the SendGrid account. Two read-only calls to SendGrid.",
    },
    {
      method: "POST",
      path: "/mail/send",
      auth: "operator-jwt",
      min_role: "PROJECT_ADMIN",
      description: "Refuses with \"No email sender is configured.\": a direct call has no sender address. The platform's messaging API sends email through this extension's function instead.",
    },
    {
      method: "POST",
      path: "/mail/batch",
      auth: "operator-jwt",
      min_role: "PROJECT_ADMIN",
      description: "Refuses with \"No email sender is configured.\": a direct call has no sender address. The platform's messaging API sends email through this extension's function instead.",
    },
  ],
  surfaces: {
    console: {
      // Console UI — served as a Console-framed iframe.
      routes: [
        "/extensions-admin/sendgrid/install",
        "/extensions-admin/sendgrid/accounts/:account_id/state",
      ],
      bundle: "./dist/console.js",
      iframe_path: "iframe/console/index.html",
    },
    // `function` names the sandbox function that hosts the webhook frame.
    runtime_api: { spec: "./openapi.yaml", function: "host" },
    background_logic: {
      runtime_tier: "wasm",
      functions: [
        {
          name: "host",
          runtime: "bun",
          tier: "sandbox",
          entry_point: "function/main.ts",
          description: "Hosts the verified SendGrid Event Webhook frame, the platform email send and the sender check; stateless, writes sg_* and sendgrid_* tables.",
        },
      ],
    },
  },

  schema: {
    tables: [
      "sg_events",
      "sg_messages",
      "sg_bounces",
      "sg_unsubscribes",
      "sg_sync_state",
      "sendgrid_rate_counters",
      "sendgrid_dropped_counts",
      "sendgrid_send_claims",
    ],
    migrations: "./migrations/",
  },

  // Personal data. The recipient is the subject: a contact, found by the address in `email`.
  // - sg_events is the dedupe ledger: ids, event type and time. It has no `email` column (dropped in 1.3.12; it was never written) and its json `payload` holds
  //   only sg_event_id, event, sg_message_id and timestamp (ledgerPayload), so it carries no data about a person.
  // - sg_messages keeps the address, the IP and the user agent of the delivery or open; sg_bounces the address and the provider's reason text;
  //   sg_unsubscribes the address. All are lower-cased and trimmed on the way in (normaliseSingleEvent).
  // - sg_sync_state is an account key, a count and times.
  personal_data: [
    {
      table: "sg_events",
      no_personal_data: true,
      reviewed_columns: [
        { name: "payload", reason: "ids, event type and time only (ledgerPayload): sg_event_id, event, sg_message_id, timestamp; no address, IP, URL or text" },
      ],
    },
    {
      table: "sg_messages",
      subject_kind: "contact",
      subject_column: "email",
      columns: [
        { name: "email", class: "contact" },
        { name: "ip_address", class: "identifier" },
        { name: "user_agent", class: "identifier" },
      ],
    },
    {
      table: "sg_bounces",
      subject_kind: "contact",
      subject_column: "email",
      columns: [
        { name: "email", class: "contact" },
        { name: "reason", class: "content" },
      ],
    },
    {
      table: "sg_unsubscribes",
      subject_kind: "contact",
      subject_column: "email",
      columns: [{ name: "email", class: "contact" }],
    },
    { table: "sg_sync_state", no_personal_data: true },
    { table: "sendgrid_rate_counters", no_personal_data: true },
    { table: "sendgrid_dropped_counts", no_personal_data: true },
    { table: "sendgrid_send_claims", no_personal_data: true },
  ],


  // No pricing block: a flat_rate must be greater than zero and these connectors are free at launch; see the stripe manifest.

  attribution: {
    built_by: "kilimanjaro",
  },

  listing: {
    tagline: "Send email and record delivery events through SendGrid.",
    documentation_url: "https://github.com/k9o-community/k9o-sendgrid/docs/",
    description: `**Sends your project's email through your SendGrid account, and records what SendGrid reports back.**

**Sending.** The platform's messaging API sends email through this extension, one SendGrid call per recipient, with the \`sendgrid-api\` credential you bind to the install in the Console; this extension never holds it. Bind a restricted SendGrid API key (send mail, read verified senders and authenticated domains), not a full-access key. Email is plain text with a subject. **Email sending** is off until you turn it on, and **SendGrid calls per minute** (600 by default, -1 for no limit) caps what this install sends; calls over it are refused unsent. A send record is kept for 7 days so a repeated delivery of the same message is not sent twice, then deleted.

**From address.** **Email From address** is required. When you save it, the platform asks this extension to check it against your SendGrid account with two read-only calls: it passes when the address is a verified sender, or when its domain is an authenticated domain on the account. A direct \`POST /mail/send\` or \`POST /mail/batch\` request is refused: it has no sender address.

**Events.** The platform gateway verifies the Ed25519 signature (Twilio Signed Event Webhook v3) before a batch reaches the extension, and deliveries with a timestamp older than five minutes are refused. Events are recorded in the project's tables: \`sg_messages\` (message status), \`sg_bounces\` (bounce and drop records), \`sg_unsubscribes\` (unsubscribe, spam report and group events) and \`sg_events\` (the dedupe ledger, with no addresses, IP addresses or clicked URLs). The **Recorded event types** setting lists the event types that are recorded; any other type is acknowledged and counted, and nothing is stored.

\`sg_unsubscribes\` is an event history, not a current suppression list: a group_resubscribe adds a row and does not clear the earlier unsubscribe.

It works with api.sendgrid.com only. Suppression lists, campaigns, attachments and templates are not part of this extension.`,
    categories_secondary: ["email", "transactional", "notifications"],
    keywords: ["sendgrid", "email", "events", "webhook", "delivery", "bounces"],
        // app_icon_url, banner_url and preview_urls are not declared: the validator requires an https:// URL and the
    // `/brand/extensions/sendgrid/...` paths are not one. Declare them with the real asset host once it exists.
  },
};
