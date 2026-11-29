import { pool } from "./db.js";

export const CONV_GAP_MS = Number(process.env.CONV_GAP_MIN || 5) * 60_000;

/**
 * Body: {
 *   device: "pixel7pro",
 *   utterances: [{ uid, at (epoch ms), text, speakerId, speakerConf, close, distConf, levelDb, snrDb }],
 *   speakers:   [{ id, name, nameConf }],
 *   aliases:    [{ from, to }]
 * }
 * Idempotent on uid, so the phone can safely retry.
 */
export async function ingest(body) {
  const device = String(body.device || "phone").slice(0, 64);
  const utts = (Array.isArray(body.utterances) ? body.utterances : [])
    .filter((u) => u && u.uid && u.text && Number.isFinite(Number(u.at)))
    .sort((a, b) => Number(a.at) - Number(b.at));

  const client = await pool.connect();
  let inserted = 0;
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
      await client.query(
        `insert into speaker_alias(device, from_id, to_id) values ($1,$2,$3)
         on conflict (device, from_id) do update set to_id = excluded.to_id`, [device, a.from, a.to]);
    }

    for (const u of utts) {
      const exists = await client.query("select 1 from utterances where uid = $1", [String(u.uid)]);
      if (exists.rowCount) continue;
      const at = new Date(Number(u.at));
      const text = String(u.text).slice(0, 5000);

      // attach to a conversation that was active within the gap, else start a new one
      const { rows } = await client.query(
        `select id from conversations
          where device = $1 and ended_at >= $2::timestamptz - make_interval(secs => $3) and started_at <= $2::timestamptz + make_interval(secs => $3)
          order by ended_at desc limit 1`, [device, at, CONV_GAP_MS / 1000]);
      let convId;
      if (rows.length) {
        convId = rows[0].id;
        await client.query(
          `update conversations set started_at = least(started_at, $2), ended_at = greatest(ended_at, $2),
             utterance_count = utterance_count + 1, char_count = char_count + $3 where id = $1`, [convId, at, text.length]);
      } else {
        const r = await client.query(
          `insert into conversations(device, started_at, ended_at, utterance_count, char_count) values ($1,$2,$2,1,$3) returning id`,
          [device, at, text.length]);
        convId = r.rows[0].id;
      }
      await client.query(
        `insert into utterances(uid, device, at, text, speaker_id, speaker_conf, close, dist_conf, level_db, snr_db, conversation_id, media)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
        [String(u.uid), device, at, text, Number.isInteger(u.speakerId) ? u.speakerId : null, u.speakerConf ?? null,
         typeof u.close === "boolean" ? u.close : null, u.distConf ?? null, u.levelDb ?? null, u.snrDb ?? null, convId, u.media === true]);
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
  return { inserted, received: utts.length, conversations: [...touched] };
}
