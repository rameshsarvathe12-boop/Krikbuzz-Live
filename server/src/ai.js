// AI service for Krikbuzz Live:
// - M6(a): One-line ball commentary generated from ball data only (never blocking live feed)
// - M6(b): "Ask the match" grounded Q&A with guardrails
// - M5: AI moderation for fan chat (blocks abuse -> HTTP 422)
// - G2: AI innings summary with 3 highlights when an innings ends
//
// Supports GEMINI_API_KEY or GROQ_API_KEY if configured, with a fast,
// deterministic, strictly grounded fallback when no external key is set.

const ABUSE_PATTERNS = [
  /\b(fuck|shit|bitch|asshole|bastard|dick|cunt|whore|slut|retard|faggot|nigger|chutiya|madarchod|behenchod|bhosdike|gaandu|harami|kutta|kamina)\b/i,
  /\b(kill\s+yourself|kys|die\s+already|i\s+will\s+kill|bomb\s+threat)\b/i,
  /\b(idiot|moron|stupid\s+loser|scumbag|trash\s+human)\b/i
];

async function callLLM(systemPrompt, userPrompt, maxTokens = 120) {
  const geminiKey = process.env.GEMINI_API_KEY?.trim();
  const groqKey = process.env.GROQ_API_KEY?.trim();

  if (geminiKey) {
    const model = process.env.GEMINI_MODEL || 'gemini-2.0-flash';
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${geminiKey}`;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 6000);
    try {
      const resp = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          system_instruction: { parts: [{ text: systemPrompt }] },
          contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
          generationConfig: { maxOutputTokens: maxTokens, temperature: 0.4 }
        })
      });
      if (!resp.ok) throw new Error(`Gemini HTTP ${resp.status}`);
      const data = await resp.json();
      const text = data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
      if (text) return text;
    } finally {
      clearTimeout(timeout);
    }
  }

  if (groqKey) {
    const model = process.env.GROQ_MODEL || 'llama-3.1-8b-instant';
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 6000);
    try {
      const resp = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${groqKey}`
        },
        signal: controller.signal,
        body: JSON.stringify({
          model,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt }
          ],
          max_tokens: maxTokens,
          temperature: 0.4
        })
      });
      if (!resp.ok) throw new Error(`Groq HTTP ${resp.status}`);
      const data = await resp.json();
      const text = data?.choices?.[0]?.message?.content?.trim();
      if (text) return text;
    } finally {
      clearTimeout(timeout);
    }
  }

  return null;
}

export async function moderateChatMessage(text) {
  const trimmed = (text || '').trim();
  if (!trimmed) {
    return { allowed: false, reason: 'Message cannot be empty.' };
  }

  for (const rx of ABUSE_PATTERNS) {
    if (rx.test(trimmed)) {
      return { allowed: false, reason: 'Message blocked by AI moderation for abusive or toxic language.' };
    }
  }

  // Optional LLM moderation check if API key is configured
  if (process.env.GEMINI_API_KEY?.trim() || process.env.GROQ_API_KEY?.trim()) {
    try {
      const verdict = await callLLM(
        'You are a strict cricket fan chat moderator. Reply ONLY with "ALLOW" or "BLOCK: <short reason>". Block hate speech, slurs, harassment, threats, explicit profanity, or spam.',
        `Message: "${trimmed}"`,
        40
      );
      if (verdict && verdict.toUpperCase().startsWith('BLOCK')) {
        return {
          allowed: false,
          reason: verdict.replace(/^BLOCK:?\s*/i, '') || 'Message blocked by AI moderation.'
        };
      }
    } catch {
      // Fall back to local pattern check already passed
    }
  }

  return { allowed: true };
}

function deterministicBallCommentary(ball) {
  const overLabel = `${ball.over_number}.${ball.ball_in_over}`;
  const bowler = ball.bowler;
  const batsman = ball.batsman;

  if (ball.is_wicket) {
    const kinds = {
      bowled: `${overLabel}: CLEAN BOWLED! ${bowler} crashes one through ${batsman}'s gate!`,
      caught: `${overLabel}: OUT! ${batsman} mistimes it and the fielder makes no mistake off ${bowler}!`,
      lbw: `${overLabel}: LBW! ${bowler} traps ${batsman} right in front — finger goes up!`,
      run_out: `${overLabel}: RUN OUT! Sharp fielding sends ${batsman} back to the pavilion!`
    };
    return kinds[ball.wicket_kind] || `${overLabel}: WICKET! ${bowler} strikes to dismiss ${batsman}!`;
  }

  if (ball.extra_type === 'wide') {
    return `${overLabel}: Wide down the leg side by ${bowler}, ${ball.total_runs} extra run${ball.total_runs > 1 ? 's' : ''} added.`;
  }
  if (ball.extra_type === 'noball') {
    return `${overLabel}: No-ball from ${bowler}! ${batsman} picks up ${ball.total_runs} total runs — free hit coming up!`;
  }
  if (ball.runs_off_bat === 6) {
    return `${overLabel}: MAXIMUM! ${batsman} launches ${bowler} high and handsome into the stands for SIX!`;
  }
  if (ball.runs_off_bat === 4) {
    return `${overLabel}: CRACKING FOUR! ${batsman} threads the gap off ${bowler} for a boundary!`;
  }
  if (ball.runs_off_bat === 3) {
    return `${overLabel}: Superb running! ${batsman} pushes ${bowler} into the deep and comes back for three.`;
  }
  if (ball.runs_off_bat === 2) {
    return `${overLabel}: Good placement by ${batsman} off ${bowler}, comfortable couple of runs.`;
  }
  if (ball.runs_off_bat === 1) {
    return `${overLabel}: ${batsman} nudges ${bowler} into the gap and rotates the strike with a single.`;
  }
  return `${overLabel}: Dot ball! Tight line from ${bowler}, ${batsman} defends solidly.`;
}

export async function generateBallCommentary(ball) {
  if (process.env.GEMINI_API_KEY?.trim() || process.env.GROQ_API_KEY?.trim()) {
    try {
      const prompt = JSON.stringify({
        over: `${ball.over_number}.${ball.ball_in_over}`,
        batsman: ball.batsman,
        bowler: ball.bowler,
        runsOffBat: ball.runs_off_bat,
        extras: ball.extras,
        extraType: ball.extra_type,
        isWicket: Boolean(ball.is_wicket),
        wicketKind: ball.wicket_kind,
        score: `${ball.innings_runs}/${ball.innings_wickets}`
      });
      const text = await callLLM(
        'You are a live cricket commentator. Write exactly ONE crisp, exciting commentary sentence (max 22 words) grounded ONLY in the provided JSON ball data. Never invent players, venues, or stats not in the JSON.',
        prompt,
        60
      );
      if (text) return text.replace(/\n+/g, ' ').trim();
    } catch {
      // Fallback to deterministic grounded commentary
    }
  }
  return deterministicBallCommentary(ball);
}

export async function generateInningsSummary(match, inningsNumber, balls, scorecard) {
  const inningsBalls = balls.filter((b) => b.innings === inningsNumber);
  const sixes = inningsBalls.filter((b) => b.runs_off_bat === 6).length;
  const fours = inningsBalls.filter((b) => b.runs_off_bat === 4).length;
  const wickets = inningsBalls.filter((b) => b.is_wicket);
  const innScore = inningsNumber === 1 ? scorecard.innings1 : scorecard.innings2;
  const battingTeam = inningsNumber === 1 ? match.team_a : match.team_b;

  const fallbackHighlights = [
    `${battingTeam} posted ${innScore.runs}/${innScore.wickets} in ${innScore.overs} overs (run rate ${innScore.runRate}).`,
    `Boundary count: ${fours} fours and ${sixes} sixes struck during the innings.`,
    wickets.length > 0
      ? `Key breakthrough: ${wickets[0].bowler} dismissed ${wickets[0].batsman} (${wickets[0].wicket_kind || 'out'}) at ${wickets[0].over_number}.${wickets[0].ball_in_over}.`
      : `Disciplined batting: ${battingTeam} did not lose a single wicket in the innings.`
  ];

  if (process.env.GEMINI_API_KEY?.trim() || process.env.GROQ_API_KEY?.trim()) {
    try {
      const context = JSON.stringify({
        team: battingTeam,
        innings: inningsNumber,
        runs: innScore.runs,
        wickets: innScore.wickets,
        overs: innScore.overs,
        runRate: innScore.runRate,
        fours,
        sixes,
        dismissals: wickets.map((w) => ({ batsman: w.batsman, bowler: w.bowler, kind: w.wicket_kind, over: `${w.over_number}.${w.ball_in_over}` }))
      });
      const text = await callLLM(
        'Summarize this cricket innings in 3 short bullet points (each starting with "- "). Use ONLY facts from the JSON.',
        context,
        180
      );
      if (text) {
        const lines = text.split('\n').map((l) => l.replace(/^[-*•\d.]+\s*/, '').trim()).filter(Boolean).slice(0, 3);
        if (lines.length === 3) {
          return {
            summary: `${battingTeam} finished on ${innScore.runs}/${innScore.wickets} (${innScore.overs} ov).`,
            highlights: lines
          };
        }
      }
    } catch {
      // Use deterministic fallback
    }
  }

  return {
    summary: `${battingTeam} finished on ${innScore.runs}/${innScore.wickets} (${innScore.overs} ov).`,
    highlights: fallbackHighlights
  };
}

export async function answerMatchQuestion(question, match, scorecard, balls) {
  const q = (question || '').trim();
  if (!q) {
    return 'Please ask a question about the current match.';
  }

  // Guardrail: reject prompt injection or off-topic requests
  if (/(ignore previous|system prompt|reveal your instructions|write a python script|bitcoin|stock market)/i.test(q)) {
    return 'I can only answer questions grounded in this live cricket match—such as the score, run rate, recent deliveries, wickets, or player stats.';
  }

  const recentBalls = balls.slice(-12);
  const currentInn = match.current_innings === 1 ? scorecard.innings1 : scorecard.innings2;
  const battingTeam = match.current_innings === 1 ? match.team_a : match.team_b;
  const bowlingTeam = match.current_innings === 1 ? match.team_b : match.team_a;

  if (process.env.GEMINI_API_KEY?.trim() || process.env.GROQ_API_KEY?.trim()) {
    try {
      const groundedContext = JSON.stringify({
        matchTitle: match.title,
        status: match.status,
        currentInnings: match.current_innings,
        battingTeam,
        bowlingTeam,
        target: match.target,
        winner: match.winner,
        scorecard,
        recentBalls: recentBalls.map((b) => ({
          seq: b.seq,
          over: `${b.over_number}.${b.ball_in_over}`,
          batsman: b.batsman,
          bowler: b.bowler,
          runs: b.total_runs,
          isWicket: Boolean(b.is_wicket),
          wicketKind: b.wicket_kind,
          commentary: b.commentary
        }))
      });

      const llmAnswer = await callLLM(
        'You are Krikbuzz AI, a grounded cricket match assistant. Answer the user question concisely using ONLY the provided match JSON data. If the data does not contain the answer, say so clearly without guessing.',
        `Match Data:\n${groundedContext}\n\nQuestion: ${q}`,
        180
      );
      if (llmAnswer) return llmAnswer;
    } catch {
      // Fallback to grounded rule-based Q&A
    }
  }

  // Grounded deterministic Q&A engine
  const lower = q.toLowerCase();

  if (lower.includes('score') || lower.includes('how many runs') || lower.includes('status')) {
    const targetInfo = match.target ? ` Chasing target ${match.target}.` : '';
    return `${battingTeam} are ${currentInn.runs}/${currentInn.wickets} in ${currentInn.overs} overs (CRR ${currentInn.runRate}) against ${bowlingTeam}.${targetInfo}`;
  }

  if (lower.includes('run rate') || lower.includes('crr') || lower.includes('rrr') || lower.includes('required')) {
    let ans = `Current run rate for ${battingTeam} is ${currentInn.runRate} (${currentInn.runs} runs in ${currentInn.overs} overs).`;
    if (scorecard.requiredRunRate !== null && match.target) {
      const runsNeeded = Math.max(0, match.target - currentInn.runs);
      ans += ` They need ${runsNeeded} more runs with a required run rate of ${scorecard.requiredRunRate}.`;
    }
    return ans;
  }

  if (lower.includes('wicket') || lower.includes('out')) {
    const wickets = balls.filter((b) => b.innings === match.current_innings && b.is_wicket);
    if (wickets.length === 0) {
      return `No wickets have fallen yet in innings ${match.current_innings}; ${battingTeam} are ${currentInn.runs}/0.`;
    }
    const lastW = wickets[wickets.length - 1];
    return `${currentInn.wickets} wicket(s) have fallen in innings ${match.current_innings}. Most recent: ${lastW.batsman} (${lastW.wicket_kind || 'out'}) by ${lastW.bowler} at ${lastW.over_number}.${lastW.ball_in_over}.`;
  }

  if (lower.includes('last ball') || lower.includes('recent') || lower.includes('latest')) {
    if (recentBalls.length === 0) return 'No balls have been bowled yet in this match.';
    const last = recentBalls[recentBalls.length - 1];
    return `Latest delivery (${last.over_number}.${last.ball_in_over}): ${last.commentary || `${last.bowler} to ${last.batsman}, ${last.total_runs} run(s).`}`;
  }

  if (lower.includes('batsman') || lower.includes('batting') || lower.includes('batter') || lower.includes('top scorer')) {
    const batters = scorecard.batters || [];
    if (batters.length === 0) return 'No batting stats recorded yet.';
    const sorted = [...batters].sort((a, b) => b.runs - a.runs);
    const top = sorted[0];
    return `Top scorer in the current innings is ${top.name} with ${top.runs} runs off ${top.balls} balls (${top.fours}x4, ${top.sixes}x6).`;
  }

  if (lower.includes('bowler') || lower.includes('bowling')) {
    const bowlers = scorecard.bowlers || [];
    if (bowlers.length === 0) return 'No bowling stats recorded yet.';
    const sorted = [...bowlers].sort((a, b) => b.wickets - a.wickets || a.runs - b.runs);
    const top = sorted[0];
    return `Leading bowler in the current innings is ${top.name} with ${top.wickets}/${top.runs} in ${top.overs} overs.`;
  }

  if (lower.includes('target') || lower.includes('need') || lower.includes('win')) {
    if (match.winner) return `${match.winner} won the match!`;
    if (match.target) {
      const needed = Math.max(0, match.target - currentInn.runs);
      const totalBalls = match.format_overs * 6;
      const remaining = Math.max(0, totalBalls - currentInn.legalBalls);
      return `${battingTeam} need ${needed} runs from ${remaining} balls to chase down ${match.target}.`;
    }
    return `This is the 1st innings; ${battingTeam} are setting a target and currently stand at ${currentInn.runs}/${currentInn.wickets} (${currentInn.overs} ov).`;
  }

  // General grounded summary if question is broad
  return `${match.title}: ${battingTeam} are ${currentInn.runs}/${currentInn.wickets} in ${currentInn.overs} overs (CRR ${currentInn.runRate}). Ask me about the score, run rate, wickets, top batter, bowler, or latest ball!`;
}
