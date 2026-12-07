# SendGrid API reference

Everything SendGrid exposes: one webhook path, four routes, the platform's email send, eight tables and five settings. For orientation, see the [README](README.md).

URL of every operator route: `<gateway-url>/@<project-slug>/extensions/sendgrid/api<path>`. Each takes `Authorization: Bearer <operator-token>`. A POST with a body also takes `Content-Type: application/json`.

## Contents

1. [Functions](#1-functions)
2. [Routes and webhooks](#2-routes-and-webhooks)
3. [Tables](#3-tables)
4. [Schedules](#4-schedules)
5. [Settings](#5-settings)
6. [Events the extension writes](#6-events-the-extension-writes)
7. [Errors](#7-errors)

## 1. Functions

### `host`

One sandbox function (runtime `bun`, entry `function/main.ts`). It serves the webhook path `/sendgrid`, the platform's email send, the routes below and nothing else. It holds no key and keeps no state between requests.

| | |
|---|---|
| Called by | the gateway (webhook, routes), the platform's messaging send (email) |
| Needs | for an email send, the `sendgrid-api` credential role bound to the install |
| Idempotent | webhook: yes. Email send: yes per recipient (key: send id and recipient index, kept 7 days) |
| Limits | see the README's Limits section |

### The platform's email send

Core calls `host` with a `messaging.send` frame for the `email` channel, one recipient per frame. The extension checks the frame, reads the install settings, requires Email sending on, looks up an earlier attempt with the same send key, counts the call against the per-minute ceiling, then makes one `POST /v3/mail/send` with one personalization and a `text/plain` content. No retry.

| | |
|---|---|
| Called by | another extension or project code, through the platform's messaging API |
| Needs | Email sending on; the `sendgrid-api` role bound; the From address in the frame (put there by the platform from the Email From address) |
| Idempotent | yes (key: send id and recipient index, kept 7 days in `sendgrid_send_claims`) |
| Limits | subject 255 characters, text 100000 characters; calls per minute from the setting |

**Input**

| Field | Type | Required | Default | Notes |
|---|---|---|---|---|
| `kind` | `"messaging.send"` | yes | | Fixed. |
| `channel` | `"email"` | yes | | Any other channel is refused. |
| `sendId` | string | yes | | 1 to 128 characters from `A-Z a-z 0-9 . _ : ~ / -`. |
| `recipientIndex` | integer | yes | | 0 to 100000. |
| `to` | string | yes | | One plain address, at most 254 characters. |
| `from` | string | yes | | One plain address, at most 254 characters; set by the platform. |
| `subject` | string | yes | | 1 to 255 characters, not blank. |
| `text` | string | yes | | 1 to 100000 characters, not blank. |
| `template`, `approval` | any | no | | Refused when present. |

**Output**: `{ result: "accepted", providerMessageId }` or `{ result: "failed", code, reason }`.

**Errors**

| Code | Status | When | What to do |
|---|---|---|---|
| `SENDGRID_API_RATE_LIMITED` | send result code | SendGrid answered 429. | Send again later. |
| `K9O_VALIDATION_ERROR` | send result code | SendGrid answered 400. | Check the addresses, subject and text. |
| `credential_not_bound` | send result code | No SendGrid key is bound to the install. Nothing was sent. | Bind one in the Console. |
| `K9O_FEATURE_DISABLED` | send result code | Email sending is off. Nothing was sent. | Turn it on. |
| `K9O_RATE_LIMITED` | send result code | The per-minute ceiling is reached (reason `per_minute_limit_reached`). Nothing was sent. | Wait for the next minute or raise the setting. |
| `send_state_unknown` | send result code | An earlier attempt with this send key recorded no answer; it is not sent again. | Check SendGrid before sending again. |
| `settings_unavailable`, `rate_counter_unavailable`, `claim_unavailable` | send result code | A setting, the counter or the claim table could not be read or written. Nothing was sent. | Try again. |
| `sender_not_set`, `template_unsupported`, `approval_unsupported`, `channel_unsupported` | send result code | The frame has no usable From address, or asks for what is not sent. | Fix the frame or the Email From address. |
| `K9O_MESSAGING_PROVIDER_UNAVAILABLE` | send result code | Any other failure; `reason` is `frame_malformed`, `not_a_platform_dispatch`, `provider_refused`, `provider_error` or `send_error`. | Send again only if a duplicate is acceptable. |

**Example**: `snippets/illustrative/email-frame.json`

Illustrative: shows the shape of the call. Replace the placeholders for your project.

```json
{
  "kind": "messaging.send",
  "channel": "email",
  "sendId": "<send-id>",
  "recipientIndex": 0,
  "to": "<recipient-address>",
  "from": "<from-address>",
  "subject": "Your order has shipped",
  "text": "Your order is on its way."
}
```

## 2. Routes and webhooks

### `POST /sendgrid` (webhook)

Handle method: `webhooks.receive`

Receives a batch of SendGrid events and records them.

| | |
|---|---|
| Called by | SendGrid, through the platform gateway |
| Needs | A valid Ed25519 signature (`sendgrid-v3-ed25519`) in `X-Twilio-Email-Event-Webhook-Signature` over the body and the timestamp in `X-Twilio-Email-Event-Webhook-Timestamp`. The gateway checks both before the extension sees the batch. |
| Idempotent | yes (key: `sg_message_id`, event type and `timestamp`, kept in `sg_events`) |
| Limits | Timestamp not older than 300 seconds. |

**Input**: a JSON array of event objects (a single object is also accepted). Fields read:

| Field | Type | Required | Default | Notes |
|---|---|---|---|---|
| `event` | string | no | | `processed`, `deferred`, `delivered`, `bounce`, `dropped`, `open`, `click`, `spamreport`, `unsubscribe`, `group_unsubscribe`, `group_resubscribe`; any other value is stored as `unknown`. |
| `sg_message_id` | string | yes | | An event without it is ignored. |
| `sg_event_id` | string | no | empty | Kept in the ledger payload. |
| `timestamp` | integer | no | 0 | Unix seconds. |
| `email` | string | no | empty | Recipient address. |
| `ip`, `useragent` | string | no | empty | |
| `reason`, `status`, `type` | string | no | empty | Bounce reason, SMTP status, bounce type. |
| `asm_group_id` | integer | no | 0 | Unsubscribe group. |

**Output**: `{ applied, duplicate, ignored, dropped }`, integers; `reason` is added only when the body is not a JSON array or object. The gateway treats any normal return as an acknowledgement.

**Where each event goes**: `processed`, `deferred`, `delivered` to `sg_messages`; `bounce`, `dropped` to `sg_bounces`; `unsubscribe`, `spamreport`, `group_unsubscribe`, `group_resubscribe` to `sg_unsubscribes` (skipped when `email` is empty); every event to `sg_events`. `open`, `click` and `unknown` reach `sg_events` only.

**Recorded event types**: an event whose `event` is not in the install's Recorded event types setting is acknowledged and counted in `sendgrid_dropped_counts` (one row per type, `other` for a label that is not one of the eleven), and nothing else is stored. If the setting cannot be read the delivery throws before anything is written, and the gateway retries it.

**Errors**: none are returned. A thrown error is retried by the gateway; the ledger row is written last, so already-ledgered events are skipped on retry.

### `GET /state`

Reads the state of one account from the project's tables. Calls SendGrid nowhere.

| | |
|---|---|
| Called by | operator, the Console account page |
| Needs | `PROJECT_VIEWER` or higher |
| Idempotent | yes |
| Limits | each count reads at most 1000 rows |

Handle method: `sync.status`

**Input** (query)

| Field | Type | Required | Default | Notes |
|---|---|---|---|---|
| `account_id` | string | yes | | The `account_id` of an `sg_sync_state` row. |

**Output** (`200`)

| Field | Type | Notes |
|---|---|---|
| `sync_state.account_id` | string | |
| `sync_state.total_events_seen` | integer | |
| `sync_state.last_event_at` | integer or null | Milliseconds since the epoch. |
| `sync_state.installed_at` | integer | Milliseconds; absent when not recorded. |
| `engagement` | object | `total_messages`, `total_delivered`, `total_opened`, `total_clicked`, `total_bounced`, `total_unsubscribed`. |
| `suppressions` | object | `bounce` (rows in `sg_bounces`), `unsubscribe` (`unsubscribe` plus `group_unsubscribe` rows), `spam_report`. |
| `dropped_by_type` | object | Events dropped per event type because the type is not recorded. |
| `count_cap` | integer | 1000. |
| `approximate` | boolean | `true` when any count reached the cap. |

The counts cover the project's tables, not one account.

**Errors**

| Code | Status | When | What to do |
|---|---|---|---|
| `invalid_request` | 400 | `account_id` missing or blank. | Add it. |

**Example**: SDK `snippets/illustrative/get-state.ts`; curl `snippets/illustrative/get-state.sh`

### `POST /mail/send`, `POST /mail/batch`

Handle methods: `mail.send` for `POST /mail/send`, `mail.batch` for `POST /mail/batch`

Refuse. A direct call has no sender address: the From address is the install's Email From address, which the platform puts on each email frame and does not serve to these routes. Nothing is sent and nothing is written.

| | |
|---|---|
| Called by | operator |
| Needs | `PROJECT_ADMIN` |

| Status | Code | When |
|---|---|---|
| 400 | `INVALID_REQUEST_BODY` | `/mail/batch` only: `recipients` missing, empty or longer than Recipients per batch. |
| 403 | `K9O_FEATURE_DISABLED` | Email sending is off (`context.setting` is `transactional_send_enabled`). |
| 409 | `K9O_STATE_CONFLICT` | `context.reason` is `sender_unavailable`. |
| 503 | `settings_unavailable` | The install settings could not be read. |

A request body changes nothing: a `from`, a host, a url or a setting name in it is ignored.

### `POST /email-sender/verify`

Handle method: `emailSender.verify`

Only the platform may call it (when the Email From address is saved); any other caller gets `403 platform_only`. Body: `{ value, installId }`, `value` one plain address (`400 bad_body` otherwise). Two read-only calls to SendGrid, one each: the verified senders list and the authenticated domains list (up to 100 entries each, up to 64 KiB each). Answer `200 { "result": "verified" }` when a sender entry matches the address and is verified, or a domain entry equals the address's domain and is valid; `200 { "result": "not_verified" }` when neither does and both lists were read whole; `502 { "error": "could_not_check" }` for a 429, a 5xx, any other status, a transport error, an answer over 64 KiB, an unreadable answer or a list as long as the limit. No SendGrid text is returned.

## 3. Tables

Eight tables of the extension in your project. The extension reads and writes them; `PROJECT_VIEWER` reads counts through `/state`.

| Table | Columns |
|---|---|
| `sg_events` | `id` bigserial; `sg_message_id` text; `event_type` text; `timestamp_sg` bigint; `payload` JSON (`sg_event_id`, `event`, `sg_message_id`, `timestamp`); `received_at`. Unique on (`sg_message_id`, `event_type`, `timestamp_sg`). |
| `sg_messages` | `sg_message_id` text, primary key; `email`; `status` (`processed`, `deferred`, `delivered`; default `processed`); `ip_address`; `user_agent`; `timestamp_sg`; `last_event_at`. |
| `sg_bounces` | `sg_message_id` primary key; `email`; `bounce_type` (`bounce`, `blocked`, `dropped`); `reason`; `status`; `timestamp_sg`; `last_event_at`. |
| `sg_unsubscribes` | `id` bigserial; `sg_message_id`; `email` (lower case); `unsubscribe_type`; `group_id` bigint (default 0); `timestamp_sg`; `last_event_at`. Unique on (lower `email`, `unsubscribe_type`, `group_id`). |
| `sg_sync_state` | `id` bigserial; `account_id` text, unique, nullable; `installed_at`; `last_event_at`; `total_events_seen` bigint (default 0). |
| `sendgrid_rate_counters` | `minute_bucket` bigint, primary key (whole minutes since the epoch); `count` integer. |
| `sendgrid_dropped_counts` | `event_type` text, primary key; `count` integer. |
| `sendgrid_send_claims` | `send_key` text, primary key (the frame's message id: send id and recipient index); `message_id` text, null until SendGrid answers; `created_at`. No address or other personal data. Each send first deletes rows older than 7 days (`REDELIVERY_WINDOW_MS`), so a send record is kept for 7 days so a repeated delivery of the same message is not sent twice, then deleted. |

Nothing deletes rows except the send records (7 days). Ingest advances `sg_sync_state` (`total_events_seen`, and `last_event_at`, which only moves forward) only when the table holds exactly one row and it has an `account_id`; it never creates the row. Two deliveries at the same moment can lose a count.

## 4. Schedules

None.

## 5. Settings

Read per call from the install's own settings; a setting that cannot be read refuses the call, with no fallback to the default. A request never supplies one. A project admin changes them in the install settings; a protected one needs a fresh step-up. A change applies to the next call.

| Key | Type | Default | Range | Protected |
|---|---|---|---|---|
| `email_sender` | email address | none, required | one plain address | no (a required setting is not protected). Checked when saved. |
| `transactional_send_enabled` | boolean | `false` | | yes |
| `batch_send_max_recipients_per_call` | integer | 1000 | 1 to 1000 | yes |
| `outbound_api_rate_limit_per_minute` | integer | 600 | 1 to 100000, or -1 for no limit | yes |
| `enabled_event_types` | list of string | processed, delivered, bounce, dropped, open, click, unsubscribe, spamreport | the eleven event types | yes |

`email_sender` is never part of the read: the platform puts it on each email frame.

## 6. Events the extension writes

One audit event, `extension.sendgrid.outbound_call`, after each SendGrid mail send: `{ route: "mail.send", status_class }`, where `status_class` is `2xx`, `4xx`, `5xx` or `unsent`. Never an address, subject, text or SendGrid answer. A failed emit never fails the send.

## 7. Errors

| Code | Status | Meaning | Retry |
|---|---|---|---|
| `invalid_request` | 400 | `GET /state` without `account_id`. | After a fix. |
| `INVALID_REQUEST_BODY` | 400 | `POST /mail/batch`: `recipients` missing, empty or longer than Recipients per batch. | After a fix. |
| `K9O_FEATURE_DISABLED` | 403 | `POST /mail/send` or `/mail/batch` while Email sending is off (`context.setting` is `transactional_send_enabled`). | After turning sending on. |
| `FORBIDDEN` | 403 | `POST /mail/send` or `/mail/batch` without the `PROJECT_ADMIN` role. | Ask for the role. |
| `platform_only` | 403 | `POST /email-sender/verify` called by anyone but the platform. | No. |
| `bad_body` | 400 | `POST /email-sender/verify` body without one plain address in `value`. | After a fix. |
| `could_not_check` | 502 | `POST /email-sender/verify`: SendGrid answered 429, a 5xx or another status, the transport failed, the answer was over 64 KiB or unreadable, or a list was as long as its limit. | Yes. |
| `K9O_STATE_CONFLICT` | 409 | `POST /mail/send` or `/mail/batch`: `context.reason` is `sender_unavailable`. A direct call has no sender. | No; send through the messaging API. |
| `settings_unavailable` | 503 | The install settings could not be read on a direct send route. | Yes. |
| `K9O_UNAUTHORIZED`, `K9O_FORBIDDEN` | 401, 403 | Answered by the gateway before the request reaches the extension. | After signing in or getting the role. |

A webhook that fails verification is refused by the gateway and never reaches the extension. A webhook delivery that fails while writing throws, and the gateway retries it; the ledger row is written last, so already-ledgered events are skipped. Email send results are listed under [Functions](#1-functions).
