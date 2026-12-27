import 'dotenv/config';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import cors from 'cors';
import { WebSocketServer } from 'ws';

import { db, initSchema } from './db.js';
import {
  hashPassword,
  verifyPassword,
  signToken,
  sanitizeUser,
  requireAuth,
  requireAdmin,
  seedDefaultUsers
} from './auth.js';
import {
  BUCKETS,
  computeScorecard,
  getMatchLeaderboard,
  recordDelivery,
  seedDemoMatch,
  startDemoSimulator
} from './cricket.js';
import { answerMatchQuestion, moderateChatMessage } from './ai.js';
import { initPubSub, publishMatchEvent, subscribeMatchEvents, isRedisActive } from './pubsub.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 4000);

initSchema();
seedDefaultUsers();
seedDemoMatch();

const app = express();
app.use(cors());
app.use(express.json({ limit: '256kb' }));

// Health check (Required contract)
app.get('/api/health', (_req, res) => {
  res.json({ status: 'ok', redis: isRedisActive() });
});

// Auth routes (Required contract + M1)
app.post('/api/auth/signup', (req, res) => {
  const { email, password, name } = req.body || {};
  if (!email || !password || !name) {
    return res.status(400).json({ error: 'email, password, and name are required' });
  }
  const normalizedEmail = String(email).trim().toLowerCase();
  const cleanName = String(name).trim();
  if (String(password).length < 4) {
    return res.status(400).json({ error: 'Password must be at least 4 characters' });
  }

  const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(normalizedEmail);
  if (existing) {
    return res.status(409).json({ error: 'An account with this email already exists' });
  }

  // Always assign 'fan' role on public signup (M1: roles enforced on server)
  const result = db.prepare(
    'INSERT INTO users (email, password_hash, name, role) VALUES (?, ?, ?, ?)'
  ).run(normalizedEmail, hashPassword(String(password)), cleanName, 'fan');

  const userRow = db.prepare('SELECT id, email, name, role, created_at FROM users WHERE id = ?').get(result.lastInsertRowid);
  const user = sanitizeUser(userRow);
  const token = signToken(user);
  return res.status(201).json({ token, user });
});

app.post('/api/auth/login', (req, res) => {
  const { email, password } = req.body || {};
  if (!email || !password) {
    return res.status(400).json({ error: 'email and password are required' });
  }
  const normalizedEmail = String(email).trim().toLowerCase();
  const userRow = db.prepare('SELECT * FROM users WHERE email = ?').get(normalizedEmail);
  if (!userRow || !verifyPassword(String(password), userRow.password_hash)) {
    return res.status(401).json({ error: 'Invalid email or password' });
  }
  const user = sanitizeUser(userRow);
  const token = signToken(user);
  return res.json({ token, user });
});

app.get('/api/auth/me', requireAuth, (req, res) => {
  res.json({ user: req.user });
});

// Matches & Balls (Required contract + M2)
app.get('/api/matches', (_req, res) => {
  const matches = db.prepare('SELECT * FROM matches ORDER BY created_at DESC').all();
  const enriched = matches.map((m) => {
    const balls = db.prepare('SELECT * FROM balls WHERE match_id = ? ORDER BY seq ASC').all(m.id);
    return {
      ...m,
      scorecard: computeScorecard(m, balls),
      lastSeq: balls.length > 0 ? balls[balls.length - 1].seq : 0
    };
  });
  res.json({ matches: enriched });
});

app.get('/api/matches/:id', (req, res) => {
  const match = db.prepare('SELECT * FROM matches WHERE id = ?').get(req.params.id);
  if (!match) return res.status(404).json({ error: 'Match not found' });
  const balls = db.prepare('SELECT * FROM balls WHERE match_id = ? ORDER BY seq ASC').all(match.id);
  res.json({
    match,
    scorecard: computeScorecard(match, balls),
    lastSeq: balls.length > 0 ? balls[balls.length - 1].seq : 0
  });
});

app.get('/api/matches/:id/balls', (req, res) => {
  const match = db.prepare('SELECT id FROM matches WHERE id = ?').get(req.params.id);
  if (!match) return res.status(404).json({ error: 'Match not found' });

  const since = Number(req.query.since ?? 0);
  const safeSince = Number.isFinite(since) ? since : 0;
  const balls = db.prepare(
    'SELECT * FROM balls WHERE match_id = ? AND seq > ? ORDER BY seq ASC'
  ).all(req.params.id, safeSince);

  res.json({ balls });
});

// Predictions & Leaderboard (Required contract + M4)
app.post('/api/matches/:id/predictions', requireAuth, (req, res) => {
  const match = db.prepare('SELECT * FROM matches WHERE id = ?').get(req.params.id);
  if (!match) return res.status(404).json({ error: 'Match not found' });
  if (match.status === 'completed') {
    return res.status(400).json({ error: 'Match is already completed' });
  }

  const { innings, over, bucket } = req.body || {};
  const innNum = Number(innings);
  const overNum = Number(over);

  if (![1, 2].includes(innNum) || !Number.isInteger(overNum) || overNum < 0 || overNum >= match.format_overs) {
    return res.status(400).json({ error: `Invalid innings or over (0-${match.format_overs - 1})` });
  }
  if (!BUCKETS.includes(bucket)) {
    return res.status(400).json({ error: 'bucket must be one of: 0-5, 6-10, 11+' });
  }

  // Lock check: prediction must be placed BEFORE the over starts
  const innLegalBalls = db.prepare(
    'SELECT COALESCE(SUM(is_legal), 0) AS cnt FROM balls WHERE match_id = ? AND innings = ?'
  ).get(match.id, innNum).cnt;

  if (innNum < match.current_innings) {
    return res.status(409).json({ error: 'Predictions for a completed innings are locked' });
  }

  // If over has already started (at least 1 ball bowled in or past that over), lock it!
  const currentOverStarted = Math.floor(innLegalBalls / 6);
  const ballsInCurrentOver = innLegalBalls % 6;
  const overHasStarted = innNum === match.current_innings && (
    overNum < currentOverStarted || (overNum === currentOverStarted && ballsInCurrentOver > 0)
  );

  // Also check if any ball (even a wide/noball) has already been bowled in that over
  const anyBallInOver = db.prepare(
    'SELECT 1 FROM balls WHERE match_id = ? AND innings = ? AND over_number = ? LIMIT 1'
  ).get(match.id, innNum, overNum);

  if (overHasStarted || anyBallInOver) {
    return res.status(409).json({ error: `Over ${overNum + 1} has already started; predictions are locked` });
  }

  const existing = db.prepare(
    'SELECT id FROM predictions WHERE match_id = ? AND user_id = ? AND innings = ? AND over_number = ?'
  ).get(match.id, req.user.id, innNum, overNum);

  if (existing) {
    return res.status(409).json({ error: 'You have already placed a prediction for this over' });
  }

  const result = db.prepare(`
    INSERT INTO predictions (match_id, user_id, innings, over_number, bucket)
    VALUES (?, ?, ?, ?, ?)
  `).run(match.id, req.user.id, innNum, overNum, bucket);

  const prediction = db.prepare('SELECT * FROM predictions WHERE id = ?').get(result.lastInsertRowid);
  return res.status(201).json({ prediction });
});

app.get('/api/matches/:id/predictions/me', requireAuth, (req, res) => {
  const predictions = db.prepare(`
    SELECT * FROM predictions
    WHERE match_id = ? AND user_id = ?
    ORDER BY innings DESC, over_number DESC
  `).all(req.params.id, req.user.id);
  res.json({ predictions });
});

app.get('/api/matches/:id/leaderboard', (req, res) => {
  const match = db.prepare('SELECT id FROM matches WHERE id = ?').get(req.params.id);
  if (!match) return res.status(404).json({ error: 'Match not found' });
  const leaderboard = getMatchLeaderboard(req.params.id);
  res.json({ leaderboard });
});

// Fan chat with rate limit (5 msgs / 10s) and AI moderation (HTTP 422) (Required contract + M5)
const chatRateMap = new Map(); // userId -> array of timestamps (ms)

app.get('/api/matches/:id/chat', (req, res) => {
  const match = db.prepare('SELECT id FROM matches WHERE id = ?').get(req.params.id);
  if (!match) return res.status(404).json({ error: 'Match not found' });
  const messages = db.prepare(`
    SELECT id, match_id, user_id, user_name, text, created_at
    FROM chat_messages
    WHERE match_id = ?
    ORDER BY id DESC
    LIMIT 50
  `).all(req.params.id).reverse();
  res.json({ messages });
});

app.post('/api/matches/:id/chat', requireAuth, async (req, res) => {
  const match = db.prepare('SELECT id FROM matches WHERE id = ?').get(req.params.id);
  if (!match) return res.status(404).json({ error: 'Match not found' });

  const text = String(req.body?.text ?? '').trim();
  if (!text) {
    return res.status(400).json({ error: 'Chat message text is required' });
  }
  if (text.length > 300) {
    return res.status(400).json({ error: 'Chat message must be 300 characters or fewer' });
  }

  // Rate limit: 5 messages per 10 seconds per user
  const now = Date.now();
  const windowMs = 10_000;
  const recentTimestamps = (chatRateMap.get(req.user.id) || []).filter((ts) => now - ts < windowMs);
  if (recentTimestamps.length >= 5) {
    chatRateMap.set(req.user.id, recentTimestamps);
    return res.status(429).json({ error: 'Rate limit exceeded: max 5 messages per 10 seconds' });
  }

  // AI Moderation (blocks abuse with HTTP 422)
  const mod = await moderateChatMessage(text);
  if (!mod.allowed) {
    return res.status(422).json({ error: mod.reason || 'Message blocked by AI moderation' });
  }

  recentTimestamps.push(now);
  chatRateMap.set(req.user.id, recentTimestamps);

  const result = db.prepare(`
    INSERT INTO chat_messages (match_id, user_id, user_name, text)
    VALUES (?, ?, ?, ?)
  `).run(req.params.id, req.user.id, req.user.name, text);

  const message = db.prepare('SELECT * FROM chat_messages WHERE id = ?').get(result.lastInsertRowid);
  publishMatchEvent(req.params.id, { type: 'chat', message });

  return res.status(201).json({ message });
});

// "Ask the match" AI Q&A (Required contract + M6b)
app.post('/api/matches/:id/ask', async (req, res) => {
  const match = db.prepare('SELECT * FROM matches WHERE id = ?').get(req.params.id);
  if (!match) return res.status(404).json({ error: 'Match not found' });

  const question = String(req.body?.question ?? '').trim();
  if (!question) {
    return res.status(400).json({ error: 'question is required' });
  }

  const balls = db.prepare('SELECT * FROM balls WHERE match_id = ? ORDER BY seq ASC').all(match.id);
  const scorecard = computeScorecard(match, balls);
  const answer = await answerMatchQuestion(question, match, scorecard, balls);
  return res.json({ answer });
});

// Admin-only ball simulation endpoint (Required contract + M1)
app.post('/api/matches/:id/simulate', requireAuth, requireAdmin, async (req, res) => {
  const match = db.prepare('SELECT * FROM matches WHERE id = ?').get(req.params.id);
  if (!match) return res.status(404).json({ error: 'Match not found' });

  const outcome = req.body && Object.keys(req.body).length > 0 ? req.body : null;
  const result = await recordDelivery(req.params.id, outcome);
  return res.status(201).json(result);
});

// Serve built frontend in production if present
const clientDist = path.resolve(__dirname, '../../client/dist');
if (fs.existsSync(clientDist)) {
  app.use(express.static(clientDist));
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api') || req.path.startsWith('/ws')) return next();
    res.sendFile(path.join(clientDist, 'index.html'));
  });
}

const server = http.createServer(app);

// WebSocket hub at /ws?matchId=<id>&since=<seq> (Required contract + M3)
const wss = new WebSocketServer({ noServer: true });

server.on('upgrade', (request, socket, head) => {
  const url = new URL(request.url, `http://${request.headers.host || 'localhost'}`);
  if (url.pathname !== '/ws') {
    socket.destroy();
    return;
  }
  wss.handleUpgrade(request, socket, head, (ws) => {
    wss.emit('connection', ws, url);
  });
});

wss.on('connection', (ws, url) => {
  const matchId = url.searchParams.get('matchId') || 'demo';
  const sinceRaw = url.searchParams.get('since');
  const since = sinceRaw !== null ? Number(sinceRaw) : 0;
  const safeSince = Number.isFinite(since) ? since : 0;

  const match = db.prepare('SELECT * FROM matches WHERE id = ?').get(matchId);
  if (!match) {
    ws.send(JSON.stringify({ type: 'error', error: 'Match not found' }));
    ws.close(1008, 'Match not found');
    return;
  }

  let lastSentSeq = safeSince;
  let replaying = true;
  const liveQueue = [];

  const sendSafe = (obj) => {
    if (ws.readyState === ws.OPEN) {
      ws.send(JSON.stringify(obj));
    }
  };

  // Subscribe to live events BEFORE reading DB so nothing is lost between replay and live
  const unsubscribe = subscribeMatchEvents(matchId, (event) => {
    if (replaying) {
      liveQueue.push(event);
      return;
    }
    if (event.type === 'ball') {
      if (event.seq <= lastSentSeq) return;
      lastSentSeq = event.seq;
    }
    sendSafe(event);
  });

  // Send initial snapshot + missed balls in order
  const allBalls = db.prepare('SELECT * FROM balls WHERE match_id = ? ORDER BY seq ASC').all(matchId);
  const scorecard = computeScorecard(match, allBalls);
  sendSafe({ type: 'snapshot', match, scorecard });

  const missed = allBalls.filter((b) => b.seq > safeSince);
  for (const b of missed) {
    lastSentSeq = b.seq;
    sendSafe({
      type: 'ball',
      seq: b.seq,
      ball: b,
      replay: true
    });
  }

  // Drain any live events that arrived during replay, preserving strict seq order
  replaying = false;
  while (liveQueue.length > 0) {
    const event = liveQueue.shift();
    if (event.type === 'ball') {
      if (event.seq <= lastSentSeq) continue;
      lastSentSeq = event.seq;
    }
    sendSafe(event);
  }

  const pingInterval = setInterval(() => {
    if (ws.readyState === ws.OPEN) {
      ws.ping();
    }
  }, 25000);

  ws.on('close', () => {
    clearInterval(pingInterval);
    unsubscribe();
  });

  ws.on('error', () => {
    clearInterval(pingInterval);
    unsubscribe();
  });
});

async function bootstrap() {
  await initPubSub();
  // Start always-live demo match simulator (1 ball every 2.5 seconds, looping forever)
  const simInterval = Number(process.env.SIM_INTERVAL_MS || 2500);
  if (process.env.DISABLE_SIMULATOR !== 'true') {
    startDemoSimulator(simInterval);
  }

  server.listen(PORT, () => {
    console.log(`[Krikbuzz Live] API + WS server listening on http://localhost:${PORT}`);
  });
}

bootstrap();
