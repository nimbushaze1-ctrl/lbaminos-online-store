// Railbed card/crypto checkout, against a local stand-in for the Railbed API. No money moves. Run: npm test
const test = require("node:test");
const assert = require("node:assert");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");

// ---- mock Railbed API ----
const sessions = new Map(); // idempotency key -> session
const payments = new Map(); // pay id -> payment object
const calls = [];
let failNextGet = false;
const mock = http.createServer((req, res) => {
  let b = "";
  req.on("data", (c) => (b += c));
  req.on("end", () => {
    calls.push({ method: req.method, url: req.url, key: req.headers["idempotency-key"], auth: req.headers.authorization });
    const send = (code, obj) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };
    if (req.method === "POST" && req.url === "/v1/checkout_sessions") {
      const k = req.headers["idempotency-key"];
      if (!sessions.has(k)) {
        const body = JSON.parse(b);
        const id = `pay_${crypto.randomBytes(6).toString("hex")}`;
        sessions.set(k, { id, url: `https://pay.railbed.io/p/${id}`, created: Math.floor(Date.now() / 1000), ...body });
      }
      return send(201, sessions.get(k));
    }
    const m = /^\/v1\/payments\/(pay_[A-Za-z0-9_-]+)$/.exec(req.url);
    if (req.method === "GET" && m) {
      if (failNextGet) { failNextGet = false; return send(503, { error: { code: "unavailable" } }); }
      const p = payments.get(m[1]);
      return p ? send(200, p) : send(404, { error: { code: "not_found" } });
    }
    send(404, { error: { code: "not_found" } });
  });
});

const SECRET = "whsec_testtesttesttesttesttesttesttesttesttestt";
let base, server;
test.before(async () => {
  await new Promise((r) => mock.listen(0, "127.0.0.1", r));
  process.env.CHECKOUT_ENABLED = "true";
  process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "lbrailbed-"));
  process.env.SITE_URL = "https://shop.example.com";
  process.env.RAILBED_SECRET_KEY = "test_key_for_mock";
  process.env.RAILBED_WEBHOOK_SECRET = SECRET;
  process.env.RAILBED_API_BASE = `http://127.0.0.1:${mock.address().port}`;
  process.env.ALERT_REMINDER_MIN = "0";
  const app = require("../server.js");
  await new Promise((r) => (server = app.listen(0, r)));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => { server.close(); mock.close(); });

const sign = (raw, t = Math.floor(Date.now() / 1000), secret = SECRET) => `t=${t},v1=${crypto.createHmac("sha256", secret).update(`${t}.${raw}`).digest("hex")}`;
let evtN = 0;
const deliver = async (payId, { id = `evt_${++evtN}`, type = "payment.paid", sig } = {}) => {
  const raw = JSON.stringify({ id, type, created: Math.floor(Date.now() / 1000), livemode: false, data: { payment: { id: payId } } });
  const r = await fetch(`${base}/api/railbed/webhook`, { method: "POST", headers: { "content-type": "application/json", "railbed-signature": sig || sign(raw) }, body: raw });
  return { status: r.status, body: await r.json() };
};
const orders = () => require("../lib/orders");
const alerts = () => require("../lib/db").db.prepare("SELECT payload FROM jobs WHERE kind = 'alert'").all().map((j) => JSON.parse(j.payload).msg);
const place = async () => {
  const r = await fetch(`${base}/api/checkout`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ items: [{ sku: "KPV-10", quantity: 1 }], email: "buyer@example.com", phone: "5625550100", fulfillment: "pickup", attest: true, pay_method: "railbed" }) });
  const d = await r.json();
  assert.equal(r.status, 200, JSON.stringify(d));
  return orders().getOrder(d.order_id);
};
const paidPayment = (o, sess, over = {}) => ({ id: sess.id, object: "payment", status: "paid", livemode: false, amount: (o.total_cents / 100).toFixed(2), currency: "USD", reference: o.id, ...over });

test("signature check matches Railbed's published test vector and rejects tampering", () => {
  const { verifySignature } = require("../lib/railbed");
  const raw = '{"id":"evt_ExampleEventId0001","type":"ping","created":1790380800,"livemode":false,"data":{"payment":null,"order":null,"customer":null,"invoice":null}}';
  const hdr = "t=1790380800,v1=ffa4d1ef497dab81940a1183234f88da04bb2e7cd2dbb1637c71ba8348fd3f9e";
  const secret = "whsec_4mJ9pQx2VtR7cY1nKs8LwZ3bHd6fGa0e";
  assert.equal(verifySignature(raw, hdr, secret, 300, 1790380800), true);
  assert.equal(verifySignature(raw.replace("ping", "pong"), hdr, secret, 300, 1790380800), false);
  assert.equal(verifySignature(raw, hdr, secret, 300, 1790380800 + 301), false, "stale timestamp");
  assert.equal(verifySignature(raw, "garbage", secret), false);
});

let o1, s1;
test("card/crypto is offered at checkout and the pay button opens one reused Railbed session", async () => {
  assert.match(await (await fetch(`${base}/cart`)).text(), /value="railbed"/);
  o1 = await place();
  assert.match(await (await fetch(`${base}/order/${o1.id}`)).text(), new RegExp(`/order/${o1.id}/pay`));
  const r1 = await fetch(`${base}/order/${o1.id}/pay`, { redirect: "manual" });
  assert.equal(r1.status, 303);
  const r2 = await fetch(`${base}/order/${o1.id}/pay`, { redirect: "manual" });
  assert.equal(r2.headers.get("location"), r1.headers.get("location"), "second click reuses the session");
  const creates = calls.filter((c) => c.url === "/v1/checkout_sessions");
  assert.equal(creates.length, 1);
  assert.equal(creates[0].key, `${o1.id}-1`);
  s1 = sessions.get(`${o1.id}-1`);
  assert.equal(r1.headers.get("location"), s1.url);
  assert.equal(s1.amount, (o1.total_cents / 100).toFixed(2));
  assert.equal(s1.currency, "USD");
  assert.equal(s1.reference, o1.id);
  assert.equal(s1.success_url, `https://shop.example.com/order/${o1.id}`);
});

test("returning to success_url alone does not mark the order paid", async () => {
  await fetch(`${base}/order/${o1.id}`);
  assert.equal(orders().getOrder(o1.id).status, "pending");
});

test("a bad signature is refused and changes nothing", async () => {
  payments.set(s1.id, paidPayment(o1, s1));
  const r = await deliver(s1.id, { sig: sign("{}") });
  assert.equal(r.status, 400);
  assert.equal(orders().getOrder(o1.id).status, "pending");
});

test("a held payment is not treated as paid", async () => {
  payments.set(s1.id, paidPayment(o1, s1, { status: "held" }));
  const r = await deliver(s1.id);
  assert.equal(r.body.result, "status_held");
  assert.equal(orders().getOrder(o1.id).status, "pending");
});

test("an API outage answers 500 so Railbed retries, and the retry pays the order", async () => {
  payments.set(s1.id, paidPayment(o1, s1));
  failNextGet = true;
  const id = "evt_retry_me";
  assert.equal((await deliver(s1.id, { id })).status, 500);
  assert.equal(orders().getOrder(o1.id).status, "pending");
  const r = await deliver(s1.id, { id });
  assert.equal(r.body.result, "paid");
  const o = orders().getOrder(o1.id);
  assert.equal(o.status, "paid");
  assert.equal(o.txid, `railbed:${s1.id}`);
  assert.equal(o.paid_amount_cents, o1.total_cents);
  assert.equal(orders().paidRecord(o).paidVia, "railbed");
});

test("a repeated event changes nothing and the pay link stops working once paid", async () => {
  assert.equal((await deliver(s1.id, { id: "evt_retry_me" })).body.result, "duplicate");
  assert.equal((await deliver(s1.id)).body.result, "already_paid");
  const before = calls.filter((c) => c.url === "/v1/checkout_sessions").length;
  const r = await fetch(`${base}/order/${o1.id}/pay`, { redirect: "manual" });
  assert.equal(r.headers.get("location"), `/order/${o1.id}`);
  assert.equal(calls.filter((c) => c.url === "/v1/checkout_sessions").length, before);
  const paidJobs = require("../lib/db").db.prepare("SELECT COUNT(*) n FROM jobs WHERE kind = 'order.paid' AND payload LIKE ?").get(`%${o1.id}%`).n;
  assert.equal(paidJobs, 1, "fulfilment queued exactly once");
});

test("a late second payment on a paid order is flagged for refund, not fulfilled again", async () => {
  const late = { id: "pay_latesecond01" };
  payments.set(late.id, paidPayment(o1, late));
  assert.equal((await deliver(late.id)).body.result, "extra_payment");
  assert.equal(orders().getOrder(o1.id).txid, `railbed:${s1.id}`);
  assert.ok(alerts().some((a) => /Extra payment/.test(a.title)));
});

test("wrong amount, currency or mode never marks an order paid", async () => {
  const o = await place();
  const s = { id: "pay_mismatch0001" };
  payments.set(s.id, paidPayment(o, s, { amount: "1.00" }));
  assert.equal((await deliver(s.id)).body.result, "amount_mismatch");
  payments.set(s.id, paidPayment(o, s, { currency: "EUR" }));
  assert.equal((await deliver(s.id)).body.result, "amount_mismatch");
  payments.set(s.id, paidPayment(o, s, { livemode: true }));
  assert.equal((await deliver(s.id)).body.result, "mode_mismatch");
  payments.set(s.id, paidPayment(o, s, { reference: "ord_0000000000000000" }));
  assert.equal((await deliver(s.id)).body.result, "no_order");
  assert.equal(orders().getOrder(o.id).status, "pending");
});
