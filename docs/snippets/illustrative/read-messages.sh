# Illustrative: shows the shape of the call. Replace the placeholders for your project.
curl -X POST "<gateway-url>/@<project-slug>/query" \
  -H "Authorization: Bearer <operator-token>" \
  -H "Content-Type: application/json" \
  -d '{
    "sql": "SELECT sg_message_id, email, status FROM sg_messages ORDER BY timestamp_sg DESC LIMIT 10",
    "params": []
  }'
