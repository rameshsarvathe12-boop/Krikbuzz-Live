import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { WebSocket } = require('../server/node_modules/ws');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PORT = 4199;
const BASE_URL = `http://127.0.0.1:${PORT}`;
const WS_URL = `ws://127.0.0.1:${PORT}/ws`;

async function req(p, { method = 'GET', body, token } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${BASE_URL}${p}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

async function waitForHealth() {
  for (let i = 0; i < 30; i++) {
    try {
      const r = await req('/api/health');
      if (r.status === 200 && r.data.status === 'ok') return;
    } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('Server did not become healthy in time');
}

async function run() {
  const testDbPath = path.join(ROOT, 'server', 'data', `test-${Date.now()}.db`);
  const serverProc = spawn('node', ['src/index.js'], {
    cwd: path.join(ROOT, 'server'),
    env: {
      ...process.env,
      PORT: String(PORT),
      DB_PATH: testDbPath,
      DISABLE_SIMULATOR: 'true'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  try {
    await waitForHealth();
    console.log('1. [PASS] GET /api/health -> { status: "ok" }');

    // Signup + Login + Role check
    const email = `fan_${Date.now()}@test.com`;
    const signup = await req('/api/auth/signup', {
      method: 'POST',
      body: { email, password: 'secret', name: 'Test Fan' }
    });
    assert.equal(signup.status, 201);
    assert.ok(signup.data.token);
    assert.equal(signup.data.user.role, 'fan');

    const fanLogin = await req('/api/auth/login', {
      method: 'POST',
      body: { email, password: 'secret' }
    });
    assert.equal(fanLogin.status, 200);
    const fanToken = fanLogin.data.token;

    const adminLogin = await req('/api/auth/login', {
      method: 'POST',
      body: { email: 'admin@krikbuzz.live', password: 'admin123' }
    });
    assert.equal(adminLogin.status, 200);
    assert.equal(adminLogin.data.user.role, 'admin');
    const adminToken = adminLogin.data.token;

    // Fan cannot simulate (403)
    const fanSim = await req('/api/matches/demo/simulate', {
      method: 'POST',
      token: fanToken,
      body: { runsOffBat: 4 }
    });
    assert.equal(fanSim.status, 403);
    console.log('2. [PASS] Auth signup/login & server-side role enforcement (403 for fan)');

    // Admin simulates 2 initial balls
    const sim1 = await req('/api/matches/demo/simulate', {
      method: 'POST',
      token: adminToken,
      body: { runsOffBat: 4 }
    });
    assert.equal(sim1.status, 201);
    assert.equal(sim1.data.ball.seq, 1);

    const sim2 = await req('/api/matches/demo/simulate', {
      method: 'POST',
      token: adminToken,
      body: { runsOffBat: 6 }
    });
    assert.equal(sim2.status, 201);
    assert.equal(sim2.data.ball.seq, 2);

    // Check GET /api/matches & GET /api/matches/demo/balls?since=1
    const matchesRes = await req('/api/matches');
    assert.equal(matchesRes.status, 200);
    assert.ok(matchesRes.data.matches.some((m) => m.id === 'demo'));

    const sinceRes = await req('/api/matches/demo/balls?since=1');
    assert.equal(sinceRes.status, 200);
    assert.equal(sinceRes.data.balls.length, 1);
    assert.equal(sinceRes.data.balls[0].seq, 2);
    console.log('3. [PASS] Sequenced balls & GET /api/matches/demo/balls?since=1');

    // 50 concurrent WebSocket clients + reconnect replay (since=0) + <1s live fan-out
    const CLIENT_COUNT = 50;
    const clients = [];
    const replayCounts = new Array(CLIENT_COUNT).fill(0);
    const liveSeq3Times = [];

    await Promise.all(
      Array.from({ length: CLIENT_COUNT }, (_, idx) => {
        return new Promise((resolve, reject) => {
          const ws = new WebSocket(`${WS_URL}?matchId=demo&since=0`);
          clients.push(ws);
          ws.on('message', (raw) => {
            const msg = JSON.parse(raw.toString());
            if (msg.type === 'ball') {
              if (msg.seq <= 2) {
                replayCounts[idx] += 1;
              } else if (msg.seq === 3) {
                liveSeq3Times.push(Date.now());
              }
            }
          });
          ws.on('open', resolve);
          ws.on('error', reject);
        });
      })
    );

    // Wait briefly for replay frames
    await new Promise((r) => setTimeout(r, 250));
    assert.ok(replayCounts.every((c) => c === 2), 'All 50 clients should replay seq 1 & 2');

    const tStart = Date.now();
    await req('/api/matches/demo/simulate', {
      method: 'POST',
      token: adminToken,
      body: { runsOffBat: 1 }
    });

    // Wait up to 1s for all 50 clients to receive seq 3
    for (let i = 0; i < 40; i++) {
      if (liveSeq3Times.length === CLIENT_COUNT) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(liveSeq3Times.length, CLIENT_COUNT, 'All 50 WS clients must receive live ball');
    const maxLatencyMs = Math.max(...liveSeq3Times) - tStart;
    assert.ok(maxLatencyMs < 1000, `Fan-out latency ${maxLatencyMs}ms must be < 1000ms`);
    console.log(`4. [PASS] 50 concurrent WS clients: replay verified & live fan-out in ${maxLatencyMs}ms (< 1000ms)`);

    clients.forEach((ws) => ws.close());

    // Predictions: lock check (over 0 already started -> 409), over 1 allowed, double prediction -> 409
    const lockedPred = await req('/api/matches/demo/predictions', {
      method: 'POST',
      token: fanToken,
      body: { innings: 1, over: 0, bucket: '6-10' }
    });
    assert.equal(lockedPred.status, 409);

    const validPred = await req('/api/matches/demo/predictions', {
      method: 'POST',
      token: fanToken,
      body: { innings: 1, over: 1, bucket: '6-10' }
    });
    assert.equal(validPred.status, 201);

    const dupPred = await req('/api/matches/demo/predictions', {
      method: 'POST',
      token: fanToken,
      body: { innings: 1, over: 1, bucket: '11+' }
    });
    assert.equal(dupPred.status, 409);

    // Finish over 0 (3 more legal balls) + bowl over 1 (6 legal balls of 1 run = 6 runs -> bucket '6-10' -> 10 pts!)
    for (let i = 0; i < 3; i++) {
      await req('/api/matches/demo/simulate', { method: 'POST', token: adminToken, body: { runsOffBat: 0 } });
    }
    for (let i = 0; i < 6; i++) {
      await req('/api/matches/demo/simulate', { method: 'POST', token: adminToken, body: { runsOffBat: 1 } });
    }

    const lbRes = await req('/api/matches/demo/leaderboard');
    assert.equal(lbRes.status, 200);
    assert.equal(lbRes.data.leaderboard[0].points, 10);
    console.log('5. [PASS] Predictions locking, duplicate rejection, scoring (10 pts), & leaderboard');

    // Fan chat: AI moderation (HTTP 422) & rate limit (5 msgs / 10s -> 429)
    const abuseRes = await req('/api/matches/demo/chat', {
      method: 'POST',
      token: fanToken,
      body: { text: 'you are a stupid loser idiot' }
    });
    assert.equal(abuseRes.status, 422);

    for (let i = 0; i < 5; i++) {
      const okChat = await req('/api/matches/demo/chat', {
        method: 'POST',
        token: fanToken,
        body: { text: `Go India! Cheer #${i + 1}` }
      });
      assert.equal(okChat.status, 201);
    }
    const rateLimited = await req('/api/matches/demo/chat', {
      method: 'POST',
      token: fanToken,
      body: { text: '6th message in 10 seconds' }
    });
    assert.equal(rateLimited.status, 429);
    console.log('6. [PASS] Fan chat AI moderation (422) & rate limit (429 after 5 msgs/10s)');

    // AI Q&A ("Ask the match") & async commentary check
    const askRes = await req('/api/matches/demo/ask', {
      method: 'POST',
      body: { question: 'What is the current score?' }
    });
    assert.equal(askRes.status, 200);
    assert.ok(askRes.data.answer.includes('17/0'), `Expected grounded score 17/0 in: ${askRes.data.answer}`);

    await new Promise((r) => setTimeout(r, 150));
    const ballsWithComm = await req('/api/matches/demo/balls?since=0');
    assert.ok(ballsWithComm.data.balls.every((b) => b.commentary && b.commentary.length > 5));
    console.log('7. [PASS] Grounded AI Q&A ("Ask the match") & non-blocking ball commentary');

    console.log('\nALL KRIKBUZZ LIVE VERIFICATION CHECKS PASSED!');
  } finally {
    serverProc.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 200));
  }
}

run().catch((err) => {
  console.error('Verification failed:', err);
  process.exit(1);
});
