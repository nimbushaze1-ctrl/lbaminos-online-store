// Referral program: one code per customer, friend saves on first order only, referrer credit auto-applies.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

let base, server, orders;
test.before(async () => {
  process.env.CHECKOUT_ENABLED = "true";
  process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "lbref-"));
  process.env.ADMIN_PASSWORD = "test-admin-pw";
  delete process.env.NTFY_TOPIC;
  const app = require("../server.js");
  orders = require("../lib/orders");
  await new Promise((r) => (server = app.listen(0, r)));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => server.close());

const post = (p, body) => fetch(base + p, { method: "POST", headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify(body) });
const checkout = async (who, extra = {}) => {
  const r = await post("/api/checkout", { items: [{ sku: "SS31-10", quantity: 1 }], fulfillment: "pickup", attest: true, pay_method: "zelle", ...who, ...extra });
  return { status: r.status, body: await r.json() };
};
const alice = { email: "alice@example.com", phone: "(562) 555-0101", name: "Alice Smith" };
const bob = { email: "bob@example.com", phone: "562-555-0202", name: "Bob" };
const carol = { email: "carol@example.com", phone: "5625550303", name: "Carol" };

let aliceCode;
test("first paid order gets a friendly code, reused on later orders", async () => {
  const a = await checkout(alice);
  assert.equal(a.status, 200, JSON.stringify(a.body));
  orders.markPaid({ orderId: a.body.order_id });
  aliceCode = orders.getOrder(a.body.order_id).referral_code;
  assert.match(aliceCode, /^REF-ALICE\d{2}$/);
  const a2 = await checkout(alice);
  orders.markPaid({ orderId: a2.body.order_id });
  assert.equal(orders.getOrder(a2.body.order_id).referral_code, aliceCode);
  const page = await (await fetch(`${base}/order/${a2.body.order_id}`)).text();
  assert.ok(page.includes(aliceCode));
});

test("owner can't use own code (by email or phone)", async () => {
  assert.equal((await checkout(alice, { discount_code: aliceCode })).status, 400);
  const r = await checkout({ ...alice, email: "alice2@example.com" }, { discount_code: aliceCode });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /own referral/);
});

let bobOrder;
test("new customer saves 10% on first order; referrer earns credit only once paid", async () => {
  const b = await checkout(bob, { discount_code: aliceCode.toLowerCase() });
  assert.equal(b.status, 200, JSON.stringify(b.body));
  bobOrder = orders.getOrder(b.body.order_id);
  assert.equal(bobOrder.discount_cents, 400);
  assert.equal(bobOrder.total_cents, 3600);
  assert.equal(orders.creditSummary(alice.email).balance, 0);
  // second open order with the code is refused
  assert.equal((await checkout(bob, { discount_code: aliceCode })).status, 400);
  orders.markPaid({ orderId: bobOrder.id });
  assert.equal(orders.creditSummary(alice.email).balance, 1000);
  // after a paid order, bob can't use a referral code again
  const again = await checkout(bob, { discount_code: aliceCode });
  assert.equal(again.status, 400);
  assert.match(again.body.error, /first order/);
});

test("credit comes off the referrer's next order automatically, once", async () => {
  // wrong phone: no credit
  const q0 = await (await post("/api/quote", { items: [{ sku: "SS31-10", quantity: 1 }], fulfillment: "pickup", email: alice.email, phone: "5625559999" })).json();
  assert.equal(q0.credit, 0);
  const a = await checkout(alice);
  const o = orders.getOrder(a.body.order_id);
  assert.equal(o.credit_cents, 1000);
  assert.equal(o.total_cents, 3000);
  assert.ok((await (await fetch(`${base}/order/${o.id}`)).text()).includes("Referral credit"));
  // credit is reserved by the open order; cancelling it gives it back
  assert.equal(orders.creditSummary(alice.email).balance, 0);
  orders.cancelOrder(o.id);
  assert.equal(orders.creditSummary(alice.email).balance, 1000);
  const a2 = await checkout(alice);
  orders.markPaid({ orderId: a2.body.order_id });
  const a3 = await checkout(alice);
  assert.equal(orders.getOrder(a3.body.order_id).credit_cents, 0);
});

test("referral code can't combine with FIRST10 (one code per order) and admin lists referrals", async () => {
  const c = await checkout(carol, { discount_code: "FIRST10" });
  assert.equal(orders.getOrder(c.body.order_id).discount_code, "FIRST10");
  const auth = { authorization: "Basic " + Buffer.from("ant:test-admin-pw").toString("base64") };
  const html = await (await fetch(`${base}/admin`, { headers: auth })).text();
  assert.ok(html.includes("Referrals"));
  assert.ok(html.includes(aliceCode));
  assert.ok(html.includes("bob@example.com"));
  const rep = orders.referralReport();
  assert.equal(rep.rows[0].email, alice.email);
  assert.equal(rep.rows[0].referrals, 1);
});
