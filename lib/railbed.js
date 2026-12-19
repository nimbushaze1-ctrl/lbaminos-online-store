// Railbed hosted checkout (card or crypto). Docs: https://railbed.com/docs/api/checkout-sessions.md
// Flow: buyer picks "Card or crypto" -> order page button -> GET /order/:id/pay creates (or reuses) a Railbed
// checkout session for the exact order total and redirects there. Railbed then sends a signed payment.paid
// webhook to POST /api/railbed/webhook. We verify the signature, re-read the payment from the API, match
// mode, reference (our order id), amount and currency, and only then call orders.markPaid().
// The success_url return is never treated as proof of payment.
const crypto = require("node:crypto");
const { db, now } = require("./db");

const env = process.env;
const cfg = () => ({
  key: (env.RAILBED_SECRET_KEY || "").trim(),
  webhookSecret: (env.RAILBED_WEBHOOK_SECRET || "").trim(),
  api: (env.RAILBED_API_BASE || "https://pay.railbed.io").replace(/\/$/, ""),
  live: env.RAILBED_MODE === "live", // must match the key's mode; Test by default
});
const enabled = () => !!cfg().key && !!cfg().webhookSecret;

db.exec(`CREATE TABLE IF NOT EXISTS railbed_events (
  id TEXT PRIMARY KEY, type TEXT NOT NULL, payment_id TEXT, received_at TEXT NOT NULL, result TEXT
)`);
for (const col of ["railbed_attempt INTEGER NOT NULL DEFAULT 0", "railbed_session_at INTEGER"]) {
  try { db.exec(`ALTER TABLE orders ADD COLUMN ${col}`); } catch {}
}

/** Cents -> "25.00", exactly once. */
const toAmount = (cents) => (cents / 100).toFixed(2);
/** "25.00" -> 2500, or NaN for anything that isn't a plain decimal. */
const toCents = (s) => (/^\d{1,6}(\.\d{1,2})?$/.test(String(s)) ? Math.round(Number(s) * 100) : NaN);

async function api(method, path, body, idempotencyKey) {
  const c = cfg();
  const headers = { Authorization: `Bearer ${c.key}`, Accept: "application/json" };
  if (body) headers["Content-Type"] = "application/json";
  if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;
  const res = await fetch(c.api + path, { method, headers, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(15_000) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const e = new Error(`railbed ${method} ${path} -> ${res.status} ${data?.error?.code || ""}`.trim());
    e.status = res.status;
    e.code = data?.error?.code;
    throw e;
  }
  return data;
}

/**
 * Returns the hosted checkout URL for a pending order. Reuses the saved session while it is still open
 * (sessions expire 24h after creation; we start a new attempt after 23h). Each attempt has its own stable
 * Idempotency-Key (order id + attempt number), so a retried request returns the same session.
 */
async function checkoutUrl(o, { siteUrl, payRef }) {
  if (o.status !== "pending") throw Object.assign(new Error("not pending"), { userFacing: true });
  const fresh = o.session_url && o.railbed_session_at && Date.now() / 1000 - o.railbed_session_at < 23 * 3600;
  if (fresh) return o.session_url;
  // Claim the next attempt number before calling, so two clicks at once share one key.
  const attempt = (o.railbed_attempt || 0) + 1;
  const claimed = db.prepare("UPDATE orders SET railbed_attempt = ? WHERE id = ? AND railbed_attempt = ?").run(attempt, o.id, o.railbed_attempt || 0);
  const useAttempt = claimed.changes ? attempt : db.prepare("SELECT railbed_attempt FROM orders WHERE id = ?").get(o.id).railbed_attempt;
  const back = `${siteUrl}/order/${o.id}`;
  const s = await api("POST", "/v1/checkout_sessions", {
    amount: toAmount(o.total_cents),
    currency: o.currency,
    description: `LB Aminos order ${payRef(o)}`,
    reference: o.id,
    customer_email: o.email,
    metadata: { order_ref: payRef(o), attempt: String(useAttempt) },
    success_url: back,
    cancel_url: back,
  }, `${o.id}-${useAttempt}`);
  db.prepare("UPDATE orders SET session_id = ?, session_url = ?, railbed_session_at = ? WHERE id = ?").run(s.id, s.url, s.created || Math.floor(Date.now() / 1000), o.id);
  return s.url;
}

/** Railbed-Signature check over the raw body (docs: webhooks/signatures). */
function verifySignature(rawBody, header, secret, toleranceSeconds = 300, nowSec = Date.now() / 1000) {
  const m = /^t=(\d{1,12})((?:,v1=[0-9a-f]{64})+)$/.exec(header || "");
  if (!m || !secret) return false;
  const [, ts, sigs] = m;
  if (Math.abs(nowSec - Number(ts)) > toleranceSeconds) return false;
  const expected = Buffer.from(crypto.createHmac("sha256", secret).update(`${ts}.${rawBody}`).digest("hex"));
  return sigs.slice(1).split(",").some((p) => crypto.timingSafeEqual(expected, Buffer.from(p.slice(3))));
}

/**
 * Handles one verified event. Returns a short result string for logs.
 * Only payment.paid can mark an order paid, and only after GET /v1/payments/:id confirms it.
 */
async function handleEvent(event, { orders, alert }) {
  const seen = db.prepare("INSERT OR IGNORE INTO railbed_events (id, type, payment_id, received_at) VALUES (?,?,?,?)")
    .run(String(event.id), String(event.type), event?.data?.payment?.id || null, now());
  if (!seen.changes) return "duplicate";
  const done = (result) => { db.prepare("UPDATE railbed_events SET result = ? WHERE id = ?").run(result, String(event.id)); return result; };
  try {
    return await processEvent(event, { orders, alert, done });
  } catch (e) {
    // Forget it so Railbed's retry is processed again.
    db.prepare("DELETE FROM railbed_events WHERE id = ?").run(String(event.id));
    throw e;
  }
}

async function processEvent(event, { orders, alert, done }) {

  if (event.type !== "payment.paid") return done("ignored");
  const payId = event?.data?.payment?.id;
  if (typeof payId !== "string" || !/^pay_[A-Za-z0-9_-]{1,64}$/.test(payId)) return done("no_payment");

  // Settlement evidence from the API, not the event body.
  const p = await api("GET", `/v1/payments/${payId}`);
  if (p.status !== "paid") return done(`status_${p.status}`);
  if (p.livemode !== cfg().live) return done("mode_mismatch");

  const o = orders.getOrder(p.reference);
  const tag = (o && orders.payRef(o)) || String(p.reference || "?").slice(0, 40);
  if (!o) {
    alert({ title: "Railbed payment without an order", body: `Payment ${payId} (${p.amount} ${p.currency}) has no matching order. Check Railbed.` });
    return done("no_order");
  }
  const cents = toCents(p.amount);
  if (p.currency !== o.currency || cents !== o.total_cents) {
    alert({ title: `Check payment ${tag}`, body: `Railbed paid ${p.amount} ${p.currency} but order ${tag} is ${toAmount(o.total_cents)} ${o.currency}. Not marked paid.` });
    return done("amount_mismatch");
  }
  const r = orders.markPaid({ orderId: o.id, txid: `railbed:${payId}`, amountCents: cents });
  if (r.paid) {
    alert({ title: `Paid ✓ ${tag} $${p.amount}`, body: `Paid through Railbed (card or crypto) and marked paid automatically.\n${o.name || o.email}${o.phone ? ` · ${o.phone}` : ""} · ${o.fulfillment}` });
    return done("paid");
  }
  if (r.already) {
    // Paid twice (another attempt or method), or paid after cancel: never fulfil twice, ask ant to refund.
    if (r.order.txid !== `railbed:${payId}`) {
      alert({ title: `Extra payment on ${tag}`, body: `Railbed payment ${payId} arrived but ${tag} is already ${r.order.status}. Refund it in Railbed if it's a duplicate.` });
      return done("extra_payment");
    }
    return done("already_paid");
  }
  return done(`markpaid_${r.mismatch || "failed"}`);
}

module.exports = { enabled, cfg, checkoutUrl, verifySignature, handleEvent, toAmount, toCents };
