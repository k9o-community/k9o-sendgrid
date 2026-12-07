// Illustrative: shows the shape of the call. Replace the placeholders for your project.
// Check the From address (platform only).

import { createClient } from "@k9o/core";

const k9o = createClient({
  apiKey: process.env.K9O_API_KEY,
  orgSlug: "<org-slug>",
  projectSlug: "<project-slug>",
});

const sendgrid = k9o.extensions.get("sendgrid");

try {
  const result = await sendgrid.emailSender.verify({
    body: {
      "value": "<value>",
      "installId": "<installId>"
    },
  });
  console.log(result);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
}
