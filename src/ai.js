import { computeMatchScoreboard, computeInningsStats } from './stats.js';

export const REFUSAL_MESSAGE =
  "I can only answer questions using the stored data for this match, and that information isn't available in the match record.";

// ---------------------------------------------------------------------------
// Optional LLM Provider Transport (Gemini / Groq / OpenRouter) via fetch
// ---------------------------------------------------------------------------
async function callLLM({ config, systemPrompt, userPrompt, temperature = 0.2, maxTokens = 240 }) {
  const provider = config?.llmProvider || 'none';
  if (provider === 'none') return null;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), config.llmTimeoutMs || 5000);

  try {
    if (provider === 'gemini' && config.geminiApiKey) {
      const model = config.geminiModel || 'gemini-2.0-flash';
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(config.geminiApiKey)}`;
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: systemPrompt }] },
          contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
          generationConfig: { temperature, maxOutputTokens: maxTokens },
        }),
      });
      if (!res.ok) return null;
      const data = await res.json();
      const text = data?.candidates?.[0]?.content?.parts?.[0]?.text;
      return typeof text === 'string' ? text.trim() : null;
    }

    if ((provider === 'groq' && config.groqApiKey) || (provider === 'openrouter' && config.openrouterApiKey)) {
      const isGroq = provider === 'groq';
      const url = isGroq
        ? 'https://api.groq.com/openai/v1/chat/completions'
        : 'https://openrouter.ai/api/v1/chat/completions';
      const apiKey = isGroq ? config.groqApiKey : config.openrouterApiKey;
      const model = isGroq ? config.groqModel : config.openrouterModel;
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        signal: controller.signal,
        body: JSON.stringify({
          model,
          temperature,
          max_tokens: maxTokens,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt },
          ],
        }),
      });
      if (!res.ok) return null;
      const data = await res.json();
      const text = data?.choices?.[0]?.message?.content;
      return typeof text === 'string' ? text.trim() : null;
    }

    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

// ---------------------------------------------------------------------------
// Numeric Grounding Verifier — prevents LLM from inventing stats
// ---------------------------------------------------------------------------
function collectNumbers(value, set = new Set()) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    set.add(String(value));
    set.add(String(Math.round(value)));
    set.add(value.toFixed(1));
    set.add(value.toFixed(2));
    // Also add integer part of overs like "4.3"
    const s = String(value);
    if (s.includes('.')) {
      for (const part of s.split('.')) set.add(part);
    }
    return set;
  }
  if (typeof value === 'string') {
    const matches = value.match(/\d+(?:\.\d+)?/g);
    if (matches) {
      for (const m of matches) {
        set.add(m);
        if (m.includes('.')) {
          const num = Number(m);
          if (Number.isFinite(num)) {
            set.add(String(Math.round(num)));
            set.add(num.toFixed(1));
            set.add(num.toFixed(2));
          }
          for (const part of m.split('.')) set.add(part);
        } else {
          set.add(String(Number(m)));
        }
      }
    }
    return set;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectNumbers(item, set);
  } else if (value && typeof value === 'object') {
    for (const v of Object.values(value)) collectNumbers(v, set);
  }
  return set;
}

export function verifyGroundedNumbers(text, contextObj) {
  if (!text) return false;
  const allowed = collectNumbers(contextObj);
  // Allow common structural/grammatical small numbers like 0, 1, 2, 3, 4, 6
  for (const n of ['0', '1', '2', '3', '4', '6']) allowed.add(n);
  const found = text.match(/\d+(?:\.\d+)?/g) || [];
  for (const token of found) {
    const normalized = token.includes('.') ? token : String(Number(token));
    if (!allowed.has(token) && !allowed.has(normalized)) {
      return false;
    }
  }
  return true;
}

// ---------------------------------------------------------------------------
// M6a: Grounded Ball-by-Ball Commentary (Non-blocking)
// ---------------------------------------------------------------------------
function pick(arr, seed) {
  return arr[Math.abs(seed) % arr.length];
}

export function generateTemplateCommentary(ball) {
  const bowler = ball.bowler.split(' ').slice(-1)[0];
  const batter = ball.batsman.split(' ').slice(-1)[0];
  const seed = (ball.seq || 1) * 7 + (ball.runs_total || 0) * 3;
  const shot = ball.shot || 'stroke';
  const scorePart = ball.score_after ? ` Score moves to ${ball.score_after}.` : '';

  if (ball.is_wicket) {
    const wType = ball.wicket_type || 'out';
    const lines = [
      `${bowler} to ${batter}, OUT! ${wType.toUpperCase()}! ${ball.dismissed_batter || ball.batsman} has to walk back.${scorePart}`,
      `WICKET! ${bowler} strikes — ${ball.dismissed_batter || ball.batsman} dismissed (${wType}) off the ${shot}.${scorePart}`,
      `Big breakthrough! ${bowler} gets ${ball.dismissed_batter || ball.batsman}, ${wType}!${scorePart}`,
    ];
    return pick(lines, seed);
  }

  if (ball.extra_type === 'wide') {
    const extraLabel = ball.runs_extra > 1 ? `${ball.runs_extra} wides` : 'wide';
    return `${bowler} to ${batter}, ${extraLabel}. Drifts outside the line and has to re-bowl.${scorePart}`;
  }

  if (ball.extra_type === 'noball') {
    const batNote = ball.runs_bat > 0 ? ` and ${batter} adds ${ball.runs_bat} off the bat` : '';
    return `${bowler} to ${batter}, NO BALL! Oversteps the crease${batNote}.${scorePart}`;
  }

  if (ball.extra_type === 'bye' || ball.extra_type === 'legbye') {
    const kind = ball.extra_type === 'bye' ? 'bye' : 'leg bye';
    return `${bowler} to ${batter}, ${ball.runs_extra} ${kind}${ball.runs_extra > 1 ? 's' : ''}. Scrambled through as the ball runs past.${scorePart}`;
  }

  if (ball.runs_bat === 6) {
    const lines = [
      `${bowler} to ${batter}, SIX! Launched cleanly with a ${shot} straight over the rope.${scorePart}`,
      `MAXIMUM! ${batter} connects cleanly on the ${shot} off ${bowler} for 6.${scorePart}`,
      `${bowler} to ${batter}, HUGE SIX! Effortless ${shot} sends the ball sailing into the crowd.${scorePart}`,
    ];
    return pick(lines, seed);
  }

  if (ball.runs_bat === 4) {
    const lines = [
      `${bowler} to ${batter}, FOUR! Pierces the field with a crisp ${shot}.${scorePart}`,
      `Boundary! ${batter} threads the ${shot} off ${bowler} to pick up 4 runs.${scorePart}`,
      `${bowler} to ${batter}, FOUR! Well timed ${shot} races away to the fence.${scorePart}`,
    ];
    return pick(lines, seed);
  }

  if (ball.runs_bat === 0) {
    const lines = [
      `${bowler} to ${batter}, dot ball. Solidly met with a ${shot}, no run taken.${scorePart}`,
      `${bowler} to ${batter}, no run. Good disciplined line keeps ${batter} quiet.${scorePart}`,
    ];
    return pick(lines, seed);
  }

  const runWord = ball.runs_bat === 1 ? '1 run' : `${ball.runs_bat} runs`;
  const lines = [
    `${bowler} to ${batter}, ${runWord}. Worked with a ${shot} into the gap.${scorePart}`,
    `${bowler} to ${batter}, ${runWord}. Smart placement via the ${shot}.${scorePart}`,
  ];
  return pick(lines, seed);
}

export async function generateAICommentary(ball, config) {
  const fallback = generateTemplateCommentary(ball);
  if (!config || config.llmProvider === 'none') {
    return { commentary: fallback, source: 'template' };
  }

  const facts = {
    overLabel: ball.over_label,
    batsman: ball.batsman,
    bowler: ball.bowler,
    runsBat: ball.runs_bat,
    extraType: ball.extra_type,
    runsExtra: ball.runs_extra,
    runsTotal: ball.runs_total,
    isWicket: Boolean(ball.is_wicket),
    wicketType: ball.wicket_type,
    dismissedBatter: ball.dismissed_batter,
    shot: ball.shot,
    scoreAfter: ball.score_after,
  };

  const systemPrompt =
    'You are a crisp cricket TV commentator. Write EXACTLY ONE lively sentence describing ONLY the given ball facts. ' +
    'Do NOT invent any player stats, distances, speeds, weather, crowd size, or prior history not in the JSON. Keep it under 24 words.';

  const text = await callLLM({
    config,
    systemPrompt,
    userPrompt: JSON.stringify(facts),
    temperature: 0.5,
    maxTokens: 70,
  });

  if (!text) return { commentary: fallback, source: 'template' };
  const cleaned = text.replace(/\s+/g, ' ').replace(/^["']|["']$/g, '').trim();
  if (!cleaned || cleaned.length > 220 || !verifyGroundedNumbers(cleaned, facts)) {
    return { commentary: fallback, source: 'template' };
  }
  return { commentary: cleaned, source: 'ai' };
}

// ---------------------------------------------------------------------------
// M5: AI Chat Moderation (Deterministic Guard + Optional LLM Verification)
// ---------------------------------------------------------------------------
const ABUSIVE_PATTERNS = [
  /\b(?:fuck(?:ing|er|ers|ed|s)?|f\*ck|fuk|shit(?:ty|head)?|bitch(?:es)?|b\*tch|asshole|dickhead|bastard|cunt|motherf\w*|mf)\b/i,
  /\b(?:idiot|moron|retard(?:ed)?|loser|dumbass|scumbag|trash\s+human|stfu|shut\s+up\s+b)\b/i,
  /\b(?:kill\s+(?:yourself|him|her|them|you)|kys|die\s+you|i\s+will\s+hurt|murder|bomb|rape|terrorist)\b/i,
  /\b(?:nigg(?:er|a)|fag(?:got)?|chink|paki|kike|spic|slur|harass(?:ment)?|doxx?)\b/i,
  /\b(?:madarchod|bhenchod|chutiya|gandu|harami|kutta|kamina|bc|mc|lavde|lodu)\b/i,
];

function normalizeForModeration(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[0@]/g, 'o')
    .replace(/[1!|]/g, 'i')
    .replace(/3/g, 'e')
    .replace(/[4]/g, 'a')
    .replace(/[5$]/g, 's')
    .replace(/7/g, 't')
    .replace(/[\s._-]+(?=[a-z]\b)/g, (m) => (m.includes(' ') ? m : ''));
}

export async function moderateChatMessage(text, config) {
  const raw = String(text || '').trim();
  const normalized = normalizeForModeration(raw);
  const deSpaced = raw.toLowerCase().replace(/[^a-z]/g, '');

  for (const pattern of ABUSIVE_PATTERNS) {
    if (pattern.test(raw) || pattern.test(normalized)) {
      return { allowed: false, reason: 'Message contains abusive or disrespectful language.', source: 'filter' };
    }
  }

  // Catch spaced-out obfuscation of severe words
  const severeCompact = ['fuck', 'motherfuck', 'bitch', 'nigger', 'faggot', 'chutiya', 'madarchod', 'bhenchod', 'killyourself'];
  for (const word of severeCompact) {
    if (deSpaced.includes(word)) {
      return { allowed: false, reason: 'Message contains prohibited abusive language.', source: 'filter' };
    }
  }

  // Excessive shouting / spam detection
  if (/(.)\1{10,}/.test(raw)) {
    return { allowed: false, reason: 'Message flagged as repetitive spam.', source: 'filter' };
  }

  if (config && config.llmProvider !== 'none') {
    const systemPrompt =
      'You are a strict live cricket fan chat moderator. Reply ONLY with JSON: {"allowed":true} or {"allowed":false,"reason":"short reason"}. ' +
      'Block abuse, insults, slurs, harassment, threats, hate speech, sexual content, or spam. Allow friendly cricket banter, cheering, and predictions.';
    const res = await callLLM({
      config,
      systemPrompt,
      userPrompt: JSON.stringify({ message: raw }),
      temperature: 0,
      maxTokens: 60,
    });
    if (res) {
      try {
        const jsonMatch = res.match(/\{[\s\S]*\}/);
        if (jsonMatch) {
          const parsed = JSON.parse(jsonMatch[0]);
          if (parsed.allowed === false) {
            return {
              allowed: false,
              reason: typeof parsed.reason === 'string' && parsed.reason ? parsed.reason : 'Blocked by AI moderation.',
              source: 'ai',
            };
          }
          if (parsed.allowed === true) {
            return { allowed: true, reason: null, source: 'ai' };
          }
        }
      } catch {
        // Fall through to allowing clean message that passed deterministic filter
      }
    }
  }

  return { allowed: true, reason: null, source: 'filter' };
}

// ---------------------------------------------------------------------------
// M6b: Grounded "Ask the Match" Engine (Zero Hallucination)
// ---------------------------------------------------------------------------
const OUT_OF_SCOPE_PATTERNS = [
  /\b(weather|rain|temperature|humidity|forecast|wind)\b/i,
  /\b(ticket|price|salary|net\s+worth|contract|sponsor|jersey|brand|wife|girlfriend|age|height|birthday|born)\b/i,
  /\b(umpire|referee|tv|broadcast|channel|stream|commentator|coach|owner|ceo)\b/i,
  /\b(world\s+cup|ipl\s+20\d\d|next\s+match|tomorrow|yesterday|last\s+year|career|all[- ]time|history|ranking)\b/i,
  /\b(who\s+will\s+win|predict|betting|odds|fantasy|dream11|guarantee)\b/i,
  /\b(recipe|capital\s+of|president|prime\s+minister|movie|song|poem|joke|code|python|javascript|math)\b/i,
];

function buildCompactStats(scoreboard, roundBalls) {
  const allBatters = [];
  const allBowlers = [];
  for (const innNum of [1, 2]) {
    const inn = scoreboard.innings[innNum];
    for (const b of inn.batting) allBatters.push({ innings: innNum, team: inn.battingTeam, ...b });
    for (const bw of inn.bowling) allBowlers.push({ innings: innNum, team: inn.bowlingTeam, ...bw });
  }
  const topBatters = [...allBatters].sort((a, b) => b.runs - a.runs || a.balls - b.balls);
  const topBowlers = [...allBowlers].sort((a, b) => b.wickets - a.wickets || a.runs - b.runs);
  const lastBall = roundBalls.length > 0 ? roundBalls[roundBalls.length - 1] : null;

  return {
    title: scoreboard.title,
    venue: scoreboard.venue,
    format: scoreboard.format,
    status: scoreboard.status,
    toss: scoreboard.toss,
    currentInnings: scoreboard.currentInnings,
    target: scoreboard.target,
    resultText: scoreboard.resultText,
    liveScore: scoreboard.liveScore,
    innings1: {
      team: scoreboard.innings[1].battingTeam,
      runs: scoreboard.innings[1].runs,
      wickets: scoreboard.innings[1].wickets,
      overs: scoreboard.innings[1].overs,
      runRate: scoreboard.innings[1].runRate,
      fours: scoreboard.innings[1].fours,
      sixes: scoreboard.innings[1].sixes,
      dots: scoreboard.innings[1].dots,
      extras: scoreboard.innings[1].extras,
      fallOfWickets: scoreboard.innings[1].fallOfWickets,
      oversRuns: scoreboard.innings[1].oversBreakdown.map((o) => ({
        over: o.over,
        runs: o.runs,
        wickets: o.wickets,
        complete: o.isComplete,
      })),
    },
    innings2: {
      team: scoreboard.innings[2].battingTeam,
      runs: scoreboard.innings[2].runs,
      wickets: scoreboard.innings[2].wickets,
      overs: scoreboard.innings[2].overs,
      runRate: scoreboard.innings[2].runRate,
      requiredRunRate: scoreboard.innings[2].requiredRunRate,
      runsNeeded: scoreboard.innings[2].runsNeeded,
      ballsRemaining: scoreboard.innings[2].ballsRemaining,
      fours: scoreboard.innings[2].fours,
      sixes: scoreboard.innings[2].sixes,
      dots: scoreboard.innings[2].dots,
      extras: scoreboard.innings[2].extras,
      fallOfWickets: scoreboard.innings[2].fallOfWickets,
      oversRuns: scoreboard.innings[2].oversBreakdown.map((o) => ({
        over: o.over,
        runs: o.runs,
        wickets: o.wickets,
        complete: o.isComplete,
      })),
    },
    topBatters: topBatters.slice(0, 6),
    topBowlers: topBowlers.slice(0, 6),
    lastBall: lastBall
      ? {
          seq: lastBall.seq,
          innings: lastBall.innings,
          overLabel: lastBall.over_label,
          batsman: lastBall.batsman,
          bowler: lastBall.bowler,
          runsTotal: lastBall.runs_total,
          extraType: lastBall.extra_type,
          isWicket: Boolean(lastBall.is_wicket),
          wicketType: lastBall.wicket_type,
          scoreAfter: lastBall.score_after,
          commentary: lastBall.commentary,
        }
      : null,
    summaries: scoreboard.summaries,
  };
}

function findMentionedPlayer(question, list) {
  const q = question.toLowerCase();
  for (const item of list) {
    const full = item.name.toLowerCase();
    const last = full.split(/\s+/).slice(-1)[0];
    if (q.includes(full) || (last.length >= 3 && new RegExp(`\\b${last.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(q))) {
      return item;
    }
  }
  return null;
}

export function answerDeterministically(question, scoreboard, roundBalls) {
  const q = String(question || '').trim().toLowerCase();
  if (!q) return REFUSAL_MESSAGE;

  // Hard refusal for out-of-scope questions
  for (const pat of OUT_OF_SCOPE_PATTERNS) {
    if (pat.test(q)) {
      return REFUSAL_MESSAGE;
    }
  }

  if (roundBalls.length === 0) {
    if (q.includes('toss')) return scoreboard.toss || REFUSAL_MESSAGE;
    if (q.includes('venue') || q.includes('stadium') || q.includes('where')) return `This match is being played at ${scoreboard.venue}.`;
    if (q.includes('team') || q.includes('playing')) return `${scoreboard.teamA} vs ${scoreboard.teamB} (${scoreboard.format}) at ${scoreboard.venue}.`;
    return 'No balls have been bowled in the current match yet, so live match stats are not available yet.';
  }

  const stats = buildCompactStats(scoreboard, roundBalls);
  const inn = scoreboard.innings[scoreboard.currentInnings];
  const allBatters = [...scoreboard.innings[1].batting.map((b) => ({ ...b, innings: 1, team: scoreboard.innings[1].battingTeam })), ...scoreboard.innings[2].batting.map((b) => ({ ...b, innings: 2, team: scoreboard.innings[2].battingTeam }))];
  const allBowlers = [...scoreboard.innings[1].bowling.map((b) => ({ ...b, innings: 1, team: scoreboard.innings[1].bowlingTeam })), ...scoreboard.innings[2].bowling.map((b) => ({ ...b, innings: 2, team: scoreboard.innings[2].battingTeam }))];

  // Specific over question (e.g. "how many runs in over 3" or "over 2")
  const overMatch = q.match(/\bover\s+(\d+)\b/);
  if (overMatch) {
    const requestedOver = Number.parseInt(overMatch[1], 10);
    const innNum = q.includes('innings 1') || q.includes('first innings') ? 1 : (q.includes('innings 2') || q.includes('second innings') ? 2 : scoreboard.currentInnings);
    const targetInn = scoreboard.innings[innNum];
    const ov = targetInn.oversBreakdown.find((o) => o.over === requestedOver);
    if (!ov) {
      return `Over ${requestedOver} of innings ${innNum} has not been bowled yet in the stored match data.`;
    }
    return `In innings ${innNum}, over ${ov.over} (${ov.bowler || 'unknown bowler'}): ${ov.runs} run${ov.runs === 1 ? '' : 's'} and ${ov.wickets} wicket${ov.wickets === 1 ? '' : 's'} (${ov.isComplete ? 'completed' : 'in progress'}).`;
  }

  // Top scorer / leading run scorer
  if (/\b(top\s+scorer|highest\s+scorer|most\s+runs|leading\s+run|best\s+bat(?:ter|sman)|who\s+scored\s+the\s+most)\b/.test(q)) {
    const sorted = [...allBatters].sort((a, b) => b.runs - a.runs || a.balls - b.balls);
    const top = sorted[0];
    if (!top) return REFUSAL_MESSAGE;
    const runnerUp = sorted[1];
    const tie = runnerUp && runnerUp.runs === top.runs
      ? ` (tied with ${runnerUp.name} who also has ${runnerUp.runs} runs off ${runnerUp.balls} balls)`
      : '';
    const notOut = top.isOut ? '' : '*';
    return `The top scorer is ${top.name} (${top.team}) with ${top.runs}${notOut} runs off ${top.balls} balls (${top.fours} fours, ${top.sixes} sixes, SR ${top.strikeRate})${tie}.`;
  }

  // Most wickets / best bowler
  if (/\b(most\s+wickets|top\s+bowler|leading\s+wicket|best\s+bowler|highest\s+wicket|who\s+took\s+the\s+most)\b/.test(q)) {
    const sorted = [...allBowlers].sort((a, b) => b.wickets - a.wickets || a.runs - b.runs || a.economy - b.economy);
    const top = sorted[0];
    if (!top || top.wickets === 0) {
      return 'No bowler has taken a wicket yet in the current match record.';
    }
    return `The leading wicket-taker is ${top.name} with ${top.wickets} wicket${top.wickets === 1 ? '' : 's'} for ${top.runs} runs in ${top.overs} overs (economy ${top.economy}).`;
  }

  // Specific player stats lookup
  const mentionedBatter = findMentionedPlayer(q, allBatters);
  const mentionedBowler = findMentionedPlayer(q, allBowlers);
  if (mentionedBatter && (!mentionedBowler || !/\b(bowl|wicket|economy|overs)\b/.test(q))) {
    const b = mentionedBatter;
    return `${b.name} (${b.team}): ${b.runs}${b.isOut ? '' : '*'} runs off ${b.balls} balls (${b.fours} fours, ${b.sixes} sixes, SR ${b.strikeRate}) — ${b.dismissal}.`;
  }
  if (mentionedBowler) {
    const bw = mentionedBowler;
    return `${bw.name}: ${bw.wickets}/${bw.runs} in ${bw.overs} overs (economy ${bw.economy}, ${bw.wides} wides, ${bw.noballs} no-balls).`;
  }

  // Extras / wides / no-balls
  if (/\b(extra|extras|wide|wides|no[- ]?ball|bye|leg\s*bye)\b/.test(q)) {
    const ex1 = scoreboard.innings[1].extras;
    const ex2 = scoreboard.innings[2].extras;
    const total = ex1.total + ex2.total;
    return `Total extras in this match: ${total} (Innings 1: ${ex1.total} — ${ex1.wide}w, ${ex1.noball}nb, ${ex1.bye}b, ${ex1.legbye}lb; Innings 2: ${ex2.total} — ${ex2.wide}w, ${ex2.noball}nb, ${ex2.bye}b, ${ex2.legbye}lb).`;
  }

  // Boundaries: sixes / fours
  if (/\b(six|sixes|6s|four|fours|4s|boundar(?:y|ies))\b/.test(q)) {
    const fours = scoreboard.innings[1].fours + scoreboard.innings[2].fours;
    const sixes = scoreboard.innings[1].sixes + scoreboard.innings[2].sixes;
    return `So far there have been ${fours} fours and ${sixes} sixes (${fours + sixes} total boundaries). In the current innings (${inn.battingTeam}): ${inn.fours} fours and ${inn.sixes} sixes.`;
  }

  // Dot balls
  if (/\bdot\s*balls?\b/.test(q)) {
    return `${inn.battingTeam} have faced ${inn.dots} dot ball${inn.dots === 1 ? '' : 's'} in innings ${inn.innings} (${inn.overs} overs).`;
  }

  // Fall of wickets / wickets
  if (/\b(wicket|wickets|out|dismissed|fall\s+of)\b/.test(q)) {
    if (inn.fallOfWickets.length === 0) {
      return `No wickets have fallen yet in innings ${inn.innings} (${inn.battingTeam} are ${inn.scoreText} in ${inn.overs} overs).`;
    }
    const list = inn.fallOfWickets.map((f) => `${f.wicket}-${f.runs} (${f.batter}, ${f.overs})`).join(', ');
    return `${inn.wickets} wicket${inn.wickets === 1 ? '' : 's'} fallen in innings ${inn.innings}. Fall of wickets: ${list}.`;
  }

  // Last ball / latest delivery
  if (/\b(last\s+ball|latest\s+ball|previous\s+ball|just\s+happened|last\s+delivery)\b/.test(q)) {
    if (!stats.lastBall) return REFUSAL_MESSAGE;
    return `Last ball (${stats.lastBall.overLabel}, #${stats.lastBall.seq}): ${stats.lastBall.commentary}`;
  }

  // Target / chase / required run rate
  if (/\b(target|need|needed|chase|chasing|required\s+run\s+rate|rrr|balls\s+left|balls\s+remaining)\b/.test(q)) {
    if (scoreboard.status === 'completed' && scoreboard.resultText) {
      return `${scoreboard.resultText}. Target was ${scoreboard.target}.`;
    }
    if (!scoreboard.target) {
      return `This is innings 1 (${inn.battingTeam} are ${inn.scoreText} in ${inn.overs} overs). The target has not been set yet.`;
    }
    const ls = scoreboard.liveScore;
    return `${ls.battingTeam} need ${ls.runsNeeded} runs off ${ls.ballsRemaining} balls to reach ${ls.target} (RRR: ${ls.requiredRunRate}, current RR: ${ls.runRate}).`;
  }

  // Current batters / crease / partnership
  if (/\b(batting|crease|striker|partnership|who\s+is\s+in)\b/.test(q)) {
    const names = inn.currentBatters.map((b) => `${b.name} (${b.runs}* off ${b.balls})`).join(' and ');
    return `Currently at the crease for ${inn.battingTeam}: ${names || 'N/A'}. Current partnership: ${inn.partnership.runs} runs off ${inn.partnership.balls} balls.`;
  }

  // Current bowler
  if (/\b(who\s+is\s+bowling|current\s+bowler)\b/.test(q)) {
    if (!inn.currentBowler) return REFUSAL_MESSAGE;
    const bw = inn.currentBowler;
    return `${bw.name} is the current bowler with figures of ${bw.wickets}/${bw.runs} in ${bw.overs} overs (economy ${bw.economy}).`;
  }

  // Run rate / score / overs
  if (/\b(score|run\s*rate|rr\b|overs?|how\s+many\s+runs|status|winning|who\s+won|result|summary)\b/.test(q)) {
    const parts = [];
    parts.push(`${scoreboard.innings[1].battingTeam}: ${scoreboard.innings[1].fullScoreText} (RR ${scoreboard.innings[1].runRate})`);
    if (scoreboard.innings[2].totalDeliveries > 0) {
      parts.push(`${scoreboard.innings[2].battingTeam}: ${scoreboard.innings[2].fullScoreText} (RR ${scoreboard.innings[2].runRate})`);
    }
    if (scoreboard.resultText) {
      parts.push(`Result: ${scoreboard.resultText}`);
    } else if (scoreboard.target) {
      parts.push(`${scoreboard.liveScore.battingTeam} need ${scoreboard.liveScore.runsNeeded} off ${scoreboard.liveScore.ballsRemaining} balls (target ${scoreboard.target})`);
    }
    return `${parts.join('. ')}.`;
  }

  // Toss / venue / format
  if (/\btoss\b/.test(q)) return scoreboard.toss || REFUSAL_MESSAGE;
  if (/\b(venue|stadium|ground|where)\b/.test(q)) return `The match is at ${scoreboard.venue}.`;

  // Anything else we cannot confidently answer from match data -> refuse strictly
  return REFUSAL_MESSAGE;
}

export async function answerMatchQuestion(question, match, allBalls, summaries, config) {
  const round = match.current_round ?? 1;
  const roundBalls = allBalls.filter((b) => (b.round ?? 1) === round);
  const scoreboard = computeMatchScoreboard(match, allBalls, summaries);
  const deterministic = answerDeterministically(question, scoreboard, roundBalls);

  // If question is clearly out-of-scope, never call LLM
  const q = String(question || '').trim();
  for (const pat of OUT_OF_SCOPE_PATTERNS) {
    if (pat.test(q)) {
      return { answer: REFUSAL_MESSAGE, source: 'guardrail', grounded: true };
    }
  }

  if (!config || config.llmProvider === 'none') {
    return {
      answer: deterministic,
      source: deterministic === REFUSAL_MESSAGE ? 'guardrail' : 'grounded',
      grounded: true,
    };
  }

  const compactStats = buildCompactStats(scoreboard, roundBalls);
  const systemPrompt =
    'You are Krikbuzz AI, a strictly factual cricket match assistant. Answer using ONLY the numbers and facts in MATCH_STATS. ' +
    'NEVER invent, estimate, or recall outside statistics. If the question cannot be answered strictly from MATCH_STATS, reply with EXACTLY: ' +
    `"${REFUSAL_MESSAGE}" Keep answers concise (1-2 sentences).`;

  const llmAnswer = await callLLM({
    config,
    systemPrompt,
    userPrompt: `MATCH_STATS:\n${JSON.stringify(compactStats)}\n\nQUESTION: ${q}`,
    temperature: 0,
    maxTokens: 160,
  });

  if (!llmAnswer || !verifyGroundedNumbers(llmAnswer, compactStats)) {
    return {
      answer: deterministic,
      source: 'grounded',
      grounded: true,
    };
  }

  return {
    answer: llmAnswer,
    source: 'ai',
    grounded: true,
  };
}

// ---------------------------------------------------------------------------
// G2: AI Innings Summary with 3 Grounded Highlights
// ---------------------------------------------------------------------------
export async function generateInningsSummary({ match, roundBalls, innings, target, config }) {
  const inn = computeInningsStats(roundBalls, {
    innings,
    battingTeam: innings === 1 ? match.team_a : match.team_b,
    bowlingTeam: innings === 1 ? match.team_b : match.team_a,
    oversPerInnings: match.overs_per_innings,
    target,
  });

  const topBatter = [...inn.batting].sort((a, b) => b.runs - a.runs || a.balls - b.balls)[0];
  const topBowler = [...inn.bowling].sort((a, b) => b.wickets - a.wickets || a.runs - b.runs)[0];
  const bestOver = [...inn.oversBreakdown].sort((a, b) => b.runs - a.runs)[0];

  let summary = `${inn.battingTeam} posted ${inn.scoreText} in ${inn.overs} overs (run rate ${inn.runRate})`;
  if (innings === 1) {
    summary += `, setting ${inn.bowlingTeam} a target of ${inn.runs + 1}.`;
  } else if (target != null) {
    summary += inn.runs >= target
      ? `, chasing down the target of ${target} with ${inn.ballsRemaining} balls to spare.`
      : `, falling ${target - 1 - inn.runs} runs short of the target of ${target}.`;
  } else {
    summary += '.';
  }

  const highlights = [
    topBatter
      ? `${topBatter.name} top-scored with ${topBatter.runs}${topBatter.isOut ? '' : '*'} off ${topBatter.balls} balls (${topBatter.fours} fours, ${topBatter.sixes} sixes).`
      : `Team scored ${inn.runs} runs including ${inn.fours} fours and ${inn.sixes} sixes.`,
    topBowler && topBowler.wickets > 0
      ? `${topBowler.name} led the attack with ${topBowler.wickets}/${topBowler.runs} in ${topBowler.overs} overs (econ ${topBowler.economy}).`
      : `No wickets were claimed in ${inn.overs} overs; ${inn.extras.total} extras were conceded.`,
    bestOver
      ? `Over ${bestOver.over} was the most productive, yielding ${bestOver.runs} runs and ${bestOver.wickets} wicket${bestOver.wickets === 1 ? '' : 's'}.`
      : `Innings finished at a run rate of ${inn.runRate} with ${inn.dots} dot balls.`,
  ];

  if (config && config.llmProvider !== 'none') {
    const facts = {
      battingTeam: inn.battingTeam,
      bowlingTeam: inn.bowlingTeam,
      scoreText: inn.scoreText,
      overs: inn.overs,
      runRate: inn.runRate,
      target,
      fours: inn.fours,
      sixes: inn.sixes,
      extras: inn.extras.total,
      topBatter,
      topBowler,
      bestOver: bestOver ? { over: bestOver.over, runs: bestOver.runs, wickets: bestOver.wickets } : null,
    };
    const res = await callLLM({
      config,
      systemPrompt:
        'Return ONLY valid JSON: {"summary":"1 sentence","highlights":["h1","h2","h3"]}. ' +
        'Use ONLY facts and numbers from the input JSON. Exactly 3 highlights.',
      userPrompt: JSON.stringify(facts),
      temperature: 0.3,
      maxTokens: 220,
    });
    if (res) {
      try {
        const m = res.match(/\{[\s\S]*\}/);
        if (m) {
          const parsed = JSON.parse(m[0]);
          const valid =
            typeof parsed.summary === 'string' &&
            Array.isArray(parsed.highlights) &&
            parsed.highlights.length === 3 &&
            verifyGroundedNumbers(parsed.summary + ' ' + parsed.highlights.join(' '), facts);
          if (valid) {
            return {
              innings,
              battingTeam: inn.battingTeam,
              scoreText: inn.fullScoreText,
              summary: parsed.summary.trim(),
              highlights: parsed.highlights.map((h) => String(h).trim()),
              source: 'ai',
            };
          }
        }
      } catch {
        // Fall through to grounded summary
      }
    }
  }

  return {
    innings,
    battingTeam: inn.battingTeam,
    scoreText: inn.fullScoreText,
    summary,
    highlights,
    source: 'grounded',
  };
}
