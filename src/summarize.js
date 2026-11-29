import { q, transcript, fmtDateTime, TZ } from "./db.js";
import { get, getNum, getBool, set } from "./settings.js";
import { SPEAKER_NAME } from "./db.js";
const SPEAKER_NAME_SQL = SPEAKER_NAME("u");

const CHUNK_CHARS = 24_000;   // ~6k tokens per section; long conversations are summarized section by section

export const aiEnabled = async () => Boolean(await get("anthropic_api_key"));

async function claude(system, user, tool, maxTokens = 2500) {
  const key = await get("anthropic_api_key");
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({
      model: await get("summary_model"),
      max_tokens: maxTokens,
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

const ACTION_ITEMS = {
  type: "array",
  items: {
    type: "object",
    properties: {
      title: { type: "string", description: "The task as a short action, e.g. 'Schedule a haircut appointment'" },
      bucket: {
        type: "string", enum: ["mine", "possibly_mine", "others"],
        description: "mine = Me committed to it or was asked to do it; possibly_mine = first-person commitment from an uncertain speaker (Me? or a '?' speaker) whose line was (close); others = someone else's own commitment, mentioned in Me's presence",
      },
      said_by: { type: "string", description: "Speaker label exactly as in the transcript (Me, Me?, Person 3, Olga…)" },
      quote: { type: "string", description: "The short phrase that created the task, verbatim" },
      due: { type: "string", description: "Due date/time if mentioned" },
    },
    required: ["title", "bucket", "said_by"],
  },
};

const SUMMARY_TOOL = {
  name: "save_summary",
  description: "Save the structured summary of one recorded real-world conversation.",
  input_schema: {
    type: "object",
    properties: {
      meaningful: { type: "boolean", description: "false if this is only background noise, TV/video/music audio, or fragments with no real content" },
      title: { type: "string", description: "Short specific title, max 8 words" },
      summary: { type: "string", description: "2-5 sentence summary of what was discussed and decided, from Me's point of view" },
      key_points: { type: "array", items: { type: "string" }, description: "Most important facts, decisions, numbers, plans" },
      action_items: ACTION_ITEMS,
      people: { type: "array", items: { type: "string" }, description: "People who spoke or were mentioned by name" },
      topics: { type: "array", items: { type: "string" }, description: "1-5 short topic tags" },
      speaker_names: {
        type: "array",
        description: "Only when the transcript makes a speaker's real name OBVIOUS: they introduce themselves ('I'm Jacob'), or they are addressed by name and they answer. Never guess.",
        items: {
          type: "object",
          properties: {
            speaker: { type: "string", description: "Speaker label exactly as in the transcript, e.g. 'Person 3' or 'Me'" },
            name: { type: "string", description: "First name (optionally last name)" },
            confidence: { type: "number", description: "0-1; 0.9+ only for an explicit self-introduction or an addressed-and-answered exchange" },
            evidence: { type: "string", description: "Verbatim quote(s) proving it" },
          },
          required: ["speaker", "name", "confidence", "evidence"],
        },
      },
    },
    required: ["meaningful", "title", "summary", "key_points", "action_items", "people", "topics"],
  },
};

const SECTION_TOOL = {
  name: "save_section",
  description: "Save notes for one section of a long conversation.",
  input_schema: {
    type: "object",
    properties: {
      summary: { type: "string", description: "3-6 sentences on what happened in this section" },
      key_points: { type: "array", items: { type: "string" } },
      action_items: ACTION_ITEMS,
      people: { type: "array", items: { type: "string" } },
    },
    required: ["summary", "key_points", "action_items", "people"],
  },
};

async function system() {
  const owner = await get("owner_name");
  return `You summarize conversations captured by the owner's always-on phone recorder (like the Fieldy wearable).
"Me" is the phone's owner${owner ? ` (${owner})` : ""}, recognized by a voice profile. "Me?" means probably the owner but uncertain.
Other speakers are "Person N" until a real name was heard; a trailing "?" means the speaker match is uncertain.
"(close)" = near the phone (the owner wears it, so close voices are usually the owner or whoever they're talking to). "(distant)" = farther away, often background people. "(media/TV)" = music/TV/radio - background, never the owner's conversation.
"↩" marks a quick reply to the previous speaker; "… N min pause …" marks silence.
Transcripts are machine-generated and may contain recognition errors; infer sensibly, never invent facts.
Task rules - this matters:
- First-person commitments by Me ("I need to…", "I have to…", "I'll…", "remind me to…") and requests made TO Me become bucket "mine".
- First-person commitments by someone else are bucket "others" (they're mentioned, not the owner's tasks).
- A first-person commitment from an uncertain speaker (Me?, or a "?" speaker) on a (close) line is bucket "possibly_mine".
- Only include real commitments or requests; ignore hypotheticals and media.
Set meaningful=false for pure background audio, media playback or noise.`;
}

function chunkLines(lines) {
  const chunks = []; let cur = [], size = 0;
  for (const l of lines) {
    if (size + l.length > CHUNK_CHARS && cur.length) { chunks.push(cur); cur = []; size = 0; }
    cur.push(l); size += l.length + 1;
  }
  if (cur.length) chunks.push(cur);
  return chunks;
}

export async function summarizeConversation(id) {
  const { rows } = await q("select * from conversations where id = $1", [id]);
  const c = rows[0];
  if (!c) return null;
  const lines = await transcript(id);
  const sys = await system();
  const header = `Conversation (${c.kind || "conversation"}) recorded ${fmtDateTime(c.started_at)} to ${fmtDateTime(c.ended_at)} (${TZ}).`;
  let out;

  const chunks = chunkLines(lines);
  if (chunks.length <= 1) {
    out = await claude(sys, `${header}\n\nTranscript:\n${lines.join("\n")}`, SUMMARY_TOOL);
  } else {
    // Long conversation: summarize finished sections once (cached), then consolidate with the latest section.
    const sections = [];
    let lineCount = 0;
    for (let i = 0; i < chunks.length - 1; i++) {
      lineCount += chunks[i].length;
      const cached = await q("select summary, line_count from conversation_chunks where conversation_id=$1 and idx=$2", [id, i]);
      if (cached.rows[0] && cached.rows[0].line_count === lineCount) { sections.push(cached.rows[0].summary); continue; }
      const s = await claude(sys, `${header}\nSection ${i + 1} of a long conversation.\n\nTranscript:\n${chunks[i].join("\n")}`, SECTION_TOOL, 1500);
      await q(`insert into conversation_chunks(conversation_id, idx, line_count, summary) values ($1,$2,$3,$4)
               on conflict (conversation_id, idx) do update set line_count=excluded.line_count, summary=excluded.summary`,
        [id, i, lineCount, JSON.stringify(s)]);
      sections.push(s);
    }
    const notes = sections.map((s, i) =>
      `SECTION ${i + 1}: ${s.summary}\nKey points: ${(s.key_points || []).join("; ")}\nAction items: ${(s.action_items || []).map((a) => `[${a.bucket}] ${a.title} (said by ${a.said_by})`).join("; ") || "none"}`).join("\n\n");
    out = await claude(sys,
      `${header}\nThis is a long conversation. Notes for its earlier sections are below, followed by the transcript of the latest section. ` +
      `Write ONE consolidated summary of the whole conversation; merge and de-duplicate action items across sections.\n\n${notes}\n\nLATEST SECTION TRANSCRIPT:\n${chunks.at(-1).join("\n")}`,
      SUMMARY_TOOL, 3000);
  }
  if (!out) throw new Error("no structured output");

  await q(
    `update conversations set title=$2, summary=$3, key_points=$4, topics=$5, people=$6, meaningful=$7,
       summarized_at=now(), summarized_count=utterance_count, summary_error=null where id=$1`,
    [id, out.title, out.summary, JSON.stringify(out.key_points || []), JSON.stringify(out.topics || []),
     JSON.stringify(out.people || []), out.meaningful !== false]);
  await applySpeakerNames(id, c.device, out.speaker_names || []);
  // AI tasks for this conversation are regenerated; tasks the user completed, confirmed or added stay
  await q("delete from tasks where conversation_id=$1 and source='ai' and status='open'", [id]);
  if (out.meaningful !== false) {
    for (const t of out.action_items || []) {
      if (!t?.title) continue;
      const bucket = t.bucket === "possibly_mine" ? "possible" : t.bucket === "others" ? "others" : "mine";
      await q(`insert into tasks(conversation_id, title, owner, due, source, bucket, said_by, quote)
               values ($1,$2,$3,$4,'ai',$5,$6,$7)`,
        [id, String(t.title).slice(0, 500), t.said_by || null, t.due || null, bucket, t.said_by || null, t.quote?.slice(0, 300) || null]);
    }
  }
  return out;
}

/** Names the AI review found in context (self-introductions, addressed-and-answered). Overrides the phone label at >= 0.8. */
async function applySpeakerNames(convId, device, names) {
  if (!names.length) return;
  const { rows } = await q(
    `select distinct coalesce((select a.to_id from speaker_alias a where a.device=u.device and a.from_id=u.speaker_id), u.speaker_id) as sid,
            ${SPEAKER_NAME_SQL} as who
       from utterances u where u.conversation_id=$1 and u.speaker_id is not null and u.speaker_id >= 0`, [convId]);
  const byLabel = Object.fromEntries(rows.map((r) => [r.who.toLowerCase(), r.sid]));
  for (const n of names) {
    const label = String(n.speaker || "").replace(/\?$/, "").toLowerCase();
    const sid = byLabel[label];
    const conf = Math.max(0, Math.min(1, Number(n.confidence) || 0));
    const name = String(n.name || "").trim().slice(0, 60);
    if (sid == null || !name || conf < 0.6) continue;
    if (sid === 0) {   // the owner introduced themselves: remember their name if not set yet
      if (conf >= 0.85 && !(await get("owner_name"))) await set("owner_name", name);
      continue;
    }
    await q(`insert into speakers(device, speaker_id, ai_name, ai_conf, ai_evidence) values ($1,$2,$3,$4,$5)
             on conflict (device, speaker_id) do update set ai_name = excluded.ai_name, ai_conf = excluded.ai_conf, ai_evidence = excluded.ai_evidence
             where speakers.ai_conf is null or excluded.ai_conf >= speakers.ai_conf or speakers.ai_name = excluded.ai_name`,
      [device, sid, name, conf, String(n.evidence || "").slice(0, 300)]);
  }
}

/** Background loop: summarize finished conversations, refresh long ongoing ones, apply retention. */
export function startSummarizer() {
  let lastRetention = 0;
  const tick = async () => {
    try {
      if (Date.now() - lastRetention > 6 * 3600_000) {
        lastRetention = Date.now();
        const days = await getNum("retention_days");
        if (days > 0) {
          const r = await q("delete from conversations where ended_at < now() - make_interval(days => $1)", [days]);
          if (r.rowCount) console.log(`retention: deleted ${r.rowCount} conversations`);
          await q("delete from tasks where conversation_id is null and status='done' and completed_at < now() - make_interval(days => $1)", [days]);
        }
      }
      if (!(await aiEnabled()) || !(await getBool("auto_summaries"))) return;
      const idle = (await getNum("summary_idle_min")) * 60, refresh = (await getNum("summary_refresh_min")) * 60;
      const { rows } = await q(
        `select id from conversations
          where utterance_count > summarized_count and char_count >= 40
            and ( ended_at < now() - make_interval(secs => $1)
                  or (summarized_at is null and started_at < now() - make_interval(secs => $2))
                  or (summarized_at < now() - make_interval(secs => $2)) )
            and (summary_error is null or summarized_at is null or summarized_at < now() - interval '15 minutes')
          order by ended_at limit 5`, [idle, refresh]);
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
    `select id, started_at, ended_at, title, summary, key_points, meaningful, kind from conversations
      where device=$1 and (started_at at time zone $2)::date = $3::date and char_count >= 40 order by started_at`,
    [device, TZ, day]);
  if (!convs.length) return { recap: "No conversations recorded that day.", conversations: [] };
  const cached = await q("select * from day_recaps where device=$1 and day=$2", [device, day]);
  if (cached.rows[0] && cached.rows[0].conv_count === convs.length) return { recap: cached.rows[0].recap, conversations: convs };
  if (!(await aiEnabled()) || !(await getBool("day_recaps"))) return { recap: null, conversations: convs };
  const { rows: tasks } = await q(
    `select t.title, t.bucket from tasks t join conversations c on c.id=t.conversation_id
      where c.device=$1 and (c.started_at at time zone $2)::date = $3::date and t.status='open'`, [device, TZ, day]);
  const body = convs.filter((c) => c.meaningful !== false && c.kind !== "background").map((c) =>
    `- ${fmtDateTime(c.started_at)}: ${c.title || "(untitled)"} — ${c.summary || "(not summarized yet)"}`).join("\n");
  const recap = await claude(
    "You write a short end-of-day recap for the owner (\"Me\") of an always-on conversation recorder. Plain prose in second person (\"you\"), then a short list of the owner's open follow-ups. Be specific and brief; no invented facts.",
    `Day: ${day}\nConversations:\n${body || "(only background audio)"}\n\nOpen tasks: ${tasks.map((t) => `[${t.bucket}] ${t.title}`).join("; ") || "none"}`);
  await q(`insert into day_recaps(device, day, recap, conv_count) values ($1,$2,$3,$4)
           on conflict (device, day) do update set recap=excluded.recap, conv_count=excluded.conv_count, created_at=now()`,
    [device, day, recap, convs.length]);
  return { recap, conversations: convs };
}
