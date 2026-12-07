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
