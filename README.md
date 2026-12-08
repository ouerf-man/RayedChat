# RayedChat

Free, self-hosted **comment → DM** automation for your Instagram account.

Someone comments a keyword (for example `GUIDE`) under your reel, and RayedChat sends them a DM with a button and your link. It does what paid tools do, but it runs on **your own free Cloudflare account** with **your own Meta app**, so nobody else holds your data or your token.

- Comment on a reel or post → private reply DM with link buttons
- DM keyword and story-reply keyword triggers
- "Next post" mode: prepare the automation before you publish, it attaches to your next reel by itself
- Optional follow gate (send the link only to followers), choices, delayed reminders, tags
- Sends through your **Facebook Page** route, so hundreds of DMs per hour instead of ~20
- Handles Meta limits by itself: pauses, waits, retries, never loses a message
- Private dashboard + a CLI that an AI agent (Claude, Codex) can drive for you

Cost: **0**. Cloudflare Workers Free plan + a Meta developer app (free).

---

## How it works (in 30 seconds)

```text
 Someone comments "GUIDE"
          │
          ▼
 Meta sends a webhook ──► your Cloudflare Worker (/webhooks/instagram)
                                  │  checks the signature, saves the event
                                  ▼
                      Durable Object (SQLite database + alarm)
                                  │  finds the matching automation
                                  │  puts the DM in the outbox queue
                                  ▼
                      Alarm wakes up, sends the DM through Meta's API
                      (Page route first, paced, retries on limits)
                                  │
                                  ▼
                      The person gets your DM with the link button
```

- **Worker** (`cloudflare/worker.js`): the public HTTPS address Meta talks to, plus the dashboard and the admin API.
- **Durable Object**: one small SQLite database for your account (automations, events, contacts, outbox) and an alarm that wakes it up to send. No server to keep running, your laptop can be off.
- **Engine** (`src/engine.js`): matches comments to automations, builds the DMs, schedules follow-ups.
- **Pacer** (`src/pacer.js`): reads Meta's usage headers and sends as fast as Meta allows, then slows down before the limit.

---

## What you need

1. An **Instagram professional account** (Business or Creator), public.
2. A **Facebook Page** linked to that Instagram account (Instagram app → Settings → Accounts Center, or from the Page settings → Linked accounts). This matters: without the Page, button taps and DMs never reach the app.
3. A **Meta Business portfolio** (business.facebook.com, free).
4. A **Cloudflare account** (free): https://dash.cloudflare.com/sign-up
5. A computer with **Node.js 22.13 or newer**: https://nodejs.org (or ask Claude / Codex to install it for you).

Time: about 45 minutes the first time.

> Tip: you can open this repo in the Claude desktop app or Codex and say *"follow the README and set up RayedChat with me"*. The agent runs the commands, you only click in the Meta and Cloudflare websites.

---

## Step 1: Download the project

```sh
git clone https://github.com/ouerf-man/RayedChat.git
cd RayedChat
npm ci
npm test
```

`npm test` runs about 80 offline tests (no real DMs). All should pass.

Want to see the flow without any account? Run `npm run demo`.

---

## Step 2: Put the Worker on Cloudflare

```sh
npx wrangler login
npm run cloud:deploy
```

Wrangler prints your address, something like:

```text
https://rayedchat.YOUR-NAME.workers.dev
```

Keep it. Below it is called **YOUR-WORKER-URL**. (It will show errors until Step 5, that is normal: it has no secrets yet.)

Want another name, or to keep your IDs out of git? Copy `wrangler.jsonc` to `wrangler.local.jsonc` and edit that one instead. `npm run cloud:deploy` uses it automatically when it exists, and git ignores it (same for your own automations in `campaigns/` and anything in `private/`).

---

## Step 3: Create your Meta app

Go to https://developers.facebook.com/apps → **Create app**.

1. **Use case:** pick **Manage messaging & content on Instagram**.
2. **Business:** pick your Business portfolio.
3. Create it. In the left menu open **App settings → Basic** and note:
   - **App ID** → goes in `wrangler.jsonc` as `META_APP_ID`
   - **App secret** (click Show) → goes in `.env` as `META_APP_SECRET`
   - Fill in **Privacy policy URL** (any page on your site that explains you use comments/DMs only to reply), **Category**, and an **App icon**. Meta needs these before the app can go Live.

### 3a. Permissions

In **Use cases → Customize** (Instagram messaging use case), make sure these permissions are added:

```text
instagram_basic
instagram_manage_comments
instagram_manage_messages
pages_show_list
pages_messaging
pages_manage_metadata
pages_read_engagement
business_management
```

The `pages_*` ones are what make the **Page route** work (fast sending, see below).

### 3b. Login configuration (the most important part)

In the left menu: **Facebook Login for Business → Configurations → Create configuration**.

1. Name: `RayedChat`.
2. **Login variation:** General.
3. **Access token type:** **System-user access token** (it does not expire every 60 days).
4. **Assets:** tick **Instagram accounts** AND **Pages**.
5. **Permissions:** tick all the permissions from 3a.
6. Create, then copy the **Configuration ID** → goes in `wrangler.jsonc` as `META_LOGIN_CONFIG_ID`.

Then **Facebook Login for Business → Settings → Valid OAuth Redirect URIs**, add:

```text
YOUR-WORKER-URL/auth/meta/callback
```

### 3c. Webhooks

Left menu: **Use cases → Instagram → API setup → Configure webhooks** (or **Webhooks**, object **Instagram**).

- **Callback URL:** `YOUR-WORKER-URL/webhooks/instagram`
- **Verify token:** make a random one (you'll put the same value in `.env`):

  ```sh
  node -e 'console.log(require("node:crypto").randomBytes(32).toString("hex"))'
  ```

- Click **Verify and save** only after Step 5 (the Worker needs the token first). Then subscribe to these fields:

```text
comments
messages
messaging_postbacks
```

### 3d. Publish the app

Top of the app dashboard: switch **App mode** from Development to **Live**.

**You do not need App Review** to automate your own account: Standard Access is enough because you (the app admin) own the Instagram account and the Page. Your followers can comment from any account and still get the DM.

---

## Step 4: Get a first access token

The Worker needs one token to start. You will replace it with a better one in Step 6.

1. In the app dashboard: **Instagram → API setup → Generate access tokens → Add account**, connect your Instagram account, then **Generate token**. Copy it (shown once).
2. Find your **Instagram account ID** (a long number) on the same screen, under your account name.

---

## Step 5: Give the Worker its secrets

```sh
cp .env.example .env
chmod 600 .env
```

Open `.env` and fill in:

```dotenv
MODE=live
META_LOGIN_SETUP=unified
META_APP_SECRET=your_app_secret
META_VERIFY_TOKEN=the_random_verify_token_from_3c
META_IG_USER_ID=your_instagram_account_id
META_ACCESS_TOKEN=the_token_from_step_4
META_GRAPH_VERSION=v26.0
CLOUD_WORKER_URL=YOUR-WORKER-URL
```

Open `wrangler.jsonc` and set `META_APP_ID` and `META_LOGIN_CONFIG_ID` (from Step 3). Then:

```sh
npm run cloud:secrets
npx wrangler secret bulk data/cloud-secrets.json
npm run cloud:deploy
npm run cloud -- status
```

`cloud:secrets` creates your private **admin token** (saved in `.env` as `CLOUD_ADMIN_TOKEN`) and never prints secrets. `status` should answer with JSON.

Now go back to Step 3c and click **Verify and save** on the webhook, then subscribe the fields. Also subscribe your account to the app:

```sh
npm run cli -- subscribe
```

> Never commit `.env` or `data/`. They are already in `.gitignore`.

---

## Step 6: Connect with Meta (unlocks DMs + the Page route)

```sh
npm run dashboard:open
```

This opens your private dashboard (a one-time sign-in link, then a cookie for 7 days). Then, **in the same browser**, open:

```text
YOUR-WORKER-URL/auth/meta/start
```

Meta's login window opens and asks which assets to share:

- tick your **Instagram account**
- tick your **Facebook Page** ← do not skip this one

You land on a page saying **Connected**, with your Instagram name and the Pages you shared. The new token goes straight into your Worker's database, it never passes through your browser.

Why the Page matters:

| | Without the Page | With the Page (Page route) |
|---|---|---|
| Button taps / DM replies reach the app | No | Yes |
| Which Meta budget the DMs use | the app's limit (~20 DMs/hour for a small app) | the Page's Messenger budget |
| Real speed | very slow during a viral reel | hundreds per hour |

RayedChat finds the Page linked to your Instagram account automatically and sends DMs through it. `npm run cloud -- status` shows the `apppage` sender when it is on.

---

## Step 7: Turn sending on

In `wrangler.jsonc` set `"SENDING_ENABLED": "true"`, then:

```sh
npm run cloud:deploy
npm run cloud -- wake
```

(It ships as `false` so nothing goes out while you are still setting up.)

---

## Step 8: Your first automation

Ready-made examples are in `campaigns/examples/`:

| File | What it does |
|---|---|
| `one-dm.json` | **Simplest and fastest.** Comment the keyword → one DM with your link. Also answers the keyword in DMs and story replies. Attaches to your **next** post. |
| `follow-gate.json` | Send the links only after the person follows you. |
| `choices-reminder.json` | Two buttons (e.g. waitlist or free guide), tags, and a reminder 3 hours later for people who did not click. |

Copy one, edit the texts, keyword and link, set `"enabled": true`:

```sh
cp campaigns/examples/one-dm.json campaigns/my-guide.json
# edit campaigns/my-guide.json
npm run cloud -- campaign put campaigns/my-guide.json
npm run cloud -- campaign list
```

Key fields:

- `id`: unique name for this automation.
- `keywords`: words that trigger it. `match: "word"` finds the word anywhere in the comment, not case-sensitive.
- `target`: `{"kind": "next_video"}` = the next reel/carousel you post, or `{"kind": "specific"}` + `media_ids` for an existing post (the dashboard's **Your videos** page shows the IDs).
- `triggers`: `comments`, `dm`, `story_reply`.
- `require_follow`: `true` to ask people to follow first.
- `delivery_message` + `links`: the DM text and up to 3 buttons (button titles max 20 characters).
- `public_replies`: optional public answers under the comment (e.g. "Sent you a DM 🙌").

Test it: from **another** Instagram account, comment your keyword. The DM should arrive in a few seconds.

> Easiest way: ask your AI agent *"make a RayedChat automation for my next reel: keyword GUIDE, link https://..., one DM"*. It writes the JSON and runs `campaign put` for you.

---

## Everyday commands

```sh
npm run cloud -- status              # queue, pauses, Meta usage, DMs sent last hour
npm run cloud -- outbox              # last 100 DMs and their state
npm run cloud -- events              # failed events (to see what went wrong)
npm run cloud -- campaign list
npm run cloud -- campaign pause my-guide
npm run cloud -- campaign resume my-guide
npm run cloud -- pause ig 60         # stop Instagram sending for 60 minutes
npm run cloud -- pause ig 1          # resume
npm run dashboard:open               # private dashboard
# token stopped working? open the dashboard, then YOUR-WORKER-URL/auth/meta/start again
```

---

## When Meta says no (it handles it for you)

| What you see | What it means | What RayedChat does |
|---|---|---|
| code 4 / 613, "rate limit" | your app or Page used its hourly budget | pauses that channel 15 → 30 → 60 min, keeps every DM, resumes by itself |
| code 100, subcode **2534001** | Instagram's anti-spam brake after a big wave of automated DMs (manual DMs still work, account status stays green) | 3 in a row → pauses 15 → 30 → 60 min and retries; a single one retries after 10 min. Usually lifts within 1–2 hours |
| subcode 2534014 | the person deleted their account or blocks messages | marked failed, nothing to do |
| `uncertain` | Meta timed out: the DM may or may not have arrived | never re-sent automatically (no double DMs). Check, then `npm run cloud -- resolve <id> retry` if it really did not arrive |

Instagram rules RayedChat respects: one private reply per comment, within 7 days; normal DMs only inside the 24-hour window after the person writes or taps; `STOP` opts a person out of everything.

---

## Optional: Facebook Page comments too

RayedChat can also answer comments on your Facebook Page posts. See [docs/facebook.md](docs/facebook.md).

## More docs

- [docs/meta-setup.md](docs/meta-setup.md): Meta setup in more detail, legacy Instagram Login apps, local server mode
- [docs/cloudflare.md](docs/cloudflare.md): free-tier limits, deploy and recovery details
- [docs/facebook.md](docs/facebook.md): Facebook Page comment-to-DM

## Project layout

```text
cloudflare/   Worker, Durable Object, sign-in, settings
src/          engine, Meta client, pacer, campaign validation, CLIs
web/          the dashboard (one HTML file)
campaigns/    your automations (examples/ to start from)
tests/        offline tests (Meta is mocked)
```

## Good to know

- Use it only for people who wrote to you first (comment, DM, story reply). Never for cold messages: Meta will block the account.
- Keep your volumes human. A viral reel with thousands of comments will trigger Meta's brakes for a while; RayedChat waits and catches up.
- Your data (contact IDs, comments) stays in your own Cloudflare account. Events are deleted after 30 days.
- Not affiliated with Meta or Instagram. Use at your own risk, within [Meta's Platform Terms](https://developers.facebook.com/terms/).

## License

MIT
