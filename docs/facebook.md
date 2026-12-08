# Facebook Page comment-to-DM

Same Worker, same callback URL, same app. Facebook is off until `FB_PAGE_ID` and `FB_PAGE_ACCESS_TOKEN` are both set.

## What works

- A comment on a chosen Page post (or every Page post) gets one private reply in Messenger, then the same buttons, links and follow-ups as Instagram.
- DM-keyword automations also answer keywords sent to the Page in Messenger.
- There is no follower check on Facebook, so `require_follow` is ignored there.
- Instagram and Facebook people are separate contacts (Facebook ids are stored as `fb:<PSID>`).
- Facebook has its own send pace and its own rate-limit pause.

## One-time Meta setup (owner, ~10 minutes)

The system user that holds the Instagram token currently has **no Page** and no `pages_*` permissions (checked 2026-11-28).

1. Business settings → Accounts → Pages: make sure the Page is in the business.
2. Business settings → Users → System users → the automation system user → Assign assets → the Page, with **Messaging** (manage messages) and **Content** permissions.
3. App dashboard → Use cases / permissions: add `pages_messaging`, `pages_manage_metadata`, `pages_read_engagement`, `pages_show_list`.
4. App dashboard → Webhooks → object **Page** → callback = the same `https://…workers.dev/webhooks/instagram` and the same verify token → subscribe the fields `feed`, `messages`, `messaging_postbacks`.
5. Generate a Page access token for the system user (Business settings → System users → Generate token, choose the Page permissions above; or `GET /me/accounts` with the system-user token, which returns each Page's `access_token`).
6. Put `FB_PAGE_ID` and `FB_PAGE_ACCESS_TOKEN` in `.env`, then `npm run cloud:secrets` and upload the secrets as in `docs/cloudflare.md`, and deploy.
7. `npm run cloud -- fb-subscribe` (subscribes the Page to `feed,messages,messaging_postbacks`), then `npm run cloud -- status` shows `facebook.configured: true`.
8. Test with a second account: comment on a Page post targeted by a paused test automation turned on just for the test.

Comment webhooks may require Advanced Access for `pages_read_engagement` / Page public content when the commenter has no role on the app. If test comments from a non-role account do not arrive, request Advanced Access in the app dashboard.
