---
checkouts: "0.1"
provider: railbed
mode: test
currency: USD
secrets: [RAILBED_SECRET_KEY, RAILBED_WEBHOOK_SECRET, RAILBED_MODE]
webhook: /api/railbed/webhook
updated: 2026-12-19
---

# LB Aminos store

How this project takes payments. Written by an agent following https://checkouts.md; read it before changing anything that touches payments. Format: https://checkouts.md/spec.md.

<!--
R1 Secrets never enter chat, logs or git. Only their names go in CHECKOUTS.md.
R2 Paid means a verified signed webhook, then a re-read of the payment by id. Never the redirect back.
R3 Amounts are decimal strings in the currency's units, like "49.00".
R4 Test before Live, and record the evidence.
R5 Ask the person only for the account and the approval. Everything else is the agent's job.
-->

## Products

The catalog and prices live in `lib/catalog.js` and are priced per cart on the server (`orders.priceCart` / `orders.priceBox`, multi-vial and discount rules included). Railbed is charged the order's `total_cents` as a decimal string, once, in `lib/railbed.js` (`toAmount`). There is no fixed product list here.

## After payment

`orders.markPaid()` (`lib/orders.js`) flips a `pending` order to `paid` in one SQLite transaction, creates the buyer's referral code, and queues the `order.paid` job (log line + tracker record). It refuses an order that isn't `pending`, so each order is paid once whatever method or attempt arrives. Pickup/delivery stays manual (admin "To fulfill" queue).

Webhook rules (`lib/railbed.js` `handleEvent`): dedup on event id (`railbed_events`); only `payment.paid` acts; it re-reads `GET /v1/payments/:id` and requires `status = paid`, `livemode` matching `RAILBED_MODE`, `reference` = an existing order id, currency and amount equal to the order. Held, failed, open and expired payments change nothing. An extra or late payment on an order already paid or cancelled sends ant an alert to refund it in Railbed. An API error answers 500 and forgets the event so Railbed's retry is processed.

## Wiring

- `lib/config.js`: adds the `railbed` pay method ("Card or crypto (instant)") only when both secrets are set.
- `routes/checkout.js`: saves the order (unchanged).
- `lib/views.js` `payInstructions`: the "Pay now" button on the order page, linking `/order/:id/pay`.
- `server.js` `GET /order/:id/pay`: creates or reuses (23h) the hosted session; Idempotency-Key = `<order id>-<attempt>`, `reference` = order id; success/cancel return to the order page.
- `server.js` `GET /order/:id` and `GET /api/order/:id`: show status from the database only; never mark paid.
- `server.js` `POST /api/railbed/webhook`: raw body, `Railbed-Signature` check, then `lib/railbed.js` `handleEvent`.
- `lib/railbed.js`: `railbed_events` table, `railbed_attempt` / `railbed_session_at` columns on `orders`.
- Webhook endpoints: Test none yet (local proof used signed replays, see Evidence). Live: not yet.
- Secrets: Test key in `.env` (gitignored, cloud session only). Production values go in Railway variables on the `store` service.

## Evidence

| Date | Mode | Check | Result | Ids |
|---|---|---|---|---|
| 2026-12-19 | test | Order through `/api/checkout` + `/order/:id/pay` against the real Railbed Test API, local server | Session created for 50.00 USD, reference = order id, reused on second click | pay_Smtcp5V9tBOkKLp0Wa2s |
| 2026-12-19 | test | Signed payment.paid before paying | Not paid (`status_open`) | |
| 2026-12-19 | test | Success page visited after simulate, before webhook | Order still pending | |
| 2026-12-19 | test | Simulated `paid`, then signed payment.paid (signed locally; no public Test endpoint) | Order paid once, txid railbed:pay_… | pay_Smtcp5V9tBOkKLp0Wa2s |
| 2026-12-19 | test | Same event id again / new event same payment / forged signature | duplicate / already_paid / 400 | |
| 2026-12-19 | test | Simulated `underpaid` (held) and `failed` | Order stays pending | |
| 2026-12-19 | test | `npm test` with mock API | 37/37 pass | |

Not yet proven: Railbed delivering a webhook to a public endpoint (Test or Live); late payment after expiry against the real API. The first Live payment is the Live evidence.
