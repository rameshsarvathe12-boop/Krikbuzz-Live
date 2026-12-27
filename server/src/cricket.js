import { db } from './db.js';
import { generateBallCommentary, generateInningsSummary } from './ai.js';
import { publishMatchEvent } from './pubsub.js';

export const BUCKETS = ['0-5', '6-10', '11+'];

const TEAM_A_BATTERS = [
  'R. Sharma', 'S. Gill', 'V. Kohli', 'S. Yadav', 'H. Pandya',
  'R. Jadeja', 'A. Patel', 'K. Yadav', 'J. Bumrah', 'M. Siraj', 'A. Singh'
];

const TEAM_B_BATTERS = [
  'T. Head', 'M. Marsh', 'S. Smith', 'G. Maxwell', 'M. Stoinis',
  'T. David', 'M. Wade', 'P. Cummins', 'M. Starc', 'A. Zampa', 'J. Hazlewood'
];

const TEAM_A_BOWLERS = ['J. Bumrah', 'M. Siraj', 'A. Singh', 'H. Pandya', 'K. Yadav'];
const TEAM_B_BOWLERS = ['M. Starc', 'P. Cummins', 'J. Hazlewood', 'A. Zampa', 'M. Stoinis'];

export function formatOvers(legalBalls) {
  const completed = Math.floor(legalBalls / 6);
  const rem = legalBalls % 6;
  return `${completed}.${rem}`;
}

export function calcRunRate(runs, legalBalls) {
  if (legalBalls === 0) return '0.00';
  return ((runs * 6) / legalBalls).toFixed(2);
}

export function getBucketForRuns(runs) {
  if (runs <= 5) return '0-5';
  if (runs <= 10) return '6-10';
  return '11+';
}

export function scorePredictionBucket(predicted, actual) {
  if (predicted === actual) return 10;
  const idxP = BUCKETS.indexOf(predicted);
  const idxA = BUCKETS.indexOf(actual);
  if (idxP !== -1 && idxA !== -1 && Math.abs(idxP - idxA) === 1) return 3;
  return 0;
}

export function computeScorecard(match, balls) {
  const innStats = {
    1: { runs: 0, wickets: 0, legalBalls: 0, extras: 0 },
    2: { runs: 0, wickets: 0, legalBalls: 0, extras: 0 }
  };

  const currentInn = match.current_innings;
  const battersMap = new Map();
  const bowlersMap = new Map();

  for (const b of balls) {
    const st = innStats[b.innings];
    if (st) {
      st.runs += b.total_runs;
      st.wickets += b.is_wicket ? 1 : 0;
      st.legalBalls += b.is_legal ? 1 : 0;
      st.extras += b.extras;
    }

    if (b.innings === currentInn) {
      if (!battersMap.has(b.batsman)) {
        battersMap.set(b.batsman, { name: b.batsman, runs: 0, balls: 0, fours: 0, sixes: 0, out: false });
      }
      const bat = battersMap.get(b.batsman);
      bat.runs += b.runs_off_bat;
      if (b.extra_type !== 'wide') bat.balls += 1;
      if (b.runs_off_bat === 4) bat.fours += 1;
      if (b.runs_off_bat === 6) bat.sixes += 1;
      if (b.is_wicket) bat.out = true;

      if (!bowlersMap.has(b.bowler)) {
        bowlersMap.set(b.bowler, { name: b.bowler, legalBalls: 0, runs: 0, wickets: 0 });
      }
      const bowl = bowlersMap.get(b.bowler);
      if (b.is_legal) bowl.legalBalls += 1;
      bowl.runs += b.total_runs;
      if (b.is_wicket && b.wicket_kind !== 'run_out') bowl.wickets += 1;
    }
  }

  const innings1 = {
    runs: innStats[1].runs,
    wickets: innStats[1].wickets,
    legalBalls: innStats[1].legalBalls,
    overs: formatOvers(innStats[1].legalBalls),
    runRate: calcRunRate(innStats[1].runs, innStats[1].legalBalls),
    extras: innStats[1].extras
  };

  const innings2 = {
    runs: innStats[2].runs,
    wickets: innStats[2].wickets,
    legalBalls: innStats[2].legalBalls,
    overs: formatOvers(innStats[2].legalBalls),
    runRate: calcRunRate(innStats[2].runs, innStats[2].legalBalls),
    extras: innStats[2].extras
  };

  let requiredRunRate = null;
  if (match.current_innings === 2 && match.target) {
    const remainingBalls = Math.max(0, match.format_overs * 6 - innings2.legalBalls);
    const needed = Math.max(0, match.target - innings2.runs);
    if (remainingBalls > 0 && needed > 0) {
      requiredRunRate = ((needed * 6) / remainingBalls).toFixed(2);
    } else if (needed === 0) {
      requiredRunRate = '0.00';
    }
  }

  const currentBalls = balls.filter((b) => b.innings === currentInn);
  const recentBalls = currentBalls.slice(-6).map((b) => ({
    seq: b.seq,
    over: `${b.over_number}.${b.ball_in_over}`,
    label: b.is_wicket ? 'W' : b.extra_type === 'wide' ? `${b.total_runs}Wd` : b.extra_type === 'noball' ? `${b.total_runs}Nb` : String(b.total_runs),
    isWicket: Boolean(b.is_wicket),
    isBoundary: b.runs_off_bat === 4 || b.runs_off_bat === 6
  }));

  const currentOverNumber = Math.floor((currentInn === 1 ? innings1.legalBalls : innings2.legalBalls) / 6);

  return {
    innings1,
    innings2,
    requiredRunRate,
    currentInnings: currentInn,
    currentOverNumber,
    recentBalls,
    batters: Array.from(battersMap.values()),
    bowlers: Array.from(bowlersMap.values()).map((bw) => ({
      ...bw,
      overs: formatOvers(bw.legalBalls)
    }))
  };
}

export function getMatchLeaderboard(matchId) {
  return db.prepare(`
    SELECT
      u.id AS userId,
      u.name AS name,
      COALESCE(SUM(p.points_awarded), 0) AS points,
      COUNT(CASE WHEN p.scored = 1 THEN 1 END) AS settledPredictions,
      COUNT(CASE WHEN p.points_awarded = 10 THEN 1 END) AS exactHits,
      COUNT(p.id) AS totalPredictions
    FROM predictions p
    JOIN users u ON u.id = p.user_id
    WHERE p.match_id = ?
    GROUP BY u.id
    ORDER BY points DESC, exactHits DESC, u.name ASC
    LIMIT 25
  `).all(matchId);
}

export function seedDemoMatch() {
  const existing = db.prepare('SELECT id FROM matches WHERE id = ?').get('demo');
  if (!existing) {
    db.prepare(`
      INSERT INTO matches (id, title, team_a, team_b, team_a_short, team_b_short, format_overs, status, current_innings)
      VALUES ('demo', 'IND vs AUS · T20 Live Thriller', 'India', 'Australia', 'IND', 'AUS', 5, 'live', 1)
    `).run();
  }
}

function pickRandomOutcome() {
  const r = Math.random();
  if (r < 0.28) return { runsOffBat: 0, extras: 0, extraType: null, isLegal: 1, isWicket: 0 };
  if (r < 0.56) return { runsOffBat: 1, extras: 0, extraType: null, isLegal: 1, isWicket: 0 };
  if (r < 0.70) return { runsOffBat: 2, extras: 0, extraType: null, isLegal: 1, isWicket: 0 };
  if (r < 0.82) return { runsOffBat: 4, extras: 0, extraType: null, isLegal: 1, isWicket: 0 };
  if (r < 0.89) return { runsOffBat: 6, extras: 0, extraType: null, isLegal: 1, isWicket: 0 };
  if (r < 0.93) return { runsOffBat: 0, extras: 1, extraType: 'wide', isLegal: 0, isWicket: 0 };
  if (r < 0.95) return { runsOffBat: 1, extras: 1, extraType: 'noball', isLegal: 0, isWicket: 0 };
  const kinds = ['bowled', 'caught', 'lbw', 'run_out'];
  return {
    runsOffBat: 0,
    extras: 0,
    extraType: null,
    isLegal: 1,
    isWicket: 1,
    wicketKind: kinds[Math.floor(Math.random() * kinds.length)]
  };
}

function scoreCompletedOver(matchId, innings, overNumber) {
  const overBalls = db.prepare(`
    SELECT total_runs FROM balls
    WHERE match_id = ? AND innings = ? AND over_number = ?
  `).all(matchId, innings, overNumber);

  const actualRuns = overBalls.reduce((sum, b) => sum + b.total_runs, 0);
  const actualBucket = getBucketForRuns(actualRuns);

  const pending = db.prepare(`
    SELECT id, bucket FROM predictions
    WHERE match_id = ? AND innings = ? AND over_number = ? AND scored = 0
  `).all(matchId, innings, overNumber);

  if (pending.length === 0) return false;

  const updateStmt = db.prepare(`
    UPDATE predictions
    SET points_awarded = ?, actual_runs = ?, actual_bucket = ?, scored = 1
    WHERE id = ?
  `);

  for (const pred of pending) {
    const pts = scorePredictionBucket(pred.bucket, actualBucket);
    updateStmt.run(pts, actualRuns, actualBucket, pred.id);
  }
  return true;
}

export function resetMatchForLoop(matchId) {
  // Keep seq monotonically increasing by keeping existing balls OR deleting old cycle balls?
  // Wait: if we delete old balls, seq must still continue from maxSeq so reconnecting clients
  // with `since=<seq>` never get stuck! Let's store max seq via a sentinel or simply archive/delete
  // only if needed, OR even simpler: keep the match fresh by clearing old balls ONLY if we track
  // last_seq, or don't delete balls—wait: keeping all balls in SQLite is tiny (~20KB per match),
  // AND resetting match status + clearing balls would reset seq unless we track it.
  // Better: reset match current_innings = 1, target = NULL, winner = NULL, status = 'live',
  // innings1_summary = NULL, innings2_summary = NULL, and mark old balls with a cycle or
  // clear balls while preserving seq offset!
  const lastRow = db.prepare('SELECT COALESCE(MAX(seq), 0) AS maxSeq FROM balls WHERE match_id = ?').get(matchId);
  const maxSeq = lastRow?.maxSeq || 0;

  db.prepare('DELETE FROM balls WHERE match_id = ?').run(matchId);
  db.prepare('DELETE FROM predictions WHERE match_id = ?').run(matchId);
  db.prepare(`
    UPDATE matches
    SET status = 'live', current_innings = 1, target = NULL, winner = NULL,
        innings1_summary = NULL, innings2_summary = NULL
    WHERE id = ?
  `).run(matchId);

  return maxSeq;
}

const cycleSeqFloor = new Map();

export async function recordDelivery(matchId, override = null) {
  const match = db.prepare('SELECT * FROM matches WHERE id = ?').get(matchId);
  if (!match) throw new Error(`Match ${matchId} not found`);

  // If match is completed (e.g. demo match finished a cycle), loop it seamlessly!
  if (match.status === 'completed') {
    if (matchId === 'demo') {
      const prevMax = resetMatchForLoop(matchId);
      cycleSeqFloor.set(matchId, prevMax);
      const refreshed = db.prepare('SELECT * FROM matches WHERE id = ?').get(matchId);
      publishMatchEvent(matchId, {
        type: 'match_reset',
        match: refreshed,
        scorecard: computeScorecard(refreshed, [])
      });
      return recordDelivery(matchId, override);
    }
    return null;
  }

  const innings = match.current_innings;
  const allBalls = db.prepare('SELECT * FROM balls WHERE match_id = ? ORDER BY seq ASC').all(matchId);
  const inningsBalls = allBalls.filter((b) => b.innings === innings);

  const prevMaxSeq = allBalls.length > 0 ? allBalls[allBalls.length - 1].seq : (cycleSeqFloor.get(matchId) || 0);
  const nextSeq = prevMaxSeq + 1;

  const prevLegalBalls = inningsBalls.reduce((sum, b) => sum + (b.is_legal ? 1 : 0), 0);
  const prevRuns = inningsBalls.reduce((sum, b) => sum + b.total_runs, 0);
  const prevWickets = inningsBalls.reduce((sum, b) => sum + (b.is_wicket ? 1 : 0), 0);

  const overNumber = Math.floor(prevLegalBalls / 6);
  const ballInOver = (prevLegalBalls % 6) + 1;

  const outcome = override ? {
    runsOffBat: Number(override.runsOffBat ?? 0),
    extras: Number(override.extras ?? 0),
    extraType: override.extraType || null,
    isLegal: override.extraType === 'wide' || override.extraType === 'noball' ? 0 : 1,
    isWicket: override.isWicket ? 1 : 0,
    wicketKind: override.isWicket ? (override.wicketKind || 'caught') : null
  } : pickRandomOutcome();

  const totalRuns = outcome.runsOffBat + outcome.extras;
  const newLegalBalls = prevLegalBalls + outcome.isLegal;
  const newRuns = prevRuns + totalRuns;
  const newWickets = prevWickets + outcome.isWicket;

  const battingRoster = innings === 1 ? TEAM_A_BATTERS : TEAM_B_BATTERS;
  const bowlingRoster = innings === 1 ? TEAM_B_BOWLERS : TEAM_A_BOWLERS;

  const strikerIdx = Math.min(prevWickets, battingRoster.length - 1);
  const nonStrikerIdx = Math.min(prevWickets + 1, battingRoster.length - 1);
  const batsman = battingRoster[strikerIdx];
  const nonStriker = battingRoster[nonStrikerIdx];
  const bowler = bowlingRoster[overNumber % bowlingRoster.length];

  const insertResult = db.prepare(`
    INSERT INTO balls (
      match_id, seq, innings, over_number, ball_in_over, is_legal,
      runs_off_bat, extras, extra_type, total_runs, is_wicket, wicket_kind,
      batsman, non_striker, bowler, commentary,
      innings_runs, innings_wickets, innings_legal_balls
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?, ?)
  `).run(
    matchId, nextSeq, innings, overNumber, ballInOver, outcome.isLegal,
    outcome.runsOffBat, outcome.extras, outcome.extraType, totalRuns, outcome.isWicket, outcome.wicketKind || null,
    batsman, nonStriker, bowler, newRuns, newWickets, newLegalBalls
  );

  const insertedBall = db.prepare('SELECT * FROM balls WHERE id = ?').get(insertResult.lastInsertRowid);

  // Check if over just completed (6 legal balls in this over)
  const overCompleted = outcome.isLegal === 1 && newLegalBalls % 6 === 0;
  if (overCompleted) {
    const scoredAny = scoreCompletedOver(matchId, innings, overNumber);
    if (scoredAny) {
      publishMatchEvent(matchId, {
        type: 'leaderboard',
        leaderboard: getMatchLeaderboard(matchId)
      });
    }
  }

  // Check if innings ended
  const maxLegalBalls = match.format_overs * 6;
  const inningsEnded =
    newLegalBalls >= maxLegalBalls ||
    newWickets >= 10 ||
    (innings === 2 && match.target && newRuns >= match.target);

  if (inningsEnded) {
    if (innings === 1) {
      const target = newRuns + 1;
      db.prepare(`
        UPDATE matches SET current_innings = 2, target = ? WHERE id = ?
      `).run(target, matchId);
    } else {
      let winner = 'Match Tied';
      if (match.target && newRuns >= match.target) {
        winner = match.team_b;
      } else if (match.target && newRuns < match.target - 1) {
        winner = match.team_a;
      }
      db.prepare(`
        UPDATE matches SET status = 'completed', winner = ? WHERE id = ?
      `).run(winner, matchId);
    }
  }

  const updatedMatch = db.prepare('SELECT * FROM matches WHERE id = ?').get(matchId);
  const updatedBalls = [...allBalls, insertedBall];
  const scorecard = computeScorecard(updatedMatch, updatedBalls);

  // Broadcast live ball immediately (< 10ms) - NEVER blocked by AI commentary
  publishMatchEvent(matchId, {
    type: 'ball',
    seq: insertedBall.seq,
    ball: insertedBall,
    scorecard,
    match: updatedMatch
  });

  // Generate AI commentary asynchronously (M6a: from ball data only, non-blocking)
  generateBallCommentary(insertedBall).then((commentary) => {
    db.prepare('UPDATE balls SET commentary = ? WHERE id = ?').run(commentary, insertedBall.id);
    publishMatchEvent(matchId, {
      type: 'commentary',
      seq: insertedBall.seq,
      commentary
    });
  }).catch(() => {});

  // G2: Generate AI innings summary with 3 highlights when innings ends
  if (inningsEnded) {
    generateInningsSummary(updatedMatch, innings, updatedBalls, scorecard).then((summaryObj) => {
      const col = innings === 1 ? 'innings1_summary' : 'innings2_summary';
      db.prepare(`UPDATE matches SET ${col} = ? WHERE id = ?`).run(JSON.stringify(summaryObj), matchId);
      publishMatchEvent(matchId, {
        type: 'innings_summary',
        innings,
        summary: summaryObj
      });
    }).catch(() => {});
  }

  return { ball: insertedBall, scorecard, match: updatedMatch };
}

let simulatorTimer = null;

export function startDemoSimulator(intervalMs = 2500) {
  if (simulatorTimer) return;
  seedDemoMatch();

  // Emit an initial ball if demo has none yet
  const count = db.prepare("SELECT COUNT(*) AS cnt FROM balls WHERE match_id = 'demo'").get().cnt;
  if (count === 0) {
    recordDelivery('demo').catch((err) => console.error('[Simulator Init Error]', err));
  }

  simulatorTimer = setInterval(() => {
    recordDelivery('demo').catch((err) => console.error('[Simulator Error]', err));
  }, intervalMs);
}

export function stopDemoSimulator() {
  if (simulatorTimer) {
    clearInterval(simulatorTimer);
    simulatorTimer = null;
  }
}
