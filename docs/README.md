# SendGrid

SendGrid sends your project's email through your SendGrid account, for the platform's messaging API, and records the SendGrid Event Webhook in your project's own tables: message status, bounces and drops, and unsubscribe, spam report and group events, with a ledger that makes a redelivered event a no-op. The SendGrid API key is bound to the install in the Console and added by the platform; the extension holds none.

## Contents

1. [Quick start](#1-quick-start)
2. [What it does and does not do](#2-what-it-does-and-does-not-do)
3. [Requirements](#3-requirements)
4. [Install and configure](#4-install-and-configure)
5. [Troubleshooting](#5-troubleshooting)
6. [What it stores and where it sends data](#6-what-it-stores-and-where-it-sends-data)
7. [Limits](#7-limits)
8. [Placeholders](#8-placeholders)
9. [Where to go next](#9-where-to-go-next)

## 1. Quick start

1. Check the [requirements](#3-requirements), bind your SendGrid API key to the install in the Console and set the install settings ([section 4](#4-install-and-configure)).
2. In SendGrid, point the Event Webhook at the URL the platform gives for the extension's webhook path `/sendgrid`, with signature verification on.
3. Install the client: `npm install @k9o/core`.
4. Read the connection and event counts once SendGrid has delivered events.

`snippets/illustrative/get-state.ts`

Illustrative: shows the shape of the call. Replace the placeholders for your project.

```ts
import { createClient } from "@k9o/core";

const k9o = createClient({
  apiKey: process.env.K9O_API_KEY,
  orgSlug: "<org-slug>",
  projectSlug: "<project-slug>",
});

const sendgrid = k9o.extensions.get("sendgrid");

try {
  // Read the connection and event counts of one SendGrid account. Calls SendGrid nowhere.
  const state = await sendgrid.sync.status({ query: { account_id: "<account-id>" } });

  console.log(`${state.sync_state.total_events_seen} events seen`);
  console.log(`${state.engagement.total_delivered} delivered, ${state.engagement.total_bounced} bounced`);
  console.log(`${state.suppressions.bounce} bounces and ${state.suppressions.unsubscribe} unsubscribes stored`);
  // A count is 1000 at most. When `approximate` is true, a count of 1000 means 1000 or more.
  if (state.approximate) console.log(`Counts are capped at ${state.count_cap}.`);
} catch (error) {
  // A rejection, for example invalid_request when account_id is blank.
  console.log(`SendGrid call refused: ${error instanceof Error ? error.message : error}`);
}
```

The 200 response has this shape ([API reference](api-reference.md#2-routes-and-webhooks)):

```ts
type State = {
  sync_state: { account_id: string; total_events_seen: number; last_event_at: number | null; installed_at?: number }; // milliseconds since the epoch
  engagement: { total_messages: number; total_delivered: number; total_opened: number; total_clicked: number; total_bounced: number; total_unsubscribed: number };
  suppressions: { bounce: number; unsubscribe: number; spam_report: number };
  dropped_by_type: Record<string, number>;
  count_cap: number;
  approximate: boolean;
};
```

In the webhook, `delivered` writes `sg_messages`, `bounce` writes `sg_bounces`, and every recorded event writes the ledger `sg_events`; a redelivered batch is duplicates and changes nothing. The [usage guide](usage-guide.md) and the [snippets](snippets/) cover the rest.

## 2. What it does and does not do

It does:

- Send email for the platform's messaging API, one SendGrid call per recipient, plain text with a subject, from the install's Email From address. Sending is off until you turn on **Email sending**, and a send record is kept for 7 days so a repeated delivery of the same message is not sent twice, then deleted.
- Check the Email From address when it is saved: it passes when the address is a verified sender on your SendGrid account, or when its domain is an authenticated domain on it.
- Accept the SendGrid Event Webhook at the declared path `/sendgrid`, after the platform gateway has verified the Ed25519 signature (Twilio Signed Event Webhook v3) and refused a timestamp older than 300 seconds.
- Write each recorded event to `sg_messages` (`processed`, `deferred`, `delivered`), `sg_bounces` (`bounce`, `dropped`) or `sg_unsubscribes` (`unsubscribe`, `spamreport`, `group_unsubscribe`, `group_resubscribe`), and to the `sg_events` ledger. An event whose type is not in **Recorded event types** is acknowledged and counted, and nothing else is stored.
- Serve `GET /state`: sync state, engagement counts, suppression counts and the dropped-event counts, to the Console page.

It does not:

- Send from the direct routes. `POST /mail/send` and `POST /mail/batch` refuse, because a direct call has no sender address.
- Send attachments, templates, marketing campaigns or an HTML body, manage suppression lists, check suppressions before a send, backfill past events or rotate a key.
- Keep a current suppression list. `sg_unsubscribes` is an event history: a `group_resubscribe` adds a row and does not clear the earlier unsubscribe.
- Record `open`, `click` or unknown events in a table other than the ledger. The ledger keeps ids, event type and time only, with no address, IP address or URL.
- Guarantee order. A table row is the last event written to it.
- Retry a send. A failed SendGrid call is reported once.

## 3. Requirements

| Need | Detail |
|---|---|
| SendGrid account | The Event Webhook enabled and signature verification turned on. |
| API key | A restricted SendGrid API key bound to the install under the credential role `sendgrid-api` (shape `bearer`, issuer `sendgrid`). It needs to send mail and to read verified senders and authenticated domains. |
| Sender | A verified sender, or an authenticated domain, for the Email From address. |
| Verification key | SendGrid's webhook verification public key (SPKI), supplied to the platform by a project admin so the gateway can verify deliveries. The extension never holds it. |
| Role | `PROJECT_VIEWER` or higher to read `/state`; `PROJECT_ADMIN` for the direct send routes (which refuse). |
| Client | `@k9o/core`, which the Quick start example and the table read in the usage guide import. |
| Network | Outbound calls go to `api.sendgrid.com`; see [section 6](#6-what-it-stores-and-where-it-sends-data). |

## 4. Install and configure

Bind the SendGrid API key to the install in the Console (the credential role is `sendgrid-api`; the extension never sees it). Then set the install settings. A setting that cannot be read refuses the call; there is no fallback to the default.

| Setting (key) | Type | Default | Range | Effect |
|---|---|---|---|---|
| Email From address (`email_sender`) | email address | none, required | one plain address | The address email is sent from. Checked when you save it. |
| Email sending (`transactional_send_enabled`) | boolean | off | | Allows the extension to send. Protected: a change needs a fresh step-up. |
| Recipients per batch (`batch_send_max_recipients_per_call`) | integer | 1000 | 1 to 1000 | The most recipients a batch request may list. Protected. |
| SendGrid calls per minute (`outbound_api_rate_limit_per_minute`) | integer | 600 | 1 to 100000, or -1 for no limit | The most SendGrid calls this install makes in a minute. Protected. |
| Recorded event types (`enabled_event_types`) | list of string | processed, delivered, bounce, dropped, open, click, unsubscribe, spamreport | the eleven event types | The event types that are recorded. Protected. |

Each entry is also in the [API reference](api-reference.md#5-settings).

## 5. Troubleshooting

| You see | Cause | Fix |
|---|---|---|
| `/state` shows zero events seen and no install time | No `sg_sync_state` row has that `account_id`. | Nothing in the extension creates the row; write it in your project's table to record the install time and the running total. |
| `400 invalid_request` | `account_id` is missing. | Add `?account_id=<account-id>`. |
| `total_events_seen` stays 0 | Events are stored, but the sync row is advanced only when the project has exactly one row with an `account_id`. | Keep one row. |
| Events missing | SendGrid delivery failed gateway verification or is older than 300 seconds, or the event type is not in Recorded event types. | Check the signing key and the clock; `dropped_by_type` in `/state` counts the dropped types. |
| A send fails with `K9O_FEATURE_DISABLED` | Email sending is off. | Turn it on in the install settings. |
| A send fails with `credential_not_bound` | No SendGrid key is bound to the install. | Bind one in the Console. |
| Saving the From address says it could not be checked | SendGrid answered an error or a rate limit, or the key cannot read senders or domains. | Try again; check the key's permissions. |
| `409 K9O_STATE_CONFLICT` on `/mail/send` | A direct call has no sender. | Send through the platform's messaging API. |

Every code is in the [API reference](api-reference.md#7-errors).

## 6. What it stores and where it sends data

**Stores**, in eight tables of your project:

- `sg_events`: the ledger. Ids, event type and time only.
- `sg_messages`: recipient address, status, IP address and user agent.
- `sg_bounces`: recipient address and bounce reason.
- `sg_unsubscribes`: recipient address, unsubscribe type and group.
- `sg_sync_state`: account key, running event total and times.
- `sendgrid_rate_counters`, `sendgrid_dropped_counts`: integers only.
- `sendgrid_send_claims`: one row per send, keyed by the message id, with SendGrid's message id and a time. No address. Kept for 7 days, then deleted.

The extension deletes only the send records (after 7 days) and the previous minute's row in `sendgrid_rate_counters`.

**Sends**: to `api.sendgrid.com` only, through the platform's credential egress: one mail send per recipient, and two read-only calls (verified senders, authenticated domains) when the From address is saved. Allow that host if your deployment restricts outbound traffic. The email's address, subject and text go to SendGrid; none is kept in the extension's tables or in its audit events, which carry the route name and the status class only.

## 7. Limits

| Limit | Value |
|---|---|
| Webhook timestamp age | 300 seconds |
| Rows counted per query in `/state` | 1000 |
| Subject | 255 characters |
| Text | 100000 characters |
| Address | 254 characters |
| Send records kept | 7 days |
| Calls per minute | 600 by default; 1 to 100000, or -1 for no limit |
| Recipients per batch request | 1000 by default; 1 to 1000 |
| Answer read for the From address check | 64 KiB per call, 100 entries per list |
| Rows per `sg_sync_state` account | one row per `account_id` |

## 8. Placeholders

| Placeholder | Stands for | Where to find it |
|---|---|---|
| `<gateway-url>` | The base URL of the project's gateway. | Your deployment's API host. |
| `<operator-token>` | An operator's token (a JWT): the access token from a Console sign-in or from CLI device login. | Your sign-in. |
| `<org-slug>`, `<project-slug>` | The slugs of your organization and project. | The Console, in the project settings. |
| `K9O_API_KEY` | The environment variable that holds your project API key. | Created by a project administrator in the Console. |
| `<account-id>` | The `account_id` of the row in `sg_sync_state`. | Your project's `sg_sync_state` table. |
| `<sg-event-id>`, `<sg-message-id>` | SendGrid's ids for an event and a message. | The Event Webhook body. |
| `<recipient-address>`, `<sending-ip>` | Values SendGrid sends in an event, or the address you send to. | The Event Webhook body, or your own data. |
| `<from-address>` | The Email From address. | The install setting. |
| `<send-id>` | The platform's id for one send. | The platform; the send frame carries it. |

## 9. Where to go next

- [Usage guide](usage-guide.md): receive events, follow one event to your tables, send email, read the state, change settings, stop and remove data.
- [API reference](api-reference.md): every function, route, table, setting and error.
- [Snippets](snippets/): the illustrative shapes.
