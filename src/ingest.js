import { pool } from "./db.js";
import { getNum } from "./settings.js";

/**
 * Body: {
 *   device: "pixel-7-pro",
 *   utterances: [{ uid, at (epoch ms), text, speakerId, speakerConf, close, distConf, levelDb, snrDb, media,
 *                  convKey, convKind, convReason, gapMs, quickReply }],
 *   speakers:   [{ id, name, nameConf, owner }],     // id 0 is the phone's owner ("Me")
 *   aliases:    [{ from, to }],                       // merged voices
 *   corrections:[{ uid, speakerId, speakerConf }]     // "This was me" / "Not me" and re-checks
 * }
 * The phone decides conversation boundaries (convKey); if it doesn't send one, a time-gap fallback is used.
 * Idempotent on uid, so the phone can safely retry.
 */
export async function ingest(body) {
  const device = String(body.device || "phone").slice(0, 64);
  const utts = (Array.isArray(body.utterances) ? body.utterances : [])
    .filter((u) => u && u.uid && u.text && Number.isFinite(Number(u.at)))
    .sort((a, b) => Number(a.at) - Number(b.at));
  const gapSec = (await getNum("conv_gap_min")) * 60;

  const client = await pool.connect();
  let inserted = 0, corrected = 0;
  const touched = new Set();
  try {
    await client.query("begin");

    for (const s of body.speakers || []) {
      if (!Number.isInteger(s.id)) continue;
      await client.query(
        `insert into speakers(device, speaker_id, name, name_conf, last_seen) values ($1,$2,$3,$4,now())
         on conflict (device, speaker_id) do update set name = excluded.name, name_conf = excluded.name_conf, last_seen = now()`,
        [device, s.id, s.name || null, s.nameConf ?? null]);
    }
    for (const a of body.aliases || []) {
      if (!Number.isInteger(a.from) || !Number.isInteger(a.to)) continue;
      const r = await client.query(
        `insert into speaker_alias(device, from_id, to_id) values ($1,$2,$3)
         on conflict (device, from_id) do update set to_id = excluded.to_id
         where speaker_alias.to_id is distinct from excluded.to_id returning from_id`, [device, a.from, a.to]);
      if (r.rowCount) {
        // a merge changes who said what: re-summarize conversations involving that voice
        const c = await client.query(
          `update conversations set summarized_count = 0 where id in (select distinct conversation_id from utterances where device=$1 and speaker_id=$2) returning id`,
          [device, a.from]);
        c.rows.forEach((x) => touched.add(x.id));
      }
    }

    for (const c of body.corrections || []) {
      if (!c?.uid || !Number.isInteger(c.speakerId)) continue;
      const r = await client.query(
        "update utterances set speaker_id=$2, speaker_conf=$3 where uid=$1 returning conversation_id", [String(c.uid), c.speakerId, c.speakerConf ?? null]);
      if (r.rowCount) {
        corrected++;
        await client.query("update conversations set summarized_count = 0 where id=$1", [r.rows[0].conversation_id]);
        touched.add(r.rows[0].conversation_id);
      }
    }

    for (const u of utts) {
      const exists = await client.query("select 1 from utterances where uid = $1", [String(u.uid)]);
      if (exists.rowCount) continue;
      const at = new Date(Number(u.at));
      const text = String(u.text).slice(0, 5000);
      const key = u.convKey ? String(u.convKey).slice(0, 80) : null;

      let convId;
      if (key) {
        const { rows } = await client.query("select id from conversations where device=$1 and conv_key=$2", [device, key]);
        if (rows.length) convId = rows[0].id;
        else {
          const r = await client.query(
            `insert into conversations(device, conv_key, kind, end_reason, started_at, ended_at, utterance_count, char_count)
             values ($1,$2,$3,$4,$5,$5,0,0) returning id`, [device, key, u.convKind || null, u.convReason || null, at]);
          convId = r.rows[0].id;
        }
      } else {
        const { rows } = await client.query(
          `select id from conversations
            where device = $1 and conv_key is null and ended_at >= $2::timestamptz - make_interval(secs => $3)
              and started_at <= $2::timestamptz + make_interval(secs => $3)
            order by ended_at desc limit 1`, [device, at, gapSec]);
        if (rows.length) convId = rows[0].id;
        else {
          const r = await client.query(
            `insert into conversations(device, started_at, ended_at, utterance_count, char_count) values ($1,$2,$2,0,0) returning id`, [device, at]);
          convId = r.rows[0].id;
        }
      }
      await client.query(
        `update conversations set started_at = least(started_at, $2), ended_at = greatest(ended_at, $2),
           utterance_count = utterance_count + 1, char_count = char_count + $3,
           kind = coalesce($4, kind) where id = $1`, [convId, at, text.length, u.convKind || null]);
      await client.query(
        `insert into utterances(uid, device, at, text, speaker_id, speaker_conf, close, dist_conf, level_db, snr_db,
                                conversation_id, media, gap_ms, quick_reply)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
        [String(u.uid), device, at, text, Number.isInteger(u.speakerId) ? u.speakerId : null, u.speakerConf ?? null,
         typeof u.close === "boolean" ? u.close : null, u.distConf ?? null, u.levelDb ?? null, u.snrDb ?? null, convId,
         u.media === true, Number.isFinite(u.gapMs) && u.gapMs >= 0 ? Math.round(u.gapMs) : null, u.quickReply === true]);
      inserted++;
      touched.add(convId);
    }
    await client.query("commit");
  } catch (e) {
    await client.query("rollback");
    throw e;
  } finally {
    client.release();
  }
  // names the AI review is confident about go back to the phone so both agree
  const { rows: names } = await pool.query(
    "select speaker_id as id, ai_name as name, ai_conf as conf from speakers where device=$1 and ai_conf >= 0.8 and speaker_id <> 0", [device]);
  return { inserted, corrected, received: utts.length, conversations: [...touched], names };
}
