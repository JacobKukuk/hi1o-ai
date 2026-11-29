import pg from "pg";

export const TZ = process.env.TZ_NAME || "America/Los_Angeles";
export const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL?.includes("railway.internal") ? false : (process.env.PGSSL === "1" ? { rejectUnauthorized: false } : false),
  max: 8,
});

export const q = (text, params) => pool.query(text, params);

export async function migrate() {
  await q(`
  create table if not exists conversations(
    id bigserial primary key,
    device text not null,
    started_at timestamptz not null,
    ended_at timestamptz not null,
    utterance_count int not null default 0,
    char_count int not null default 0,
    title text,
    summary text,
    key_points jsonb,
    topics jsonb,
    people jsonb,
    meaningful boolean,
    summarized_at timestamptz,
    summarized_count int not null default 0,
    summary_error text
  );
  create index if not exists conv_device_time on conversations(device, ended_at desc);

  create table if not exists utterances(
    uid text primary key,
    device text not null,
    at timestamptz not null,
    text text not null,
    speaker_id int,
    speaker_conf real,
    close boolean,
    dist_conf real,
    level_db real,
    snr_db real,
    conversation_id bigint references conversations(id) on delete cascade,
    created_at timestamptz not null default now(),
    tsv tsvector generated always as (to_tsvector('english', text)) stored
  );
  alter table utterances add column if not exists media boolean not null default false;
  create index if not exists utt_tsv on utterances using gin(tsv);
  create index if not exists utt_device_at on utterances(device, at);
  create index if not exists utt_conv on utterances(conversation_id, at);

  create table if not exists speakers(
    device text not null,
    speaker_id int not null,
    name text,
    name_conf real,
    last_seen timestamptz,
    primary key(device, speaker_id)
  );
  create table if not exists speaker_alias(
    device text not null,
    from_id int not null,
    to_id int not null,
    primary key(device, from_id)
  );

  create table if not exists tasks(
    id bigserial primary key,
    conversation_id bigint references conversations(id) on delete set null,
    title text not null,
    owner text,
    due text,
    source text not null default 'ai',
    status text not null default 'open',
    created_at timestamptz not null default now(),
    completed_at timestamptz
  );
  create index if not exists tasks_status on tasks(status, created_at desc);

  create table if not exists day_recaps(
    device text not null,
    day date not null,
    recap text not null,
    conv_count int not null,
    created_at timestamptz not null default now(),
    primary key(device, day)
  );
  `);
}

/** SQL expression for a person's display name (resolves merged ids). */
export const SPEAKER_NAME = (alias = "u") => `
  coalesce(
    (select s.name from speakers s
      where s.device = ${alias}.device
        and s.speaker_id = coalesce((select a.to_id from speaker_alias a where a.device = ${alias}.device and a.from_id = ${alias}.speaker_id), ${alias}.speaker_id)),
    case when ${alias}.speaker_id is null or ${alias}.speaker_id < 0 then 'Unknown'
         else 'Person ' || coalesce((select a.to_id from speaker_alias a where a.device = ${alias}.device and a.from_id = ${alias}.speaker_id), ${alias}.speaker_id) end)`;

export function fmtTime(d) {
  return new Date(d).toLocaleString("en-US", { timeZone: TZ, hour: "numeric", minute: "2-digit", second: "2-digit" });
}
export function fmtDateTime(d) {
  return new Date(d).toLocaleString("en-US", { timeZone: TZ, weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}
export function todayLocal() {
  return new Date().toLocaleDateString("en-CA", { timeZone: TZ });
}

/** Transcript lines for a conversation, readable by humans and models. */
export async function transcript(convId) {
  const { rows } = await q(
    `select u.at, u.text, u.speaker_conf, u.close, u.dist_conf, u.media, ${SPEAKER_NAME("u")} as who
       from utterances u where u.conversation_id = $1 order by u.at`, [convId]);
  return rows.map((r) => {
    const unsure = r.speaker_conf != null && r.speaker_conf < 0.6 ? "?" : "";
    const dist = r.media ? " (media/TV)" : r.close == null ? "" : r.close ? " (close)" : " (distant)";
    return `[${fmtTime(r.at)}] ${r.who}${unsure}${dist}: ${r.text}`;
  });
}
