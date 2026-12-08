# Set up Meta from scratch

For a new Meta app, use **Instagram API with Unified Login**, `META_LOGIN_SETUP=unified`, and `graph.facebook.com`. Your dashboard may explicitly say Instagram Login is unavailable for newer apps. The backend supports Unified Login by default; only existing legacy Instagram Login apps should choose `META_LOGIN_SETUP=instagram`.

## 1. Create your developer app

Open [Meta for Developers](https://developers.facebook.com/apps/), create an app with **Manage messaging & content on Instagram**, then select **Use cases → Customize → API setup with Unified login**. This setup uses Facebook Login for Business and requires a business portfolio that owns the app. A business portfolio and verified business status are separate things.

Under **Configure your app**, select **Create new configuration**. In the preview, use **Edit permissions** to limit access to the three Instagram permissions below, if the dashboard permits removing the defaults. Select **Use this configuration** and save the configuration ID. The default configuration may also request ads and publishing permissions, which this automation does not use.

Use an Instagram **Business or Creator** account. The account must be public for comment notifications. Unified Login requires a business portfolio but does not require a Facebook Page. See [Meta's current setup guide](https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-unified-login/get-started).

No paid Meta Verified badge is part of this application's setup. App Review/Advanced Access and business verification are separate from the paid badge.

## 2. Check access before assuming the production flow is available

Request/configure these permissions:

```text
instagram_basic
instagram_manage_comments
instagram_manage_messages
```

Meta's [Unified Login permissions guide](https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-unified-login/permissions) says saved configurations get Standard Access for testing with people who have app roles. Advanced Access and Live mode are required to connect clients who do not have app roles. The permission names above are for Unified Login; legacy `instagram_business_*` permissions belong to the older Instagram Login setup.

The more specific [webhook setup guide](https://developers.facebook.com/documentation/instagram-platform/webhooks/setup) lists Advanced Access for `comments`/`live_comments`, business verification for production access, and a published/Live app for app-user notifications. Therefore, owning the only connected account does **not** establish that comment webhooks will work for your audience without review. Use Meta's allowed app-role/test setup first. Do not treat a successful dashboard test notification as proof that real viewer events are enabled.

This code does not bypass those requirements. It can be built and tested locally before the Meta setup is finished.

## 3. Store credentials locally

Copy the environment template:

```sh
cp .env.example .env
chmod 600 .env
```

Fill in your Meta app's actual values in `.env`:

```dotenv
MODE=live
META_LOGIN_SETUP=unified
META_APP_SECRET=your_app_secret
META_VERIFY_TOKEN=your_own_long_random_verification_token
META_IG_USER_ID=your_connected_professional_account_id
META_ACCESS_TOKEN=your_business_integration_system_user_access_token
META_GRAPH_VERSION=v26.0
```

For initial Development-mode testing, open **Generate access tokens** in the dashboard, select **Add account**, and invite your professional account as an **Instagram Tester**. Accept the invite on Instagram's website under **Settings → Website permissions → Apps and websites → Tester Invites**, then return to Meta and choose **Generate token**. Store the token directly in `.env`; it may be shown only once.

For the complete Unified Login flow, Meta redirects to an app-controlled HTTPS redirect URL with a code. A server-side code exchange returns a **Business Integration System User Access Token**, shown as **System-user access token (SUAT)** in the dashboard. This MVP uses a locally configured token and does not yet implement an OAuth callback or code exchange. The webhook endpoint is not an OAuth redirect handler. We can start with the dashboard's test-token flow before adding that callback.

With a Unified Login system-user token, `/me` identifies the system user, **not** the Instagram account. Use `GET /me/assigned_instagram_accounts?fields=id,username` on `graph.facebook.com` to get the Instagram account ID. `GET /me?fields=client_business_id` gives the business portfolio ID; store it with the configuration ID in your private setup records. Use the actual Instagram account ID for `META_IG_USER_ID`, never the system-user ID, username, or Reel shortcode. See [Meta's authentication guide](https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-unified-login/authentication).

For a dashboard-generated test token, an empty `assigned_instagram_accounts` list is not sufficient to conclude that the token has no account access. Check the numeric Instagram ID shown under your account in **Generate access tokens**, then validate `GET /{INSTAGRAM_ID}?fields=id,username` with the token. Use that ID only when the direct request succeeds and returns your intended account. This project's initial account connection was verified this way.

`META_VERIFY_TOKEN` is a random string you choose for the webhook callback, distinct from the Meta access token and app secret. You can generate it locally:

```sh
node -e 'console.log(require("node:crypto").randomBytes(32).toString("hex"))'
```

Keep these secrets in `.env`, not campaign JSON, chat messages, or commits. Record the access token's expiry as shown in your configuration; a system-user token may have no scheduled expiration but can still be revoked. This MVP does not refresh tokens automatically. If it stops working or permissions change, replace it and restart the processes.

## 4. Start the server and make the callback reachable

```sh
npm start
```

The local callback is `http://127.0.0.1:3000/webhooks/instagram`. Meta needs a reachable **HTTPS** URL with a valid certificate. Deploy this server or expose it through an HTTPS tunnel. Configure your public callback URL plus `META_VERIFY_TOKEN` in the app's Instagram webhook setup. The endpoint handles Meta's verification challenge and validates signed POST requests.

The verification GET only proves Meta can reach the callback; it does not grant API permissions.

## 5. Subscribe the app and account

In the Meta dashboard, select the Instagram fields:

```text
comments
messages
messaging_postbacks
```

Then enable the subscription for your connected Instagram account:

```sh
npm run cli -- subscribe
```

This calls `POST /{META_IG_USER_ID}/subscribed_apps` on `graph.facebook.com` with the three fields. Check the result and the dashboard for permission/access errors. Configure both the app-level fields and the account-level subscription; either one by itself is insufficient.

## 6. Import one narrow test campaign

Copy `campaigns/guide.example.json` to your own campaign file. Put in a real post's **media ID**, your username, your URLs, and your message copy. Use a test post and accounts allowed by your app's current access level. Set `enabled` to `true` when ready.

```sh
npm run cli -- campaign put campaigns/my-guide.json
npm run worker
```

The worker automatically sends for enabled matching campaigns. Test the complete path:

1. Comment the configured keyword using an eligible test account.
2. Receive the opening DM and reply with the displayed `START ...` code. Plain `START` works for a single session.
3. Confirm a non-follower gets the follow prompt, with no resource URL.
4. Follow the professional account, tap “I'm following”, and confirm the choice buttons appear.
5. Tap each resource choice and verify its URL and distinct follow-up.
6. Reply `STOP` and verify pending messages are cancelled.

Use `npm run cli -- status`, `outbox`, and `events` for diagnostics. Keep the server and worker running. A sleeping laptop or stopped worker delays events; expired sends are cancelled when processing resumes.

If dashboard test events work but real comments do not arrive, inspect access level, app Live status, subscriptions, public-account status, and Meta's production verification requirements. Do not change signature checking or use private Instagram endpoints to mask an access problem.

## Official references

- [Instagram API with Unified Login](https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-unified-login)
- [Unified Login setup](https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-unified-login/get-started)
- [Unified Login permissions](https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-unified-login/permissions)
- [Unified Login authentication](https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-unified-login/authentication)
- [Send a private reply](https://developers.facebook.com/documentation/instagram-platform/private-replies)
- [Messaging requirements](https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-instagram-login/messaging-api)
- [Profile and follow status](https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-instagram-login/messaging-api/user-profile)
- [Button templates and postbacks](https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-instagram-login/messaging-api/button-template)
- [Webhook setup and access requirements](https://developers.facebook.com/documentation/instagram-platform/webhooks/setup)
