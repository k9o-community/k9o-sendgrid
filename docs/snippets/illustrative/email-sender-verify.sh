# Illustrative: shows the shape of the call. Replace the placeholders for your project.

# Check the From address (platform only).
curl -X POST "<gateway-url>/@<project-slug>/extensions/sendgrid/api/email-sender/verify" \
  -H "Authorization: Bearer <operator-token>" \
  -H "Content-Type: application/json" \
  -d '{
  "value": "<value>",
  "installId": "<installId>"
}'
