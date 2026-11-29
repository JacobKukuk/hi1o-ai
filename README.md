# Hi1o AI — server

Self-hosted replacement for a Fieldy wearable. The Hi1o AI Android app transcribes conversations on the phone
(Parakeet, speaker voiceprints, close/far, noise filtering) and uploads text every 1–5 minutes. This server:

- stores transcripts and groups them into conversations (5-minute silence gap, `CONV_GAP_MIN`)
- summarizes each finished conversation with the Anthropic API: title, summary, key points, action items, people, topics
- writes end-of-day recaps
- serves an **MCP server** so Claude (or any MCP client) can search your day, read transcripts and manage tasks
- has a small web dashboard (days, conversations, tasks, search, people)

No audio ever reaches the server — only text.

## Endpoints

| Path | Auth | Purpose |
|---|---|---|
| `POST /api/ingest` | `Authorization: Bearer $DEVICE_KEY` | Phone upload (idempotent on `uid`) |
| `POST /mcp/$ACCESS_KEY` | key in path (or `Bearer $ACCESS_KEY` on `/mcp`) | MCP, Streamable HTTP, stateless |
| `/` | sign in with `$ACCESS_KEY` | Dashboard |
| `/health` | none | Health check |

## MCP tools

`get_day`, `list_conversations`, `get_conversation`, `search`, `list_people`, `list_tasks`, `add_task`, `update_task`, `resummarize`

## Environment

| Variable | Notes |
|---|---|
| `DATABASE_URL` | Postgres (`${{Postgres.DATABASE_URL}}` on Railway) |
| `DEVICE_KEY` | Secret the phone uses to upload |
| `ACCESS_KEY` | Secret for MCP URL and dashboard login |
| `ANTHROPIC_API_KEY` | Enables summaries, tasks and recaps |
| `SUMMARY_MODEL` | Default `claude-haiku-5-5` |
| `TZ_NAME` | Default `America/Los_Angeles` |
| `CONV_GAP_MIN` | Silence that splits conversations, default 5 |
| `SUMMARY_IDLE_MIN` | Quiet minutes before a conversation is summarized, default 3 |
| `SUMMARY_REFRESH_MIN` | Re-summarize long ongoing conversations every N minutes, default 10 |
