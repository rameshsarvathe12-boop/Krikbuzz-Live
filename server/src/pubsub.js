import { EventEmitter } from 'node:events';
import { createClient } from 'redis';

const localBus = new EventEmitter();
localBus.setMaxListeners(0);

let pubClient = null;
let subClient = null;
let redisActive = false;

const CHANNEL_PREFIX = 'krikbuzz:match:';

export async function initPubSub() {
  const redisUrl = process.env.REDIS_URL;
  if (!redisUrl) {
    console.log('[PubSub] Running in single-instance in-memory mode (set REDIS_URL for multi-instance scaling)');
    return;
  }

  try {
    pubClient = createClient({ url: redisUrl });
    subClient = pubClient.duplicate();

    pubClient.on('error', (err) => console.error('[Redis Pub Error]', err.message));
    subClient.on('error', (err) => console.error('[Redis Sub Error]', err.message));

    await Promise.all([pubClient.connect(), subClient.connect()]);

    await subClient.pSubscribe(`${CHANNEL_PREFIX}*`, (message, channel) => {
      const matchId = channel.slice(CHANNEL_PREFIX.length);
      try {
        const parsed = JSON.parse(message);
        localBus.emit(matchId, parsed);
      } catch (err) {
        console.error('[PubSub Parse Error]', err.message);
      }
    });

    redisActive = true;
    console.log('[PubSub] Connected to Redis pub/sub for horizontal WebSocket scaling');
  } catch (err) {
    console.warn('[PubSub] Redis connection failed, falling back to in-memory bus:', err.message);
    redisActive = false;
  }
}

export function publishMatchEvent(matchId, payload) {
  if (redisActive && pubClient) {
    pubClient.publish(`${CHANNEL_PREFIX}${matchId}`, JSON.stringify(payload)).catch((err) => {
      console.error('[PubSub Publish Error]', err.message);
      localBus.emit(matchId, payload);
    });
  } else {
    localBus.emit(matchId, payload);
  }
}

export function subscribeMatchEvents(matchId, handler) {
  localBus.on(matchId, handler);
  return () => localBus.off(matchId, handler);
}

export function isRedisActive() {
  return redisActive;
}
