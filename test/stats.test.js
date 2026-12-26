import test from 'node:test';
import assert from 'node:assert/strict';
import { formatOvers, computeRunRate, computeBucket, computeInningsStats } from '../src/stats.js';

test('formatOvers counts only legal deliveries', () => {
  assert.equal(formatOvers(0), '0.0');
  assert.equal(formatOvers(1), '0.1');
  assert.equal(formatOvers(5), '0.5');
  assert.equal(formatOvers(6), '1.0');
  assert.equal(formatOvers(19), '3.1');
  assert.equal(formatOvers(60), '10.0');
});

test('computeRunRate handles zero legal balls and rounds accurately', () => {
  assert.equal(computeRunRate(5, 0), 0);
  assert.equal(computeRunRate(12, 6), 12);
  assert.equal(computeRunRate(10, 4), 15);
  assert.equal(computeRunRate(25, 12), 12.5);
});

test('computeBucket maps runs into 0-5, 6-10, 11+', () => {
  assert.equal(computeBucket(0), '0-5');
  assert.equal(computeBucket(5), '0-5');
  assert.equal(computeBucket(6), '6-10');
  assert.equal(computeBucket(10), '6-10');
  assert.equal(computeBucket(11), '11+');
  assert.equal(computeBucket(36), '11+');
});

test('computeInningsStats handles wides, no-balls, byes, leg-byes, wickets, and run rate', () => {
  const balls = [
    // Legal ball 1: 4 off bat
    { seq: 1, innings: 1, over_num: 1, ball_in_over: 1, over_label: '0.1', batsman: 'A', non_striker: 'B', bowler: 'X', runs_bat: 4, extra_type: null, runs_extra: 0, runs_total: 4, is_legal: 1, is_wicket: 0 },
    // Wide (NOT legal, NOT ball faced by batter, charged to bowler)
    { seq: 2, innings: 1, over_num: 1, ball_in_over: 1, over_label: '0.1', batsman: 'A', non_striker: 'B', bowler: 'X', runs_bat: 0, extra_type: 'wide', runs_extra: 1, runs_total: 1, is_legal: 0, is_wicket: 0 },
    // No-ball + 2 bat runs (NOT legal, IS ball faced by batter)
    { seq: 3, innings: 1, over_num: 1, ball_in_over: 1, over_label: '0.1', batsman: 'A', non_striker: 'B', bowler: 'X', runs_bat: 2, extra_type: 'noball', runs_extra: 1, runs_total: 3, is_legal: 0, is_wicket: 0 },
    // Legal ball 2: leg-bye 1 (IS legal, NOT charged to bowler)
    { seq: 4, innings: 1, over_num: 1, ball_in_over: 2, over_label: '0.2', batsman: 'A', non_striker: 'B', bowler: 'X', runs_bat: 0, extra_type: 'legbye', runs_extra: 1, runs_total: 1, is_legal: 1, is_wicket: 0 },
    // Legal ball 3: run out (counts as team wicket, NOT bowler wicket)
    { seq: 5, innings: 1, over_num: 1, ball_in_over: 3, over_label: '0.3', batsman: 'B', non_striker: 'A', bowler: 'X', runs_bat: 0, extra_type: null, runs_extra: 0, runs_total: 0, is_legal: 1, is_wicket: 1, wicket_type: 'run out', dismissed_batter: 'B' },
    // Legal ball 4: caught (counts as bowler wicket)
    { seq: 6, innings: 1, over_num: 1, ball_in_over: 4, over_label: '0.4', batsman: 'C', non_striker: 'A', bowler: 'X', runs_bat: 0, extra_type: null, runs_extra: 0, runs_total: 0, is_legal: 1, is_wicket: 1, wicket_type: 'caught', dismissed_batter: 'C' },
  ];

  const stats = computeInningsStats(balls, { innings: 1, battingTeam: 'T1', bowlingTeam: 'T2', oversPerInnings: 10 });
  assert.equal(stats.runs, 9);
  assert.equal(stats.wickets, 2);
  assert.equal(stats.legalBalls, 4);
  assert.equal(stats.overs, '0.4');
  assert.equal(stats.runRate, 13.5);
  assert.equal(stats.extras.total, 3);
  assert.equal(stats.extras.wide, 1);
  assert.equal(stats.extras.noball, 1);
  assert.equal(stats.extras.legbye, 1);

  const batterA = stats.batting.find((b) => b.name === 'A');
  assert.equal(batterA.runs, 6);
  assert.equal(batterA.balls, 3); // 4, nb+2, lb (wide excluded)

  const bowlerX = stats.bowling.find((bw) => bw.name === 'X');
  assert.equal(bowlerX.legalBalls, 4);
  assert.equal(bowlerX.overs, '0.4');
  assert.equal(bowlerX.runs, 8); // leg-bye excluded
  assert.equal(bowlerX.wickets, 1); // run out excluded
});
