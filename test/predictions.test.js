import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../src/db.js';
import { scoreBucket, placePrediction, scoreCompletedOver, getLeaderboard } from '../src/predictions.js';
import { hashPassword } from '../src/auth.js';

function setupDb() {
  const db = openDatabase(':memory:', {});
  db.prepare('INSERT INTO users (email, name, password_hash, role) VALUES (?, ?, ?, ?)').run('a@test.com', 'Alice', hashPassword('secret123'), 'fan');
  db.prepare('INSERT INTO users (email, name, password_hash, role) VALUES (?, ?, ?, ?)').run('b@test.com', 'Bob', hashPassword('secret123'), 'fan');
  db.prepare('INSERT INTO users (email, name, password_hash, role) VALUES (?, ?, ?, ?)').run('c@test.com', 'Charlie', hashPassword('secret123'), 'fan');
  return db;
}

test('scoreBucket awards 10 for exact, 3 for adjacent, 0 otherwise', () => {
  assert.equal(scoreBucket('0-5', '0-5'), 10);
  assert.equal(scoreBucket('6-10', '6-10'), 10);
  assert.equal(scoreBucket('11+', '11+'), 10);
  assert.equal(scoreBucket('0-5', '6-10'), 3);
  assert.equal(scoreBucket('6-10', '0-5'), 3);
  assert.equal(scoreBucket('6-10', '11+'), 3);
  assert.equal(scoreBucket('11+', '6-10'), 3);
  assert.equal(scoreBucket('0-5', '11+'), 0);
  assert.equal(scoreBucket('11+', '0-5'), 0);
});

test('predictions prevent duplicates, lock once over starts, and score accurately on leaderboard', () => {
  const db = setupDb();
  const alice = db.prepare('SELECT id FROM users WHERE email = ?').get('a@test.com').id;
  const bob = db.prepare('SELECT id FROM users WHERE email = ?').get('b@test.com').id;
  const charlie = db.prepare('SELECT id FROM users WHERE email = ?').get('c@test.com').id;

  // Before over 1 starts: everyone can predict
  placePrediction(db, { matchId: 'demo', userId: alice, innings: 1, over: 1, bucket: '6-10' });
  placePrediction(db, { matchId: 'demo', userId: bob, innings: 1, over: 1, bucket: '11+' });
  placePrediction(db, { matchId: 'demo', userId: charlie, innings: 1, over: 1, bucket: '0-5' });

  // Double prediction for same fan/over -> 409
  assert.throws(
    () => placePrediction(db, { matchId: 'demo', userId: alice, innings: 1, over: 1, bucket: '0-5' }),
    (err) => err.status === 409
  );

  // Invalid bucket -> 400
  assert.throws(
    () => placePrediction(db, { matchId: 'demo', userId: alice, innings: 1, over: 2, bucket: '12-20' }),
    (err) => err.status === 400
  );

  // Start over 1 (add 1 ball) -> locks over 1
  db.prepare(`
    INSERT INTO balls (match_id, round, seq, innings, over_num, ball_in_over, over_label, batsman, non_striker, bowler, runs_bat, runs_extra, runs_total, is_legal, is_wicket, score_after, commentary)
    VALUES ('demo', 1, 1, 1, 1, 1, '0.1', 'A', 'B', 'X', 4, 0, 4, 1, 0, '4/0 (0.1)', 'four')
  `).run();

  assert.throws(
    () => placePrediction(db, { matchId: 'demo', userId: alice, innings: 1, over: 1, bucket: '6-10' }),
    (err) => err.status === 409
  );

  // Add remaining 5 runs (total 9 -> bucket 6-10)
  db.prepare(`
    INSERT INTO balls (match_id, round, seq, innings, over_num, ball_in_over, over_label, batsman, non_striker, bowler, runs_bat, runs_extra, runs_total, is_legal, is_wicket, score_after, commentary)
    VALUES ('demo', 1, 2, 1, 1, 6, '1.0', 'A', 'B', 'X', 5, 0, 5, 1, 0, '9/0 (1.0)', 'five')
  `).run();

  const scored = scoreCompletedOver(db, { matchId: 'demo', round: 1, innings: 1, overNum: 1 });
  assert.equal(scored.length, 3);

  const lb = getLeaderboard(db, 'demo');
  assert.equal(lb[0].name, 'Alice');
  assert.equal(lb[0].points, 10);
  assert.equal(lb[0].exactHits, 1);
  // Bob (11+) and Charlie (0-5) are both adjacent to 6-10 -> 3 pts each
  assert.equal(lb[1].points, 3);
  assert.equal(lb[2].points, 3);
  db.close();
});
