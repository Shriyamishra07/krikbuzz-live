import { HttpError } from './auth.js';
import { computeBucket } from './stats.js';

export const BUCKETS = ['0-5', '6-10', '11+'];

export function scoreBucket(predictedBucket, actualBucket) {
  const predIdx = BUCKETS.indexOf(predictedBucket);
  const actualIdx = BUCKETS.indexOf(actualBucket);
  if (predIdx === -1 || actualIdx === -1) return 0;
  const diff = Math.abs(predIdx - actualIdx);
  if (diff === 0) return 10;
  if (diff === 1) return 3;
  return 0;
}

export function placePrediction(db, { matchId, userId, innings, over, bucket }) {
  const match = db.prepare('SELECT * FROM matches WHERE id = ?').get(matchId);
  if (!match) {
    throw new HttpError(404, `Match '${matchId}' not found.`);
  }

  const innNum = Number(innings);
  const overNum = Number(over);
  if (![1, 2].includes(innNum)) {
    throw new HttpError(400, 'Field "innings" must be 1 or 2.');
  }
  if (!Number.isInteger(overNum) || overNum < 1 || overNum > match.overs_per_innings) {
    throw new HttpError(400, `Field "over" must be an integer between 1 and ${match.overs_per_innings}.`);
  }
  if (!BUCKETS.includes(bucket)) {
    throw new HttpError(400, 'Field "bucket" must be one of "0-5", "6-10", or "11+".');
  }

  const round = match.current_round ?? 1;

  // Enforce lock: once the over has started (or innings/match has passed it), reject!
  if (match.status === 'completed') {
    throw new HttpError(409, 'This match is already completed. Predictions are closed.');
  }
  if (match.current_innings > innNum) {
    throw new HttpError(409, `Innings ${innNum} is already completed. Predictions are locked.`);
  }

  const started = db
    .prepare('SELECT 1 FROM balls WHERE match_id = ? AND round = ? AND innings = ? AND over_num >= ? LIMIT 1')
    .get(matchId, round, innNum, overNum);

  if (started) {
    throw new HttpError(409, `Over ${overNum} of innings ${innNum} has already started. Predictions are locked.`);
  }

  // Enforce one prediction per fan per over (also backed by UNIQUE constraint)
  const existing = db
    .prepare('SELECT id FROM predictions WHERE match_id = ? AND round = ? AND user_id = ? AND innings = ? AND over_num = ?')
    .get(matchId, round, userId, innNum, overNum);

  if (existing) {
    throw new HttpError(409, `You have already submitted a prediction for innings ${innNum}, over ${overNum}.`);
  }

  try {
    const info = db
      .prepare(`
        INSERT INTO predictions (match_id, round, user_id, innings, over_num, bucket, status)
        VALUES (?, ?, ?, ?, ?, ?, 'pending')
      `)
      .run(matchId, round, userId, innNum, overNum, bucket);

    return {
      id: Number(info.lastInsertRowid),
      matchId,
      round,
      userId,
      innings: innNum,
      over: overNum,
      bucket,
      status: 'pending',
      points: null,
      actualRuns: null,
      actualBucket: null,
    };
  } catch (err) {
    if (String(err.message).includes('UNIQUE')) {
      throw new HttpError(409, `You have already submitted a prediction for innings ${innNum}, over ${overNum}.`);
    }
    throw err;
  }
}

export function scoreCompletedOver(db, { matchId, round, innings, overNum }) {
  const pending = db
    .prepare(`
      SELECT id, user_id, bucket FROM predictions
      WHERE match_id = ? AND round = ? AND innings = ? AND over_num = ? AND status = 'pending'
    `)
    .all(matchId, round, innings, overNum);

  if (pending.length === 0) return [];

  const agg = db
    .prepare(`
      SELECT COALESCE(SUM(runs_total), 0) AS total_runs
      FROM balls
      WHERE match_id = ? AND round = ? AND innings = ? AND over_num = ?
    `)
    .get(matchId, round, innings, overNum);

  const actualRuns = Number(agg?.total_runs ?? 0);
  const actualBucket = computeBucket(actualRuns);
  const now = new Date().toISOString();

  const updateStmt = db.prepare(`
    UPDATE predictions
    SET status = 'scored', actual_runs = ?, actual_bucket = ?, points = ?, scored_at = ?
    WHERE id = ?
  `);

  const scored = [];
  db.exec('BEGIN');
  try {
    for (const p of pending) {
      const pts = scoreBucket(p.bucket, actualBucket);
      updateStmt.run(actualRuns, actualBucket, pts, now, p.id);
      scored.push({
        id: p.id,
        userId: p.user_id,
        innings,
        over: overNum,
        predictedBucket: p.bucket,
        actualRuns,
        actualBucket,
        points: pts,
      });
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  return scored;
}

export function getLeaderboard(db, matchId, limit = 25) {
  const rows = db
    .prepare(`
      SELECT
        u.id AS user_id,
        u.name AS name,
        COALESCE(SUM(CASE WHEN p.status = 'scored' THEN p.points ELSE 0 END), 0) AS points,
        SUM(CASE WHEN p.status = 'scored' AND p.points = 10 THEN 1 ELSE 0 END) AS exact_hits,
        SUM(CASE WHEN p.status = 'scored' AND p.points = 3 THEN 1 ELSE 0 END) AS adjacent_hits,
        COUNT(p.id) AS total_predictions
      FROM predictions p
      JOIN users u ON u.id = p.user_id
      WHERE p.match_id = ?
      GROUP BY u.id, u.name
      ORDER BY points DESC, exact_hits DESC, adjacent_hits DESC, u.id ASC
      LIMIT ?
    `)
    .all(matchId, limit);

  return rows.map((row, idx) => ({
    rank: idx + 1,
    userId: row.user_id,
    name: row.name,
    points: Number(row.points || 0),
    exactHits: Number(row.exact_hits || 0),
    adjacentHits: Number(row.adjacent_hits || 0),
    totalPredictions: Number(row.total_predictions || 0),
  }));
}

export function getUserPredictions(db, matchId, userId, round = null) {
  const rows = round != null
    ? db.prepare(`
        SELECT id, round, innings, over_num, bucket, status, actual_runs, actual_bucket, points, created_at, scored_at
        FROM predictions
        WHERE match_id = ? AND user_id = ? AND round = ?
        ORDER BY innings DESC, over_num DESC
      `).all(matchId, userId, round)
    : db.prepare(`
        SELECT id, round, innings, over_num, bucket, status, actual_runs, actual_bucket, points, created_at, scored_at
        FROM predictions
        WHERE match_id = ? AND user_id = ?
        ORDER BY round DESC, innings DESC, over_num DESC
        LIMIT 30
      `).all(matchId, userId);

  return rows.map((r) => ({
    id: r.id,
    round: r.round,
    innings: r.innings,
    over: r.over_num,
    bucket: r.bucket,
    status: r.status,
    actualRuns: r.actual_runs,
    actualBucket: r.actual_bucket,
    points: r.points,
    createdAt: r.created_at,
    scoredAt: r.scored_at,
  }));
}
