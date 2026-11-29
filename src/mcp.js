import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { q, transcript, transcriptLine, fmtDateTime, fmtTime, todayLocal, TZ, SPEAKER_NAME } from "./db.js";
import { dayRecap, summarizeConversation, aiEnabled } from "./summarize.js";
import { getBool } from "./settings.js";

const text = (s) => ({ content: [{ type: "text", text: s }] });
const READ = { readOnlyHint: true, openWorldHint: false };
const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };

function resolveDay(d) {
  if (!d || d === "today") return todayLocal();
  if (d === "yesterday") {
    const t = new Date(todayLocal() + "T12:00:00Z"); t.setUTCDate(t.getUTCDate() - 1);
    return t.toISOString().slice(0, 10);
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) throw new Error(`Use YYYY-MM-DD, "today" or "yesterday" (got "${d}")`);
  return d;
}

async function latestDevice() {
  const { rows } = await q("select device from conversations order by ended_at desc limit 1");
  return rows[0]?.device || "phone";
}

const WHO = `(select string_agg(distinct w.who, ', ') from (select ${SPEAKER_NAME("u")} as who from utterances u where u.conversation_id = c.id and not u.media) w) as who`;
const BUCKET = { mine: "Mine", possible: "Possibly yours", others: "Mentioned by others" };

const convLine = (c) => {
  const kp = Array.isArray(c.key_points) && c.key_points.length ? `\n   key points: ${c.key_points.slice(0, 4).join("; ")}` : "";
  const people = c.who ? `\n   speakers: ${c.who}` : "";
  const kind = c.kind && c.kind !== "conversation" ? ` · ${c.kind}` : "";
  return `#${c.id} · ${fmtDateTime(c.started_at)}–${fmtTime(c.ended_at)} · ${c.utterance_count} lines${kind}` +
    `${c.meaningful === false ? " · (background/noise)" : ""}\n   ${c.title || "(not summarized yet)"}` +
    `${c.summary ? `\n   ${c.summary}` : ""}${kp}${people}`;
};
const taskLine = (t) => `- [task ${t.id} · ${BUCKET[t.bucket] || t.bucket}${t.status === "done" ? " · done" : ""}] ${t.title}` +
  `${t.said_by ? ` (said by ${t.said_by})` : ""}${t.due ? ` — due ${t.due}` : ""}${t.conversation_id ? ` · conv #${t.conversation_id}` : ""}`;

const isoOrDay = (s, endOfDay) => {
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return { sql: `(($X::date ${endOfDay ? "+ 1" : ""})::timestamp at time zone '${TZ.replace(/'/g, "")}')`, v: s };
  const d = new Date(s); if (isNaN(d)) throw new Error(`Bad time "${s}" — use ISO 8601 or YYYY-MM-DD`);
  return { sql: "$X::timestamptz", v: d.toISOString() };
};

export function buildMcp() {
  const server = new McpServer(
    { name: "hi1o-ai", version: "0.2.0" },
    {
      instructions:
        `Hi1o AI is the owner's always-on phone recorder (a self-hosted replacement for a Fieldy wearable). ` +
        `It captures real-world conversations around them, transcribes on the phone, and stores each conversation with an AI title, summary, key points and action items. ` +
        `Use it for questions about what was said, who they talked to, what happened during their day, promises/tasks, or exact quotes. ` +
        `"Me" is the owner (voice profile); "Me?" is probably the owner. Others are "Person N" unless a name was heard; "?" marks an uncertain match. ` +
        `(close)/(distant) is distance from the phone; (media/TV) is background audio. Conversation kinds: conversation, note (one person), background. ` +
        `Tasks are bucketed: Mine, Possibly yours (needs confirmation), Mentioned by others. Times are ${TZ}. ` +
        `Routing: recent activity / date ranges / counts → browse_conversations; a day's recap → get_day; topic, person or phrase → search; ` +
        `known id → get_conversation; exact words in a time window → list_transcripts.`,
    });

  server.registerTool("browse_conversations", {
    title: "Browse conversations",
    description: "Use for recent activity, date ranges, complete lists and counts: \"what did I do this week?\", \"how many conversations with Olga this month?\". Filters by date range, person and kind; returns a count plus the conversations with summaries, newest first.",
    inputSchema: {
      from: z.string().optional().describe('Start: YYYY-MM-DD, "today" or "yesterday" (default: 7 days ago)'),
      to: z.string().optional().describe("End: YYYY-MM-DD (inclusive, default today)"),
      person: z.string().optional().describe('Only conversations where this speaker label/name spoke, e.g. "Olga", "Person 3", "Me"'),
      kind: z.enum(["conversation", "note", "background", "all"]).optional().describe("Default: conversation + note"),
      limit: z.number().int().min(1).max(200).optional(),
    },
    annotations: READ,
  }, async ({ from, to, person, kind, limit }) => {
    const f = from ? resolveDay(from) : (() => { const t = new Date(todayLocal() + "T12:00:00Z"); t.setUTCDate(t.getUTCDate() - 7); return t.toISOString().slice(0, 10); })();
    const t = to ? resolveDay(to) : todayLocal();
    const p = [TZ, f, t]; const where = ["c.char_count >= 20", "(c.started_at at time zone $1)::date between $2::date and $3::date"];
    if (!kind) where.push("coalesce(c.kind,'conversation') <> 'background' and coalesce(c.meaningful, true)");
    else if (kind !== "all") { p.push(kind); where.push(`coalesce(c.kind,'conversation') = $${p.length}`); }
    if (person) { p.push(person.toLowerCase()); where.push(`exists (select 1 from utterances u where u.conversation_id=c.id and lower(${SPEAKER_NAME("u")}) = $${p.length})`); }
    const cnt = await q(`select count(*)::int as n, coalesce(sum(c.utterance_count),0)::int as lines from conversations c where ${where.join(" and ")}`, p);
    p.push(limit || 40);
    const { rows } = await q(`select c.*, ${WHO} from conversations c where ${where.join(" and ")} order by c.started_at desc limit $${p.length}`, p);
    return text(`${cnt.rows[0].n} conversation(s), ${cnt.rows[0].lines} lines, ${f} to ${t}${person ? ` with ${person}` : ""}\n\n` +
      (rows.map(convLine).join("\n\n") || "None."));
  });

  server.registerTool("get_conversation", {
    title: "Get a single conversation",
    description: "Use when you have a conversation id and need what happened in it: summary, key points, action items (with buckets) and the timestamped transcript with speakers, distance and flow (pauses, quick replies).",
    inputSchema: {
      id: z.number().int().describe("Conversation id (the #number)"),
      include_transcript: z.boolean().optional().describe("Default true"),
    },
    annotations: READ,
  }, async ({ id, include_transcript }) => {
    const { rows } = await q(`select c.*, ${WHO} from conversations c where c.id=$1`, [id]);
    if (!rows[0]) return text(`No conversation #${id}.`);
    const c = rows[0];
    const { rows: tasks } = await q("select * from tasks where conversation_id=$1 order by bucket, id", [id]);
    let out = convLine(c);
    if (Array.isArray(c.key_points) && c.key_points.length) out += `\n\nKEY POINTS\n${c.key_points.map((k) => `- ${k}`).join("\n")}`;
    if (tasks.length) out += `\n\nACTION ITEMS\n${tasks.map(taskLine).join("\n")}`;
    if (include_transcript !== false) out += `\n\nTRANSCRIPT\n${(await transcript(id)).join("\n")}`;
    return text(out);
  });

  server.registerTool("list_conversations_in_time_range", {
    title: "List conversations in a time range",
    description: "Full conversation records (title, summary, key points, speakers) that started in [start, end). Accepts ISO times or dates.",
    inputSchema: {
      start: z.string().describe("ISO 8601 time or YYYY-MM-DD"),
      end: z.string().describe("ISO 8601 time or YYYY-MM-DD (dates are inclusive)"),
      include_background: z.boolean().optional(),
    },
    annotations: READ,
  }, async ({ start, end, include_background }) => {
    const a = isoOrDay(start, false), b = isoOrDay(end, true);
    const where = [`c.started_at >= ${a.sql.replace("$X", "$1")}`, `c.started_at < ${b.sql.replace("$X", "$2")}`, "c.char_count >= 20"];
    if (!include_background && await getBool("hide_background")) where.push("coalesce(c.kind,'conversation') <> 'background' and coalesce(c.meaningful, true)");
    const { rows } = await q(`select c.*, ${WHO} from conversations c where ${where.join(" and ")} order by c.started_at limit 200`, [a.v, b.v]);
    return text(rows.map(convLine).join("\n\n") || "No conversations in that range.");
  });

  server.registerTool("list_recent_conversations", {
    title: "List recent conversations",
    description: "Full conversation records, newest first (default 20).",
    inputSchema: { limit: z.number().int().min(1).max(100).optional(), include_background: z.boolean().optional() },
    annotations: READ,
  }, async ({ limit, include_background }) => {
    const bg = !include_background && await getBool("hide_background");
    const { rows } = await q(`select c.*, ${WHO} from conversations c where c.char_count >= 20
      ${bg ? "and coalesce(c.kind,'conversation') <> 'background' and coalesce(c.meaningful, true)" : ""}
      order by c.started_at desc limit $1`, [limit || 20]);
    return text(rows.map(convLine).join("\n\n") || "No conversations yet.");
  });

  server.registerTool("list_transcripts", {
    title: "List conversation transcripts",
    description: "Use when the user wants exact words from a known time window: \"what exactly did she say about the deadline around 3pm?\". Returns every captured line in [start, end) with time, speaker, distance and conversation id.",
    inputSchema: {
      start: z.string().describe("ISO 8601 time or YYYY-MM-DD"),
      end: z.string().describe("ISO 8601 time or YYYY-MM-DD"),
      speaker: z.string().optional().describe('Only lines from this speaker label/name, e.g. "Me", "Olga"'),
      limit: z.number().int().min(1).max(1000).optional(),
    },
    annotations: READ,
  }, async ({ start, end, speaker, limit }) => {
    const a = isoOrDay(start, false), b = isoOrDay(end, true);
    const p = [a.v, b.v]; let extra = "";
    if (speaker) { p.push(speaker.toLowerCase()); extra = `and lower(${SPEAKER_NAME("u")}) = $3`; }
    p.push(limit || 300);
    const { rows } = await q(
      `select u.at, u.text, u.speaker_conf, u.close, u.media, u.gap_ms, u.quick_reply, u.conversation_id, ${SPEAKER_NAME("u")} as who
         from utterances u where u.at >= ${a.sql.replace("$X", "$1")} and u.at < ${b.sql.replace("$X", "$2")} ${extra}
        order by u.at limit $${p.length}`, p);
    let last = null; const out = [];
    rows.forEach((r, i) => {
      if (r.conversation_id !== last) { out.push(`\n── conversation #${r.conversation_id}`); last = r.conversation_id; }
      out.push(transcriptLine(r, i));
    });
    return text(out.join("\n").trim() || "Nothing captured in that window.");
  });

  server.registerTool("search", {
    title: "Search conversations",
    description: "Use when the user asks what was said, discussed, decided or promised about a topic, person, company or phrase. Searches every line and every conversation summary.",
    inputSchema: {
      query: z.string().describe("Words or phrase to find"),
      from: z.string().optional().describe("YYYY-MM-DD"),
      to: z.string().optional().describe("YYYY-MM-DD"),
      limit: z.number().int().min(1).max(100).optional(),
    },
    annotations: READ,
  }, async ({ query, from, to, limit }) => {
    const p = [query]; const extra = [];
    if (from || to) p.push(TZ);
    if (from) { p.push(resolveDay(from)); extra.push(`(u.at at time zone $2)::date >= $${p.length}::date`); }
    if (to) { p.push(resolveDay(to)); extra.push(`(u.at at time zone $2)::date <= $${p.length}::date`); }
    p.push(limit || 30);
    const { rows } = await q(
      `select u.at, u.text, u.conversation_id, ${SPEAKER_NAME("u")} as who, ts_rank(u.tsv, websearch_to_tsquery('english', $1)) as rank
         from utterances u where (u.tsv @@ websearch_to_tsquery('english', $1) or u.text ilike '%' || $1 || '%')
          ${extra.length ? "and " + extra.join(" and ") : ""}
        order by rank desc, u.at desc limit $${p.length}`, p);
    const { rows: convs } = await q(
      `select id, started_at, title, summary from conversations
        where title ilike '%' || $1 || '%' or summary ilike '%' || $1 || '%' or key_points::text ilike '%' || $1 || '%'
        order by started_at desc limit 10`, [query]);
    let out = rows.length ? `MATCHING LINES\n${rows.map((r) => `[${fmtDateTime(r.at)}] conv #${r.conversation_id} · ${r.who}: ${r.text}`).join("\n")}` : "No matching lines.";
    if (convs.length) out += `\n\nMATCHING CONVERSATION SUMMARIES\n${convs.map((c) => `#${c.id} · ${fmtDateTime(c.started_at)} · ${c.title}: ${c.summary}`).join("\n")}`;
    return text(out);
  });

  server.registerTool("get_day", {
    title: "Recap of a day",
    description: "Day recap: AI end-of-day summary, the day's conversations in order with summaries, and the owner's open tasks from that day. Use for 'how was my day', 'what did I do yesterday'.",
    inputSchema: { date: z.string().optional().describe('YYYY-MM-DD, "today" (default) or "yesterday"') },
    annotations: READ,
  }, async ({ date }) => {
    const day = resolveDay(date);
    const { recap } = await dayRecap(await latestDevice(), day);
    const { rows: convs } = await q(
      `select c.*, ${WHO} from conversations c where (c.started_at at time zone $1)::date = $2::date and c.char_count >= 20 order by c.started_at`, [TZ, day]);
    const { rows: tasks } = await q(
      `select t.* from tasks t join conversations c on c.id = t.conversation_id
        where t.status='open' and (c.started_at at time zone $1)::date = $2::date order by t.bucket, t.id`, [TZ, day]);
    const fg = convs.filter((c) => c.kind !== "background" && c.meaningful !== false), bg = convs.length - fg.length;
    return text(`Day ${day} — ${fg.length} conversation(s)${bg ? ` (+${bg} background)` : ""}\n\n` +
      (recap ? `RECAP\n${recap}\n\n` : (await aiEnabled()) ? "" : "(AI recap unavailable: no Anthropic key configured)\n\n") +
      `TIMELINE\n${fg.map(convLine).join("\n\n") || "none"}\n\nOPEN TASKS FROM THIS DAY\n${tasks.map(taskLine).join("\n") || "none"}`);
  });

  server.registerTool("list_people", {
    title: "People heard",
    description: "Voices the phone has learned: Me, named people (names come only from conversation evidence) and Person N, with how much they've spoken and when.",
    inputSchema: {},
    annotations: READ,
  }, async () => {
    const { rows } = await q(
      `select ${SPEAKER_NAME("u")} as who, count(*) as lines, max(u.at) as last_at, count(distinct u.conversation_id) as convs
         from utterances u where u.speaker_id is not null and not u.media group by 1 order by lines desc limit 100`);
    return text(rows.map((r) => `${r.who}: ${r.lines} lines in ${r.convs} conversations, last heard ${fmtDateTime(r.last_at)}`).join("\n") || "No speakers yet.");
  });

  server.registerTool("list_tasks", {
    title: "List tasks",
    description: "Action items from conversations. Buckets: mine (the owner's), possible (first-person, speaker uncertain — ask the user to confirm), others (someone else's commitment). Default: open mine + possible.",
    inputSchema: {
      bucket: z.enum(["mine", "possible", "others", "all"]).optional(),
      status: z.enum(["open", "done", "all"]).optional().describe("Default open"),
      limit: z.number().int().min(1).max(200).optional(),
    },
    annotations: READ,
  }, async ({ bucket, status, limit }) => {
    const st = status || "open";
    const buckets = !bucket ? ["mine", "possible"] : bucket === "all" ? ["mine", "possible", "others"] : [bucket];
    const { rows } = await q(
      `select t.* from tasks t where ($1 = 'all' or t.status = $1) and t.bucket = any($2) order by t.bucket, t.created_at desc limit $3`,
      [st, buckets, limit || 60]);
    return text(rows.map(taskLine).join("\n") || "No tasks.");
  });

  server.registerTool("add_task", {
    title: "Add a task",
    description: "Save a task for the owner (e.g. one you worked out from the conversations).",
    inputSchema: { title: z.string(), due: z.string().optional(), conversation_id: z.number().int().optional() },
    annotations: WRITE,
  }, async ({ title, due, conversation_id }) => {
    const { rows } = await q("insert into tasks(conversation_id, title, due, source, bucket, said_by) values ($1,$2,$3,'manual','mine','Me') returning id",
      [conversation_id ?? null, title, due ?? null]);
    return text(`Saved task ${rows[0].id}.`);
  });

  server.registerTool("update_task", {
    title: "Update a task",
    description: "Mark a task done/open, confirm a 'possible' task as mine (bucket=mine) or dismiss it (bucket=others), or edit it.",
    inputSchema: {
      id: z.number().int(), status: z.enum(["open", "done"]).optional(),
      bucket: z.enum(["mine", "possible", "others"]).optional(),
      title: z.string().optional(), due: z.string().optional(),
    },
    annotations: { ...WRITE, idempotentHint: true },
  }, async ({ id, status, bucket, title, due }) => {
    const { rowCount } = await q(
      `update tasks set status = coalesce($2, status), bucket = coalesce($3, bucket), title = coalesce($4, title), due = coalesce($5, due),
         source = case when $3 is not null or $4 is not null then 'manual' else source end,
         completed_at = case when $2 = 'done' then now() when $2 = 'open' then null else completed_at end where id = $1`,
      [id, status ?? null, bucket ?? null, title ?? null, due ?? null]);
    return text(rowCount ? `Task ${id} updated.` : `No task ${id}.`);
  });

  server.registerTool("resummarize", {
    title: "Re-summarize a conversation",
    description: "Regenerate a conversation's title, summary, key points, action items and speaker names now.",
    inputSchema: { id: z.number().int() },
    annotations: { ...WRITE, idempotentHint: true },
  }, async ({ id }) => {
    if (!(await aiEnabled())) return text("No Anthropic API key configured on the server.");
    const out = await summarizeConversation(id);
    return text(out ? `#${id}: ${out.title}\n${out.summary}` : `No conversation #${id}.`);
  });

  return server;
}
