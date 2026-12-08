export function cloudSettings(env) {
  const mode = env.MODE || 'live';
  const loginSetup = env.META_LOGIN_SETUP || 'unified';
  const graphVersion = env.META_GRAPH_VERSION || 'v26.0';
  // SEND_INTERVAL_MS paces private replies (Meta: 750/hour on posts/Reels); normal DMs use MESSAGE_INTERVAL_MS.
  const sendIntervalMs = Number(env.SEND_INTERVAL_MS || 5000);
  const messageIntervalMs = Number(env.MESSAGE_INTERVAL_MS || 1000);
  if (!['live', 'mock'].includes(mode) || !['unified', 'instagram'].includes(loginSetup)) throw new Error('Invalid mode or login setup');
  if (!/^v\d+\.\d+$/.test(graphVersion) || !Number.isFinite(sendIntervalMs) || sendIntervalMs < 1000 || !Number.isFinite(messageIntervalMs) || messageIntervalMs < 200) throw new Error('Invalid API version or sending interval');
  for (const key of ['META_IG_USER_ID', 'META_VERIFY_TOKEN', 'META_APP_SECRET', 'META_ACCESS_TOKEN', 'CLOUD_ADMIN_TOKEN']) {
    if (!env[key]) throw new Error(`Missing ${key}`);
  }
  if (Boolean(env.FB_PAGE_ID) !== Boolean(env.FB_PAGE_ACCESS_TOKEN)) throw new Error('Set both FB_PAGE_ID and FB_PAGE_ACCESS_TOKEN, or neither');
  if (env.FB_PAGE_ID && !/^\d{1,40}$/.test(env.FB_PAGE_ID)) throw new Error('Invalid FB_PAGE_ID');
  return { mode, loginSetup, graphVersion, sendIntervalMs, messageIntervalMs,
    pageId: env.FB_PAGE_ID || null, pageAccessToken: env.FB_PAGE_ACCESS_TOKEN || null,
    accountId: env.META_IG_USER_ID, accessToken: env.META_ACCESS_TOKEN,
    appSecret: env.META_APP_SECRET, verifyToken: env.META_VERIFY_TOKEN,
    sendingEnabled: env.SENDING_ENABLED === 'true',
  };
}
