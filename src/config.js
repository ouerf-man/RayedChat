import { resolve } from 'node:path';

export function config(env = process.env) {
  const mode = env.MODE || 'mock';
  if (!['mock', 'live'].includes(mode)) throw new Error('MODE must be mock or live');
  const result = {
    mode,
    loginSetup: env.META_LOGIN_SETUP || 'unified',
    dbPath: resolve(env.DB_PATH || `data/${mode}.sqlite`),
    host: env.HOST || '127.0.0.1',
    port: Number(env.PORT || 3000),
    accountId: env.META_IG_USER_ID || (mode === 'mock' ? 'demo-account' : ''),
    appSecret: env.META_APP_SECRET || '',
    verifyToken: env.META_VERIFY_TOKEN || '',
    accessToken: env.META_ACCESS_TOKEN || '',
    graphVersion: env.META_GRAPH_VERSION || 'v26.0',
    sendIntervalMs: Number(env.SEND_INTERVAL_MS || 5000),
  };
  if (!['unified', 'instagram'].includes(result.loginSetup)) throw new Error('META_LOGIN_SETUP must be unified or instagram');
  if (!Number.isInteger(result.port) || result.port < 0 || result.port > 65535) throw new Error('Invalid PORT');
  if (!Number.isFinite(result.sendIntervalMs) || result.sendIntervalMs < 1000) throw new Error('SEND_INTERVAL_MS must be at least 1000');
  if (!/^v\d+\.\d+$/.test(result.graphVersion)) throw new Error('Invalid META_GRAPH_VERSION');
  if (mode === 'live') {
    for (const key of ['accountId', 'appSecret', 'verifyToken', 'accessToken']) {
      if (!result[key]) throw new Error(`Missing live configuration: ${key}. See .env.example`);
    }
  }
  return result;
}
