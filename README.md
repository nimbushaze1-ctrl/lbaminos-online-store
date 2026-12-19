# LB Aminos store

Online store for LB Aminos (research use only). Payments are manual: the customer picks Card, Zelle, Cash App or Venmo,
and you confirm each payment in /admin. No card data ever touches this site.
Node 22 + Express, SQLite (built into Node), server-rendered pages. One dependency.

## Run locally
    npm install
    cp .env.example .env   # fill in values, then:
    node --env-file=.env server.js     # http://localhost:3000
    npm test                           # self-check, no money moves

## Where things live
- `lib/catalog.js` — products and **prices (placeholders until confirmed)**. Only source of truth for checkout totals.
- `lib/coas.js` — add one row per tested lot; put PDFs in `public/coa/`.
- `lib/config.js` — shipping/pickup fees, discount percentages.
- `routes/checkout.js` — `POST /api/checkout` (validates, prices server-side, stores `pay_method`), `GET /api/order/:id`.
- `/order/:id` — order page with payment instructions for the chosen method and the memo code (`LB-XXXXXX`).
- `/admin` — orders, pickup requests, messages, referral credits (password = `ADMIN_PASSWORD`).

## Taking payment
- **Card:** create a Stripe payment link for the exact total (Stripe dashboard → Payment links), paste it into
  the order's "Paste Stripe link" box in /admin, and text the customer their order page. When Stripe shows it paid, press **Mark paid**.
- **Zelle / Cash App / Venmo:** the order page shows your handle, the amount and the memo code. When the money
  arrives with that code, press **Mark paid**. Mark paid issues the referral code and activates Lab Boxes.
- **Order alerts:** every new order goes to each channel you set up, so one flaky app can't lose an order. Set at least two.
  - ntfy (phone push, free): `NTFY_TOPIC`, subscribe to it in the ntfy app. Sent at urgent priority.
  - Telegram: `TELEGRAM_BOT_TOKEN` (from @BotFather) and `TELEGRAM_CHAT_ID` (message your bot, then open `https://api.telegram.org/bot<token>/getUpdates`).
  - Email: `RESEND_API_KEY` (free resend.com account) and `ALERT_EMAIL_TO`; optional `ALERT_EMAIL_FROM` once lbaminos.com is verified in Resend.
  - A failed channel is retried with backoff (about 8 tries over 2 hours); failures show in the logs as `[notify]`.
  - `ALERT_REMINDER_MIN` (default 20, 0 = off): one "Still waiting" alert if an order is still unpaid after that many minutes.
  - /admin shows which channels are on and has a **Send test alert** button.
- **Cancel** releases an unpaid order. New orders also appear in the logs as `[orders] NEW ...`.

## Card or crypto (Railbed)

Optional instant checkout, off until both keys are set. When on, "Card or crypto (instant)" is the first pay option; Zelle, Cash App, Venmo and the Stripe link stay.

- Railway variables: `RAILBED_SECRET_KEY` (server API key), `RAILBED_WEBHOOK_SECRET` (the endpoint's `whsec_` value), `RAILBED_MODE` = `test` (default) or `live`, matching the key.
- Railbed webhook endpoint: `https://lbaminos.com/api/railbed/webhook`, event `payment.paid`.
- The order page's "Pay now" goes to `/order/:id/pay`, which creates or reuses a hosted session (reference = order id, Idempotency-Key = order id + attempt).
- An order is marked paid only from a signed `payment.paid` event, after `GET /v1/payments/:id` shows `paid` with matching mode, order, amount and currency. Duplicates are ignored; an extra or late payment on a paid or cancelled order sends an alert to refund instead of fulfilling again. Code: `lib/railbed.js`; tests: `test/railbed.test.js`.
- To turn it off, delete `RAILBED_SECRET_KEY`. Existing Railbed orders still get marked paid only while both variables are set, so keep them until open orders finish.

## Deploy to Railway
1. New project → deploy this folder (GitHub repo or `railway up`).
2. Add a **Volume** mounted at `/data`, and set `DATA_DIR=/data` (otherwise orders are lost on redeploy).
3. Set variables from `.env.example`: `SITE_URL`, `ADMIN_PASSWORD`, `ZELLE_HANDLE`, `ZELLE_NAME`, `CASHAPP_HANDLE`,
   `VENMO_HANDLE`. Leave `CHECKOUT_ENABLED=false` until prices are real.
4. Generate a domain (or add `shop.lbaminos.com` as a custom domain) and set `SITE_URL` to it.
5. Set `CHECKOUT_ENABLED=true` and place a test order to check the instructions page.

## Auto payment matching (Cash App, Venmo, Zelle)

Payment receipt emails can mark orders paid on their own:

1. Railway: set `INBOUND_EMAIL_SECRET` to a long random string.
2. Cloudflare (lbaminos.com): Email > Email Routing > enable. Workers > create a Worker, paste `cloudflare/payment-email-worker.js`, add variables `STORE_URL=https://lbaminos.com` and `INBOUND_EMAIL_SECRET` (as a secret). Routing rules: `payments@lbaminos.com` → that Worker.
3. Gmail: Settings > Forwarding > add `payments@lbaminos.com`. The confirmation code shows up in /admin under **Payment emails**. Then make a filter for emails from Cash App, Venmo and your bank's Zelle alerts → Forward to `payments@lbaminos.com`.

Rules (lib/paymatch.js): an order is marked paid only when the email has a valid DKIM signature from a payment sender domain matching its From address, includes the order's LB- code, and the amount covers the total. Anything else (no code, short amount, unverified) only sends a "Check payment" alert. Extra bank domains: `PAYMENT_SENDER_DOMAINS` (comma-separated). Every email is listed on /admin.

## Tracker log

Each paid order writes one `[orders] PAID_JSON {...}` line to the logs (ref, date, customer, items, discount, total, pay method). A nightly scheduled task reads these from Railway and adds the sales to the LB Aminos Tracker app.
