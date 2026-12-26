// Krikbuzz Live — Mobile-First Real-Time Cricket Match Centre (PWA)
const STORAGE = {
  token: 'krikbuzz_token',
  user: 'krikbuzz_user',
  alerts: 'krikbuzz_wicket_alerts',
  cachePrefix: 'krikbuzz_cache_',
};

const state = {
  matchId: 'demo',
  matches: [],
  scoreboard: null,
  balls: [],
  ballsBySeq: new Map(),
  lastSeq: 0,
  chatMessages: [],
  leaderboard: [],
  myPredictions: [],
  activeInningsTab: 1,
  token: localStorage.getItem(STORAGE.token) || null,
  user: safeParse(localStorage.getItem(STORAGE.user)),
  authMode: 'login',
  ws: null,
  wsRetries: 0,
  reconnectTimer: null,
  wicketAlerts: localStorage.getItem(STORAGE.alerts) === '1',
  swReg: null,
  recognition: null,
  listening: false,
};

function safeParse(str) {
  try { return str ? JSON.parse(str) : null; } catch { return null; }
}

function esc(val) {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function $(id) { return document.getElementById(id); }

function showToast(message, variant = 'info', duration = 3500) {
  const region = $('toast-region');
  const el = document.createElement('div');
  el.className = `toast ${variant}`;
  el.textContent = message;
  region.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transition = 'opacity 0.25s ease';
    setTimeout(() => el.remove(), 250);
  }, duration);
}

function setConnStatus(status, label) {
  const pill = $('conn-pill');
  pill.className = `conn-pill ${status}`;
  $('conn-text').textContent = label;
}

function formatTime(iso) {
  if (!iso) return '';
  try {
    return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

function chipClass(ball) {
  if (ball.isWicket) return 'wicket';
  if (ball.extraType === 'wide' || ball.extraType === 'noball' || ball.extraType === 'bye' || ball.extraType === 'legbye') return 'extra';
  if (ball.runsBat === 6) return 'six';
  if (ball.runsBat === 4) return 'four';
  return '';
}

function chipText(ball) {
  if (ball.isWicket) return 'W';
  if (ball.extraType === 'wide') return ball.runsExtra > 1 ? `${ball.runsExtra}Wd` : 'Wd';
  if (ball.extraType === 'noball') return ball.runsBat > 0 ? `${ball.runsBat}Nb` : 'Nb';
  if (ball.extraType === 'bye') return `${ball.runsExtra}B`;
  if (ball.extraType === 'legbye') return `${ball.runsExtra}Lb`;
  return String(ball.runsBat ?? ball.runsTotal ?? 0);
}

async function api(path, options = {}) {
  const headers = { 'Content-Type': 'application/json', ...(options.headers || {}) };
  if (state.token) headers.Authorization = `Bearer ${state.token}`;
  const res = await fetch(path, { ...options, headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `Request failed (${res.status})`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

// ---------------------------------------------------------------------------
// Offline Scorecard Cache (PWA Bonus)
// ---------------------------------------------------------------------------
function saveOfflineSnapshot() {
  if (!state.scoreboard) return;
  try {
    localStorage.setItem(STORAGE.cachePrefix + state.matchId, JSON.stringify({
      savedAt: Date.now(),
      scoreboard: state.scoreboard,
      balls: state.balls.slice(-40),
    }));
  } catch { /* ignore quota */ }
}

function loadOfflineSnapshot(matchId) {
  const snap = safeParse(localStorage.getItem(STORAGE.cachePrefix + matchId));
  if (!snap || !snap.scoreboard) return false;
  state.scoreboard = snap.scoreboard;
  state.balls = snap.balls || [];
  state.ballsBySeq = new Map(state.balls.map((b) => [b.seq, b]));
  state.lastSeq = snap.scoreboard.lastSeq || (state.balls.at(-1)?.seq ?? 0);
  renderScoreboard();
  renderFeed();
  renderScorecard();
  return true;
}

// ---------------------------------------------------------------------------
// Wicket Push Notifications (Bonus)
// ---------------------------------------------------------------------------
async function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  try {
    state.swReg = await navigator.serviceWorker.register('/sw.js');
  } catch { /* ignore */ }
}

function updateAlertsButton() {
  const btn = $('alerts-btn');
  btn.setAttribute('aria-pressed', state.wicketAlerts ? 'true' : 'false');
  btn.title = state.wicketAlerts ? 'Wicket alerts ON (click to disable)' : 'Enable wicket push alerts';
}

async function toggleWicketAlerts() {
  if (state.wicketAlerts) {
    state.wicketAlerts = false;
    localStorage.setItem(STORAGE.alerts, '0');
    updateAlertsButton();
    showToast('Wicket alerts turned off.', 'info');
    return;
  }
  if ('Notification' in window) {
    const perm = Notification.permission === 'granted' ? 'granted' : await Notification.requestPermission();
    if (perm !== 'granted') {
      showToast('Browser notifications blocked — in-app wicket alerts enabled.', 'error');
    } else {
      showToast('Wicket push notifications enabled!', 'info');
      api('/api/notifications/subscribe', {
        method: 'POST',
        body: JSON.stringify({ endpoint: `local://${state.user?.id || 'anon'}/${state.matchId}`, matchId: state.matchId }),
      }).catch(() => {});
    }
  } else {
    showToast('In-app wicket alerts enabled!', 'info');
  }
  state.wicketAlerts = true;
  localStorage.setItem(STORAGE.alerts, '1');
  updateAlertsButton();
}

function notifyWicket(ball) {
  const title = `WICKET! ${ball.scoreAfter || ''}`;
  const body = `${ball.dismissedBatter || ball.batsman} (${ball.wicketType || 'out'}) b ${ball.bowler}`;
  showToast(`${title} — ${body}`, 'wicket', 5500);

  if (!state.wicketAlerts || !('Notification' in window) || Notification.permission !== 'granted') return;
  if (state.swReg && state.swReg.showNotification) {
    state.swReg.showNotification(title, {
      body,
      icon: '/icons/icon.svg',
      badge: '/icons/icon.svg',
      tag: `wicket-${ball.seq}`,
      renotify: true,
    }).catch(() => {});
  } else {
    try { new Notification(title, { body, icon: '/icons/icon.svg' }); } catch { /* ignore */ }
  }
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------
function renderScoreboard() {
  const sb = state.scoreboard;
  if (!sb) return;

  const ls = sb.liveScore;
  $('sb-format').textContent = sb.format;
  $('sb-venue').textContent = sb.venue;

  const statusEl = $('sb-status');
  statusEl.textContent = sb.status.replace('_', ' ').toUpperCase();
  statusEl.className = `status-badge ${sb.status === 'live' ? 'live' : 'locked'}`;

  $('sb-bat-team').textContent = ls.battingTeam;
  $('sb-inn-tag').textContent = sb.currentInnings === 2 ? '2nd Inn' : '1st Inn';
  $('sb-score').textContent = `${ls.runs}/${ls.wickets}`;
  $('sb-overs').textContent = `(${ls.overs} / ${sb.oversPerInnings} ov)`;
  $('sb-rr').textContent = Number(ls.runRate || 0).toFixed(2);
  $('sb-seq').textContent = `#${state.lastSeq || sb.lastSeq || 0}`;

  if (ls.target != null) {
    $('metric-target').classList.remove('hidden');
    $('metric-rrr').classList.remove('hidden');
    $('sb-target').textContent = String(ls.target);
    $('sb-rrr').textContent = ls.runsNeeded > 0 ? Number(ls.requiredRunRate || 0).toFixed(2) : '—';
  } else {
    $('metric-target').classList.add('hidden');
    $('metric-rrr').classList.add('hidden');
  }

  let eq = sb.toss;
  if (sb.resultText) eq = `Result: ${sb.resultText}`;
  else if (sb.status === 'innings_break' && sb.target) eq = `Innings break — ${sb.teamB} need ${sb.target} runs to win`;
  else if (ls.target != null && ls.runsNeeded != null) eq = `${ls.battingTeam} need ${ls.runsNeeded} run${ls.runsNeeded === 1 ? '' : 's'} off ${ls.ballsRemaining} ball${ls.ballsRemaining === 1 ? '' : 's'} to win`;
  else if (sb.isDemo) eq = `${sb.toss} · Round #${sb.round}`;
  $('sb-equation').textContent = eq;

  const inn = sb.innings[sb.currentInnings];
  if (inn.currentBatters.length > 0) {
    $('sb-batters').innerHTML = inn.currentBatters
      .map((b) => `<div>${esc(b.name)}${b.isOut ? '' : '*'} <strong>${b.runs}</strong> <span class="muted">(${b.balls})</span></div>`)
      .join('');
  } else {
    $('sb-batters').textContent = 'Waiting for first delivery…';
  }
  if (inn.currentBowler) {
    const bw = inn.currentBowler;
    $('sb-bowler').innerHTML = `<div>${esc(bw.name)} <strong>${bw.wickets}/${bw.runs}</strong> <span class="muted">(${bw.overs})</span></div>`;
  } else {
    $('sb-bowler').textContent = '—';
  }
  $('sb-partnership').textContent = `${inn.partnership.runs} (${inn.partnership.balls})`;

  // Recent balls pill ribbon
  const recent = inn.recentBalls || [];
  $('recent-balls').innerHTML = recent.length
    ? recent.map((b) => {
        const cls = b.isWicket ? 'wicket' : (b.extraType ? 'extra' : (b.runsBat === 6 ? 'six' : (b.runsBat === 4 ? 'four' : '')));
        return `<span class="ball-chip ${cls}" title="${esc(b.overLabel)}">${esc(b.display)}</span>`;
      }).join('')
    : '<span class="muted">No balls yet</span>';

  renderOverChart(inn);
  renderPredictionState();
  renderSummaries();
  updateAdminPanel();
  saveOfflineSnapshot();
}

function renderOverChart(inn) {
  const wrap = $('over-chart-wrap');
  const overs = inn.oversBreakdown || [];
  if (overs.length === 0) {
    wrap.classList.add('hidden');
    return;
  }
  wrap.classList.remove('hidden');
  const maxRuns = Math.max(12, ...overs.map((o) => o.runs));
  const width = 360;
  const height = 72;
  const gap = 6;
  const slot = Math.min(34, (width - gap) / Math.max(1, overs.length));
  const barW = Math.max(8, slot - gap);

  $('over-chart-sub').textContent = `4s: ${inn.fours} · 6s: ${inn.sixes} · Dots: ${inn.dots}`;
  $('over-chart').innerHTML = overs.map((ov, i) => {
    const h = Math.max(4, Math.round((ov.runs / maxRuns) * (height - 20)));
    const x = i * slot + gap;
    const y = height - h - 14;
    const fill = ov.runs >= 11 ? '#a855f7' : (ov.runs >= 6 ? '#10b981' : '#38bdf8');
    return `
      <g>
        <rect x="${x}" y="${y}" width="${barW}" height="${h}" rx="3" fill="${fill}" opacity="0.9">
          <title>Over ${ov.over}: ${ov.runs} runs, ${ov.wickets} wkts</title>
        </rect>
        ${ov.wickets > 0 ? `<circle cx="${x + barW / 2}" cy="${Math.max(5, y - 5)}" r="3.5" fill="#ef4444" />` : ''}
        <text x="${x + barW / 2}" y="${height - 2}" font-size="9" text-anchor="middle" fill="#94a3b8">${ov.over}</text>
      </g>
    `;
  }).join('');
}

function renderSummaries() {
  const container = $('summaries-container');
  const sums = state.scoreboard?.summaries || [];
  if (sums.length === 0) {
    container.classList.add('hidden');
    return;
  }
  container.classList.remove('hidden');
  container.innerHTML = sums.map((s) => `
    <article class="summary-card">
      <h3>Innings ${s.innings} Summary · ${esc(s.battingTeam)} ${esc(s.scoreText)} <span class="ai-pill">${s.source === 'ai' ? 'AI' : 'GROUNDED'}</span></h3>
      <p>${esc(s.summary)}</p>
      <ul>${(s.highlights || []).map((h) => `<li>${esc(h)}</li>`).join('')}</ul>
    </article>
  `).join('');
}

function renderFeed() {
  const feed = $('ball-feed');
  const round = state.scoreboard?.round;
  const displayBalls = state.balls
    .filter((b) => !round || (b.round ?? 1) === round)
    .slice()
    .reverse()
    .slice(0, 60);

  $('feed-count').textContent = `${displayBalls.length} ball${displayBalls.length === 1 ? '' : 's'}`;
  if (displayBalls.length === 0) {
    feed.innerHTML = '<div class="empty-state">Waiting for the next delivery…</div>';
    return;
  }

  feed.innerHTML = displayBalls.map((b) => {
    const cls = chipClass(b);
    return `
      <article class="ball-row ${cls}">
        <div class="ball-over">${esc(b.overLabel)}</div>
        <span class="ball-chip ${cls}">${esc(chipText(b))}</span>
        <div>
          <div class="ball-comm">
            ${esc(b.commentary)}
            ${b.commentarySource === 'ai' ? '<span class="ai-pill">AI</span>' : ''}
          </div>
          <div class="ball-sub">#${b.seq} · Inn ${b.innings} · ${esc(b.scoreAfter)}</div>
        </div>
      </article>
    `;
  }).join('');
}

function renderScorecard() {
  const body = $('scorecard-body');
  const sb = state.scoreboard;
  if (!sb) return;
  const inn = sb.innings[state.activeInningsTab];
  if (!inn || inn.totalDeliveries === 0) {
    body.innerHTML = `<div class="empty-state">Innings ${state.activeInningsTab} hasn't started yet.</div>`;
    return;
  }

  const batRows = inn.batting.map((b) => `
    <tr>
      <td><strong>${esc(b.name)}${b.isOut ? '' : '*'}</strong><span class="dismissal-text">${esc(b.dismissal)}</span></td>
      <td><strong>${b.runs}</strong></td>
      <td>${b.balls}</td>
      <td>${b.fours}</td>
      <td>${b.sixes}</td>
      <td>${b.strikeRate.toFixed(1)}</td>
    </tr>
  `).join('');

  const bowlRows = inn.bowling.map((bw) => `
    <tr>
      <td><strong>${esc(bw.name)}</strong></td>
      <td>${esc(bw.overs)}</td>
      <td>${bw.maidens}</td>
      <td>${bw.runs}</td>
      <td><strong>${bw.wickets}</strong></td>
      <td>${bw.economy.toFixed(2)}</td>
    </tr>
  `).join('');

  const fow = inn.fallOfWickets.length
    ? `<p class="muted"><strong>Fall of wickets:</strong> ${inn.fallOfWickets.map((f) => `${f.wicket}-${f.runs} (${esc(f.batter)}, ${f.overs})`).join(', ')}</p>`
    : '';

  body.innerHTML = `
    <div class="sc-table-wrap">
      <h3 class="sc-title">${esc(inn.battingTeam)} — ${esc(inn.fullScoreText)} (RR ${inn.runRate.toFixed(2)})</h3>
      <table class="sc-table">
        <thead><tr><th>Batter</th><th>R</th><th>B</th><th>4s</th><th>6s</th><th>SR</th></tr></thead>
        <tbody>${batRows}</tbody>
      </table>
      <p class="muted">Extras: ${inn.extras.total} (wd ${inn.extras.wide}, nb ${inn.extras.noball}, b ${inn.extras.bye}, lb ${inn.extras.legbye})</p>
      ${fow}
    </div>
    <div class="sc-table-wrap">
      <h3 class="sc-title">Bowling — ${esc(inn.bowlingTeam)}</h3>
      <table class="sc-table">
        <thead><tr><th>Bowler</th><th>O</th><th>M</th><th>R</th><th>W</th><th>Econ</th></tr></thead>
        <tbody>${bowlRows}</tbody>
      </table>
    </div>
  `;
}

function renderPredictionState() {
  const pw = state.scoreboard?.predictionWindow;
  const label = $('predict-over-label');
  const badge = $('predict-lock-badge');
  const buttons = document.querySelectorAll('.bucket-btn');

  if (!pw || !pw.isOpen || !pw.over) {
    label.textContent = 'Predictions closed';
    badge.textContent = 'LOCKED';
    badge.className = 'status-badge locked';
    buttons.forEach((b) => { b.disabled = true; b.classList.remove('selected'); });
    return;
  }

  label.textContent = `Innings ${pw.innings} · Over ${pw.over}`;
  const existing = state.myPredictions.find((p) => p.innings === pw.innings && p.over === pw.over);
  if (existing) {
    badge.textContent = `PICKED ${existing.bucket}`;
    badge.className = 'status-badge open';
    buttons.forEach((b) => {
      b.disabled = true;
      b.classList.toggle('selected', b.dataset.bucket === existing.bucket);
    });
  } else {
    badge.textContent = 'OPEN';
    badge.className = 'status-badge open';
    buttons.forEach((b) => {
      b.disabled = false;
      b.classList.remove('selected');
    });
  }
}

function renderMyPredictions() {
  const wrap = $('my-predictions-wrap');
  const box = $('my-predictions');
  if (!state.user || state.myPredictions.length === 0) {
    wrap.classList.add('hidden');
    return;
  }
  wrap.classList.remove('hidden');
  box.innerHTML = state.myPredictions.slice(0, 5).map((p) => {
    const right = p.status === 'scored'
      ? `<span class="pred-pts ${p.points === 0 ? 'zero' : ''}">${p.actualRuns} runs (${esc(p.actualBucket)}) · +${p.points}</span>`
      : `<span class="muted">Pending</span>`;
    return `<div class="pred-item"><span>Inn ${p.innings}, Ov ${p.over}: <strong>${esc(p.bucket)}</strong></span>${right}</div>`;
  }).join('');
}

function renderLeaderboard() {
  const el = $('leaderboard');
  if (!state.leaderboard || state.leaderboard.length === 0) {
    el.innerHTML = '<div class="empty-state compact">No scores yet — predict an over to climb the board!</div>';
    return;
  }
  el.innerHTML = state.leaderboard.map((row) => `
    <div class="lb-row">
      <span class="lb-rank">#${row.rank}</span>
      <div>
        <div class="lb-name">${esc(row.name)}</div>
        <div class="lb-sub">${row.exactHits} exact · ${row.adjacentHits} close · ${row.totalPredictions} picks</div>
      </div>
      <span class="lb-pts">${row.points} pts</span>
    </div>
  `).join('');
}

function renderChat() {
  const el = $('chat-messages');
  if (!state.chatMessages.length) {
    el.innerHTML = '<div class="empty-state compact">Be the first fan to cheer!</div>';
    return;
  }
  el.innerHTML = state.chatMessages.map((m) => `
    <div class="chat-msg">
      <div class="chat-msg-head">
        <span class="chat-author ${m.userRole === 'admin' ? 'admin' : ''}">${esc(m.userName)}${m.userRole === 'admin' ? ' ★' : ''}</span>
        <span class="chat-time">${esc(formatTime(m.createdAt))}</span>
      </div>
      <div>${esc(m.text)}</div>
    </div>
  `).join('');
  el.scrollTop = el.scrollHeight;
}

function updateAuthUI() {
  const btn = $('auth-btn');
  const chatInput = $('chat-input');
  if (state.user) {
    btn.textContent = `${state.user.name.split(' ')[0]} · Out`;
    btn.title = `Signed in as ${state.user.email} (${state.user.role}). Click to sign out.`;
    chatInput.placeholder = 'Cheer on your team…';
  } else {
    btn.textContent = 'Sign in';
    btn.title = 'Sign in or create a fan account';
    chatInput.placeholder = 'Sign in to join the chat…';
  }
  updateAdminPanel();
  renderMyPredictions();
}

function updateAdminPanel() {
  const panel = $('admin-panel');
  if (state.user?.role === 'admin') panel.classList.remove('hidden');
  else panel.classList.add('hidden');
}

// ---------------------------------------------------------------------------
// Data loading & WebSocket live sync with replay
// ---------------------------------------------------------------------------
async function loadMatches() {
  const data = await api('/api/matches');
  state.matches = data.matches || [];
  const select = $('match-select');
  select.innerHTML = state.matches.map((m) =>
    `<option value="${esc(m.id)}" ${m.id === state.matchId ? 'selected' : ''}>${esc(m.shortTitle)} (${esc(m.status.toUpperCase())})</option>`
  ).join('');
}

async function loadMatchState(matchId) {
  state.matchId = matchId;
  state.balls = [];
  state.ballsBySeq = new Map();
  state.lastSeq = 0;
  state.chatMessages = [];
  state.leaderboard = [];
  state.myPredictions = [];
  $('sync-banner').classList.add('hidden');

  try {
    const [matchRes, ballsRes, lbRes, chatRes] = await Promise.all([
      api(`/api/matches/${encodeURIComponent(matchId)}`),
      api(`/api/matches/${encodeURIComponent(matchId)}/balls?since=0`),
      api(`/api/matches/${encodeURIComponent(matchId)}/leaderboard`),
      api(`/api/matches/${encodeURIComponent(matchId)}/chat?limit=50`),
    ]);
    $('offline-banner').classList.add('hidden');
    state.scoreboard = matchRes.match;
    state.activeInningsTab = matchRes.match.currentInnings || 1;
    for (const b of ballsRes.balls || []) {
      state.ballsBySeq.set(b.seq, b);
      if (b.seq > state.lastSeq) state.lastSeq = b.seq;
    }
    state.balls = Array.from(state.ballsBySeq.values()).sort((a, b) => a.seq - b.seq);
    state.leaderboard = lbRes.leaderboard || [];
    state.chatMessages = chatRes.messages || [];

    if (state.user) {
      loadMyPredictions().catch(() => {});
    }

    syncInningsButtons();
    renderScoreboard();
    renderFeed();
    renderScorecard();
    renderLeaderboard();
    renderChat();
    connectWebSocket(false);
  } catch (err) {
    if (!navigator.onLine || err.name === 'TypeError') {
      $('offline-banner').classList.remove('hidden');
      loadOfflineSnapshot(matchId);
      setConnStatus('offline', 'Offline');
    } else {
      showToast(err.message || 'Failed to load match', 'error');
    }
  }
}

async function loadMyPredictions() {
  if (!state.user) return;
  const res = await api(`/api/matches/${encodeURIComponent(state.matchId)}/predictions/me`);
  state.myPredictions = res.predictions || [];
  renderMyPredictions();
  renderPredictionState();
}

function connectWebSocket(isReconnect = false) {
  if (state.reconnectTimer) {
    clearTimeout(state.reconnectTimer);
    state.reconnectTimer = null;
  }
  if (state.ws) {
    try {
      state.ws.onclose = null;
      state.ws.close();
    } catch { /* ignore */ }
  }

  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const url = `${proto}//${location.host}/ws?matchId=${encodeURIComponent(state.matchId)}&since=${state.lastSeq}`;
  setConnStatus('connecting', isReconnect ? 'Reconnecting' : 'Connecting');

  const ws = new WebSocket(url);
  state.ws = ws;

  ws.onopen = () => {
    state.wsRetries = 0;
    setConnStatus('connected', 'Live');
  };

  ws.onmessage = (event) => {
    let msg;
    try { msg = JSON.parse(event.data); } catch { return; }
    handleWsMessage(msg, isReconnect);
  };

  ws.onerror = () => {
    setConnStatus('error', 'Error');
  };

  ws.onclose = () => {
    if (state.ws !== ws) return;
    setConnStatus('offline', 'Reconnecting');
    const delay = Math.min(8000, 600 * Math.pow(1.6, state.wsRetries));
    state.wsRetries += 1;
    state.reconnectTimer = setTimeout(() => connectWebSocket(true), delay);
  };
}

function handleWsMessage(msg, isReconnect) {
  if (msg.type === 'ball') {
    const ball = msg.ball || msg;
    if (ball.seq <= state.lastSeq && state.ballsBySeq.has(ball.seq)) return;

    state.ballsBySeq.set(ball.seq, ball);
    state.balls = Array.from(state.ballsBySeq.values()).sort((a, b) => a.seq - b.seq);
    if (ball.seq > state.lastSeq) state.lastSeq = ball.seq;
    if (msg.scoreboard) {
      state.scoreboard = msg.scoreboard;
      state.activeInningsTab = msg.scoreboard.currentInnings || state.activeInningsTab;
      syncInningsButtons();
    }

    renderScoreboard();
    renderFeed();
    renderScorecard();

    if (ball.isWicket) notifyWicket(ball);
    else if (ball.runsBat === 6) showToast(`SIX! ${ball.batsman} launches ${ball.bowler} for 6!`, 'boundary', 2600);
  } else if (msg.type === 'snapshot') {
    if (msg.scoreboard) {
      state.scoreboard = msg.scoreboard;
      state.lastSeq = Math.max(state.lastSeq, msg.lastSeq || 0);
      renderScoreboard();
      renderScorecard();
    }
    if (isReconnect && msg.replayedCount > 0) {
      const banner = $('sync-banner');
      banner.textContent = `Caught up — replayed ${msg.replayedCount} missed ball${msg.replayedCount === 1 ? '' : 's'} in order.`;
      banner.classList.remove('hidden');
      setTimeout(() => banner.classList.add('hidden'), 4500);
    }
  } else if (msg.type === 'commentary') {
    const existing = state.ballsBySeq.get(msg.seq);
    if (existing) {
      existing.commentary = msg.commentary;
      existing.commentarySource = msg.source || 'ai';
      renderFeed();
    }
  } else if (msg.type === 'chat' && msg.message) {
    state.chatMessages.push(msg.message);
    if (state.chatMessages.length > 100) state.chatMessages.shift();
    renderChat();
  } else if (msg.type === 'leaderboard') {
    state.leaderboard = msg.leaderboard || [];
    renderLeaderboard();
    if (state.user) {
      const myScored = (msg.scored || []).find((s) => s.userId === state.user.id);
      if (myScored) {
        showToast(`Over ${myScored.over} scored: +${myScored.points} pts! (${myScored.actualRuns} runs)`, myScored.points > 0 ? 'info' : 'error', 4200);
      }
      loadMyPredictions().catch(() => {});
    }
  } else if (msg.type === 'innings_summary' && msg.summary) {
    if (state.scoreboard) {
      const list = state.scoreboard.summaries || [];
      const filtered = list.filter((s) => s.innings !== msg.summary.innings);
      filtered.push(msg.summary);
      state.scoreboard.summaries = filtered.sort((a, b) => a.innings - b.innings);
      renderSummaries();
      showToast(`Innings ${msg.summary.innings} AI Summary ready!`, 'info', 4000);
    }
  } else if (msg.type === 'innings_start' && msg.scoreboard) {
    state.scoreboard = msg.scoreboard;
    state.activeInningsTab = 2;
    syncInningsButtons();
    renderScoreboard();
    renderScorecard();
    showToast(`2nd Innings started! Target: ${msg.target}`, 'info', 4000);
  } else if (msg.type === 'match_reset' && msg.scoreboard) {
    state.scoreboard = msg.scoreboard;
    state.activeInningsTab = 1;
    syncInningsButtons();
    renderScoreboard();
    renderFeed();
    renderScorecard();
    if (state.user) loadMyPredictions().catch(() => {});
    showToast(`New live match round #${msg.round} started!`, 'info', 3500);
  }
}

// ---------------------------------------------------------------------------
// Tabs & Navigation
// ---------------------------------------------------------------------------
function syncInningsButtons() {
  document.querySelectorAll('.inn-btn').forEach((btn) => {
    btn.classList.toggle('active', Number(btn.dataset.inn) === state.activeInningsTab);
  });
}

function initTabs() {
  // Mobile tabs
  document.querySelectorAll('[data-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.dataset.tab;
      document.querySelectorAll('[data-tab]').forEach((b) => {
        const active = b === btn;
        b.classList.toggle('active', active);
        b.setAttribute('aria-selected', String(active));
      });
      document.querySelectorAll('.panel').forEach((p) => {
        p.classList.toggle('active', p.dataset.panel === target);
      });
    });
  });

  // Desktop left panels
  document.querySelectorAll('[data-left-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.dataset.leftTab;
      document.querySelectorAll('[data-left-tab]').forEach((b) => {
        const active = b === btn;
        b.classList.toggle('active', active);
        b.setAttribute('aria-selected', String(active));
      });
      document.querySelectorAll('.col-primary .panel').forEach((p) => {
        p.classList.toggle('desktop-active', p.dataset.panel === target);
      });
    });
  });

  // Desktop right panels
  document.querySelectorAll('[data-right-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.dataset.rightTab;
      document.querySelectorAll('[data-right-tab]').forEach((b) => {
        const active = b === btn;
        b.classList.toggle('active', active);
        b.setAttribute('aria-selected', String(active));
      });
      document.querySelectorAll('.col-secondary .panel').forEach((p) => {
        p.classList.toggle('desktop-active', p.dataset.panel === target);
      });
    });
  });

  // Initial desktop active defaults
  $('panel-feed').classList.add('desktop-active');
  $('panel-predict').classList.add('desktop-active');

  document.querySelectorAll('.inn-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.activeInningsTab = Number(btn.dataset.inn);
      syncInningsButtons();
      renderScorecard();
    });
  });
}

// ---------------------------------------------------------------------------
// Auth Modal
// ---------------------------------------------------------------------------
function openAuthModal(mode = 'login') {
  state.authMode = mode;
  $('auth-modal').classList.remove('hidden');
  $('auth-error').classList.add('hidden');
  updateAuthModeUI();
}

function closeAuthModal() {
  $('auth-modal').classList.add('hidden');
}

function updateAuthModeUI() {
  const isSignup = state.authMode === 'signup';
  $('auth-modal-title').textContent = isSignup ? 'Create your fan account' : 'Sign in to Krikbuzz Live';
  $('auth-name-group').classList.toggle('hidden', !isSignup);
  $('auth-name').required = isSignup;
  $('auth-submit-btn').textContent = isSignup ? 'Create account' : 'Log in';
  document.querySelectorAll('[data-auth-mode]').forEach((b) => {
    b.classList.toggle('active', b.dataset.authMode === state.authMode);
  });
}

function initAuth() {
  $('auth-btn').addEventListener('click', () => {
    if (state.user) {
      state.user = null;
      state.token = null;
      state.myPredictions = [];
      localStorage.removeItem(STORAGE.token);
      localStorage.removeItem(STORAGE.user);
      updateAuthUI();
      renderPredictionState();
      showToast('Signed out.', 'info');
    } else {
      openAuthModal('login');
    }
  });

  $('auth-close-btn').addEventListener('click', closeAuthModal);
  $('auth-modal').addEventListener('click', (e) => {
    if (e.target === $('auth-modal')) closeAuthModal();
  });

  document.querySelectorAll('[data-auth-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.authMode = btn.dataset.authMode;
      updateAuthModeUI();
    });
  });

  $('auth-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = $('auth-error');
    errEl.classList.add('hidden');
    const email = $('auth-email').value.trim();
    const password = $('auth-password').value;
    const name = $('auth-name').value.trim();
    const path = state.authMode === 'signup' ? '/api/auth/signup' : '/api/auth/login';
    const body = state.authMode === 'signup' ? { email, password, name } : { email, password };

    try {
      const data = await api(path, { method: 'POST', body: JSON.stringify(body) });
      state.token = data.token;
      state.user = data.user;
      localStorage.setItem(STORAGE.token, data.token);
      localStorage.setItem(STORAGE.user, JSON.stringify(data.user));
      closeAuthModal();
      updateAuthUI();
      loadMyPredictions().catch(() => {});
      showToast(`Welcome, ${data.user.name}!`, 'info');
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    }
  });

  // Verify existing token silently
  if (state.token) {
    api('/api/auth/me')
      .then((res) => { state.user = res.user; updateAuthUI(); })
      .catch(() => {
        state.token = null;
        state.user = null;
        localStorage.removeItem(STORAGE.token);
        localStorage.removeItem(STORAGE.user);
        updateAuthUI();
      });
  }
}

// ---------------------------------------------------------------------------
// Predictions, Chat, Ask AI & Voice, Admin Simulator
// ---------------------------------------------------------------------------
function initInteractions() {
  // Match switch
  $('match-select').addEventListener('change', (e) => {
    loadMatchState(e.target.value);
  });

  $('alerts-btn').addEventListener('click', toggleWicketAlerts);

  // Predictions
  document.querySelectorAll('.bucket-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (!state.user) {
        openAuthModal('login');
        return;
      }
      const pw = state.scoreboard?.predictionWindow;
      if (!pw?.isOpen || !pw.over) return;
      const fb = $('predict-feedback');
      fb.textContent = 'Submitting prediction…';
      try {
        await api(`/api/matches/${encodeURIComponent(state.matchId)}/predictions`, {
          method: 'POST',
          body: JSON.stringify({ innings: pw.innings, over: pw.over, bucket: btn.dataset.bucket }),
        });
        fb.textContent = `Locked in ${btn.dataset.bucket} for Innings ${pw.innings}, Over ${pw.over}!`;
        showToast(`Prediction saved: ${btn.dataset.bucket} runs`, 'info');
        await loadMyPredictions();
      } catch (err) {
        fb.textContent = err.message;
        showToast(err.message, 'error');
      }
    });
  });

  $('refresh-lb-btn').addEventListener('click', async () => {
    const res = await api(`/api/matches/${encodeURIComponent(state.matchId)}/leaderboard`);
    state.leaderboard = res.leaderboard || [];
    renderLeaderboard();
  });

  // Chat
  $('chat-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = $('chat-error');
    errEl.classList.add('hidden');
    if (!state.user) {
      openAuthModal('login');
      return;
    }
    const input = $('chat-input');
    const text = input.value.trim();
    if (!text) return;

    $('chat-send-btn').disabled = true;
    try {
      await api(`/api/matches/${encodeURIComponent(state.matchId)}/chat`, {
        method: 'POST',
        body: JSON.stringify({ text }),
      });
      input.value = '';
    } catch (err) {
      errEl.textContent = err.status === 422
        ? `Blocked by AI moderation: ${err.data?.reason || err.message}`
        : err.message;
      errEl.classList.remove('hidden');
    } finally {
      $('chat-send-btn').disabled = false;
    }
  });

  // Ask AI
  async function submitQuestion(question) {
    const q = String(question || '').trim();
    if (!q) return;
    const hist = $('ask-history');
    if (hist.querySelector('.empty-state')) hist.innerHTML = '';

    const userBubble = document.createElement('div');
    userBubble.className = 'ask-bubble user';
    userBubble.textContent = q;
    hist.appendChild(userBubble);

    const aiBubble = document.createElement('div');
    aiBubble.className = 'ask-bubble ai';
    aiBubble.textContent = 'Checking stored match data…';
    hist.appendChild(aiBubble);
    hist.scrollTop = hist.scrollHeight;

    try {
      const res = await api(`/api/matches/${encodeURIComponent(state.matchId)}/ask`, {
        method: 'POST',
        body: JSON.stringify({ question: q }),
      });
      aiBubble.className = `ask-bubble ai ${res.source === 'guardrail' ? 'guardrail' : ''}`;
      aiBubble.innerHTML = `${esc(res.answer)}<span class="ask-src">${esc(res.source === 'ai' ? 'AI · Verified against DB' : (res.source === 'guardrail' ? 'Guardrail · Outside match data' : 'Grounded Match Stats'))}</span>`;
      if ($('tts-toggle').checked && 'speechSynthesis' in window) {
        try {
          window.speechSynthesis.cancel();
          window.speechSynthesis.speak(new SpeechSynthesisUtterance(res.answer));
        } catch { /* ignore */ }
      }
    } catch (err) {
      aiBubble.className = 'ask-bubble ai guardrail';
      aiBubble.textContent = err.message || 'Could not query match stats.';
    }
    hist.scrollTop = hist.scrollHeight;
  }

  $('ask-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const q = $('ask-input').value.trim();
    if (!q) return;
    $('ask-input').value = '';
    submitQuestion(q);
  });

  document.querySelectorAll('.chip-btn').forEach((btn) => {
    btn.addEventListener('click', () => submitQuestion(btn.dataset.q));
  });

  // Voice "Ask the match" (Bonus)
  const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
  const voiceBtn = $('voice-btn');
  const voiceStatus = $('voice-status');
  if (!SpeechRec) {
    voiceBtn.title = 'Voice input not supported in this browser';
    voiceStatus.textContent = 'Voice unavailable in browser';
    voiceBtn.disabled = true;
  } else {
    voiceBtn.addEventListener('click', () => {
      if (state.listening && state.recognition) {
        state.recognition.stop();
        return;
      }
      const rec = new SpeechRec();
      rec.lang = 'en-IN';
      rec.interimResults = true;
      rec.maxAlternatives = 1;
      state.recognition = rec;

      rec.onstart = () => {
        state.listening = true;
        voiceBtn.classList.add('listening');
        voiceBtn.setAttribute('aria-pressed', 'true');
        voiceStatus.textContent = 'Listening…';
      };
      rec.onresult = (event) => {
        const transcript = Array.from(event.results).map((r) => r[0].transcript).join(' ');
        $('ask-input').value = transcript;
        if (event.results[event.results.length - 1].isFinal) {
          submitQuestion(transcript);
          $('ask-input').value = '';
        }
      };
      rec.onerror = () => {
        voiceStatus.textContent = 'Mic error — try typing';
      };
      rec.onend = () => {
        state.listening = false;
        voiceBtn.classList.remove('listening');
        voiceBtn.setAttribute('aria-pressed', 'false');
        voiceStatus.textContent = '';
      };
      rec.start();
    });
  }

  // Admin quick simulate controls
  document.querySelectorAll('[data-sim]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const action = btn.dataset.sim;
      const payloads = {
        ball: {},
        4: { runs: 4 },
        6: { runs: 6 },
        wicket: { wicket: true },
        wide: { extra: 'wide' },
        over: { count: 6 },
        reset: { reset: true },
      };
      try {
        await api(`/api/matches/${encodeURIComponent(state.matchId)}/simulate`, {
          method: 'POST',
          body: JSON.stringify(payloads[action] || {}),
        });
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });

  // Online / offline listeners
  window.addEventListener('online', () => {
    $('offline-banner').classList.add('hidden');
    connectWebSocket(true);
  });
  window.addEventListener('offline', () => {
    $('offline-banner').classList.remove('hidden');
    setConnStatus('offline', 'Offline');
  });

  // Escape closes auth modal
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('auth-modal').classList.contains('hidden')) {
      closeAuthModal();
    }
  });
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------
async function boot() {
  initTabs();
  initAuth();
  initInteractions();
  updateAuthUI();
  updateAlertsButton();
  await registerServiceWorker();
  try {
    await loadMatches();
  } catch {
    // Offline fallback
  }
  await loadMatchState(state.matchId);
}

boot();
