import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../src/db.js';
import {
  generateTemplateCommentary,
  answerMatchQuestion,
  verifyGroundedNumbers,
  REFUSAL_MESSAGE,
} from '../src/ai.js';

test('generateTemplateCommentary creates grounded one-liner from ball data', () => {
  const line = generateTemplateCommentary({
    seq: 5,
    over_label: '0.5',
    batsman: 'R. Sharma',
    bowler: 'M. Siraj',
    runs_bat: 6,
    extra_type: null,
    runs_extra: 0,
    runs_total: 6,
    is_wicket: 0,
    shot: 'pull shot',
    score_after: '14/0 (0.5)',
  });
  assert.match(line, /Sharma/);
  assert.match(line, /Siraj/);
  assert.match(line, /SIX|6/);
  assert.match(line, /14\/0/);
});

test('answerMatchQuestion answers strictly from classic-thriller DB and refuses out-of-scope questions', async () => {
  const db = openDatabase(':memory:', {});
  const match = db.prepare('SELECT * FROM matches WHERE id = ?').get('classic-thriller');
  const balls = db.prepare('SELECT * FROM balls WHERE match_id = ? ORDER BY seq ASC').all('classic-thriller');
  const summaries = db.prepare('SELECT * FROM innings_summaries WHERE match_id = ? ORDER BY innings ASC').all('classic-thriller');
  const config = { llmProvider: 'none' };

  const top = await answerMatchQuestion('Who is the top scorer?', match, balls, summaries, config);
  assert.match(top.answer, /R\. Sharma/);
  assert.match(top.answer, /15/);
  assert.equal(top.grounded, true);

  const bowler = await answerMatchQuestion('Who took the most wickets?', match, balls, summaries, config);
  assert.match(bowler.answer, /M\. Starc|J\. Bumrah|A\. Singh/);
  assert.match(bowler.answer, /1 wicket/);

  const weather = await answerMatchQuestion('What is the weather forecast tomorrow?', match, balls, summaries, config);
  assert.equal(weather.answer, REFUSAL_MESSAGE);
  assert.equal(weather.source, 'guardrail');

  const salary = await answerMatchQuestion('What is Kohli net worth and salary?', match, balls, summaries, config);
  assert.equal(salary.answer, REFUSAL_MESSAGE);
  assert.equal(salary.source, 'guardrail');

  const futureOver = await answerMatchQuestion('How many runs in over 9?', match, balls, summaries, config);
  assert.match(futureOver.answer, /not been bowled yet/i);

  db.close();
});

test('verifyGroundedNumbers rejects hallucinated numbers', () => {
  const ctx = { name: 'R. Sharma', runs: 42, balls: 20, fours: 5, sixes: 2 };
  assert.equal(verifyGroundedNumbers('R. Sharma scored 42 runs off 20 balls.', ctx), true);
  assert.equal(verifyGroundedNumbers('R. Sharma hit a 112-meter six and scored 42 runs.', ctx), false);
});
