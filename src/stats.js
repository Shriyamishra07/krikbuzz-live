export function formatOvers(legalBalls) {
  const safe = Math.max(0, Number(legalBalls) || 0);
  return `${Math.floor(safe / 6)}.${safe % 6}`;
}

export function computeRunRate(runs, legalBalls) {
  if (!legalBalls || legalBalls <= 0) return 0;
  return Number(((runs / legalBalls) * 6).toFixed(2));
}

export function computeBucket(runs) {
  if (runs <= 5) return '0-5';
  if (runs <= 10) return '6-10';
  return '11+';
}

export function computeInningsStats(balls, { innings, battingTeam, bowlingTeam, oversPerInnings = 10, target = null }) {
  const innBalls = balls.filter((b) => b.innings === innings).sort((a, b) => a.seq - b.seq);

  let runs = 0;
  let wickets = 0;
  let legalBalls = 0;
  let fours = 0;
  let sixes = 0;
  let dots = 0;
  const extras = { total: 0, wide: 0, noball: 0, bye: 0, legbye: 0 };

  const battersMap = new Map();
  const bowlersMap = new Map();
  const oversMap = new Map();
  const fallOfWickets = [];

  const getBatter = (name) => {
    if (!battersMap.has(name)) {
      battersMap.set(name, {
        name,
        runs: 0,
        balls: 0,
        fours: 0,
        sixes: 0,
        strikeRate: 0,
        isOut: false,
        dismissal: 'not out',
      });
    }
    return battersMap.get(name);
  };

  const getBowler = (name) => {
    if (!bowlersMap.has(name)) {
      bowlersMap.set(name, {
        name,
        legalBalls: 0,
        overs: '0.0',
        maidens: 0,
        runs: 0,
        wickets: 0,
        wides: 0,
        noballs: 0,
        economy: 0,
      });
    }
    return bowlersMap.get(name);
  };

  const getOver = (overNum) => {
    if (!oversMap.has(overNum)) {
      oversMap.set(overNum, {
        over: overNum,
        runs: 0,
        bowlerRuns: 0,
        wickets: 0,
        legalBalls: 0,
        isComplete: false,
        bowler: null,
        balls: [],
      });
    }
    return oversMap.get(overNum);
  };

  let partnershipRuns = 0;
  let partnershipBalls = 0;
  let lastBall = null;

  for (const ball of innBalls) {
    lastBall = ball;
    const isLegal = Boolean(ball.is_legal);
    const isWicket = Boolean(ball.is_wicket);
    const extraType = ball.extra_type || null;
    const runsBat = Number(ball.runs_bat) || 0;
    const runsExtra = Number(ball.runs_extra) || 0;
    const runsTotal = Number(ball.runs_total ?? (runsBat + runsExtra)) || 0;

    runs += runsTotal;
    if (isLegal) legalBalls += 1;

    if (runsBat === 4) fours += 1;
    if (runsBat === 6) sixes += 1;
    if (isLegal && runsTotal === 0 && !isWicket) dots += 1;

    if (extraType) {
      extras.total += runsExtra;
      if (extraType in extras) extras[extraType] += runsExtra;
    }

    const batter = getBatter(ball.batsman);
    getBatter(ball.non_striker);
    // Wides do not count as a ball faced; no-balls & legal deliveries do.
    if (extraType !== 'wide') {
      batter.balls += 1;
    }
    batter.runs += runsBat;
    if (runsBat === 4) batter.fours += 1;
    if (runsBat === 6) batter.sixes += 1;

    const bowler = getBowler(ball.bowler);
    if (isLegal) bowler.legalBalls += 1;
    // Byes and leg-byes are not charged to the bowler.
    const bowlerConceded = (extraType === 'bye' || extraType === 'legbye') ? 0 : runsTotal;
    bowler.runs += bowlerConceded;
    if (extraType === 'wide') bowler.wides += runsExtra;
    if (extraType === 'noball') bowler.noballs += runsExtra;

    const overObj = getOver(ball.over_num);
    overObj.bowler = ball.bowler;
    overObj.runs += runsTotal;
    overObj.bowlerRuns += bowlerConceded;
    if (isLegal) overObj.legalBalls += 1;
    if (overObj.legalBalls >= 6) overObj.isComplete = true;
    overObj.balls.push({
      seq: ball.seq,
      overLabel: ball.over_label,
      display: formatBallChip(ball),
      runsTotal,
      runsBat,
      extraType,
      isWicket,
      isLegal,
    });

    partnershipRuns += runsTotal;
    if (isLegal) partnershipBalls += 1;

    if (isWicket) {
      wickets += 1;
      overObj.wickets += 1;
      const dismissedName = ball.dismissed_batter || ball.batsman;
      const dismissedBatter = getBatter(dismissedName);
      dismissedBatter.isOut = true;
      const wType = ball.wicket_type || 'out';
      dismissedBatter.dismissal = wType === 'run out'
        ? `run out`
        : `${wType} b ${ball.bowler}`;
      if (wType !== 'run out') {
        bowler.wickets += 1;
      }
      fallOfWickets.push({
        wicket: wickets,
        runs,
        overs: formatOvers(legalBalls),
        batter: dismissedName,
        bowler: ball.bowler,
        wicketType: wType,
      });
      partnershipRuns = 0;
      partnershipBalls = 0;
    }
  }

  // Finalize batter & bowler computed rates
  const batting = Array.from(battersMap.values()).map((b) => ({
    ...b,
    strikeRate: b.balls > 0 ? Number(((b.runs / b.balls) * 100).toFixed(1)) : 0,
  }));

  // Compute maidens per bowler from complete overs
  for (const ov of oversMap.values()) {
    if (ov.isComplete && ov.bowlerRuns === 0 && ov.bowler) {
      const bw = bowlersMap.get(ov.bowler);
      if (bw) bw.maidens += 1;
    }
  }

  const bowling = Array.from(bowlersMap.values()).map((bw) => ({
    ...bw,
    overs: formatOvers(bw.legalBalls),
    economy: bw.legalBalls > 0 ? Number(((bw.runs / bw.legalBalls) * 6).toFixed(2)) : 0,
  }));

  const overs = Array.from(oversMap.values())
    .sort((a, b) => a.over - b.over)
    .map(({ bowlerRuns, ...rest }) => ({
      ...rest,
      bucket: rest.isComplete ? computeBucket(rest.runs) : null,
    }));

  const maxLegalBalls = oversPerInnings * 6;
  const ballsRemaining = Math.max(0, maxLegalBalls - legalBalls);
  const runsNeeded = target != null ? Math.max(0, target - runs) : null;
  const requiredRunRate = target != null && runsNeeded > 0 && ballsRemaining > 0
    ? Number(((runsNeeded / ballsRemaining) * 6).toFixed(2))
    : 0;

  const isComplete = wickets >= 10 || legalBalls >= maxLegalBalls || (target != null && runs >= target);
  const highestStartedOver = overs.length > 0 ? overs[overs.length - 1].over : 0;

  // Determine current active batters
  const activeBatters = batting.filter((b) => !b.isOut).slice(-2);

  return {
    innings,
    battingTeam,
    bowlingTeam,
    runs,
    wickets,
    legalBalls,
    overs: formatOvers(legalBalls),
    scoreText: `${runs}/${wickets}`,
    fullScoreText: `${runs}/${wickets} (${formatOvers(legalBalls)} ov)`,
    runRate: computeRunRate(runs, legalBalls),
    target,
    runsNeeded,
    ballsRemaining,
    requiredRunRate,
    fours,
    sixes,
    dots,
    extras,
    batting,
    bowling,
    oversBreakdown: overs,
    fallOfWickets,
    partnership: {
      runs: partnershipRuns,
      balls: partnershipBalls,
    },
    currentBatters: activeBatters,
    currentBowler: lastBall ? bowling.find((bw) => bw.name === lastBall.bowler) || null : null,
    recentBalls: innBalls.slice(-12).map((b) => ({
      seq: b.seq,
      overLabel: b.over_label,
      display: formatBallChip(b),
      runsTotal: b.runs_total,
      runsBat: b.runs_bat,
      extraType: b.extra_type,
      isWicket: Boolean(b.is_wicket),
      isLegal: Boolean(b.is_legal),
    })),
    highestStartedOver,
    isComplete,
    totalDeliveries: innBalls.length,
  };
}

export function formatBallChip(ball) {
  if (ball.is_wicket) return 'W';
  if (ball.extra_type === 'wide') {
    return ball.runs_extra > 1 ? `${ball.runs_extra}Wd` : 'Wd';
  }
  if (ball.extra_type === 'noball') {
    return ball.runs_bat > 0 ? `${ball.runs_bat}Nb` : 'Nb';
  }
  if (ball.extra_type === 'bye') return `${ball.runs_extra}B`;
  if (ball.extra_type === 'legbye') return `${ball.runs_extra}Lb`;
  return String(ball.runs_bat ?? ball.runs_total ?? 0);
}

export function computeMatchScoreboard(match, balls, summaries = []) {
  const round = match.current_round ?? 1;
  const roundBalls = balls.filter((b) => (b.round ?? 1) === round).sort((a, b) => a.seq - b.seq);

  const inn1Batting = match.team_a;
  const inn1Bowling = match.team_b;
  const inn1 = computeInningsStats(roundBalls, {
    innings: 1,
    battingTeam: inn1Batting,
    bowlingTeam: inn1Bowling,
    oversPerInnings: match.overs_per_innings,
    target: null,
  });

  const target = inn1.isComplete || match.current_innings === 2 || match.status === 'completed'
    ? inn1.runs + 1
    : null;

  const inn2 = computeInningsStats(roundBalls, {
    innings: 2,
    battingTeam: inn1Bowling,
    bowlingTeam: inn1Batting,
    oversPerInnings: match.overs_per_innings,
    target,
  });

  const currentInningsNum = match.current_innings === 2 ? 2 : 1;
  const activeInnings = currentInningsNum === 2 ? inn2 : inn1;

  // Next open prediction over: any over strictly greater than the highest started over in current innings
  let nextPredictableOver = null;
  let nextPredictableInnings = currentInningsNum;
  if (match.status === 'live') {
    if (activeInnings.highestStartedOver < match.overs_per_innings && !activeInnings.isComplete) {
      nextPredictableOver = activeInnings.highestStartedOver + 1;
    } else if (currentInningsNum === 1) {
      nextPredictableInnings = 2;
      nextPredictableOver = 1;
    }
  } else if (match.status === 'innings_break') {
    nextPredictableInnings = 2;
    nextPredictableOver = 1;
  }

  const lastSeq = balls.length > 0 ? balls[balls.length - 1].seq : 0;

  return {
    matchId: match.id,
    round,
    title: match.title,
    shortTitle: match.short_title,
    teamA: match.team_a,
    teamAShort: match.team_a_short,
    teamB: match.team_b,
    teamBShort: match.team_b_short,
    venue: match.venue,
    format: match.format,
    oversPerInnings: match.overs_per_innings,
    status: match.status,
    toss: match.toss,
    currentInnings: currentInningsNum,
    target,
    resultText: match.result_text || null,
    isDemo: Boolean(match.is_demo),
    lastSeq,
    liveScore: {
      battingTeam: activeInnings.battingTeam,
      bowlingTeam: activeInnings.bowlingTeam,
      runs: activeInnings.runs,
      wickets: activeInnings.wickets,
      legalBalls: activeInnings.legalBalls,
      overs: activeInnings.overs,
      scoreText: activeInnings.scoreText,
      runRate: activeInnings.runRate,
      target,
      runsNeeded: activeInnings.runsNeeded,
      ballsRemaining: activeInnings.ballsRemaining,
      requiredRunRate: activeInnings.requiredRunRate,
    },
    innings: {
      1: inn1,
      2: inn2,
    },
    predictionWindow: nextPredictableOver
      ? { innings: nextPredictableInnings, over: nextPredictableOver, isOpen: true }
      : { innings: currentInningsNum, over: null, isOpen: false },
    summaries: summaries
      .filter((s) => (s.round ?? 1) === round)
      .map((s) => ({
        innings: s.innings,
        battingTeam: s.batting_team,
        scoreText: s.score_text,
        summary: s.summary,
        highlights: JSON.parse(s.highlights_json || '[]'),
        source: s.source,
        createdAt: s.created_at,
      })),
  };
}
