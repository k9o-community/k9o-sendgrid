# SendGrid usage guide

Tasks, in the order you do them, for integrators and operators. The calls are in the [API reference](api-reference.md); the placeholders are in the [README](README.md#8-placeholders). The state read needs the project role `PROJECT_VIEWER` or higher.

## Contents

1. [Record your first events](#1-record-your-first-events)
2. [Follow one event from SendGrid to your tables](#2-follow-one-event-from-sendgrid-to-your-tables)
3. [Set the From address and send email](#3-set-the-from-address-and-send-email)
4. [Read the account state](#4-read-the-account-state)
5. [Read the event tables](#5-read-the-event-tables)
6. [Change what is recorded or sent](#6-change-what-is-recorded-or-sent)
7. [Replace the key, stop and remove data](#7-replace-the-key-stop-and-remove-data)

## 1. Record your first events

**Goal**: see SendGrid events written to tables, then have your account's events written to your project.

**Before you start**: the platform has SendGrid's verification public key for this extension (supplied by a project admin), and the Event Webhook in SendGrid has signature verification on.

**Steps**

1. In SendGrid, point the Event Webhook at the URL the platform gives for the extension's webhook path `/sendgrid`.
2. SendGrid posts a JSON array of events. The gateway verifies the signature and the timestamp (300 seconds), then hands the batch to the extension. A batch has this shape (`snippets/illustrative/event-batch.json`). You do not send it yourself: a request without a valid signature never reaches the extension.

Illustrative: shows the shape of the call. Replace the placeholders for your project.

```json
[
  {
    "event": "delivered",
    "sg_event_id": "<sg-event-id>",
    "sg_message_id": "<sg-message-id>",
    "email": "<recipient-address>",
    "timestamp": 1790000000,
    "ip": "<sending-ip>",
    "useragent": "",
    "status": "250 OK"
  },
  {
    "event": "group_unsubscribe",
    "sg_event_id": "<sg-event-id>",
    "sg_message_id": "<sg-message-id>",
    "email": "<recipient-address>",
    "timestamp": 1790000100,
    "asm_group_id": 1234
  }
]
```

**Check**: `sg_events` has a row per event; `delivered` also updates `sg_messages`, and `group_unsubscribe` adds or updates a row in `sg_unsubscribes`. A redelivered event changes nothing.

**When it goes wrong**

- No rows appear when the gateway refused the delivery (signature, or a timestamp older than 300 seconds).
- An event without `sg_message_id`, or an item that is not an object, is ignored. A body that is not JSON is acknowledged and stores nothing.
- A failure while writing is retried by the gateway, and events already in the ledger are skipped.

**Next**: task 2.

## 2. Follow one event from SendGrid to your tables

**Goal**: know what arrives, where it is stored and what leaves.

1. The gateway verifies the batch and hands it to the function `host`.
2. The extension reads the install settings. If it cannot, it throws before writing and the gateway retries.
3. For each event, it drops the event and counts it in `sendgrid_dropped_counts` when its type is not in **Recorded event types**.
4. It looks the event up in `sg_events` by `sg_message_id`, event type and `timestamp`. A repeat is counted as a duplicate and changes nothing.
5. It writes the table for the type: `processed`, `deferred`, `delivered` to `sg_messages`; `bounce`, `dropped` to `sg_bounces`; `unsubscribe`, `spamreport`, `group_unsubscribe`, `group_resubscribe` to `sg_unsubscribes` (skipped when `email` is empty). `open`, `click` and unknown events go to the ledger only.
6. It writes the ledger row last, then advances `sg_sync_state` when the table holds exactly one row with an `account_id`.

Nothing leaves the platform for an event. For a send, the email's address, subject and text go to SendGrid and nothing is kept.

**Check**: read the tables through the project's tables API. Each event has one ledger row.

**When it goes wrong**: an event type you expected is missing. Check **Recorded event types** and `dropped_by_type` in the state (task 4).

**Next**: task 3.

## 3. Set the From address and send email

**Goal**: let the platform's messaging API send email through your SendGrid account.

**Before you start**: a restricted SendGrid API key is bound to the install in the Console, and SendGrid has your sending address as a verified sender or its domain as an authenticated domain.

**Steps**

1. In the install settings, set **Email From address** to the address, written name@example.com. The platform asks the extension to check it when you save.
2. Turn on **Email sending**. It is off until you do, and changing it needs a fresh step-up.
3. Send email through the platform's messaging API on the `email` channel. The extension makes one SendGrid call per recipient. The frame has the shape in `snippets/illustrative/email-frame.json`; the platform builds it and fills `from`.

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

**Check**: the send answers `accepted` with SendGrid's message id as `providerMessageId`.

**When it goes wrong**

- `K9O_FEATURE_DISABLED`: sending is still off.
- `credential_not_bound`: no key is bound.
- The save says the address could not be checked: SendGrid answered an error or the key cannot read senders or domains. Try again, then check the key.
- A direct `POST /mail/send` always answers `409 K9O_STATE_CONFLICT`; use the messaging API.

**Next**: task 4.

## 4. Read the account state

**Goal**: see when the last event arrived and how many events of each kind are stored.

**Before you start**: `sg_sync_state` has a row with your `account_id`. Nothing in the extension writes that row.

**Steps**

Each operation is called as `k9o.extensions.get("sendgrid").<group>.<verb>(input)`. The group and verb are the operation id in `openapi.yaml` split at its last underscore and written in camelCase (`account_state_get` is `accountState.get`). The input is one object holding each path parameter under its camelCase name as a string, the query parameters under `query` and the body fields under `body`, and no other key; the result holds the fields of its success answer. A handle method sends one request to the extension's declared route, with the caller's credential, and the gateway admits operator sessions only.

1. Call `accountState.get` with `accountId`: SDK `snippets/illustrative/get-state.ts`, then curl `snippets/illustrative/get-state.sh`.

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

```bash
# Illustrative: shows the shape of the call. Replace the placeholders for your project.
curl -X GET "<gateway-url>/@<project-slug>/extensions/sendgrid/api/state?account_id=<account-id>" \
  -H "Authorization: Bearer <operator-token>"
```

**Check**: the call resolves with `sync_state.total_events_seen`, `engagement` and `suppressions`. The route reads your tables and calls SendGrid nowhere.

**When it goes wrong**: the call rejects with `invalid_request` (no `account_id`).

**Next**: task 5.

## 5. Read the event tables

**Goal**: find what happened to a message, a bounce or an unsubscribe.

**Steps**

1. Query the project tables with the platform SDK: `sg_messages` by `sg_message_id` or `status`, `sg_bounces` by `bounce_type`, `sg_unsubscribes` by `unsubscribe_type` and `group_id`. The columns are in the [API reference](api-reference.md#3-tables).

`snippets/illustrative/read-messages.ts`

Illustrative: shows the shape of the call. Replace the placeholders for your project.

```ts
import { createClient } from "@k9o/core";

const k9o = createClient({
  apiKey: process.env.K9O_API_KEY,
  orgSlug: "<org-slug>",
  projectSlug: "<project-slug>",
});

// Read the newest message rows from the table the extension fills.
const messages = await k9o.query<{ sg_message_id: string; email: string; status: string }>(
  "SELECT sg_message_id, email, status FROM sg_messages ORDER BY timestamp_sg DESC LIMIT 10",
);

for (const message of messages.data) {
  console.log(`${message.sg_message_id} ${message.email} ${message.status}`);
}
```

`snippets/illustrative/read-messages.sh`

```bash
# Illustrative: shows the shape of the call. Replace the placeholders for your project.
curl -X POST "<gateway-url>/@<project-slug>/query" \
  -H "Authorization: Bearer <operator-token>" \
  -H "Content-Type: application/json" \
  -d '{
    "sql": "SELECT sg_message_id, email, status FROM sg_messages ORDER BY timestamp_sg DESC LIMIT 10",
    "params": []
  }'
```

**Check**: `sg_messages.status` is the last of `processed`, `deferred` and `delivered` written for the message, in arrival order, not event order. To know whether an address is unsubscribed now, read the latest `timestamp_sg` across its `unsubscribe`, `group_unsubscribe` and `group_resubscribe` rows; a resubscribe does not remove the earlier row.

**When it goes wrong**: a message has no row when its events were not recorded or arrived without `sg_message_id`.

**Next**: task 6.

## 6. Change what is recorded or sent

**Goal**: change the event types recorded, the calls per minute or the batch size.

**Before you start**: you are a project admin and can complete a fresh step-up. Three of the settings below are protected.

**Steps**

1. Open the install settings.
2. Edit **Recorded event types**, **SendGrid calls per minute** (1 to 100000, or -1 for no limit) or **Recipients per batch** (1 to 1000).
3. Save. The next call reads the new values.

**Check**: an event of a removed type is counted in `dropped_by_type` in the state and stored nowhere. A send over the per-minute limit answers `K9O_RATE_LIMITED` and sends nothing.

**When it goes wrong**: every call answers `settings_unavailable`: review and save the settings again.

**Next**: task 7.

## 7. Replace the key, stop and remove data

**Goal**: replace the SendGrid key, or stop the extension and decide what stays.

**Steps**

1. To replace the key, bind a new restricted key to the role `sendgrid-api` in the Console. The extension never holds the key and does not rotate it.
2. To stop recording, turn off the Event Webhook in SendGrid. To stop sending, turn off **Email sending**.
3. To remove data, delete rows from your project's tables. The extension deletes only the send records (after 7 days) and the previous minute's rate counter.

**Check**: `sg_events` receives no new rows, and a send answers `K9O_FEATURE_DISABLED`.

**When it goes wrong**: `sg_messages`, `sg_bounces` and `sg_unsubscribes` keep recipient addresses until you delete them.

## More operations

| Operation | Route | Platform SDK | curl |
|---|---|---|---|
| `emailSender.verify` | `POST /email-sender/verify` | [SDK](snippets/illustrative/email-sender-verify.ts) | [curl](snippets/illustrative/email-sender-verify.sh) |
