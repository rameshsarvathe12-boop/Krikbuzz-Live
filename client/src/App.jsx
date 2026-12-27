import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  Bell,
  BellOff,
  Bot,
  Flame,
  LogIn,
  LogOut,
  MessageSquare,
  Mic,
  MicOff,
  Send,
  Shield,
  Sparkles,
  Target,
  Trophy,
  UserCheck,
  Wifi,
  WifiOff,
  Zap
} from 'lucide-react';
import {
  apiFetch,
  getStoredAuth,
  loadOfflineScorecard,
  saveOfflineScorecard,
  setStoredAuth
} from './api.js';

const MATCH_ID = 'demo';
const BUCKETS = ['0-5', '6-10', '11+'];

function ballBadgeStyle(ball) {
  if (ball.is_wicket) return 'bg-rose-500/20 text-rose-300 border-rose-500/50';
  if (ball.runs_off_bat === 6) return 'bg-amber-500/20 text-amber-300 border-amber-500/50';
  if (ball.runs_off_bat === 4) return 'bg-emerald-500/20 text-emerald-300 border-emerald-500/50';
  if (ball.extra_type) return 'bg-sky-500/20 text-sky-300 border-sky-500/50';
  return 'bg-slate-800 text-slate-300 border-slate-700';
}

function ballShortLabel(ball) {
  if (ball.is_wicket) return 'W';
  if (ball.extra_type === 'wide') return `${ball.total_runs}Wd`;
  if (ball.extra_type === 'noball') return `${ball.total_runs}Nb`;
  return String(ball.total_runs);
}

export default function App() {
  const [{ token, user }, setAuth] = useState(() => getStoredAuth());
  const [match, setMatch] = useState(null);
  const [scorecard, setScorecard] = useState(null);
  const [balls, setBalls] = useState([]);
  const [wsStatus, setWsStatus] = useState('connecting'); // connecting | live | offline
  const [isOfflineCache, setIsOfflineCache] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');

  const [activeTab, setActiveTab] = useState('feed'); // feed | predict | chat | ask
  const [authModalOpen, setAuthModalOpen] = useState(false);
  const [authMode, setAuthMode] = useState('login');
  const [authForm, setAuthForm] = useState({ email: '', password: '', name: '' });
  const [authError, setAuthError] = useState('');
  const [authBusy, setAuthBusy] = useState(false);

  // Predictions & Leaderboard
  const [leaderboard, setLeaderboard] = useState([]);
  const [myPredictions, setMyPredictions] = useState([]);
  const [predFeedback, setPredFeedback] = useState(null);
  const [predBusy, setPredBusy] = useState(false);

  // Fan Chat
  const [chatMessages, setChatMessages] = useState([]);
  const [chatInput, setChatInput] = useState('');
  const [chatError, setChatError] = useState('');
  const [chatBusy, setChatBusy] = useState(false);

  // Ask the match (AI Q&A)
  const [askHistory, setAskHistory] = useState([
    {
      role: 'assistant',
      text: 'Ask me anything about this live match—score, run rate, wickets, top batter, bowler, or the latest ball!'
    }
  ]);
  const [askInput, setAskInput] = useState('');
  const [askBusy, setAskBusy] = useState(false);
  const [listening, setListening] = useState(false);

  // Innings Summaries (G2)
  const [inningsSummaries, setInningsSummaries] = useState({});

  // Wicket Push Notifications (Bonus)
  const [notificationsEnabled, setNotificationsEnabled] = useState(
    () => typeof Notification !== 'undefined' && Notification.permission === 'granted'
  );

  const lastSeqRef = useRef(0);
  const wsRef = useRef(null);
  const chatEndRef = useRef(null);

  const handleLogout = () => {
    setStoredAuth(null, null);
    setAuth({ token: null, user: null });
    setMyPredictions([]);
  };

  // Initial load + offline cache fallback
  useEffect(() => {
    let cancelled = false;

    async function loadInitial() {
      setLoading(true);
      setLoadError('');
      try {
        const [matchData, lbData, chatData] = await Promise.all([
          apiFetch(`/api/matches/${MATCH_ID}`),
          apiFetch(`/api/matches/${MATCH_ID}/leaderboard`),
          apiFetch(`/api/matches/${MATCH_ID}/chat`)
        ]);
        if (cancelled) return;

        setMatch(matchData.match);
        setScorecard(matchData.scorecard);
        setLeaderboard(lbData.leaderboard || []);
        setChatMessages(chatData.messages || []);
        setIsOfflineCache(false);

        const summaries = {};
        if (matchData.match.innings1_summary) {
          try { summaries[1] = JSON.parse(matchData.match.innings1_summary); } catch {}
        }
        if (matchData.match.innings2_summary) {
          try { summaries[2] = JSON.parse(matchData.match.innings2_summary); } catch {}
        }
        setInningsSummaries(summaries);

        saveOfflineScorecard(MATCH_ID, {
          match: matchData.match,
          scorecard: matchData.scorecard
        });
      } catch (err) {
        if (cancelled) return;
        const cached = loadOfflineScorecard(MATCH_ID);
        if (cached) {
          setMatch(cached.match);
          setScorecard(cached.scorecard);
          setIsOfflineCache(true);
        } else {
          setLoadError(err.message || 'Unable to connect to Krikbuzz Live server.');
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    }

    loadInitial();
    return () => {
      cancelled = true;
    };
  }, []);

  // Load user's predictions when logged in
  useEffect(() => {
    if (!token) return;
    apiFetch(`/api/matches/${MATCH_ID}/predictions/me`, { token })
      .then((d) => setMyPredictions(d.predictions || []))
      .catch(() => {});
  }, [token]);

  // WebSocket connection with automatic reconnect + `since=<lastSeq>` replay
  useEffect(() => {
    let closedByUser = false;
    let reconnectTimer = null;

    function connect() {
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const url = `${proto}//${window.location.host}/ws?matchId=${MATCH_ID}&since=${lastSeqRef.current}`;
      setWsStatus('connecting');
      const ws = new WebSocket(url);
      wsRef.current = ws;

      ws.onopen = () => {
        setWsStatus('live');
        setIsOfflineCache(false);
      };

      ws.onmessage = (evt) => {
        try {
          const msg = JSON.parse(evt.data);
          if (msg.type === 'snapshot') {
            if (msg.match) setMatch(msg.match);
            if (msg.scorecard) setScorecard(msg.scorecard);
          } else if (msg.type === 'ball') {
            const incomingBall = msg.ball || msg;
            if (incomingBall.seq > lastSeqRef.current) {
              lastSeqRef.current = incomingBall.seq;
            }
            setBalls((prev) => {
              if (prev.some((b) => b.seq === incomingBall.seq)) return prev;
              const next = [...prev, incomingBall];
              return next.slice(-120);
            });
            if (msg.scorecard) setScorecard(msg.scorecard);
            if (msg.match) setMatch(msg.match);

            if (msg.match && msg.scorecard) {
              saveOfflineScorecard(MATCH_ID, { match: msg.match, scorecard: msg.scorecard });
            }

            // Bonus: Wicket browser notification
            if (!msg.replay && incomingBall.is_wicket && typeof Notification !== 'undefined' && Notification.permission === 'granted') {
              new Notification('WICKET! Krikbuzz Live', {
                body: `${incomingBall.batsman} is OUT (${incomingBall.wicket_kind || 'wicket'})! Score: ${incomingBall.innings_runs}/${incomingBall.innings_wickets}`
              });
            }
          } else if (msg.type === 'commentary') {
            setBalls((prev) =>
              prev.map((b) => (b.seq === msg.seq ? { ...b, commentary: msg.commentary } : b))
            );
          } else if (msg.type === 'chat') {
            setChatMessages((prev) => {
              if (prev.some((m) => m.id === msg.message.id)) return prev;
              return [...prev, msg.message].slice(-80);
            });
          } else if (msg.type === 'leaderboard') {
            setLeaderboard(msg.leaderboard || []);
            if (token) {
              apiFetch(`/api/matches/${MATCH_ID}/predictions/me`, { token })
                .then((d) => setMyPredictions(d.predictions || []))
                .catch(() => {});
            }
          } else if (msg.type === 'innings_summary') {
            setInningsSummaries((prev) => ({ ...prev, [msg.innings]: msg.summary }));
          } else if (msg.type === 'match_reset') {
            setBalls([]);
            setMyPredictions([]);
            setInningsSummaries({});
            if (msg.match) setMatch(msg.match);
            if (msg.scorecard) setScorecard(msg.scorecard);
          }
        } catch {
          // Ignore malformed frame
        }
      };

      ws.onclose = () => {
        setWsStatus('offline');
        if (!closedByUser) {
          reconnectTimer = setTimeout(connect, 2000);
        }
      };

      ws.onerror = () => {
        ws.close();
      };
    }

    connect();
    return () => {
      closedByUser = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      wsRef.current?.close();
    };
  }, [token]);

  useEffect(() => {
    if (activeTab === 'chat') {
      chatEndRef.current?.scrollIntoView({ behavior: 'smooth' });
    }
  }, [chatMessages, activeTab]);

  const currentInn = useMemo(() => {
    if (!match || !scorecard) return null;
    return match.current_innings === 1 ? scorecard.innings1 : scorecard.innings2;
  }, [match, scorecard]);

  // Next predictable over (cannot predict current or past overs)
  const nextPredictOver = useMemo(() => {
    if (!match || !scorecard || !currentInn) return null;
    const overInProgress = currentInn.legalBalls % 6 > 0 || balls.some(
      (b) => b.innings === match.current_innings && b.over_number === Math.floor(currentInn.legalBalls / 6)
    );
    const candidate = Math.floor(currentInn.legalBalls / 6) + (overInProgress ? 1 : 0);
    if (candidate >= match.format_overs) return null;
    return candidate;
  }, [match, scorecard, currentInn, balls]);

  const alreadyPredictedNext = useMemo(() => {
    if (nextPredictOver === null || !match) return null;
    return myPredictions.find(
      (p) => p.innings === match.current_innings && p.over_number === nextPredictOver
    );
  }, [myPredictions, match, nextPredictOver]);

  async function handleAuthSubmit(e) {
    e.preventDefault();
    setAuthError('');
    setAuthBusy(true);
    try {
      const endpoint = authMode === 'signup' ? '/api/auth/signup' : '/api/auth/login';
      const payload = authMode === 'signup'
        ? authForm
        : { email: authForm.email, password: authForm.password };
      const data = await apiFetch(endpoint, { method: 'POST', body: payload });
      setStoredAuth(data.token, data.user);
      setAuth({ token: data.token, user: data.user });
      setAuthModalOpen(false);
      setAuthForm({ email: '', password: '', name: '' });
    } catch (err) {
      setAuthError(err.message);
    } finally {
      setAuthBusy(false);
    }
  }

  async function quickLogin(email, password) {
    setAuthError('');
    setAuthBusy(true);
    try {
      const data = await apiFetch('/api/auth/login', {
        method: 'POST',
        body: { email, password }
      });
      setStoredAuth(data.token, data.user);
      setAuth({ token: data.token, user: data.user });
      setAuthModalOpen(false);
    } catch (err) {
      setAuthError(err.message);
    } finally {
      setAuthBusy(false);
    }
  }

  async function handlePredict(bucket) {
    if (!token) {
      setAuthModalOpen(true);
      return;
    }
    if (nextPredictOver === null || !match) return;
    setPredBusy(true);
    setPredFeedback(null);
    try {
      const data = await apiFetch(`/api/matches/${MATCH_ID}/predictions`, {
        method: 'POST',
        token,
        body: {
          innings: match.current_innings,
          over: nextPredictOver,
          bucket
        }
      });
      setMyPredictions((prev) => [data.prediction, ...prev]);
      setPredFeedback({ type: 'ok', text: `Locked in "${bucket}" for Over ${nextPredictOver + 1}!` });
    } catch (err) {
      setPredFeedback({ type: 'err', text: err.message });
    } finally {
      setPredBusy(false);
    }
  }

  async function handleSendChat(e) {
    e.preventDefault();
    if (!token) {
      setAuthModalOpen(true);
      return;
    }
    const text = chatInput.trim();
    if (!text) return;
    setChatBusy(true);
    setChatError('');
    try {
      await apiFetch(`/api/matches/${MATCH_ID}/chat`, {
        method: 'POST',
        token,
        body: { text }
      });
      setChatInput('');
    } catch (err) {
      setChatError(err.message);
    } finally {
      setChatBusy(false);
    }
  }

  async function handleAsk(questionOverride) {
    const q = (questionOverride ?? askInput).trim();
    if (!q || askBusy) return;
    setAskBusy(true);
    if (!questionOverride) setAskInput('');
    setAskHistory((prev) => [...prev, { role: 'user', text: q }]);
    try {
      const data = await apiFetch(`/api/matches/${MATCH_ID}/ask`, {
        method: 'POST',
        body: { question: q }
      });
      setAskHistory((prev) => [...prev, { role: 'assistant', text: data.answer }]);
    } catch (err) {
      setAskHistory((prev) => [...prev, { role: 'assistant', text: `Error: ${err.message}` }]);
    } finally {
      setAskBusy(false);
    }
  }

  function handleVoiceAsk() {
    const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRecognition) {
      setAskHistory((prev) => [
        ...prev,
        { role: 'assistant', text: 'Voice input is not supported in this browser. Try Chrome or Edge!' }
      ]);
      return;
    }
    const recognition = new SpeechRecognition();
    recognition.lang = 'en-IN';
    recognition.interimResults = false;
    setListening(true);
    recognition.onresult = (event) => {
      const transcript = event.results[0]?.[0]?.transcript;
      if (transcript) handleAsk(transcript);
    };
    recognition.onerror = () => setListening(false);
    recognition.onend = () => setListening(false);
    recognition.start();
  }

  async function toggleWicketNotifications() {
    if (typeof Notification === 'undefined') return;
    if (Notification.permission === 'granted') {
      setNotificationsEnabled((v) => !v);
      return;
    }
    const perm = await Notification.requestPermission();
    setNotificationsEnabled(perm === 'granted');
  }

  async function handleAdminSimulate(override) {
    if (!token || user?.role !== 'admin') return;
    try {
      await apiFetch(`/api/matches/${MATCH_ID}/simulate`, {
        method: 'POST',
        token,
        body: override
      });
    } catch (err) {
      alert(err.message);
    }
  }

  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-[#060d18] text-slate-300">
        <div className="flex flex-col items-center gap-3">
          <Activity className="w-8 h-8 text-emerald-400 animate-pulse" />
          <p className="text-sm font-medium tracking-wide">Connecting to Krikbuzz Live Match Centre…</p>
        </div>
      </div>
    );
  }

  if (loadError && !match) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-[#060d18] p-6">
        <div className="max-w-md w-full rounded-2xl border border-rose-500/30 bg-rose-950/20 p-6 text-center">
          <WifiOff className="w-10 h-10 text-rose-400 mx-auto mb-3" />
          <h1 className="text-lg font-bold text-white mb-1">Match Centre Unavailable</h1>
          <p className="text-sm text-slate-300 mb-4">{loadError}</p>
          <button
            onClick={() => window.location.reload()}
            className="px-4 py-2 rounded-lg bg-emerald-500 text-slate-950 font-semibold text-sm hover:bg-emerald-400 transition"
          >
            Retry Connection
          </button>
        </div>
      </div>
    );
  }

  const battingTeam = match?.current_innings === 1 ? match?.team_a_short : match?.team_b_short;
  const bowlingTeam = match?.current_innings === 1 ? match?.team_b_short : match?.team_a_short;

  return (
    <div className="min-h-screen bg-[#060d18] text-slate-100 pb-20 md:pb-8">
      {/* Top Navbar */}
      <header className="sticky top-0 z-30 border-b border-slate-800/80 bg-[#081221]/95 backdrop-blur-md">
        <div className="max-w-6xl mx-auto px-4 h-14 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-gradient-to-br from-emerald-400 to-teal-600 flex items-center justify-center shadow-lg shadow-emerald-500/20">
              <Zap className="w-4 h-4 text-slate-950 fill-slate-950" />
            </div>
            <div>
              <span className="font-bold tracking-tight text-white text-base">Krikbuzz</span>
              <span className="ml-1.5 text-xs font-semibold px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-400 border border-emerald-500/30">
                LIVE
              </span>
            </div>
          </div>

          <div className="flex items-center gap-2">
            {/* Connection status pill */}
            <div
              aria-label={`WebSocket status: ${wsStatus}`}
              className={`flex items-center gap-1.5 text-xs font-medium px-2.5 py-1 rounded-full border ${
                wsStatus === 'live'
                  ? 'bg-emerald-500/10 text-emerald-300 border-emerald-500/30'
                  : wsStatus === 'connecting'
                  ? 'bg-amber-500/10 text-amber-300 border-amber-500/30'
                  : 'bg-rose-500/10 text-rose-300 border-rose-500/30'
              }`}
            >
              {wsStatus === 'live' ? (
                <>
                  <span className="w-2 h-2 rounded-full bg-emerald-400 animate-ping" />
                  <Wifi className="w-3.5 h-3.5" />
                  <span className="hidden sm:inline">Live</span>
                </>
              ) : (
                <>
                  <WifiOff className="w-3.5 h-3.5" />
                  <span className="hidden sm:inline">{wsStatus === 'connecting' ? 'Syncing' : 'Offline'}</span>
                </>
              )}
            </div>

            <button
              onClick={toggleWicketNotifications}
              title={notificationsEnabled ? 'Wicket alerts enabled' : 'Enable wicket alerts'}
              aria-label="Toggle wicket notifications"
              className={`p-2 rounded-lg border transition ${
                notificationsEnabled
                  ? 'bg-amber-500/15 border-amber-500/40 text-amber-300'
                  : 'bg-slate-900 border-slate-800 text-slate-400 hover:text-slate-200'
              }`}
            >
              {notificationsEnabled ? <Bell className="w-4 h-4" /> : <BellOff className="w-4 h-4" />}
            </button>

            {user ? (
              <div className="flex items-center gap-2">
                <span className="hidden sm:inline-flex items-center gap-1 text-xs font-medium text-slate-300 bg-slate-900 border border-slate-800 px-2.5 py-1.5 rounded-lg">
                  {user.role === 'admin' ? <Shield className="w-3.5 h-3.5 text-amber-400" /> : <UserCheck className="w-3.5 h-3.5 text-emerald-400" />}
                  {user.name}
                </span>
                <button
                  onClick={handleLogout}
                  aria-label="Log out"
                  className="p-2 rounded-lg bg-slate-900 border border-slate-800 text-slate-400 hover:text-white transition"
                >
                  <LogOut className="w-4 h-4" />
                </button>
              </div>
            ) : (
              <button
                onClick={() => setAuthModalOpen(true)}
                className="flex items-center gap-1.5 text-xs font-semibold px-3 py-1.5 rounded-lg bg-emerald-500 text-slate-950 hover:bg-emerald-400 transition"
              >
                <LogIn className="w-3.5 h-3.5" />
                Sign In
              </button>
            )}
          </div>
        </div>
      </header>

      <main className="max-w-6xl mx-auto px-4 pt-4 space-y-4">
        {/* Offline Banner */}
        {isOfflineCache && (
          <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 px-4 py-2.5 text-xs text-amber-200 flex items-center gap-2">
            <WifiOff className="w-4 h-4 shrink-0" />
            <span>Showing cached offline scorecard. Reconnecting to live feed automatically…</span>
          </div>
        )}

        {/* Hero Scoreboard Card */}
        {match && scorecard && currentInn && (
          <section
            aria-label="Live Scoreboard"
            aria-live="polite"
            className="rounded-2xl border border-slate-800 bg-gradient-to-br from-[#0c1a2e] via-[#091425] to-[#07101e] p-4 sm:p-5 shadow-xl"
          >
            <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
              <div className="flex items-center gap-2">
                <span className="text-xs font-semibold uppercase tracking-wider text-emerald-400">
                  {match.title}
                </span>
                <span className="text-xs text-slate-400">· {match.format_overs} Overs</span>
              </div>
              <span className="text-xs font-medium px-2.5 py-0.5 rounded-full bg-slate-800 text-slate-300 border border-slate-700">
                Innings {match.current_innings} of 2
              </span>
            </div>

            <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
              <div>
                <div className="flex items-baseline gap-3">
                  <span className="text-2xl sm:text-3xl font-extrabold text-white tracking-tight">
                    {battingTeam}
                  </span>
                  <span className="text-3xl sm:text-4xl font-black text-emerald-400 tabular-nums">
                    {currentInn.runs}/{currentInn.wickets}
                  </span>
                  <span className="text-base sm:text-lg font-semibold text-slate-300 tabular-nums">
                    ({currentInn.overs} ov)
                  </span>
                </div>
                <div className="mt-1.5 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-slate-400">
                  <span>CRR: <strong className="text-slate-200">{currentInn.runRate}</strong></span>
                  {match.current_innings === 2 && match.target && (
                    <>
                      <span>Target: <strong className="text-amber-300">{match.target}</strong></span>
                      <span>
                        Need <strong className="text-white">{Math.max(0, match.target - currentInn.runs)}</strong> from{' '}
                        <strong className="text-white">{Math.max(0, match.format_overs * 6 - currentInn.legalBalls)}</strong> balls
                      </span>
                      {scorecard.requiredRunRate && (
                        <span>RRR: <strong className="text-rose-300">{scorecard.requiredRunRate}</strong></span>
                      )}
                    </>
                  )}
                  {match.current_innings === 1 && (
                    <span>{bowlingTeam} bowling</span>
                  )}
                </div>
              </div>

              {/* Recent 6 balls */}
              <div className="flex items-center gap-1.5 flex-wrap">
                <span className="text-[11px] uppercase tracking-wider text-slate-500 mr-1">Last 6</span>
                {scorecard.recentBalls.length === 0 ? (
                  <span className="text-xs text-slate-500">Waiting for first ball…</span>
                ) : (
                  scorecard.recentBalls.map((rb) => (
                    <span
                      key={rb.seq}
                      className={`min-w-[2rem] h-8 px-2 rounded-lg border text-xs font-bold flex items-center justify-center tabular-nums ${
                        rb.isWicket
                          ? 'bg-rose-500/20 text-rose-300 border-rose-500/50'
                          : rb.isBoundary
                          ? 'bg-emerald-500/20 text-emerald-300 border-emerald-500/50'
                          : 'bg-slate-800/90 text-slate-200 border-slate-700'
                      }`}
                    >
                      {rb.label}
                    </span>
                  ))
                )}
              </div>
            </div>

            {/* Admin Simulator Controls (visible only to admin) */}
            {user?.role === 'admin' && (
              <div className="mt-4 pt-3 border-t border-slate-800/80 flex flex-wrap items-center gap-2">
                <span className="text-xs font-semibold text-amber-300 flex items-center gap-1 mr-1">
                  <Shield className="w-3.5 h-3.5" /> Admin Sim:
                </span>
                {[
                  { label: 'Dot', payload: { runsOffBat: 0 } },
                  { label: '+1', payload: { runsOffBat: 1 } },
                  { label: '4', payload: { runsOffBat: 4 } },
                  { label: '6', payload: { runsOffBat: 6 } },
                  { label: 'Wide', payload: { runsOffBat: 0, extras: 1, extraType: 'wide' } },
                  { label: 'Wicket', payload: { runsOffBat: 0, isWicket: true, wicketKind: 'caught' } }
                ].map((btn) => (
                  <button
                    key={btn.label}
                    onClick={() => handleAdminSimulate(btn.payload)}
                    className="px-2.5 py-1 rounded-md text-xs font-semibold bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 transition"
                  >
                    {btn.label}
                  </button>
                ))}
              </div>
            )}
          </section>
        )}

        {/* Mobile-first Tab Bar */}
        <nav
          role="tablist"
          aria-label="Match Centre Sections"
          className="grid grid-cols-4 gap-1.5 p-1 rounded-xl bg-slate-900/90 border border-slate-800"
        >
          {[
            { id: 'feed', label: 'Live Feed', icon: Activity },
            { id: 'predict', label: 'Predict', icon: Target },
            { id: 'chat', label: 'Fan Chat', icon: MessageSquare },
            { id: 'ask', label: 'Ask AI', icon: Sparkles }
          ].map((tab) => {
            const Icon = tab.icon;
            const selected = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                role="tab"
                aria-selected={selected}
                onClick={() => setActiveTab(tab.id)}
                className={`flex items-center justify-center gap-1.5 py-2.5 px-2 rounded-lg text-xs sm:text-sm font-semibold transition ${
                  selected
                    ? 'bg-emerald-500 text-slate-950 shadow-md shadow-emerald-500/20'
                    : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/60'
                }`}
              >
                <Icon className="w-4 h-4 shrink-0" />
                <span className="truncate">{tab.label}</span>
              </button>
            );
          })}
        </nav>

        {/* Main Content Grid */}
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
          {/* Primary Panel (2 cols on desktop) */}
          <div className="lg:col-span-2 space-y-4">
            {/* TAB 1: LIVE BALL-BY-BALL FEED */}
            {activeTab === 'feed' && (
              <section aria-label="Ball by ball commentary" className="rounded-2xl border border-slate-800 bg-[#0b1526] p-4 space-y-3">
                <div className="flex items-center justify-between">
                  <h2 className="text-sm font-bold text-white flex items-center gap-2">
                    <Flame className="w-4 h-4 text-emerald-400" />
                    Ball-by-Ball AI Commentary
                  </h2>
                  <span className="text-xs text-slate-400">{balls.length} deliveries synced</span>
                </div>

                {/* G2: AI Innings Summary Card when available */}
                {Object.entries(inningsSummaries).map(([innNum, sum]) => (
                  <div key={innNum} className="rounded-xl border border-amber-500/30 bg-amber-500/5 p-3.5 space-y-2">
                    <div className="flex items-center gap-2 text-xs font-bold text-amber-300 uppercase tracking-wider">
                      <Sparkles className="w-4 h-4" />
                      Innings {innNum} AI Highlights — {sum.summary}
                    </div>
                    <ul className="space-y-1 text-xs text-slate-200 list-disc list-inside">
                      {(sum.highlights || []).map((h, i) => (
                        <li key={i}>{h}</li>
                      ))}
                    </ul>
                  </div>
                ))}

                {balls.length === 0 ? (
                  <div className="py-10 text-center text-sm text-slate-400">
                    Waiting for live deliveries from the pitch…
                  </div>
                ) : (
                  <div className="space-y-2.5 max-h-[540px] overflow-y-auto pr-1">
                    {[...balls].reverse().map((b) => (
                      <article
                        key={b.seq}
                        className="rounded-xl border border-slate-800/90 bg-slate-900/50 p-3 flex items-start gap-3 hover:border-slate-700 transition"
                      >
                        <div className="flex flex-col items-center gap-1 shrink-0">
                          <span className="text-[11px] font-mono text-slate-400">
                            {b.over_number}.{b.ball_in_over}
                          </span>
                          <span
                            className={`min-w-[2.25rem] h-7 px-1.5 rounded-md border text-xs font-bold flex items-center justify-center ${ballBadgeStyle(b)}`}
                          >
                            {ballShortLabel(b)}
                          </span>
                        </div>
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center justify-between gap-2 text-xs text-slate-400 mb-1">
                            <span className="font-semibold text-slate-200 truncate">
                              {b.bowler} to {b.batsman}
                            </span>
                            <span className="font-mono text-[11px] text-slate-500">#{b.seq}</span>
                          </div>
                          <p className="text-sm text-slate-200 leading-snug">
                            {b.commentary || (
                              <span className="text-slate-400 italic">Generating AI commentary…</span>
                            )}
                          </p>
                        </div>
                      </article>
                    ))}
                  </div>
                )}
              </section>
            )}

            {/* TAB 2: OVER PREDICTIONS */}
            {activeTab === 'predict' && (
              <section aria-label="Over Predictions" className="rounded-2xl border border-slate-800 bg-[#0b1526] p-4 space-y-4">
                <div className="flex items-center justify-between">
                  <h2 className="text-sm font-bold text-white flex items-center gap-2">
                    <Target className="w-4 h-4 text-emerald-400" />
                    Predict Next Over Runs
                  </h2>
                  <span className="text-xs text-slate-400">10 pts exact · 3 pts adjacent</span>
                </div>

                {nextPredictOver === null ? (
                  <div className="rounded-xl border border-slate-800 bg-slate-900/50 p-4 text-sm text-slate-300">
                    All overs in this innings have started. Next over predictions open when the next innings begins!
                  </div>
                ) : (
                  <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/5 p-4 space-y-3">
                    <div className="flex items-center justify-between">
                      <span className="text-sm font-semibold text-white">
                        Innings {match?.current_innings} · Over {nextPredictOver + 1}
                      </span>
                      <span className="text-xs px-2 py-0.5 rounded bg-emerald-500/20 text-emerald-300">
                        {alreadyPredictedNext ? 'Locked In' : 'Open Now'}
                      </span>
                    </div>

                    {alreadyPredictedNext ? (
                      <p className="text-sm text-emerald-200">
                        Your prediction: <strong>{alreadyPredictedNext.bucket} runs</strong>. Good luck!
                      </p>
                    ) : (
                      <div className="grid grid-cols-3 gap-2.5">
                        {BUCKETS.map((bucket) => (
                          <button
                            key={bucket}
                            disabled={predBusy}
                            onClick={() => handlePredict(bucket)}
                            className="py-3 px-3 rounded-xl border border-slate-700 bg-slate-900 hover:border-emerald-400 hover:bg-emerald-500/10 text-center transition disabled:opacity-50"
                          >
                            <div className="text-base font-bold text-white">{bucket}</div>
                            <div className="text-[11px] text-slate-400">runs</div>
                          </button>
                        ))}
                      </div>
                    )}

                    {predFeedback && (
                      <p className={`text-xs font-medium ${predFeedback.type === 'ok' ? 'text-emerald-300' : 'text-rose-300'}`}>
                        {predFeedback.text}
                      </p>
                    )}
                  </div>
                )}

                <div>
                  <h3 className="text-xs font-bold uppercase tracking-wider text-slate-400 mb-2">
                    My Predictions
                  </h3>
                  {!user ? (
                    <p className="text-xs text-slate-400">Sign in to place predictions and track your score.</p>
                  ) : myPredictions.length === 0 ? (
                    <p className="text-xs text-slate-400">No predictions placed yet in this match.</p>
                  ) : (
                    <div className="space-y-2">
                      {myPredictions.map((p) => (
                        <div
                          key={p.id}
                          className="flex items-center justify-between rounded-lg border border-slate-800 bg-slate-900/50 px-3 py-2 text-xs"
                        >
                          <span>
                            Inn {p.innings} · Over {p.over_number + 1} · Pick: <strong className="text-white">{p.bucket}</strong>
                          </span>
                          {p.scored ? (
                            <span className="font-semibold text-emerald-300">
                              +{p.points_awarded} pts (Actual: {p.actual_runs} / {p.actual_bucket})
                            </span>
                          ) : (
                            <span className="text-slate-400">Pending</span>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </section>
            )}

            {/* TAB 3: FAN CHAT */}
            {activeTab === 'chat' && (
              <section aria-label="Live Fan Chat" className="rounded-2xl border border-slate-800 bg-[#0b1526] p-4 flex flex-col h-[520px]">
                <div className="flex items-center justify-between mb-3">
                  <h2 className="text-sm font-bold text-white flex items-center gap-2">
                    <MessageSquare className="w-4 h-4 text-emerald-400" />
                    Live Fan Chat
                  </h2>
                  <span className="text-[11px] text-slate-400">AI Moderated · 5 msgs / 10s</span>
                </div>

                <div className="flex-1 overflow-y-auto space-y-2 pr-1 mb-3">
                  {chatMessages.length === 0 ? (
                    <div className="h-full flex items-center justify-center text-sm text-slate-500">
                      Be the first fan to cheer in chat!
                    </div>
                  ) : (
                    chatMessages.map((m) => (
                      <div key={m.id} className="rounded-xl bg-slate-900/70 border border-slate-800/80 px-3 py-2">
                        <div className="flex items-center justify-between text-[11px] text-slate-400 mb-0.5">
                          <span className="font-semibold text-emerald-300">{m.user_name}</span>
                          <span>{new Date(m.created_at + 'Z').toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
                        </div>
                        <p className="text-sm text-slate-200 break-words">{m.text}</p>
                      </div>
                    ))
                  )}
                  <div ref={chatEndRef} />
                </div>

                {chatError && (
                  <p className="text-xs text-rose-300 bg-rose-500/10 border border-rose-500/30 rounded-lg px-3 py-1.5 mb-2">
                    {chatError}
                  </p>
                )}

                <form onSubmit={handleSendChat} className="flex gap-2">
                  <input
                    type="text"
                    value={chatInput}
                    onChange={(e) => setChatInput(e.target.value)}
                    placeholder={user ? 'Cheer for your team…' : 'Sign in to join fan chat…'}
                    maxLength={300}
                    className="flex-1 rounded-xl bg-slate-900 border border-slate-700 px-3.5 py-2.5 text-sm text-white placeholder:text-slate-500 focus:outline-none focus:border-emerald-400"
                  />
                  <button
                    type="submit"
                    disabled={chatBusy}
                    aria-label="Send chat message"
                    className="px-4 py-2.5 rounded-xl bg-emerald-500 text-slate-950 font-semibold text-sm hover:bg-emerald-400 transition disabled:opacity-50 flex items-center gap-1.5"
                  >
                    <Send className="w-4 h-4" />
                  </button>
                </form>
              </section>
            )}

            {/* TAB 4: ASK THE MATCH (AI Q&A + Voice) */}
            {activeTab === 'ask' && (
              <section aria-label="Ask the match AI" className="rounded-2xl border border-slate-800 bg-[#0b1526] p-4 flex flex-col h-[520px]">
                <div className="flex items-center justify-between mb-3">
                  <h2 className="text-sm font-bold text-white flex items-center gap-2">
                    <Bot className="w-4 h-4 text-emerald-400" />
                    Ask the Match (Grounded AI)
                  </h2>
                  <button
                    type="button"
                    onClick={handleVoiceAsk}
                    aria-label="Voice Ask the Match"
                    className={`flex items-center gap-1 text-xs font-semibold px-2.5 py-1 rounded-lg border transition ${
                      listening
                        ? 'bg-rose-500/20 text-rose-300 border-rose-500/40 animate-pulse'
                        : 'bg-slate-900 text-slate-300 border-slate-700 hover:border-emerald-400'
                    }`}
                  >
                    {listening ? <MicOff className="w-3.5 h-3.5" /> : <Mic className="w-3.5 h-3.5" />}
                    {listening ? 'Listening…' : 'Voice'}
                  </button>
                </div>

                {/* Quick Prompt Chips */}
                <div className="flex flex-wrap gap-1.5 mb-3">
                  {[
                    'What is the current score?',
                    'Who is the top scorer?',
                    'What happened on the last ball?',
                    'How many wickets have fallen?'
                  ].map((q) => (
                    <button
                      key={q}
                      type="button"
                      onClick={() => handleAsk(q)}
                      className="text-xs px-2.5 py-1 rounded-full bg-slate-900 border border-slate-700 text-slate-300 hover:border-emerald-400 hover:text-white transition"
                    >
                      {q}
                    </button>
                  ))}
                </div>

                <div className="flex-1 overflow-y-auto space-y-2.5 pr-1 mb-3">
                  {askHistory.map((item, idx) => (
                    <div
                      key={idx}
                      className={`rounded-xl px-3.5 py-2.5 text-sm ${
                        item.role === 'user'
                          ? 'bg-emerald-500/15 border border-emerald-500/30 text-emerald-100 ml-8'
                          : 'bg-slate-900/80 border border-slate-800 text-slate-200 mr-8'
                      }`}
                    >
                      {item.text}
                    </div>
                  ))}
                  {askBusy && (
                    <div className="rounded-xl px-3.5 py-2.5 text-xs text-slate-400 bg-slate-900/60 border border-slate-800 mr-8">
                      Analyzing live match state…
                    </div>
                  )}
                </div>

                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    handleAsk();
                  }}
                  className="flex gap-2"
                >
                  <input
                    type="text"
                    value={askInput}
                    onChange={(e) => setAskInput(e.target.value)}
                    placeholder="Ask about score, run rate, wickets, batters…"
                    className="flex-1 rounded-xl bg-slate-900 border border-slate-700 px-3.5 py-2.5 text-sm text-white placeholder:text-slate-500 focus:outline-none focus:border-emerald-400"
                  />
                  <button
                    type="submit"
                    disabled={askBusy}
                    aria-label="Ask AI"
                    className="px-4 py-2.5 rounded-xl bg-emerald-500 text-slate-950 font-semibold text-sm hover:bg-emerald-400 transition disabled:opacity-50"
                  >
                    Ask
                  </button>
                </form>
              </section>
            )}
          </div>

          {/* Right Sidebar: Leaderboard & Mini Scorecard */}
          <aside className="space-y-4">
            {/* Live Leaderboard */}
            <section aria-label="Prediction Leaderboard" className="rounded-2xl border border-slate-800 bg-[#0b1526] p-4">
              <h2 className="text-sm font-bold text-white flex items-center gap-2 mb-3">
                <Trophy className="w-4 h-4 text-amber-400" />
                Prediction Leaderboard
              </h2>
              {leaderboard.length === 0 ? (
                <p className="text-xs text-slate-400">
                  No predictions scored yet. Predict the next over to top the board!
                </p>
              ) : (
                <div className="space-y-2">
                  {leaderboard.slice(0, 10).map((row, idx) => (
                    <div
                      key={row.userId}
                      className="flex items-center justify-between rounded-lg bg-slate-900/60 border border-slate-800/80 px-3 py-2 text-xs"
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        <span className={`w-5 text-center font-bold ${idx === 0 ? 'text-amber-400' : 'text-slate-400'}`}>
                          #{idx + 1}
                        </span>
                        <span className="font-medium text-slate-200 truncate">{row.name}</span>
                      </div>
                      <span className="font-bold text-emerald-400 tabular-nums">{row.points} pts</span>
                    </div>
                  ))}
                </div>
              )}
            </section>

            {/* Batting & Bowling Mini Card */}
            {scorecard && (
              <section aria-label="Current Innings Stats" className="rounded-2xl border border-slate-800 bg-[#0b1526] p-4 space-y-3">
                <h2 className="text-sm font-bold text-white">Innings Scorecard</h2>
                {scorecard.batters.length === 0 ? (
                  <p className="text-xs text-slate-400">Waiting for batters…</p>
                ) : (
                  <div className="space-y-1.5 text-xs">
                    <div className="grid grid-cols-12 text-slate-500 font-semibold pb-1 border-b border-slate-800">
                      <span className="col-span-6">Batter</span>
                      <span className="col-span-2 text-right">R</span>
                      <span className="col-span-2 text-right">B</span>
                      <span className="col-span-2 text-right">4/6</span>
                    </div>
                    {scorecard.batters.slice(-5).map((b) => (
                      <div key={b.name} className="grid grid-cols-12 text-slate-200 tabular-nums">
                        <span className="col-span-6 truncate">
                          {b.name} {b.out ? <span className="text-rose-400">(out)</span> : <span className="text-emerald-400">*</span>}
                        </span>
                        <span className="col-span-2 text-right font-bold">{b.runs}</span>
                        <span className="col-span-2 text-right text-slate-400">{b.balls}</span>
                        <span className="col-span-2 text-right text-slate-400">{b.fours}/{b.sixes}</span>
                      </div>
                    ))}
                  </div>
                )}

                {scorecard.bowlers.length > 0 && (
                  <div className="space-y-1.5 text-xs pt-2 border-t border-slate-800">
                    <div className="grid grid-cols-12 text-slate-500 font-semibold pb-1">
                      <span className="col-span-6">Bowler</span>
                      <span className="col-span-2 text-right">O</span>
                      <span className="col-span-2 text-right">R</span>
                      <span className="col-span-2 text-right">W</span>
                    </div>
                    {scorecard.bowlers.slice(-4).map((bw) => (
                      <div key={bw.name} className="grid grid-cols-12 text-slate-200 tabular-nums">
                        <span className="col-span-6 truncate">{bw.name}</span>
                        <span className="col-span-2 text-right text-slate-400">{bw.overs}</span>
                        <span className="col-span-2 text-right">{bw.runs}</span>
                        <span className="col-span-2 text-right font-bold text-amber-300">{bw.wickets}</span>
                      </div>
                    ))}
                  </div>
                )}
              </section>
            )}
          </aside>
        </div>
      </main>

      {/* Auth Modal */}
      {authModalOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Sign in or Sign up"
          className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4"
        >
          <div className="w-full max-w-md rounded-2xl border border-slate-800 bg-[#0b1526] p-6 space-y-4 shadow-2xl">
            <div className="flex items-center justify-between">
              <h2 className="text-lg font-bold text-white">
                {authMode === 'signup' ? 'Create Fan Account' : 'Sign In to Krikbuzz Live'}
              </h2>
              <button
                onClick={() => setAuthModalOpen(false)}
                className="text-slate-400 hover:text-white text-sm"
              >
                Close
              </button>
            </div>

            {authError && (
              <div className="rounded-lg bg-rose-500/10 border border-rose-500/30 px-3 py-2 text-xs text-rose-300">
                {authError}
              </div>
            )}

            <form onSubmit={handleAuthSubmit} className="space-y-3">
              {authMode === 'signup' && (
                <div>
                  <label className="block text-xs text-slate-400 mb-1">Display Name</label>
                  <input
                    type="text"
                    required
                    value={authForm.name}
                    onChange={(e) => setAuthForm({ ...authForm, name: e.target.value })}
                    className="w-full rounded-xl bg-slate-900 border border-slate-700 px-3 py-2 text-sm text-white"
                    placeholder="e.g. Rohit Fan"
                  />
                </div>
              )}
              <div>
                <label className="block text-xs text-slate-400 mb-1">Email</label>
                <input
                  type="email"
                  required
                  value={authForm.email}
                  onChange={(e) => setAuthForm({ ...authForm, email: e.target.value })}
                  className="w-full rounded-xl bg-slate-900 border border-slate-700 px-3 py-2 text-sm text-white"
                  placeholder="you@example.com"
                />
              </div>
              <div>
                <label className="block text-xs text-slate-400 mb-1">Password</label>
                <input
                  type="password"
                  required
                  minLength={4}
                  value={authForm.password}
                  onChange={(e) => setAuthForm({ ...authForm, password: e.target.value })}
                  className="w-full rounded-xl bg-slate-900 border border-slate-700 px-3 py-2 text-sm text-white"
                  placeholder="••••••"
                />
              </div>
              <button
                type="submit"
                disabled={authBusy}
                className="w-full py-2.5 rounded-xl bg-emerald-500 text-slate-950 font-semibold text-sm hover:bg-emerald-400 transition disabled:opacity-50"
              >
                {authBusy ? 'Please wait…' : authMode === 'signup' ? 'Create Account' : 'Sign In'}
              </button>
            </form>

            <div className="pt-2 border-t border-slate-800 space-y-2">
              <p className="text-[11px] text-slate-400 text-center">Quick Demo Accounts</p>
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => quickLogin('fan@krikbuzz.live', 'fan123')}
                  className="py-2 px-3 rounded-lg bg-slate-900 border border-slate-700 text-xs font-medium text-slate-200 hover:border-emerald-400 transition"
                >
                  Demo Fan
                </button>
                <button
                  type="button"
                  onClick={() => quickLogin('admin@krikbuzz.live', 'admin123')}
                  className="py-2 px-3 rounded-lg bg-slate-900 border border-slate-700 text-xs font-medium text-amber-300 hover:border-amber-400 transition"
                >
                  Demo Admin
                </button>
              </div>
            </div>

            <div className="text-center text-xs text-slate-400">
              {authMode === 'login' ? (
                <>
                  New fan?{' '}
                  <button onClick={() => setAuthMode('signup')} className="text-emerald-400 hover:underline">
                    Sign up
                  </button>
                </>
              ) : (
                <>
                  Already have an account?{' '}
                  <button onClick={() => setAuthMode('login')} className="text-emerald-400 hover:underline">
                    Sign in
                  </button>
                </>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
