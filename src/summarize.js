import { q, transcript, fmtDateTime, TZ } from "./db.js";

const MODEL = process.env.SUMMARY_MODEL || "claude-haiku-5-5";
const KEY = () => process.env.ANTHROPIC_API_KEY;
const IDLE_MS = Number(process.env.SUMMARY_IDLE_MIN || 3) * 60_000;   // conversation considered finished
const REFRESH_MS = Number(process.env.SUMMARY_REFRESH_MIN || 10) * 60_000; // re-summarize long ongoing ones

export const aiEnabled = () => Boolean(KEY());

async function claude(system, user, tool) {
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": KEY(), "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({
      model: MODEL,
      max_tokens: 2000,
      system,
      messages: [{ role: "user", content: user }],
      ...(tool ? { tools: [tool], tool_choice: { type: "tool", name: tool.name } } : {}),
    }),
  });
  if (!res.ok) throw new Error(`Anthropic ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const j = await res.json();
  if (tool) return j.content.find((c) => c.type === "tool_use")?.input;
  return j.content.filter((c) => c.type === "text").map((c) => c.text).join("\n");
}

const SUMMARY_TOOL = {
  name: "save_summary",
  description: "Save the structured summary of one recorded real-world conversation.",
  input_schema: {
    type: "object",
    properties: {
      meaningful: { type: "boolean", description: "false if this is only background noise, TV/video/music audio, or fragments with no real content" },
      title: { type: "string", description: "Short specific title, max 8 words" },
      summary: { type: "string", description: "2-4 sentence summary of what was discussed and decided" },
      key_points: { type: "array", items: { type: "string" }, description: "Most important facts, decisions, numbers, plans" },
      action_items: {
        type: "array",
        items: {
          type: "object",
          properties: {
            title: { type: "string", description: "The task, phrased as an action" },
            owner: { type: "string", description: "Who should do it, as labelled in the transcript, if known" },
            due: { type: "string", description: "Due date/time if mentioned" },
          },
          required: ["title"],
        },
      },
      people: { type: "array", items: { type: "string" }, description: "People who spoke or were mentioned by name" },
      topics: { type: "array", items: { type: "string" }, description: "1-5 short topic tags" },
    },
    required: ["meaningful", "title", "summary", "key_points", "action_items", "people", "topics"],
  },
};

const SYSTEM = `You summarize conversations captured by an always-on phone recorder (like the Fieldy wearable) for its owner.
Speakers are labelled "Person N" until a real name was heard; a trailing "?" means the speaker match is uncertain.
"(media/TV)" means the phone classified the sound as music, TV or radio - treat it as background, not the owner's conversation. "(close)" means the voice was near the phone (usually the owner or the person they are talking with); "(distant)" means farther away - often background people, TV or other rooms.
Transcripts are machine-generated and may contain recognition errors; infer sensibly, never invent facts.
Only list action items that someone actually committed to or was asked to do. Set meaningful=false for pure background audio, media playback or noise.`;

export async function summarizeConversation(id) {
  const { rows } = await q("select * from conversations where id = $1", [id]);
  const c = rows[0];
  if (!c) return null;
  const lines = await transcript(id);
  const text = lines.join("\n").slice(-60_000);
  const out = await claude(SYSTEM,
    `Conversation recorded ${fmtDateTime(c.started_at)} to ${fmtDateTime(c.ended_at)} (${TZ}).\n\nTranscript:\n${text}`,
    SUMMARY_TOOL);
  if (!out) throw new Error("no structured output");
  await q(
    `update conversations set title=$2, summary=$3, key_points=$4, topics=$5, people=$6, meaningful=$7,
       summarized_at=now(), summarized_count=utterance_count, summary_error=null where id=$1`,
    [id, out.title, out.summary, JSON.stringify(out.key_points || []), JSON.stringify(out.topics || []),
     JSON.stringify(out.people || []), out.meaningful !== false]);
  // AI tasks for this conversation are regenerated; tasks the user completed or added stay
  await q("delete from tasks where conversation_id=$1 and source='ai' and status='open'", [id]);
  if (out.meaningful !== false) {
    for (const t of out.action_items || []) {
      if (!t?.title) continue;
      await q("insert into tasks(conversation_id, title, owner, due, source) values ($1,$2,$3,$4,'ai')",
        [id, String(t.title).slice(0, 500), t.owner || null, t.due || null]);
    }
  }
  return out;
}

/** Background loop: summarize finished conversations, refresh long ongoing ones. */
export function startSummarizer() {
  const tick = async () => {
    if (!aiEnabled()) return;
    try {
      const { rows } = await q(
        `select id from conversations
          where utterance_count > summarized_count and char_count >= 40
            and ( ended_at < now() - make_interval(secs => $1)
                  or (summarized_at is null and started_at < now() - make_interval(secs => $2))
                  or (summarized_at < now() - make_interval(secs => $2)) )
            and (summary_error is null or summarized_at is null or summarized_at < now() - interval '15 minutes')
          order by ended_at limit 5`, [IDLE_MS / 1000, REFRESH_MS / 1000]);
      for (const r of rows) {
        try { await summarizeConversation(r.id); }
        catch (e) {
          console.error("summarize", r.id, e.message);
          await q("update conversations set summary_error=$2, summarized_at=now() where id=$1", [r.id, e.message.slice(0, 500)]);
        }
      }
    } catch (e) { console.error("summarizer tick", e.message); }
  };
  setInterval(tick, 60_000);
  setTimeout(tick, 5_000);
}

/** Daily recap across all of a day's conversations (cached until new conversations arrive). */
export async function dayRecap(device, day) {
  const { rows: convs } = await q(
    `select id, started_at, ended_at, title, summary, key_points, meaningful from conversations
      where device=$1 and (started_at at time zone $2)::date = $3::date and char_count >= 40 order by started_at`,
    [device, TZ, day]);
  if (!convs.length) return { recap: "No conversations recorded that day.", conversations: [] };
  const cached = await q("select * from day_recaps where device=$1 and day=$2", [device, day]);
  if (cached.rows[0] && cached.rows[0].conv_count === convs.length) return { recap: cached.rows[0].recap, conversations: convs };
  if (!aiEnabled()) return { recap: null, conversations: convs };
  const body = convs.filter((c) => c.meaningful !== false).map((c) =>
    `- ${fmtDateTime(c.started_at)}: ${c.title || "(untitled)"} — ${c.summary || "(not summarized yet)"}`).join("\n");
  const recap = await claude(
    "You write a short end-of-day recap for the owner of an always-on conversation recorder. Plain prose, then a short list of open follow-ups. Be specific and brief; no invented facts.",
    `Day: ${day}\nConversations:\n${body}`);
  await q(`insert into day_recaps(device, day, recap, conv_count) values ($1,$2,$3,$4)
           on conflict (device, day) do update set recap=excluded.recap, conv_count=excluded.conv_count, created_at=now()`,
    [device, day, recap, convs.length]);
  return { recap, conversations: convs };
}
