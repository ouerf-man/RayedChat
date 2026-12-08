import { randomBytes } from 'node:crypto';
import { appendFileSync, mkdirSync, writeFileSync, chmodSync } from 'node:fs';

const keys = ['META_APP_SECRET', 'META_VERIFY_TOKEN', 'META_IG_USER_ID', 'META_ACCESS_TOKEN'];
const secrets = {};
for (const key of keys) {
  if (!process.env[key]) throw new Error(`Missing ${key} in .env`);
  secrets[key] = process.env[key];
}
// Optional Facebook Page (comment-to-DM on the Page): both or neither.
if (Boolean(process.env.FB_PAGE_ID) !== Boolean(process.env.FB_PAGE_ACCESS_TOKEN)) throw new Error('Set both FB_PAGE_ID and FB_PAGE_ACCESS_TOKEN in .env, or neither');
if (process.env.FB_PAGE_ID) Object.assign(secrets, { FB_PAGE_ID: process.env.FB_PAGE_ID, FB_PAGE_ACCESS_TOKEN: process.env.FB_PAGE_ACCESS_TOKEN });
secrets.CLOUD_ADMIN_TOKEN = process.env.CLOUD_ADMIN_TOKEN || randomBytes(32).toString('hex');
if (!process.env.CLOUD_ADMIN_TOKEN) {
  appendFileSync('.env', `\nCLOUD_ADMIN_TOKEN=${secrets.CLOUD_ADMIN_TOKEN}\n`);
  chmodSync('.env', 0o600);
}
mkdirSync('data', { recursive: true });
writeFileSync('data/cloud-secrets.json', JSON.stringify(secrets), { mode: 0o600 });
chmodSync('data/cloud-secrets.json', 0o600);
console.log(`Prepared ${Object.keys(secrets).length} secrets in private data/cloud-secrets.json; values were not printed.`);
