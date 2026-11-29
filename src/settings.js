import crypto from "node:crypto";
import { q } from "./db.js";

/**
 * Platform settings managed from the portal. Stored in Postgres; each falls back to its
 * environment variable, then to a default. Secrets are never sent back to the browser in full.
 */
export const DEFS = [
  { key: "auto_summaries", label: "Automatic AI summaries", type: "bool", def: "1", group: "AI",
    help: "Summarize conversations automatically when they finish." },
  { key: "summary_model", label: "Summary model", type: "select", env: "SUMMARY_MODEL", def: "claude-haiku-5-5", group: "AI",
    options: ["claude-haiku-5-5", "claude-sonnet-5-5", "claude-opus-5-5"],
    help: "Haiku is ~20× cheaper than Sonnet and fine for summaries." },
  { key: "anthropic_api_key", label: "Anthropic API key", type: "secret", env: "ANTHROPIC_API_KEY", def: "", group: "AI",
    help: "Leave blank to keep the current key. Overrides the Railway variable when set." },
  { key: "summary_idle_min", label: "Summarize after quiet (minutes)", type: "number", env: "SUMMARY_IDLE_MIN", def: "3", min: 1, max: 60, group: "AI" },
  { key: "summary_refresh_min", label: "Re-summarize ongoing conversations every (minutes)", type: "number", env: "SUMMARY_REFRESH_MIN", def: "10", min: 2, max: 240, group: "AI" },
  { key: "day_recaps", label: "End-of-day recaps", type: "bool", def: "1", group: "AI" },
  { key: "owner_name", label: "Your name (used in summaries instead of \"Me\")", type: "text", def: "", group: "You" },
  { key: "tz_name", label: "Time zone", type: "text", env: "TZ_NAME", def: "America/Los_Angeles", group: "You",
    help: "IANA name, e.g. America/Los_Angeles" },
  { key: "conv_gap_min", label: "Fallback conversation gap (minutes)", type: "number", env: "CONV_GAP_MIN", def: "5", min: 1, max: 120, group: "Conversations",
    help: "Only used if the phone doesn't send its own conversation boundaries (the Hi1o app does)." },
  { key: "hide_background", label: "Hide background/TV conversations by default", type: "bool", def: "1", group: "Conversations" },
  { key: "retention_days", label: "Keep data for (days, 0 = forever)", type: "number", def: "0", min: 0, max: 3650, group: "Privacy",
    help: "Older conversations, transcripts and their tasks are deleted nightly." },
  { key: "access_key", label: "Access key (portal login + MCP URL)", type: "rotate", env: "ACCESS_KEY", def: "", group: "Keys",
    help: "Rotating changes your MCP URL — update the Claude connector afterwards." },
  { key: "device_key", label: "Device key (phone uploads)", type: "rotate", env: "DEVICE_KEY", def: "", group: "Keys",
    help: "Rotating requires entering the new key in the Hi1o app settings." },
];

let cache = null, cacheAt = 0;
async function load() {
  if (cache && Date.now() - cacheAt < 15_000) return cache;
  const { rows } = await q("select key, value from settings");
  cache = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  cacheAt = Date.now();
  return cache;
}

export async function get(key) {
  const d = DEFS.find((x) => x.key === key);
  const s = await load();
  if (s[key] != null && s[key] !== "") return s[key];
  if (d?.env && process.env[d.env]) return process.env[d.env];
  return d?.def ?? "";
}
export const getNum = async (k) => Number(await get(k));
export const getBool = async (k) => (await get(k)) === "1";

export async function set(key, value) {
  await q(`insert into settings(key, value, updated_at) values ($1,$2,now())
           on conflict (key) do update set value = excluded.value, updated_at = now()`, [key, String(value)]);
  cache = null;
}

export async function rotate(key) {
  const v = crypto.randomBytes(key === "device_key" ? 32 : 24).toString("base64url");
  await set(key, v);
  return v;
}

export function mask(v) {
  if (!v) return "";
  return v.length <= 10 ? "••••" : `${v.slice(0, 6)}••••${v.slice(-4)}`;
}
