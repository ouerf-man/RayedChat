# Cloudflare hosting

The Cloudflare deployment replaces the local server, SQLite file, background process, and development tunnel. It reuses the same campaign validation, event parser, Meta client, and automation engine.

- A Worker provides `/webhooks/instagram` on a stable HTTPS `workers.dev` URL.
- One SQLite-backed Durable Object stores this account's campaigns, events, sessions, and outgoing messages.
- Persistent alarms wake the account for incoming work and scheduled follow-ups. No continuously running process, D1 database, paid queue, or laptop is required. A waiting next-video target checks for newly published videos once a minute until it binds.
- Secrets stay in Cloudflare secret bindings. Campaign management uses a separate private bearer token, not the Meta access token.

## Free-tier limits

SQLite-backed Durable Objects are available on Workers Free. At the time of setup, the Workers limit is 100,000 incoming requests/day. Durable Objects separately include 100,000 requests/day (including alarms), 13,000 GB-seconds/day, 5 million rows read/day, 100,000 rows written/day, and 5 GB total SQLite storage. Other per-object and account limits also apply. One Instagram action can create several requests, alarm invocations, and database writes, so these are not equivalent to 100,000 automated comments/day.

On the Free plan, exceeding a quota causes operations to fail until the quota resets; do not upgrade to a paid plan if you want to stay strictly on free allowances. Account-wide usage is shared with your other Workers. This deployment does not request a paid upgrade. Review [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/) and [Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/).

## Deploy

Requires the development dependencies in `package-lock.json`:

```sh
npm ci
npx wrangler login
npm test
npm run cloud:build
npm run cloud:deploy
```

The config uses `new_sqlite_classes`, which is required for the Durable Object storage type supported on Workers Free. `SENDING_ENABLED` ships as `false`: set it to `true` only when your campaign and Meta callback are ready. Real Meta event delivery still needs a successful account-level test.

Prepare and upload the credentials already saved in `.env`:

```sh
npm run cloud:secrets
npx wrangler secret bulk data/cloud-secrets.json
```

The export creates a private admin token if needed and writes five values to a private, git-ignored JSON file. It never prints the secrets. They are the Meta access token, Meta app secret, webhook verification token, Instagram account ID, and admin token. Neither the Worker bundle nor `wrangler.jsonc` contains them.

Add the deployed origin to local `.env`:

```dotenv
CLOUD_WORKER_URL=https://YOUR-WORKER.YOUR-SUBDOMAIN.workers.dev
```

After secrets are uploaded, check `/health` and the authenticated status:

```sh
npm run cloud -- status
```

Use `https://YOUR-WORKER.YOUR-SUBDOMAIN.workers.dev/webhooks/instagram` as Meta's callback URL and the existing `META_VERIFY_TOKEN` as its verify token. Configure the app-level `comments`, `messages`, and `messaging_postbacks` fields. Account-level subscriptions still use the same Instagram account and Meta app; changing the callback does not require changing those IDs.

## Manage campaigns through the agent

```sh
npm run cloud -- campaign put campaigns/my-guide.json
npm run cloud -- campaign list
npm run cloud -- campaign pause ai-resources
npm run cloud -- status
npm run cloud -- outbox
npm run cloud -- events
npm run cloud -- events recent
npm run cloud -- retry-event EVENT_ID
npm run cloud -- resolve OUTBOX_ID sent ACTUAL_META_MESSAGE_ID
```

`events` lists processing failures. `events recent` also shows the last 50 accepted events, including successful events that did not match a campaign, with event type and media ID. It omits incoming message text and sender IDs.

Only retry an uncertain send after confirming that Meta did not send it:

```sh
npm run cloud -- resolve OUTBOX_ID retry
```

The local `npm run cli` still manages the local SQLite database. `npm run cloud` manages the hosted account; uploading a file locally does not automatically upload it to Cloudflare.

## Enable sending

First configure the intended campaign, verify the Meta callback, and validate an eligible test event. Then set `SENDING_ENABLED` to `"true"` in `wrangler.jsonc`, deploy, and wake the account:

```sh
npm run cloud:deploy
npm run cloud -- wake
```

The campaign's **On** switch and this deployment switch are separate. A campaign can be enabled while all sending is paused. Meta also has two subscription levels: the account's `/subscribed_apps` fields and the app's **Configure webhooks → Webhook fields**. Enable `comments`, `messages`, and `messaging_postbacks` at both levels; saving the callback URL alone does not subscribe to these events. Unpublished apps and permission access levels can further restrict real event delivery.

Disabling the switch stops outgoing calls but retains incoming events and pending messages. Those messages are still subject to their original expiry windows. To discard pending work instead, pause the campaign, which cancels its pending messages. Existing sessions retain their campaign snapshots. The new hosted account starts with an empty database; the local mock/demo database is not uploaded.

Alarms may run later than their requested time. The application rechecks message windows before sending and never replays an uncertain send automatically. Cloudflare alarm retries are handled conservatively: interrupted sends become uncertain, while inbox work is idempotently reprocessed.

## Verification

`npm test` includes real local Cloudflare-runtime tests using Miniflare/workerd and SQLite-backed Durable Objects. They test raw webhook signatures, private administration, duplicate events, alarm-driven opening DMs and branching, delayed follow-ups, STOP, and the global sending switch. Meta is mocked in these tests; real DMs remain an account-level integration check.

The Cloudflare implementation uses shared code in `src/engine.js`, `src/meta.js`, `src/webhook.js`, `src/campaign.js`, and `src/schema.js`. Its platform-specific code lives in `cloudflare/`. Meta permissions, App Review, and business verification requirements are unaffected by the hosting choice.
