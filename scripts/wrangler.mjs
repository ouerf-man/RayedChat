// Runs wrangler with wrangler.local.jsonc when it exists (your own worker name and Meta IDs, never committed),
// otherwise with the public wrangler.jsonc. Works on macOS, Linux and Windows.
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

const config = existsSync('wrangler.local.jsonc') ? ['--config', 'wrangler.local.jsonc'] : [];
const result = spawnSync('npx', ['wrangler', ...process.argv.slice(2), ...config], { stdio: 'inherit', shell: process.platform === 'win32' });
process.exit(result.status ?? 1);
