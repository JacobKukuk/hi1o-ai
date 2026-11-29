import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { q, transcript, fmtDateTime, fmtTime, todayLocal, TZ, SPEAKER_NAME } from "./db.js";
import { dayRecap, summarizeConversation, aiEnabled } from "./summarize.js";

const text = (s) => ({ content: [{ type: "text", text: s }] });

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

const convLine = (c) => {
  const kp = Array.isArray(c.key_points) && c.key_points.length ? `\n   key points: ${c.key_points.slice(0, 4).join("; ")}` : "";
  const people = c.who ? `\n   speakers: ${c.who}` : "";
  return `#${c.id} · ${fmtDateTime(c.started_at)}–${fmtTime(c.ended_at)} · ${c.utterance_count} lines` +
    `${c.meaningful === false ? " · (background/noise)" : ""}\n   ${c.title || "(not summarized yet)"}` +
    `${c.summary ? `\n   ${c.summary}` : ""}${kp}${people}`;
};

const WHO = `(select string_agg(distinct w.who, ', ') from (select ${SPEAKER_NAME("u")} as who from utterances u where u.conversation_id = c.id) w) as who`;

export function buildMcp() {
  const server = new McpServer(
    { name: "hi1o-ai", version: "0.1.0" },
    {
      instructions:
        `Hi1o AI is the owner's always-on phone recorder (a self-hosted replacement for a Fieldy wearable). ` +
        `It captures real-world conversations around them, transcribes on the phone, and stores each conversation with an AI title, summary, key points and action items. ` +
        `Use it for questions about what was said, who they talked to, what happened during their day, promises/tasks, or exact quotes. ` +
        `Speakers are "Person N" unless a name was heard in conversation; "?" marks an uncertain speaker match; (close)/(distant) is distance from the phone — distant lines are often background people or TV. ` +
        `Times are ${TZ}. Typical flow: get_day or list_conversations → get_conversation for detail; search for topics, names or phrases.`,
    });

  server.registerTool("get_day", {
    title: "Recap of a day",
    description: "Day recap: AI end-of-day summary, every conversation that day with its summary, and open tasks from that day. Use for 'how was my day', 'what did I do yesterday', 'what came up today'.",
    inputSchema: { date: z.string().optional().describe('YYYY-MM-DD, "today" (default) or "yesterday"') },
  }, async ({ date }) => {
    const day = resolveDay(date);
    const device = await latestDevice();
    const { recap } = await dayRecap(device, day);
    const { rows: convs } = await q(
      `select c.*, ${WHO} from conversations c where (c.started_at at time zone $1)::date = $2::date and c.char_count >= 20 order by c.started_at`, [TZ, day]);
    const { rows: tasks } = await q(
      `select t.* from tasks t join conversations c on c.id = t.conversation_id
        where t.status='open' and (c.started_at at time zone $1)::date = $2::date order by t.id`, [TZ, day]);
    return text(
      `Day ${day} — ${convs.length} conversation(s)\n\n` +
      (recap ? `RECAP\n${recap}\n\n` : aiEnabled() ? "" : "(AI recap unavailable: no Anthropic key configured)\n\n") +
      `CONVERSATIONS\n${convs.map(convLine).join("\n\n") || "none"}\n\n` +
      `OPEN TASKS FROM THIS DAY\n${tasks.map((t) => `- [task ${t.id}] ${t.title}${t.owner ? ` (${t.owner})` : ""}${t.due ? ` — due ${t.due}` : ""} · conv #${t.conversation_id}`).join("\n") || "none"}`);
  });

  server.registerTool("list_conversations", {
    title: "List conversations",
    description: "List recorded conversations, newest first, with titles and summaries. Filter by a single date or a date range.",
    inputSchema: {
      date: z.string().optional().describe('YYYY-MM-DD, "today" or "yesterday"'),
      from: z.string().optional().describe("Range start YYYY-MM-DD"),
      to: z.string().optional().describe("Range end YYYY-MM-DD (inclusive)"),
      include_background: z.boolean().optional().describe("Include conversations judged to be background noise/TV (default false)"),
      limit: z.number().int().min(1).max(100).optional(),
    },
  }, async ({ date, from, to, include_background, limit }) => {
    const where = ["c.char_count >= 20"]; const p = [];
    if (date || from || to) p.push(TZ);
    if (date) { p.push(resolveDay(date)); where.push(`(c.started_at at time zone $1)::date = $${p.length}::date`); }
    if (from) { p.push(resolveDay(from)); where.push(`(c.started_at at time zone $1)::date >= $${p.length}::date`); }
    if (to) { p.push(resolveDay(to)); where.push(`(c.started_at at time zone $1)::date <= $${p.length}::date`); }
    if (!include_background) where.push("coalesce(c.meaningful, true)");
    p.push(limit || 20);
    const { rows } = await q(`select c.*, ${WHO} from conversations c where ${where.join(" and ")} order by c.started_at desc limit $${p.length}`, p);
    return text(rows.length ? rows.map(convLine).join("\n\n") : "No conversations found for that period.");
  });

  server.registerTool("get_conversation", {
    title: "Get a conversation",
    description: "Full detail of one conversation: title, summary, key points, action items and the timestamped transcript with speaker labels.",
    inputSchema: {
      id: z.number().int().describe("Conversation id (the #number)"),
      include_transcript: z.boolean().optional().describe("Default true"),
    },
  }, async ({ id, include_transcript }) => {
    const { rows } = await q(`select c.*, ${WHO} from conversations c where c.id=$1`, [id]);
    if (!rows[0]) return text(`No conversation #${id}.`);
    const { rows: tasks } = await q("select * from tasks where conversation_id=$1 order by id", [id]);
    const c = rows[0];
    let out = convLine(c);
    if (Array.isArray(c.key_points) && c.key_points.length) out += `\n\nKEY POINTS\n${c.key_points.map((k) => `- ${k}`).join("\n")}`;
    if (tasks.length) out += `\n\nACTION ITEMS\n${tasks.map((t) => `- [task ${t.id}, ${t.status}] ${t.title}${t.owner ? ` (${t.owner})` : ""}${t.due ? ` — due ${t.due}` : ""}`).join("\n")}`;
    if (include_transcript !== false) out += `\n\nTRANSCRIPT\n${(await transcript(id)).join("\n")}`;
    return text(out);
  });

  server.registerTool("search", {
    title: "Search conversations",
    description: "Search everything that was said (and conversation titles/summaries) for words, names, topics or phrases. Returns matching lines with time, speaker and conversation id.",
    inputSchema: {
      query: z.string().describe("Words or phrase to find"),
      from: z.string().optional().describe("YYYY-MM-DD"),
      to: z.string().optional().describe("YYYY-MM-DD"),
      limit: z.number().int().min(1).max(100).optional(),
    },
  }, async ({ query, from, to, limit }) => {
    const p = [query]; const extra = [];
    if (from || to) p.push(TZ);
    if (from) { p.push(resolveDay(from)); extra.push(`(u.at at time zone $2)::date >= $${p.length}::date`); }
    if (to) { p.push(resolveDay(to)); extra.push(`(u.at at time zone $2)::date <= $${p.length}::date`); }
    p.push(limit || 30);
    const { rows } = await q(
      `select u.at, u.text, u.conversation_id, ${SPEAKER_NAME("u")} as who,
              ts_rank(u.tsv, websearch_to_tsquery('english', $1)) as rank
         from utterances u
        where (u.tsv @@ websearch_to_tsquery('english', $1) or u.text ilike '%' || $1 || '%')
          ${extra.length ? "and " + extra.join(" and ") : ""}
        order by rank desc, u.at desc limit $${p.length}`, p);
    const { rows: convs } = await q(
      `select id, started_at, title, summary from conversations
        where title ilike '%' || $1 || '%' or summary ilike '%' || $1 || '%' or key_points::text ilike '%' || $1 || '%'
        order by started_at desc limit 10`, [query]);
    let out = rows.length
      ? `MATCHING LINES\n${rows.map((r) => `[${fmtDateTime(r.at)}] conv #${r.conversation_id} · ${r.who}: ${r.text}`).join("\n")}`
      : "No matching lines.";
    if (convs.length) out += `\n\nMATCHING CONVERSATION SUMMARIES\n${convs.map((c) => `#${c.id} · ${fmtDateTime(c.started_at)} · ${c.title}: ${c.summary}`).join("\n")}`;
    return text(out);
  });

  server.registerTool("list_people", {
    title: "People heard",
    description: "Voices the phone has learned: name (only if heard in conversation) or Person N, how sure the name is, how much they've spoken and when last heard.",
    inputSchema: {},
  }, async () => {
    const { rows } = await q(
      `select ${SPEAKER_NAME("u")} as who, count(*) as lines, max(u.at) as last_at, count(distinct u.conversation_id) as convs
         from utterances u where u.speaker_id is not null group by 1 order by lines desc limit 100`);
    const { rows: names } = await q("select coalesce(name, 'Person ' || speaker_id) as who, name_conf from speakers");
    const conf = Object.fromEntries(names.map((n) => [n.who, n.name_conf]));
    return text(rows.map((r) => `${r.who}${conf[r.who] ? ` (name ${Math.round(conf[r.who] * 100)}% sure)` : ""}: ${r.lines} lines in ${r.convs} conversations, last heard ${fmtDateTime(r.last_at)}`).join("\n") || "No speakers yet.");
  });

  server.registerTool("list_tasks", {
    title: "List tasks",
    description: "Action items extracted from conversations (and any added manually).",
    inputSchema: {
      status: z.enum(["open", "done", "all"]).optional().describe("Default open"),
      limit: z.number().int().min(1).max(200).optional(),
    },
  }, async ({ status, limit }) => {
    const st = status || "open";
    const { rows } = await q(
      `select t.*, c.started_at, c.title as conv_title from tasks t left join conversations c on c.id = t.conversation_id
        where ($1 = 'all' or t.status = $1) order by t.created_at desc limit $2`, [st, limit || 50]);
    return text(rows.map((t) => `[task ${t.id}, ${t.status}] ${t.title}${t.owner ? ` (${t.owner})` : ""}${t.due ? ` — due ${t.due}` : ""}` +
      (t.conversation_id ? ` · from #${t.conversation_id} "${t.conv_title || ""}" ${t.started_at ? fmtDateTime(t.started_at) : ""}` : "")).join("\n") || "No tasks.");
  });

  server.registerTool("add_task", {
    title: "Add a task",
    description: "Save a task (e.g. one you worked out from the conversations).",
    inputSchema: {
      title: z.string(), owner: z.string().optional(), due: z.string().optional(),
      conversation_id: z.number().int().optional(),
    },
  }, async ({ title, owner, due, conversation_id }) => {
    const { rows } = await q("insert into tasks(conversation_id, title, owner, due, source) values ($1,$2,$3,$4,'manual') returning id",
      [conversation_id ?? null, title, owner ?? null, due ?? null]);
    return text(`Saved task ${rows[0].id}.`);
  });

  server.registerTool("update_task", {
    title: "Update a task",
    description: "Mark a task done/open, or edit it.",
    inputSchema: {
      id: z.number().int(), status: z.enum(["open", "done"]).optional(),
      title: z.string().optional(), owner: z.string().optional(), due: z.string().optional(),
    },
  }, async ({ id, status, title, owner, due }) => {
    const { rowCount } = await q(
      `update tasks set status = coalesce($2, status), title = coalesce($3, title), owner = coalesce($4, owner), due = coalesce($5, due),
         source = case when $3 is not null then 'manual' else source end,
         completed_at = case when $2 = 'done' then now() when $2 = 'open' then null else completed_at end where id = $1`,
      [id, status ?? null, title ?? null, owner ?? null, due ?? null]);
    return text(rowCount ? `Task ${id} updated.` : `No task ${id}.`);
  });

  server.registerTool("resummarize", {
    title: "Re-summarize a conversation",
    description: "Regenerate a conversation's AI title, summary, key points and action items now.",
    inputSchema: { id: z.number().int() },
  }, async ({ id }) => {
    if (!aiEnabled()) return text("No Anthropic API key configured on the server.");
    const out = await summarizeConversation(id);
    return text(out ? `#${id}: ${out.title}\n${out.summary}` : `No conversation #${id}.`);
  });

  return server;
}
