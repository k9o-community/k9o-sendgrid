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
