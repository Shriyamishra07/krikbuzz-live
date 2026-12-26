import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { hashPassword } from './auth.js';

export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'fan' CHECK (role IN ('fan', 'admin')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS matches (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  short_title TEXT NOT NULL,
  team_a TEXT NOT NULL,
  team_a_short TEXT NOT NULL,
  team_b TEXT NOT NULL,
  team_b_short TEXT NOT NULL,
  venue TEXT NOT NULL,
  format TEXT NOT NULL,
  overs_per_innings INTEGER NOT NULL DEFAULT 10,
  status TEXT NOT NULL DEFAULT 'live' CHECK (status IN ('upcoming', 'live', 'innings_break', 'completed')),
  toss TEXT NOT NULL DEFAULT '',
  current_round INTEGER NOT NULL DEFAULT 1,
  current_innings INTEGER NOT NULL DEFAULT 1,
  batting_team TEXT NOT NULL,
  bowling_team TEXT NOT NULL,
  target INTEGER,
  result_text TEXT,
  is_demo INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS balls (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  round INTEGER NOT NULL DEFAULT 1,
  seq INTEGER NOT NULL,
  innings INTEGER NOT NULL CHECK (innings IN (1, 2)),
  over_num INTEGER NOT NULL,
  ball_in_over INTEGER NOT NULL,
  over_label TEXT NOT NULL,
  batsman TEXT NOT NULL,
  non_striker TEXT NOT NULL,
  bowler TEXT NOT NULL,
  runs_bat INTEGER NOT NULL DEFAULT 0,
  extra_type TEXT CHECK (extra_type IN ('wide', 'noball', 'bye', 'legbye')),
  runs_extra INTEGER NOT NULL DEFAULT 0,
  runs_total INTEGER NOT NULL DEFAULT 0,
  is_legal INTEGER NOT NULL DEFAULT 1,
  is_wicket INTEGER NOT NULL DEFAULT 0,
  wicket_type TEXT,
  dismissed_batter TEXT,
  shot TEXT,
  score_after TEXT NOT NULL DEFAULT '',
  commentary TEXT NOT NULL DEFAULT '',
  commentary_source TEXT NOT NULL DEFAULT 'template',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE(match_id, seq)
);

CREATE INDEX IF NOT EXISTS idx_balls_match_seq ON balls(match_id, seq);
CREATE INDEX IF NOT EXISTS idx_balls_match_round_inn_over ON balls(match_id, round, innings, over_num);

CREATE TABLE IF NOT EXISTS predictions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  round INTEGER NOT NULL DEFAULT 1,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  innings INTEGER NOT NULL CHECK (innings IN (1, 2)),
  over_num INTEGER NOT NULL,
  bucket TEXT NOT NULL CHECK (bucket IN ('0-5', '6-10', '11+')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'scored')),
  actual_runs INTEGER,
  actual_bucket TEXT,
  points INTEGER,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  scored_at TEXT,
  UNIQUE(match_id, round, user_id, innings, over_num)
);

CREATE INDEX IF NOT EXISTS idx_predictions_lookup ON predictions(match_id, round, innings, over_num, status);
CREATE INDEX IF NOT EXISTS idx_predictions_match_user ON predictions(match_id, user_id);

CREATE TABLE IF NOT EXISTS chat_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  user_name TEXT NOT NULL,
  user_role TEXT NOT NULL DEFAULT 'fan',
  text TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_chat_match_id ON chat_messages(match_id, id DESC);

CREATE TABLE IF NOT EXISTS innings_summaries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  round INTEGER NOT NULL DEFAULT 1,
  innings INTEGER NOT NULL CHECK (innings IN (1, 2)),
  batting_team TEXT NOT NULL,
  score_text TEXT NOT NULL,
  summary TEXT NOT NULL,
  highlights_json TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'grounded',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE(match_id, round, innings)
);

CREATE TABLE IF NOT EXISTS push_subscriptions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  match_id TEXT NOT NULL DEFAULT 'demo',
  endpoint TEXT NOT NULL UNIQUE,
  keys_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
`;

export function openDatabase(dbPath, config) {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA_SQL);
  seedDatabase(db, config);
  return db;
}

function seedDatabase(db, config) {
  if (config?.adminEmail && config?.adminPassword) {
    const existingAdmin = db.prepare('SELECT id FROM users WHERE email = ?').get(config.adminEmail);
    if (!existingAdmin) {
      const hash = hashPassword(config.adminPassword);
      db.prepare('INSERT INTO users (email, name, password_hash, role) VALUES (?, ?, ?, ?)')
        .run(config.adminEmail, config.adminName || 'Match Admin', hash, 'admin');
    }
  }

  // Always-live demo match
  const demoExists = db.prepare('SELECT id FROM matches WHERE id = ?').get('demo');
  if (!demoExists) {
    db.prepare(`
      INSERT INTO matches (
        id, title, short_title, team_a, team_a_short, team_b, team_b_short,
        venue, format, overs_per_innings, status, toss, current_round, current_innings,
        batting_team, bowling_team, target, result_text, is_demo
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'demo',
      'Mumbai Mavericks vs Bengaluru Blazers',
      'MUM vs BLR',
      'Mumbai Mavericks',
      'MUM',
      'Bengaluru Blazers',
      'BLR',
      'Wankhede Stadium, Mumbai',
      'T10 Live',
      config?.demoOversPerInnings ?? 10,
      'live',
      'Mumbai Mavericks won the toss and elected to bat',
      1,
      1,
      'Mumbai Mavericks',
      'Bengaluru Blazers',
      null,
      null,
      1
    );
  }

  // Secondary completed classic fixture so match switching feels authentic
  const classicExists = db.prepare('SELECT id FROM matches WHERE id = ?').get('classic-thriller');
  if (!classicExists) {
    db.prepare(`
      INSERT INTO matches (
        id, title, short_title, team_a, team_a_short, team_b, team_b_short,
        venue, format, overs_per_innings, status, toss, current_round, current_innings,
        batting_team, bowling_team, target, result_text, is_demo
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'classic-thriller',
      'India XI vs Australia XI — Super Over Classic',
      'IND vs AUS',
      'India XI',
      'IND',
      'Australia XI',
      'AUS',
      'Melbourne Cricket Ground',
      'T2 Classic',
      2,
      'completed',
      'Australia XI won the toss and elected to bowl',
      1,
      2,
      'Australia XI',
      'India XI',
      26,
      'India XI won by 3 runs',
      0
    );

    const insertBall = db.prepare(`
      INSERT INTO balls (
        match_id, round, seq, innings, over_num, ball_in_over, over_label,
        batsman, non_striker, bowler, runs_bat, extra_type, runs_extra, runs_total,
        is_legal, is_wicket, wicket_type, dismissed_batter, shot, score_after,
        commentary, commentary_source
      ) VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'template')
    `);

    const classicBalls = [
      // Innings 1: India XI 25/1 (2.0 overs)
      [1, 1, 1, 1, '0.1', 'R. Sharma', 'V. Kohli', 'M. Starc', 4, null, 0, 4, 1, 0, null, null, 'cover drive', '4/0 (0.1)', 'Starc to Sharma, FOUR! Crisp cover drive races away to the rope.'],
      [2, 1, 1, 2, '0.2', 'R. Sharma', 'V. Kohli', 'M. Starc', 0, null, 0, 0, 1, 0, null, null, 'defensive', '4/0 (0.2)', 'Starc to Sharma, no run. Tight length outside off, defended back.'],
      [3, 1, 1, 3, '0.3', 'R. Sharma', 'V. Kohli', 'M. Starc', 6, null, 0, 6, 1, 0, null, null, 'pull shot', '10/0 (0.3)', 'Starc to Sharma, SIX! Short ball dispatched deep into the square-leg stands.'],
      [4, 1, 1, 4, '0.4', 'R. Sharma', 'V. Kohli', 'M. Starc', 1, null, 0, 1, 1, 0, null, null, 'clip', '11/0 (0.4)', 'Starc to Sharma, 1 run. Tucked away past square leg to rotate strike.'],
      [5, 1, 1, 5, '0.5', 'V. Kohli', 'R. Sharma', 'M. Starc', 2, null, 0, 2, 1, 0, null, null, 'flick', '13/0 (0.5)', 'Starc to Kohli, 2 runs. Timed through mid-wicket for a brisk brace.'],
      [6, 1, 1, 6, '0.6', 'V. Kohli', 'R. Sharma', 'M. Starc', 0, null, 0, 0, 1, 1, 'caught', 'V. Kohli', 'lofted drive', '13/1 (1.0)', 'Starc to Kohli, WICKET! Caught at long-on trying to clear the rope.'],
      [7, 1, 2, 1, '1.1', 'R. Sharma', 'S. Yadav', 'P. Cummins', 1, null, 0, 1, 1, 0, null, null, 'cut', '14/1 (1.1)', 'Cummins to Sharma, 1 run. Guided neatly to deep point.'],
      [8, 1, 2, 2, '1.2', 'S. Yadav', 'R. Sharma', 'P. Cummins', 6, null, 0, 6, 1, 0, null, null, 'flick scoop', '20/1 (1.2)', 'Cummins to Yadav, SIX! Trademark whip over fine leg for a maximum.'],
      [9, 1, 2, 3, '1.3', 'S. Yadav', 'R. Sharma', 'P. Cummins', 0, 'wide', 1, 1, 0, 0, null, null, 'leave', '21/1 (1.2)', 'Cummins to Yadav, 1 wide. Strays down the leg side, extra delivery.'],
      [10, 1, 2, 3, '1.3', 'S. Yadav', 'R. Sharma', 'P. Cummins', 1, null, 0, 1, 1, 0, null, null, 'push', '22/1 (1.3)', 'Cummins to Yadav, 1 run. Pushed into the gap at cover.'],
      [11, 1, 2, 4, '1.4', 'R. Sharma', 'S. Yadav', 'P. Cummins', 2, null, 0, 2, 1, 0, null, null, 'loft', '24/1 (1.4)', 'Cummins to Sharma, 2 runs. Driven over extra cover, great running.'],
      [12, 1, 2, 5, '1.5', 'R. Sharma', 'S. Yadav', 'P. Cummins', 0, null, 0, 0, 1, 0, null, null, 'yorker', '24/1 (1.5)', 'Cummins to Sharma, no run. Pinpoint yorker dug out on the crease.'],
      [13, 1, 2, 6, '1.6', 'R. Sharma', 'S. Yadav', 'P. Cummins', 1, null, 0, 1, 1, 0, null, null, 'straight drive', '25/1 (2.0)', 'Cummins to Sharma, 1 run. Final ball drilled to long-off; India XI finish on 25/1.'],
      // Innings 2: Australia XI 22/2 (2.0 overs)
      [14, 2, 1, 1, '0.1', 'T. Head', 'G. Maxwell', 'J. Bumrah', 4, null, 0, 4, 1, 0, null, null, 'cut', '4/0 (0.1)', 'Bumrah to Head, FOUR! Slashed hard past backward point.'],
      [15, 2, 1, 2, '0.2', 'T. Head', 'G. Maxwell', 'J. Bumrah', 0, null, 0, 0, 1, 1, 'bowled', 'T. Head', 'swing and miss', '4/1 (0.2)', 'Bumrah to Head, WICKET! Castled! Toe-crushing yorker shatters the stumps.'],
      [16, 2, 1, 3, '0.3', 'M. Marsh', 'G. Maxwell', 'J. Bumrah', 1, null, 0, 1, 1, 0, null, null, 'punch', '5/1 (0.3)', 'Bumrah to Marsh, 1 run. Punched down the ground to get off the mark.'],
      [17, 2, 1, 4, '0.4', 'G. Maxwell', 'M. Marsh', 'J. Bumrah', 6, null, 0, 6, 1, 0, null, null, 'reverse sweep', '11/1 (0.4)', 'Bumrah to Maxwell, SIX! Audacious switch-hit sails over third man.'],
      [18, 2, 1, 5, '0.5', 'G. Maxwell', 'M. Marsh', 'J. Bumrah', 0, null, 0, 0, 1, 0, null, null, 'defensive', '11/1 (0.5)', 'Bumrah to Maxwell, no run. Clever slower ball beats the outside edge.'],
      [19, 2, 1, 6, '0.6', 'G. Maxwell', 'M. Marsh', 'J. Bumrah', 1, null, 0, 1, 1, 0, null, null, 'glide', '12/1 (1.0)', 'Bumrah to Maxwell, 1 run. Glided to third man; 14 needed off the final over.'],
      [20, 2, 2, 1, '1.1', 'G. Maxwell', 'M. Marsh', 'A. Singh', 4, null, 0, 4, 1, 0, null, null, 'pull', '16/1 (1.1)', 'Singh to Maxwell, FOUR! Hammered through mid-wicket, equation tightens.'],
      [21, 2, 2, 2, '1.2', 'G. Maxwell', 'M. Marsh', 'A. Singh', 1, null, 0, 1, 1, 0, null, null, 'drive', '17/1 (1.2)', 'Singh to Maxwell, 1 run. Driven to deep cover.'],
      [22, 2, 2, 3, '1.3', 'M. Marsh', 'G. Maxwell', 'A. Singh', 2, null, 0, 2, 1, 0, null, null, 'drive', '19/1 (1.3)', 'Singh to Marsh, 2 runs. Straight past the bowler, frantic dive saves the second.'],
      [23, 2, 2, 4, '1.4', 'M. Marsh', 'G. Maxwell', 'A. Singh', 0, null, 0, 0, 1, 1, 'caught', 'M. Marsh', 'slog', '19/2 (1.4)', 'Singh to Marsh, WICKET! Skied to deep mid-wicket, cool catch under pressure.'],
      [24, 2, 2, 5, '1.5', 'G. Maxwell', 'T. David', 'A. Singh', 2, null, 0, 2, 1, 0, null, null, 'flick', '21/2 (1.5)', 'Singh to Maxwell, 2 runs. 5 needed off the final ball!'],
      [25, 2, 2, 6, '1.6', 'G. Maxwell', 'T. David', 'A. Singh', 1, null, 0, 1, 1, 0, null, null, 'yorker', '22/2 (2.0)', 'Singh to Maxwell, 1 run. Full blockhole yorker! India XI win by 3 runs.'],
    ];

    for (const row of classicBalls) {
      insertBall.run('classic-thriller', ...row);
    }

    const insertSummary = db.prepare(`
      INSERT INTO innings_summaries (match_id, round, innings, batting_team, score_text, summary, highlights_json, source)
      VALUES (?, 1, ?, ?, ?, ?, ?, 'grounded')
    `);
    insertSummary.run(
      'classic-thriller',
      1,
      'India XI',
      '25/1 (2.0 ov)',
      'India XI posted 25/1 in 2.0 overs at 12.50 RPO to set Australia XI a target of 26.',
      JSON.stringify([
        'R. Sharma top-scored with 15* off 8 balls (1 four, 1 six).',
        'S. Yadav finished 7* off 2 balls including a six off P. Cummins.',
        'M. Starc picked up the sole wicket (V. Kohli) in over 1.'
      ])
    );
    insertSummary.run(
      'classic-thriller',
      2,
      'Australia XI',
      '22/2 (2.0 ov)',
      'Australia XI reached 22/2 in 2.0 overs, falling 3 runs short of the target of 26.',
      JSON.stringify([
        'G. Maxwell struck 15* off 7 balls (1 four, 1 six) to take it to the final delivery.',
        'J. Bumrah bowled T. Head for 4 with a yorker in the opening over.',
        'A. Singh conceded 10 runs in the final over to seal a 3-run win for India XI.'
      ])
    );
  }
}
