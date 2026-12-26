import { computeInningsStats, computeMatchScoreboard, formatOvers } from './stats.js';
import { generateTemplateCommentary, generateAICommentary, generateInningsSummary } from './ai.js';
import { scoreCompletedOver, getLeaderboard } from './predictions.js';

const SQUADS = {
  'Mumbai Mavericks': {
    batters: [
      'R. Sharma', 'I. Kishan', 'S. Yadav', 'T. Varma', 'H. Pandya',
      'T. David', 'N. Dhir', 'P. Chawla', 'J. Bumrah', 'G. Coetzee', 'A. Madhwal',
    ],
    bowlers: ['J. Bumrah', 'H. Pandya', 'G. Coetzee', 'P. Chawla', 'A. Madhwal'],
  },
  'Bengaluru Blazers': {
    batters: [
      'V. Kohli', 'F. du Plessis', 'R. Patidar', 'G. Maxwell', 'C. Green',
      'D. Karthik', 'M. Lomror', 'K. Sharma', 'M. Siraj', 'L. Ferguson', 'Y. Dayal',
    ],
    bowlers: ['M. Siraj', 'L. Ferguson', 'G. Maxwell', 'Y. Dayal', 'K. Sharma'],
  },
};

const DEFAULT_SQUAD = {
  batters: ['Batter 1', 'Batter 2', 'Batter 3', 'Batter 4', 'Batter 5', 'Batter 6', 'Batter 7', 'Batter 8', 'Batter 9', 'Batter 10', 'Batter 11'],
  bowlers: ['Bowler 1', 'Bowler 2', 'Bowler 3', 'Bowler 4', 'Bowler 5'],
};

const SHOTS_BY_RUN = {
  0: ['defensive block', 'solid leave', 'beaten outside off', 'mistimed tap', 'watchful push'],
  1: ['flick to square leg', 'push to cover', 'cut to deep point', 'nudge to mid-on', 'glide to third man'],
  2: ['clip through mid-wicket', 'drive into the gap', 'placed pull', 'crisp punch past point'],
  3: ['timed cover drive', 'placement past long-off'],
  4: ['cover drive', 'pull shot', 'square cut', 'straight drive', 'loft over mid-off', 'ramp shot'],
  6: ['lofted straight drive', 'slogged pull', 'helicopter whip', 'inside-out loft', 'pick-up flick'],
};

const WICKET_TYPES = ['caught', 'caught', 'bowled', 'lbw', 'caught', 'run out', 'stumped'];

function randomItem(arr) {
  return arr[Math.floor(Math.random() * arr.length)];
}

function getSquad(teamName) {
  return SQUADS[teamName] || DEFAULT_SQUAD;
}

function sampleOutcome() {
  const r = Math.random();
  if (r < 0.04) return { extraType: 'wide', runsBat: 0, runsExtra: 1, isLegal: false, isWicket: false };
  if (r < 0.065) return { extraType: 'noball', runsBat: Math.random() < 0.5 ? 1 : 0, runsExtra: 1, isLegal: false, isWicket: false };
  if (r < 0.085) return { extraType: 'legbye', runsBat: 0, runsExtra: 1, isLegal: true, isWicket: false };
  if (r < 0.14) return { extraType: null, runsBat: 0, runsExtra: 0, isLegal: true, isWicket: true, wicketType: randomItem(WICKET_TYPES) };
  if (r < 0.34) return { extraType: null, runsBat: 0, runsExtra: 0, isLegal: true, isWicket: false };
  if (r < 0.62) return { extraType: null, runsBat: 1, runsExtra: 0, isLegal: true, isWicket: false };
  if (r < 0.74) return { extraType: null, runsBat: 2, runsExtra: 0, isLegal: true, isWicket: false };
  if (r < 0.88) return { extraType: null, runsBat: 4, runsExtra: 0, isLegal: true, isWicket: false };
  return { extraType: null, runsBat: 6, runsExtra: 0, isLegal: true, isWicket: false };
}

export class MatchSimulator {
  constructor({ db, config, onEvent }) {
    this.db = db;
    this.config = config;
    this.onEvent = onEvent || (() => {});
    this.timer = null;
    this.isRunning = false;
    this.nextActionAt = 0;
    this.pendingPhase = null; // 'innings_2' | 'new_round' | null
    this.matchStates = new Map(); // in-memory striker/nonStriker tracker, reconstructed from DB on demand
  }

  start() {
    if (this.isRunning || !this.config.simulatorEnabled) return;
    this.isRunning = true;
    const interval = Math.max(500, this.config.simulatorIntervalMs || 2500);
    this.scheduleNext(interval);
  }

  stop() {
    this.isRunning = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  scheduleNext(delayMs) {
    if (!this.isRunning) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(async () => {
      try {
        await this.tick('demo');
      } catch (err) {
        console.error('[simulator] tick error:', err.message);
      } finally {
        if (this.isRunning) {
          const nextDelay = this.nextActionAt > Date.now()
            ? Math.max(250, this.nextActionAt - Date.now())
            : Math.max(500, this.config.simulatorIntervalMs || 2500);
          this.nextActionAt = 0;
          this.scheduleNext(nextDelay);
        }
      }
    }, delayMs);
    if (typeof this.timer.unref === 'function') this.timer.unref();
  }

  getCreaseState(match, roundBalls, innings) {
    const key = `${match.id}:${match.current_round}:${innings}`;
    const cached = this.matchStates.get(key);
    if (cached) return cached;

    const battingTeam = innings === 1 ? match.team_a : match.team_b;
    const bowlingTeam = innings === 1 ? match.team_b : match.team_a;
    const batSquad = getSquad(battingTeam).batters;
    const bowlSquad = getSquad(bowlingTeam).bowlers;

    const innBalls = roundBalls.filter((b) => b.innings === innings);
    if (innBalls.length === 0) {
      const state = {
        striker: batSquad[0],
        nonStriker: batSquad[1],
        nextBatterIdx: 2,
        bowler: bowlSquad[0],
      };
      this.matchStates.set(key, state);
      return state;
    }

    const outSet = new Set();
    let striker = batSquad[0];
    let nonStriker = batSquad[1];
    let nextBatterIdx = 2;

    for (const b of innBalls) {
      striker = b.batsman;
      nonStriker = b.non_striker;
      if (b.is_wicket) {
        const dismissed = b.dismissed_batter || b.batsman;
        outSet.add(dismissed);
        while (nextBatterIdx < batSquad.length && outSet.has(batSquad[nextBatterIdx])) {
          nextBatterIdx += 1;
        }
        const replacement = batSquad[nextBatterIdx] || `Batter ${nextBatterIdx + 1}`;
        nextBatterIdx += 1;
        if (dismissed === striker) striker = replacement;
        else nonStriker = replacement;
      } else if (b.extra_type !== 'wide' && (b.runs_bat % 2 === 1)) {
        [striker, nonStriker] = [nonStriker, striker];
      } else if ((b.extra_type === 'bye' || b.extra_type === 'legbye') && (b.runs_extra % 2 === 1)) {
        [striker, nonStriker] = [nonStriker, striker];
      }
      if (b.is_legal && b.ball_in_over === 6) {
        [striker, nonStriker] = [nonStriker, striker];
      }
    }

    const legalCount = innBalls.filter((b) => b.is_legal).length;
    const currentOverIdx = Math.floor(legalCount / 6);
    const bowler = bowlSquad[currentOverIdx % bowlSquad.length];

    const state = { striker, nonStriker, nextBatterIdx, bowler };
    this.matchStates.set(key, state);
    return state;
  }

  async tick(matchId) {
    const match = this.db.prepare('SELECT * FROM matches WHERE id = ?').get(matchId);
    if (!match) return null;

    if (match.status === 'innings_break') {
      return this.startSecondInnings(matchId);
    }
    if (match.status === 'completed' && match.is_demo) {
      return this.startNextRound(matchId);
    }
    return this.step(matchId);
  }

  startSecondInnings(matchId) {
    const match = this.db.prepare('SELECT * FROM matches WHERE id = ?').get(matchId);
    if (!match) return null;
    const roundBalls = this.db
      .prepare('SELECT * FROM balls WHERE match_id = ? AND round = ? ORDER BY seq ASC')
      .all(matchId, match.current_round);
    const inn1 = computeInningsStats(roundBalls, {
      innings: 1,
      battingTeam: match.team_a,
      bowlingTeam: match.team_b,
      oversPerInnings: match.overs_per_innings,
    });
    const target = inn1.runs + 1;
    this.db.prepare(`
      UPDATE matches
      SET status = 'live', current_innings = 2, batting_team = ?, bowling_team = ?, target = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      WHERE id = ?
    `).run(match.team_b, match.team_a, target, matchId);

    this.matchStates.delete(`${matchId}:${match.current_round}:2`);
    const updated = this.db.prepare('SELECT * FROM matches WHERE id = ?').get(matchId);
    const allBalls = this.db.prepare('SELECT * FROM balls WHERE match_id = ? ORDER BY seq ASC').all(matchId);
    const summaries = this.db.prepare('SELECT * FROM innings_summaries WHERE match_id = ? ORDER BY innings ASC').all(matchId);
    const scoreboard = computeMatchScoreboard(updated, allBalls, summaries);
    this.onEvent({ type: 'innings_start', matchId, innings: 2, target, scoreboard });
    return { phase: 'innings_2_started', target };
  }

  startNextRound(matchId) {
    const match = this.db.prepare('SELECT * FROM matches WHERE id = ?').get(matchId);
    if (!match) return null;
    const nextRound = (match.current_round ?? 1) + 1;
    this.db.prepare(`
      UPDATE matches
      SET current_round = ?, current_innings = 1, status = 'live',
          batting_team = team_a, bowling_team = team_b, target = NULL, result_text = NULL,
          updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      WHERE id = ?
    `).run(nextRound, matchId);

    // Clear cached crease state for previous round
    for (const k of this.matchStates.keys()) {
      if (k.startsWith(`${matchId}:`)) this.matchStates.delete(k);
    }

    const updated = this.db.prepare('SELECT * FROM matches WHERE id = ?').get(matchId);
    const allBalls = this.db.prepare('SELECT * FROM balls WHERE match_id = ? ORDER BY seq ASC').all(matchId);
    const summaries = this.db.prepare('SELECT * FROM innings_summaries WHERE match_id = ? ORDER BY innings ASC').all(matchId);
    const scoreboard = computeMatchScoreboard(updated, allBalls, summaries);
    this.onEvent({ type: 'match_reset', matchId, round: nextRound, lastSeq: scoreboard.lastSeq, scoreboard });
    return { phase: 'new_round', round: nextRound };
  }

  async step(matchId, override = {}) {
    if (override.reset) {
      return this.startNextRound(matchId);
    }

    let match = this.db.prepare('SELECT * FROM matches WHERE id = ?').get(matchId);
    if (!match) return null;

    if (match.status === 'innings_break') {
      this.startSecondInnings(matchId);
      match = this.db.prepare('SELECT * FROM matches WHERE id = ?').get(matchId);
    } else if (match.status === 'completed') {
      if (match.is_demo) {
        this.startNextRound(matchId);
        match = this.db.prepare('SELECT * FROM matches WHERE id = ?').get(matchId);
      } else {
        return { completed: true, matchId };
      }
    }

    const round = match.current_round ?? 1;
    const innings = match.current_innings === 2 ? 2 : 1;
    const battingTeam = innings === 1 ? match.team_a : match.team_b;
    const bowlingTeam = innings === 1 ? match.team_b : match.team_a;
    const batSquad = getSquad(battingTeam).batters;
    const bowlSquad = getSquad(bowlingTeam).bowlers;

    const allBalls = this.db.prepare('SELECT * FROM balls WHERE match_id = ? ORDER BY seq ASC').all(matchId);
    const roundBalls = allBalls.filter((b) => (b.round ?? 1) === round);
    const innBalls = roundBalls.filter((b) => b.innings === innings);

    const lastSeqRow = this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM balls WHERE match_id = ?').get(matchId);
    const nextSeq = Number(lastSeqRow?.max_seq ?? 0) + 1;

    const legalBallsBefore = innBalls.filter((b) => b.is_legal).length;
    const overNum = Math.floor(legalBallsBefore / 6) + 1;
    const ballPosBefore = legalBallsBefore % 6;

    const crease = this.getCreaseState(match, roundBalls, innings);
    const outcome = this.buildOutcome(override);
    const isLegal = outcome.isLegal ? 1 : 0;
    const isWicket = outcome.isWicket ? 1 : 0;
    const runsBat = outcome.runsBat;
    const runsExtra = outcome.runsExtra;
    const runsTotal = runsBat + runsExtra;

    const legalBallsAfter = legalBallsBefore + isLegal;
    const ballInOver = isLegal ? ballPosBefore + 1 : ballPosBefore;
    const overLabel = formatOvers(legalBallsAfter);

    const batsman = override.batsman || crease.striker;
    const nonStriker = crease.nonStriker;
    const bowler = override.bowler || bowlSquad[(overNum - 1) % bowlSquad.length];
    const shot = override.shot || (isWicket ? 'mistimed shot' : randomItem(SHOTS_BY_RUN[runsBat] || ['stroke']));
    const dismissedBatter = isWicket ? batsman : null;
    const wicketType = isWicket ? (outcome.wicketType || 'caught') : null;

    const runsBefore = innBalls.reduce((sum, b) => sum + Number(b.runs_total || 0), 0);
    const wicketsBefore = innBalls.reduce((sum, b) => sum + (b.is_wicket ? 1 : 0), 0);
    const runsAfter = runsBefore + runsTotal;
    const wicketsAfter = wicketsBefore + isWicket;
    const scoreAfter = `${runsAfter}/${wicketsAfter} (${overLabel})`;

    const ballData = {
      match_id: matchId,
      round,
      seq: nextSeq,
      innings,
      over_num: overNum,
      ball_in_over: ballInOver,
      over_label: overLabel,
      batsman,
      non_striker: nonStriker,
      bowler,
      runs_bat: runsBat,
      extra_type: outcome.extraType,
      runs_extra: runsExtra,
      runs_total: runsTotal,
      is_legal: isLegal,
      is_wicket: isWicket,
      wicket_type: wicketType,
      dismissed_batter: dismissedBatter,
      shot,
      score_after: scoreAfter,
    };

    // Fast grounded template commentary (never blocks live feed!)
    const templateCommentary = generateTemplateCommentary(ballData);

    const insertInfo = this.db.prepare(`
      INSERT INTO balls (
        match_id, round, seq, innings, over_num, ball_in_over, over_label,
        batsman, non_striker, bowler, runs_bat, extra_type, runs_extra, runs_total,
        is_legal, is_wicket, wicket_type, dismissed_batter, shot, score_after,
        commentary, commentary_source
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'template')
    `).run(
      matchId, round, nextSeq, innings, overNum, ballInOver, overLabel,
      batsman, nonStriker, bowler, runsBat, outcome.extraType, runsExtra, runsTotal,
      isLegal, isWicket, wicketType, dismissedBatter, shot, scoreAfter, templateCommentary
    );

    const insertedBall = this.db.prepare('SELECT * FROM balls WHERE id = ?').get(insertInfo.lastInsertRowid);

    // Update crease state for next ball
    if (isWicket) {
      const replacement = batSquad[crease.nextBatterIdx] || `Batter ${crease.nextBatterIdx + 1}`;
      crease.nextBatterIdx += 1;
      crease.striker = replacement;
    } else if (outcome.extraType !== 'wide' && (runsBat % 2 === 1)) {
      [crease.striker, crease.nonStriker] = [crease.nonStriker, crease.striker];
    } else if ((outcome.extraType === 'bye' || outcome.extraType === 'legbye') && (runsExtra % 2 === 1)) {
      [crease.striker, crease.nonStriker] = [crease.nonStriker, crease.striker];
    }
    const overCompleted = isLegal === 1 && ballInOver === 6;
    if (overCompleted) {
      [crease.striker, crease.nonStriker] = [crease.nonStriker, crease.striker];
      crease.bowler = bowlSquad[overNum % bowlSquad.length];
    }

    // Score predictions immediately if over completed
    let scoredPredictions = [];
    if (overCompleted) {
      scoredPredictions = scoreCompletedOver(this.db, { matchId, round, innings, overNum });
    }

    const updatedRoundBalls = [...roundBalls, insertedBall];
    const updatedAllBalls = [...allBalls, insertedBall];
    const maxLegal = match.overs_per_innings * 6;
    const target = innings === 2 ? match.target : null;
    const inningsEnded = wicketsAfter >= 10 || legalBallsAfter >= maxLegal || (target != null && runsAfter >= target);

    // If innings ended early mid-over, also score any pending predictions for this over
    if (inningsEnded && !overCompleted) {
      const earlyScored = scoreCompletedOver(this.db, { matchId, round, innings, overNum });
      scoredPredictions = scoredPredictions.concat(earlyScored);
    }

    let summaryToEmit = null;
    if (inningsEnded) {
      if (innings === 1) {
        const nextTarget = runsAfter + 1;
        this.db.prepare(`
          UPDATE matches
          SET status = 'innings_break', target = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
          WHERE id = ?
        `).run(nextTarget, matchId);
        this.nextActionAt = Date.now() + (this.config.inningsBreakMs || 4000);
      } else {
        const resultText = runsAfter >= target
          ? `${match.team_b} won by ${10 - wicketsAfter} wicket${10 - wicketsAfter === 1 ? '' : 's'}`
          : (runsAfter === target - 1
            ? 'Match Tied!'
            : `${match.team_a} won by ${target - 1 - runsAfter} run${target - 1 - runsAfter === 1 ? '' : 's'}`);
        this.db.prepare(`
          UPDATE matches
          SET status = 'completed', result_text = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
          WHERE id = ?
        `).run(resultText, matchId);
        this.nextActionAt = Date.now() + (this.config.matchLoopDelayMs || 6000);
      }
      summaryToEmit = { round, innings, target };
    }

    match = this.db.prepare('SELECT * FROM matches WHERE id = ?').get(matchId);
    const summaries = this.db.prepare('SELECT * FROM innings_summaries WHERE match_id = ? ORDER BY innings ASC').all(matchId);
    const scoreboard = computeMatchScoreboard(match, updatedAllBalls, summaries);

    // 1. Broadcast ball IMMEDIATELY (under a few milliseconds!)
    this.onEvent({
      type: 'ball',
      matchId,
      seq: insertedBall.seq,
      ball: formatBallPayload(insertedBall),
      scoreboard,
      overCompleted,
      inningsEnded,
    });

    // 2. Broadcast prediction scoring + leaderboard if updated
    if (scoredPredictions.length > 0) {
      const leaderboard = getLeaderboard(this.db, matchId);
      this.onEvent({
        type: 'leaderboard',
        matchId,
        over: overNum,
        innings,
        scored: scoredPredictions,
        leaderboard,
      });
    }

    // 3. Non-blocking async AI commentary upgrade (only if LLM provider configured)
    if (this.config.llmProvider && this.config.llmProvider !== 'none') {
      generateAICommentary(insertedBall, this.config)
        .then((res) => {
          if (res.source === 'ai' && res.commentary) {
            this.db.prepare('UPDATE balls SET commentary = ?, commentary_source = ? WHERE id = ?')
              .run(res.commentary, 'ai', insertedBall.id);
            this.onEvent({
              type: 'commentary',
              matchId,
              seq: insertedBall.seq,
              commentary: res.commentary,
              source: 'ai',
            });
          }
        })
        .catch(() => {});
    }

    // 4. G2: Async grounded innings summary with 3 highlights when innings ends
    if (summaryToEmit) {
      generateInningsSummary({
        match,
        roundBalls: updatedRoundBalls,
        innings: summaryToEmit.innings,
        target: summaryToEmit.target,
        config: this.config,
      })
        .then((sumObj) => {
          try {
            this.db.prepare(`
              INSERT OR REPLACE INTO innings_summaries
              (match_id, round, innings, batting_team, score_text, summary, highlights_json, source)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            `).run(
              matchId,
              summaryToEmit.round,
              sumObj.innings,
              sumObj.battingTeam,
              sumObj.scoreText,
              sumObj.summary,
              JSON.stringify(sumObj.highlights),
              sumObj.source
            );
            this.onEvent({
              type: 'innings_summary',
              matchId,
              round: summaryToEmit.round,
              summary: sumObj,
            });
          } catch {
            // ignore duplicate race
          }
        })
        .catch(() => {});
    }

    return {
      ball: formatBallPayload(insertedBall),
      scoreboard,
      overCompleted,
      inningsEnded,
      scoredPredictions,
    };
  }

  buildOutcome(override = {}) {
    if (
      override.runs !== undefined ||
      override.extra !== undefined ||
      override.wicket !== undefined
    ) {
      const extraType = override.extra || null;
      const isWicket = Boolean(override.wicket);
      const runsBat = extraType === 'wide' || extraType === 'bye' || extraType === 'legbye'
        ? 0
        : Math.max(0, Math.min(6, Number(override.runs ?? 0)));
      const runsExtra = extraType === 'wide' || extraType === 'noball'
        ? Math.max(1, Number(override.runsExtra ?? 1))
        : (extraType === 'bye' || extraType === 'legbye' ? Math.max(1, Number(override.runs ?? override.runsExtra ?? 1)) : 0);
      const isLegal = extraType !== 'wide' && extraType !== 'noball';
      return {
        extraType,
        runsBat,
        runsExtra,
        isLegal,
        isWicket,
        wicketType: isWicket ? (override.wicketType || 'caught') : null,
      };
    }
    return sampleOutcome();
  }
}

export function formatBallPayload(row) {
  return {
    id: row.id,
    matchId: row.match_id,
    round: row.round,
    seq: row.seq,
    innings: row.innings,
    over: row.over_num,
    ballInOver: row.ball_in_over,
    overLabel: row.over_label,
    batsman: row.batsman,
    nonStriker: row.non_striker,
    bowler: row.bowler,
    runsBat: row.runs_bat,
    extraType: row.extra_type,
    runsExtra: row.runs_extra,
    runsTotal: row.runs_total,
    runs: row.runs_total,
    isLegal: Boolean(row.is_legal),
    isWicket: Boolean(row.is_wicket),
    wicketType: row.wicket_type,
    dismissedBatter: row.dismissed_batter,
    shot: row.shot,
    scoreAfter: row.score_after,
    commentary: row.commentary,
    commentarySource: row.commentary_source,
    createdAt: row.created_at,
  };
}
