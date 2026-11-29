import express from "express";
import crypto from "node:crypto";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { migrate, q, transcript, fmtDateTime, fmtTime, TZ, SPEAKER_NAME } from "./db.js";
import { ingest } from "./ingest.js";
import { buildMcp } from "./mcp.js";
import { startSummarizer, aiEnabled, dayRecap } from "./summarize.js";

const DEVICE_KEY = process.env.DEVICE_KEY;   // phone -> /api/ingest (Bearer)
const ACCESS_KEY = process.env.ACCESS_KEY;   // MCP path secret + dashboard login
if (!DEVICE_KEY || !ACCESS_KEY) { console.error("DEVICE_KEY and ACCESS_KEY must be set"); process.exit(1); }

const safeEq = (a, b) => {
  const x = Buffer.from(String(a || "")), y = Buffer.from(String(b || ""));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "5mb" }));

app.get("/health", async (_req, res) => {
  try { await q("select 1"); res.json({ ok: true, ai: aiEnabled() }); } catch (e) { res.status(500).json({ ok: false }); }
});

// ---------- phone ingest ----------
app.post("/api/ingest", async (req, res) => {
  const tok = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  if (!safeEq(tok, DEVICE_KEY)) return res.status(401).json({ error: "unauthorized" });
  try { res.json(await ingest(req.body || {})); }
  catch (e) { console.error("ingest", e); res.status(500).json({ error: "ingest failed" }); }
});

// ---------- MCP (Streamable HTTP, stateless). URL: /mcp/<ACCESS_KEY>, or /mcp with Bearer ACCESS_KEY ----------
const mcpAuth = (req) => safeEq(req.params.key, ACCESS_KEY) ||
  safeEq((req.headers.authorization || "").replace(/^Bearer\s+/i, ""), ACCESS_KEY);
const mcpHandler = async (req, res) => {
  if (!mcpAuth(req)) return res.status(401).json({ jsonrpc: "2.0", error: { code: -32001, message: "unauthorized" }, id: null });
  const server = buildMcp();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on("close", () => { transport.close(); server.close(); });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (e) {
    console.error("mcp", e);
    if (!res.headersSent) res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "internal error" }, id: null });
  }
};
const notAllowed = (_req, res) => res.status(405).json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed" }, id: null });
app.post("/mcp/:key", mcpHandler);
app.post("/mcp", mcpHandler);
app.get(["/mcp/:key", "/mcp"], notAllowed);
app.delete(["/mcp/:key", "/mcp"], notAllowed);

// ---------- dashboard ----------
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const cookieKey = (req) => (req.headers.cookie || "").split(/;\s*/).find((c) => c.startsWith("hk="))?.slice(3);
const page = (title, body) => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} · Hi1o AI</title><style>
:root{--bg:#0f1317;--card:#171c22;--line:#232a32;--fg:#e6eaee;--mute:#8a949e;--acc:#6ec1ff;--ok:#5fd3a6;--warn:#e0a458}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
header{display:flex;gap:18px;align-items:center;padding:14px 20px;border-bottom:1px solid var(--line);position:sticky;top:0;background:var(--bg)}
header b{font-size:18px}header a{color:var(--mute);text-decoration:none}header a:hover{color:var(--fg)}
main{max-width:900px;margin:0 auto;padding:20px}a{color:var(--acc)}h2{font-size:15px;color:var(--mute);margin:28px 0 10px;text-transform:uppercase;letter-spacing:.06em}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:14px 16px;margin:10px 0}.card a{text-decoration:none}
.t{font-weight:600;color:var(--fg)}.m{color:var(--mute);font-size:13px}.chip{display:inline-block;font-size:11px;padding:1px 7px;border-radius:99px;background:#22303c;color:var(--acc);margin-right:4px}
.line{padding:6px 0;border-bottom:1px solid var(--line)}.who{font-weight:600}.far{color:#c9b8a0}.u{opacity:.7;font-style:italic}
input{background:var(--card);border:1px solid var(--line);color:var(--fg);padding:10px;border-radius:8px;width:100%}button{background:var(--acc);border:0;padding:10px 16px;border-radius:8px;font-weight:600;cursor:pointer}
form.s{display:flex;gap:8px}ul{margin:6px 0;padding-left:20px}
</style></head><body><header><b>Hi1o AI</b><a href="/">Days</a><a href="/tasks">Tasks</a><a href="/search">Search</a><a href="/people">People</a></header><main>${body}</main></body></html>`;

app.use(express.urlencoded({ extended: false }));
app.post("/login", (req, res) => {
  if (!safeEq(req.body.key, ACCESS_KEY)) return res.status(401).send(page("Login", `<p>Wrong key.</p><a href="/">Try again</a>`));
  res.setHeader("Set-Cookie", `hk=${encodeURIComponent(req.body.key)}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=31536000`);
  res.redirect("/");
});
app.use((req, res, next) => {
  if (safeEq(decodeURIComponent(cookieKey(req) || ""), ACCESS_KEY)) return next();
  res.status(401).send(page("Login", `<h2>Sign in</h2><form method="post" action="/login" class="s"><input name="key" type="password" placeholder="Access key" autofocus><button>Open</button></form>`));
});

const WHO = `(select string_agg(distinct w.who, ', ') from (select ${SPEAKER_NAME("u")} as who from utterances u where u.conversation_id = c.id) w)`;
const convCard = (c) => `<div class="card"><a href="/c/${c.id}"><div class="t">${esc(c.title || "Not summarized yet")}${c.meaningful === false ? ' <span class="m">· background</span>' : ""}</div>
<div class="m">${esc(fmtDateTime(c.started_at))} – ${esc(fmtTime(c.ended_at))} · ${c.utterance_count} lines · ${esc(c.who || "")}</div>
${c.summary ? `<div>${esc(c.summary)}</div>` : ""}${(c.topics || []).map((t) => `<span class="chip">${esc(t)}</span>`).join("")}</a></div>`;

app.get("/", async (_req, res) => {
  const { rows } = await q(
    `select c.*, ${WHO} as who, (c.started_at at time zone $1)::date::text as day from conversations c
      where c.char_count >= 20 order by c.started_at desc limit 200`, [TZ]);
  const days = {};
  rows.forEach((r) => (days[r.day] ||= []).push(r));
  const body = Object.entries(days).map(([d, cs]) => `<h2><a href="/day/${d}">${esc(d)}</a> · ${cs.length}</h2>${cs.map(convCard).join("")}`).join("") ||
    `<p class="m">No conversations yet. Once the Hi1o AI app uploads, they appear here.</p>`;
  res.send(page("Days", (aiEnabled() ? "" : `<p class="m">AI summaries are off until ANTHROPIC_API_KEY is set.</p>`) + body));
});

app.get("/day/:d", async (req, res) => {
  const d = /^\d{4}-\d{2}-\d{2}$/.test(req.params.d) ? req.params.d : null;
  if (!d) return res.status(400).send("bad date");
  const dev = (await q("select device from conversations order by ended_at desc limit 1")).rows[0]?.device || "phone";
  let recap = null; try { recap = (await dayRecap(dev, d)).recap; } catch (e) { recap = `Recap failed: ${e.message}`; }
  const { rows } = await q(`select c.*, ${WHO} as who from conversations c where (c.started_at at time zone $1)::date = $2::date and c.char_count >= 20 order by c.started_at`, [TZ, d]);
  res.send(page(d, `<h2>${esc(d)}</h2>${recap ? `<div class="card" style="white-space:pre-wrap">${esc(recap)}</div>` : ""}${rows.map(convCard).join("")}`));
});

app.get("/c/:id", async (req, res) => {
  const id = Number(req.params.id);
  const { rows } = await q(`select c.*, ${WHO} as who from conversations c where c.id=$1`, [id]);
  if (!rows[0]) return res.status(404).send(page("Not found", "Not found"));
  const c = rows[0];
  const tasks = (await q("select * from tasks where conversation_id=$1 order by id", [id])).rows;
  const { rows: lines } = await q(`select u.at, u.text, u.speaker_conf, u.close, u.media, ${SPEAKER_NAME("u")} as who from utterances u where u.conversation_id=$1 order by u.at`, [id]);
  res.send(page(c.title || `#${id}`, `<h2>${esc(fmtDateTime(c.started_at))} – ${esc(fmtTime(c.ended_at))}</h2>
  <div class="card"><div class="t">${esc(c.title || "Not summarized yet")}</div>${c.summary ? `<p>${esc(c.summary)}</p>` : ""}
  ${(c.key_points || []).length ? `<ul>${c.key_points.map((k) => `<li>${esc(k)}</li>`).join("")}</ul>` : ""}
  ${tasks.length ? `<div class="m">Action items</div><ul>${tasks.map((t) => `<li>${t.status === "done" ? "✅ " : ""}${esc(t.title)}${t.owner ? ` <span class="m">(${esc(t.owner)})</span>` : ""}</li>`).join("")}</ul>` : ""}</div>
  <h2>Transcript</h2><div class="card">${lines.map((l) => `<div class="line ${l.close === false ? "far" : ""}"><span class="m">${esc(fmtTime(l.at))}</span>
  <span class="who ${l.speaker_conf != null && l.speaker_conf < 0.6 ? "u" : ""}">${esc(l.who)}${l.media ? " · media" : l.close === false ? " · far" : ""}</span>: ${esc(l.text)}</div>`).join("")}</div>`));
});

app.get("/tasks", async (_req, res) => {
  const { rows } = await q(`select t.*, c.title as ct from tasks t left join conversations c on c.id=t.conversation_id where t.status='open' order by t.created_at desc limit 200`);
  res.send(page("Tasks", `<h2>Open tasks</h2>${rows.map((t) => `<div class="card"><div class="t">${esc(t.title)}</div><div class="m">${t.owner ? esc(t.owner) + " · " : ""}${t.due ? "due " + esc(t.due) + " · " : ""}${t.conversation_id ? `<a href="/c/${t.conversation_id}">${esc(t.ct || "#" + t.conversation_id)}</a>` : "manual"}</div></div>`).join("") || '<p class="m">No open tasks.</p>'}`));
});

app.get("/people", async (_req, res) => {
  const { rows } = await q(`select ${SPEAKER_NAME("u")} as who, count(*) as n, max(u.at) as last from utterances u where u.speaker_id is not null group by 1 order by n desc`);
  res.send(page("People", `<h2>Voices</h2>${rows.map((r) => `<div class="card"><span class="t">${esc(r.who)}</span> <span class="m">· ${r.n} lines · last ${esc(fmtDateTime(r.last))}</span></div>`).join("") || '<p class="m">Nobody yet.</p>'}`));
});

app.get("/search", async (req, res) => {
  const s = String(req.query.q || "").trim();
  let results = "";
  if (s) {
    const { rows } = await q(`select u.at, u.text, u.conversation_id, ${SPEAKER_NAME("u")} as who from utterances u
      where u.tsv @@ websearch_to_tsquery('english', $1) or u.text ilike '%' || $1 || '%' order by u.at desc limit 100`, [s]);
    results = rows.map((r) => `<div class="card"><div class="m">${esc(fmtDateTime(r.at))} · <a href="/c/${r.conversation_id}">#${r.conversation_id}</a> · ${esc(r.who)}</div>${esc(r.text)}</div>`).join("") || '<p class="m">No matches.</p>';
  }
  res.send(page("Search", `<form class="s" action="/search"><input name="q" value="${esc(s)}" placeholder="Search everything said…" autofocus><button>Search</button></form>${results}`));
});

const port = Number(process.env.PORT || 8080);
await migrate();
startSummarizer();
app.listen(port, () => console.log(`Hi1o AI server on :${port} (AI ${aiEnabled() ? "on" : "off"})`));
