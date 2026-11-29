import express from "express";
import crypto from "node:crypto";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { migrate, q, fmtDateTime, fmtTime, TZ, setTZ, SPEAKER_NAME, transcriptLine } from "./db.js";
import { ingest } from "./ingest.js";
import { buildMcp } from "./mcp.js";
import { startSummarizer, aiEnabled, dayRecap, summarizeConversation } from "./summarize.js";
import * as S from "./settings.js";

if (!process.env.DEVICE_KEY || !process.env.ACCESS_KEY) { console.error("DEVICE_KEY and ACCESS_KEY must be set"); process.exit(1); }

const safeEq = (a, b) => {
  const x = Buffer.from(String(a || "")), y = Buffer.from(String(b || ""));
  return x.length > 0 && x.length === y.length && crypto.timingSafeEqual(x, y);
};
const accessKey = () => S.get("access_key");
const deviceKey = () => S.get("device_key");
const bearer = (req) => (req.headers.authorization || "").replace(/^Bearer\s+/i, "");

const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "5mb" }));

app.get("/health", async (_req, res) => {
  try { await q("select 1"); res.json({ ok: true, ai: await aiEnabled() }); } catch { res.status(500).json({ ok: false }); }
});

// ---------- phone ingest ----------
app.post("/api/ingest", async (req, res) => {
  if (!safeEq(bearer(req), await deviceKey())) return res.status(401).json({ error: "unauthorized" });
  try { res.json(await ingest(req.body || {})); }
  catch (e) { console.error("ingest", e); res.status(500).json({ error: "ingest failed" }); }
});

// ---------- MCP (Streamable HTTP, stateless). URL: /mcp/<access key>, or /mcp with Bearer ----------
const mcpHandler = async (req, res) => {
  const key = await accessKey();
  if (!safeEq(req.params.key, key) && !safeEq(bearer(req), key))
    return res.status(401).json({ jsonrpc: "2.0", error: { code: -32001, message: "unauthorized" }, id: null });
  const server = buildMcp();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on("close", () => { transport.close(); server.close(); });
  try { await server.connect(transport); await transport.handleRequest(req, res, req.body); }
  catch (e) {
    console.error("mcp", e);
    if (!res.headersSent) res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "internal error" }, id: null });
  }
};
const notAllowed = (_req, res) => res.status(405).json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed" }, id: null });
app.post("/mcp/:key", mcpHandler);
app.post("/mcp", mcpHandler);
app.get(["/mcp/:key", "/mcp"], notAllowed);
app.delete(["/mcp/:key", "/mcp"], notAllowed);

// ---------- portal ----------
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const cookieKey = (req) => (req.headers.cookie || "").split(/;\s*/).find((c) => c.startsWith("hk="))?.slice(3);
const page = (title, body, active = "") => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} · Hi1o AI</title><style>
:root{--bg:#0f1317;--card:#171c22;--line:#232a32;--fg:#e6eaee;--mute:#8a949e;--acc:#6ec1ff;--ok:#5fd3a6;--warn:#e0a458;--bad:#ff7a8a}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
header{display:flex;gap:18px;align-items:center;padding:14px 20px;border-bottom:1px solid var(--line);position:sticky;top:0;background:var(--bg);flex-wrap:wrap}
header b{font-size:18px;margin-right:6px}header a{color:var(--mute);text-decoration:none}header a:hover,header a.on{color:var(--fg)}
main{max-width:900px;margin:0 auto;padding:20px}a{color:var(--acc)}h2{font-size:13px;color:var(--mute);margin:28px 0 10px;text-transform:uppercase;letter-spacing:.06em}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:14px 16px;margin:10px 0}.card a{text-decoration:none}
.t{font-weight:600;color:var(--fg)}.m{color:var(--mute);font-size:13px}.chip{display:inline-block;font-size:11px;padding:1px 7px;border-radius:99px;background:#22303c;color:var(--acc);margin-right:4px}
.chip.note{background:#2d2a3c;color:#b58cff}.chip.bg{background:#3a2f22;color:var(--warn)}
.line{padding:6px 0;border-bottom:1px solid var(--line);white-space:pre-wrap}.far{color:#c9b8a0}.me{color:#fff;font-weight:600}
input,select{background:var(--bg);border:1px solid var(--line);color:var(--fg);padding:9px 10px;border-radius:8px;width:100%;font:inherit}
button,.btn{background:var(--acc);color:#04121d;border:0;padding:9px 14px;border-radius:8px;font-weight:600;cursor:pointer;font:inherit;text-decoration:none;display:inline-block}
button.ghost{background:transparent;color:var(--mute);border:1px solid var(--line)}button.warn{background:var(--warn)}
form.s{display:flex;gap:8px}ul{margin:6px 0;padding-left:20px}.row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.set{display:grid;grid-template-columns:1fr 260px;gap:6px 16px;align-items:center;padding:10px 0;border-bottom:1px solid var(--line)}
.set .h{color:var(--mute);font-size:12px;grid-column:1}.ok{color:var(--ok)}code{background:#0b0e11;padding:2px 6px;border-radius:6px;font-size:13px;word-break:break-all}
</style></head><body><header><b>Hi1o AI</b>${[["/", "Days"], ["/tasks", "Tasks"], ["/search", "Search"], ["/people", "People"], ["/settings", "Settings"]]
  .map(([h, l]) => `<a href="${h}" class="${active === h ? "on" : ""}">${l}</a>`).join("")}</header><main>${body}</main></body></html>`;

app.use(express.urlencoded({ extended: false }));
app.post("/login", async (req, res) => {
  if (!safeEq(req.body.key, await accessKey())) return res.status(401).send(page("Login", `<p>Wrong key.</p><a href="/">Try again</a>`));
  res.setHeader("Set-Cookie", `hk=${encodeURIComponent(req.body.key)}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=31536000`);
  res.redirect("/");
});
app.use(async (req, res, next) => {
  if (safeEq(decodeURIComponent(cookieKey(req) || ""), await accessKey())) return next();
  res.status(401).send(page("Login", `<h2>Sign in</h2><form method="post" action="/login" class="s"><input name="key" type="password" placeholder="Access key" autofocus><button>Open</button></form>`));
});

const WHO = `(select string_agg(distinct w.who, ', ') from (select ${SPEAKER_NAME("u")} as who from utterances u where u.conversation_id = c.id and not u.media) w)`;
const kindChip = (k) => k === "note" ? '<span class="chip note">note</span>' : k === "background" ? '<span class="chip bg">background</span>' : "";
const convCard = (c) => `<div class="card"><a href="/c/${c.id}"><div class="t">${esc(c.title || "Not summarized yet")} ${kindChip(c.kind)}${c.meaningful === false ? ' <span class="m">· background</span>' : ""}</div>
<div class="m">${esc(fmtDateTime(c.started_at))} – ${esc(fmtTime(c.ended_at))} · ${c.utterance_count} lines · ${esc(c.who || "")}</div>
${c.summary ? `<div>${esc(c.summary)}</div>` : ""}${(c.topics || []).map((t) => `<span class="chip">${esc(t)}</span>`).join("")}</a></div>`;

app.get("/", async (req, res) => {
  const showBg = req.query.bg === "1" || !(await S.getBool("hide_background"));
  const { rows } = await q(
    `select c.*, ${WHO} as who, (c.started_at at time zone $1)::date::text as day from conversations c
      where c.char_count >= 20 ${showBg ? "" : "and coalesce(c.kind,'conversation') <> 'background' and coalesce(c.meaningful,true)"}
      order by c.started_at desc limit 200`, [TZ]);
  const days = {};
  rows.forEach((r) => (days[r.day] ||= []).push(r));
  const body = Object.entries(days).map(([d, cs]) => `<h2><a href="/day/${d}">${esc(d)}</a> · ${cs.length}</h2>${cs.map(convCard).join("")}`).join("") ||
    `<p class="m">No conversations yet. Once the Hi1o AI app uploads, they appear here.</p>`;
  res.send(page("Days", `<div class="row m">${(await aiEnabled()) ? "" : "AI summaries are off until an Anthropic key is set in Settings. · "}
    <a href="/?bg=${showBg ? "0" : "1"}">${showBg ? "Hide" : "Show"} background</a></div>` + body, "/"));
});

app.get("/day/:d", async (req, res) => {
  const d = /^\d{4}-\d{2}-\d{2}$/.test(req.params.d) ? req.params.d : null;
  if (!d) return res.status(400).send("bad date");
  const dev = (await q("select device from conversations order by ended_at desc limit 1")).rows[0]?.device || "phone";
  let recap = null; try { recap = (await dayRecap(dev, d)).recap; } catch (e) { recap = `Recap failed: ${e.message}`; }
  const { rows } = await q(`select c.*, ${WHO} as who from conversations c where (c.started_at at time zone $1)::date = $2::date and c.char_count >= 20 order by c.started_at`, [TZ, d]);
  res.send(page(d, `<h2>${esc(d)}</h2>${recap ? `<div class="card" style="white-space:pre-wrap">${esc(recap)}</div>` : ""}${rows.map(convCard).join("")}`, "/"));
});

const BUCKET = { mine: "Mine", possible: "Possibly yours", others: "Mentioned by others" };
const taskItem = (t, back) => `<div class="card"><div class="t">${t.status === "done" ? "✅ " : ""}${esc(t.title)}</div>
<div class="m">${t.said_by ? `said by ${esc(t.said_by)} · ` : ""}${t.due ? "due " + esc(t.due) + " · " : ""}${t.quote ? `“${esc(t.quote)}” · ` : ""}${t.conversation_id ? `<a href="/c/${t.conversation_id}">${esc(t.ct || "conversation #" + t.conversation_id)}</a>` : "manual"}</div>
<form method="post" action="/tasks/${t.id}" class="row" style="margin-top:8px"><input type="hidden" name="back" value="${esc(back)}">
${t.bucket === "possible" ? `<button name="bucket" value="mine">✓ Yes, mine</button><button name="bucket" value="others" class="ghost">Not mine</button>` : ""}
${t.bucket === "others" ? `<button name="bucket" value="mine" class="ghost">Make it mine</button>` : ""}
${t.status === "open" && t.bucket !== "possible" ? `<button name="status" value="done" class="ghost">Done</button>` : ""}
${t.status === "done" ? `<button name="status" value="open" class="ghost">Reopen</button>` : ""}</form></div>`;

app.get("/tasks", async (req, res) => {
  const done = req.query.done === "1";
  const { rows } = await q(`select t.*, c.title as ct from tasks t left join conversations c on c.id=t.conversation_id
    where t.status = $1 order by t.created_at desc limit 300`, [done ? "done" : "open"]);
  const sec = (b) => { const r = rows.filter((t) => t.bucket === b); return r.length ? `<h2>${BUCKET[b]} · ${r.length}</h2>${r.map((t) => taskItem(t, "/tasks")).join("")}` : ""; };
  res.send(page("Tasks", `<div class="row m"><a href="/tasks?done=${done ? "0" : "1"}">${done ? "Show open" : "Show completed"}</a></div>` +
    (sec("possible") + sec("mine") + sec("others") || `<p class="m">No ${done ? "completed" : "open"} tasks.</p>`), "/tasks"));
});

app.post("/tasks/:id", async (req, res) => {
  const { status, bucket } = req.body;
  await q(`update tasks set status = coalesce($2, status), bucket = coalesce($3, bucket),
             source = case when $3 is not null then 'manual' else source end,
             completed_at = case when $2 = 'done' then now() when $2 = 'open' then null else completed_at end where id = $1`,
    [Number(req.params.id), ["open", "done"].includes(status) ? status : null, ["mine", "possible", "others"].includes(bucket) ? bucket : null]);
  res.redirect(String(req.body.back || "/tasks").startsWith("/") ? req.body.back : "/tasks");
});

app.get("/c/:id", async (req, res) => {
  const id = Number(req.params.id);
  const { rows } = await q(`select c.*, ${WHO} as who from conversations c where c.id=$1`, [id]);
  if (!rows[0]) return res.status(404).send(page("Not found", "Not found"));
  const c = rows[0];
  const tasks = (await q("select t.*, null as ct from tasks t where conversation_id=$1 order by bucket, id", [id])).rows;
  const { rows: lines } = await q(`select u.at, u.text, u.speaker_conf, u.close, u.media, u.gap_ms, u.quick_reply, u.speaker_id, ${SPEAKER_NAME("u")} as who
    from utterances u where u.conversation_id=$1 order by u.at`, [id]);
  res.send(page(c.title || `#${id}`, `<h2>${esc(fmtDateTime(c.started_at))} – ${esc(fmtTime(c.ended_at))} ${kindChip(c.kind)}</h2>
  <div class="card"><div class="t">${esc(c.title || "Not summarized yet")}</div>${c.summary ? `<p>${esc(c.summary)}</p>` : ""}
  ${(c.key_points || []).length ? `<ul>${c.key_points.map((k) => `<li>${esc(k)}</li>`).join("")}</ul>` : ""}
  <form method="post" action="/c/${id}/resummarize"><button class="ghost">Re-summarize</button></form></div>
  ${tasks.length ? `<h2>Action items</h2>${tasks.map((t) => taskItem(t, `/c/${id}`)).join("")}` : ""}
  <h2>Transcript</h2><div class="card">${lines.map((l, i) => {
    const cls = l.who === "Me" ? "me" : l.close === false || l.media ? "far" : "";
    return `<div class="line ${cls}">${esc(transcriptLine(l, i))}</div>`; }).join("")}</div>`, "/"));
});

app.post("/c/:id/resummarize", async (req, res) => {
  try { await summarizeConversation(Number(req.params.id)); } catch (e) { console.error(e); }
  res.redirect(`/c/${Number(req.params.id)}`);
});

app.get("/people", async (_req, res) => {
  const { rows } = await q(`select ${SPEAKER_NAME("u")} as who, count(*) as n, max(u.at) as last from utterances u
    where u.speaker_id is not null and not u.media group by 1 order by n desc`);
  res.send(page("People", `<h2>Voices</h2>${rows.map((r) => `<div class="card"><span class="t">${esc(r.who)}</span> <span class="m">· ${r.n} lines · last ${esc(fmtDateTime(r.last))}</span></div>`).join("") || '<p class="m">Nobody yet.</p>'}`, "/people"));
});

app.get("/search", async (req, res) => {
  const s = String(req.query.q || "").trim();
  let results = "";
  if (s) {
    const { rows } = await q(`select u.at, u.text, u.conversation_id, ${SPEAKER_NAME("u")} as who from utterances u
      where u.tsv @@ websearch_to_tsquery('english', $1) or u.text ilike '%' || $1 || '%' order by u.at desc limit 100`, [s]);
    results = rows.map((r) => `<div class="card"><div class="m">${esc(fmtDateTime(r.at))} · <a href="/c/${r.conversation_id}">#${r.conversation_id}</a> · ${esc(r.who)}</div>${esc(r.text)}</div>`).join("") || '<p class="m">No matches.</p>';
  }
  res.send(page("Search", `<form class="s" action="/search"><input name="q" value="${esc(s)}" placeholder="Search everything said…" autofocus><button>Search</button></form>${results}`, "/search"));
});

// ---------- settings ----------
app.get("/settings", async (req, res) => {
  const host = `${req.headers["x-forwarded-proto"] || "https"}://${req.headers.host}`;
  const ak = await accessKey(), dk = await deviceKey();
  const groups = [...new Set(S.DEFS.map((d) => d.group))];
  const field = async (d) => {
    const v = await S.get(d.key);
    let input;
    if (d.type === "bool") input = `<select name="${d.key}"><option value="1" ${v === "1" ? "selected" : ""}>On</option><option value="0" ${v !== "1" ? "selected" : ""}>Off</option></select>`;
    else if (d.type === "select") input = `<select name="${d.key}">${d.options.map((o) => `<option ${o === v ? "selected" : ""}>${o}</option>`).join("")}</select>`;
    else if (d.type === "number") input = `<input type="number" name="${d.key}" value="${esc(v)}" min="${d.min ?? ""}" max="${d.max ?? ""}">`;
    else if (d.type === "secret") input = `<input type="password" name="${d.key}" placeholder="${v ? "Set · " + esc(S.mask(v)) : "Not set"}" autocomplete="off">`;
    else if (d.type === "rotate") input = `<div class="row"><code>${esc(S.mask(v))}</code><button type="submit" form="rot-${d.key}" class="warn">Rotate</button></div>`;
    else input = `<input name="${d.key}" value="${esc(v)}">`;
    return `<div class="set"><div>${esc(d.label)}</div>${input}${d.help ? `<div class="h">${esc(d.help)}</div>` : ""}</div>`;
  };
  let body = `${req.query.saved ? '<p class="ok">Saved.</p>' : ""}${req.query.rotated ? `<p class="ok">New ${esc(req.query.rotated)} generated — update anything that uses it (below).</p>` : ""}
  <h2>Connections</h2><div class="card">
    <div class="m">MCP connector URL (add as a custom connector in Claude)</div><code>${esc(host)}/mcp/${esc(ak)}</code>
    <div class="m" style="margin-top:10px">Phone app · server URL</div><code>${esc(host)}</code>
    <div class="m" style="margin-top:10px">Phone app · device key</div><code>${esc(dk)}</code>
    <div class="m" style="margin-top:10px">AI summaries: ${(await aiEnabled()) ? '<span class="ok">connected</span>' : "no Anthropic key"}</div>
  </div><form method="post" action="/settings">`;
  for (const g of groups) {
    body += `<h2>${esc(g)}</h2><div class="card">`;
    for (const d of S.DEFS.filter((x) => x.group === g)) body += await field(d);
    body += `</div>`;
  }
  body += `<button>Save settings</button></form>`;
  for (const d of S.DEFS.filter((x) => x.type === "rotate"))
    body += `<form id="rot-${d.key}" method="post" action="/settings/rotate" onsubmit="return confirm('Rotate the ${esc(d.label)}? Anything using the old one stops working until updated.')"><input type="hidden" name="key" value="${d.key}"></form>`;
  const stats = (await q(`select (select count(*) from conversations) c, (select count(*) from utterances) u, (select count(*) from tasks where status='open') t,
    (select pg_size_pretty(pg_database_size(current_database()))) sz`)).rows[0];
  body += `<h2>Usage</h2><div class="card m">${stats.c} conversations · ${stats.u} lines · ${stats.t} open tasks · database ${esc(stats.sz)}</div>`;
  res.send(page("Settings", body, "/settings"));
});

app.post("/settings", async (req, res) => {
  for (const d of S.DEFS) {
    if (d.type === "rotate" || !(d.key in req.body)) continue;
    let v = String(req.body[d.key] ?? "").trim();
    if (d.type === "secret" && !v) continue;                    // blank = keep current
    if (d.type === "number") { const n = Number(v); if (!Number.isFinite(n)) continue; v = String(Math.min(d.max ?? n, Math.max(d.min ?? n, n))); }
    if (d.type === "select" && !d.options.includes(v)) continue;
    if (d.type === "bool") v = v === "1" ? "1" : "0";
    if (d.key === "tz_name") { try { new Intl.DateTimeFormat("en-US", { timeZone: v }); } catch { continue; } }
    await S.set(d.key, v);
  }
  setTZ(await S.get("tz_name"));
  res.redirect("/settings?saved=1");
});

app.post("/settings/rotate", async (req, res) => {
  const k = req.body.key;
  if (!["access_key", "device_key"].includes(k)) return res.redirect("/settings");
  const v = await S.rotate(k);
  if (k === "access_key") res.setHeader("Set-Cookie", `hk=${encodeURIComponent(v)}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=31536000`);
  res.redirect(`/settings?rotated=${k === "access_key" ? "access key" : "device key"}`);
});

const port = Number(process.env.PORT || 8080);
await migrate();
setTZ(await S.get("tz_name"));
startSummarizer();
app.listen(port, async () => console.log(`Hi1o AI server on :${port} (AI ${(await aiEnabled()) ? "on" : "off"})`));
