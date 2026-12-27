// Self-check for the store with manual payments (card via Stripe link, Zelle, Cash App, Venmo).
// No money moves. Run: npm test
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// Local stand-in for ntfy.sh so the phone-alert test sends nothing real.
const http = require("node:http");
const pushes = [];
const ntfy = http.createServer((req, res) => { let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => { pushes.push({ url: req.url, body: JSON.parse(b) }); res.end("{}"); }); });

let base, app, server;
test.before(async () => {
  process.env.CHECKOUT_ENABLED = "true";
  process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "lbstore-"));
  process.env.SITE_URL = "https://shop.example.com";
  process.env.ZELLE_HANDLE = "pay@example.com";
  process.env.ZELLE_NAME = "LB Aminos";
  process.env.CASHAPP_HANDLE = "lbaminos";
  process.env.VENMO_HANDLE = "@lb-aminos";
  process.env.ADMIN_PASSWORD = "test-admin-pw";
  await new Promise((r) => ntfy.listen(0, "127.0.0.1", r));
  process.env.NTFY_SERVER = `http://127.0.0.1:${ntfy.address().port}`;
  process.env.NTFY_TOPIC = "lb-test-topic";
  app = require("../server.js");
  await new Promise((r) => (server = app.listen(0, r)));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => { server.close(); ntfy.close(); });

const post = (p, body, headers = {}) =>
  fetch(base + p, { method: "POST", headers: { "content-type": "application/json", accept: "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });
const page = async (p) => (await fetch(base + p)).text();
const adminAuth = { authorization: "Basic " + Buffer.from("ant:test-admin-pw").toString("base64") };
const adminPost = (p, form = "") => fetch(base + p, { method: "POST", redirect: "manual", headers: { ...adminAuth, "content-type": "application/x-www-form-urlencoded" }, body: form });

let order;
test("checkout prices server-side, ignores client totals, and records the payment method", async () => {
  const r = await post("/api/checkout", {
    items: [{ sku: "SS31-10", quantity: 3, price: 1 }, { sku: "KPV-10", quantity: 1 }],
    total: 1, amount_cents: 1, email: "Buyer@Example.com", fulfillment: "pickup", attest: true, pay_method: "zelle",
  });
  const d = await r.json();
  assert.equal(r.status, 200, JSON.stringify(d));
  assert.equal(d.url, `/order/${d.order_id}`);
  const st = await (await fetch(`${base}/api/order/${d.order_id}`)).json();
  // SS-31 $40 x3 with multi-vial savings (full, -10%, -20%); KPV $50; pickup free
  assert.equal(st.amount, 4000 + 3600 + 3200 + 5000);
  assert.equal(st.status, "pending");
  assert.equal(st.pay_link, null);
  const o = require("../lib/orders").getOrder(d.order_id);
  assert.equal(o.pay_method, "zelle");
  assert.equal(o.email, "buyer@example.com");
  order = o;
});

test("new order sends a phone alert with the details", async () => {
  require("../lib/orders").startWorker()();
  for (let i = 0; i < 50 && !pushes.some((p) => p.body.message.includes(require("../lib/orders").payRef(order))); i++) await new Promise((r) => setTimeout(r, 20));
  const p = pushes.find((x) => x.body.message.includes(require("../lib/orders").payRef(order)));
  assert.ok(p, "alert sent");
  assert.equal(p.body.topic, "lb-test-topic");
  assert.equal(p.body.title, "New order! $158.00 · Zelle");
  assert.match(p.body.message, /SS-31[^\n]*× 3/);
  assert.match(p.body.message, /buyer@example\.com/);
  assert.match(p.body.message, /Local pickup/);
  assert.equal(p.body.click, "https://shop.example.com/admin");
});

test("checkout requires a valid payment method", async () => {
  const base_ = { items: [{ sku: "KPV-10", quantity: 1 }], email: "a@b.co", attest: true };
  assert.equal((await post("/api/checkout", base_)).status, 400);
  assert.equal((await post("/api/checkout", { ...base_, pay_method: "crypto" })).status, 400);
  for (const m of ["card", "zelle", "cashapp", "venmo"]) assert.equal((await post("/api/checkout", { ...base_, pay_method: m })).status, 200, m);
});

test("checkout rejects unknown SKUs, missing attestation and bad quantities", async () => {
  assert.equal((await post("/api/checkout", { items: [{ sku: "NOPE", quantity: 1 }], email: "a@b.co", attest: true, pay_method: "card" })).status, 400);
  assert.equal((await post("/api/checkout", { items: [{ sku: "KPV-10", quantity: 1 }], email: "a@b.co", pay_method: "card" })).status, 400);
  assert.equal((await post("/api/checkout", { items: [{ sku: "KPV-10", quantity: -2 }], email: "a@b.co", attest: true, pay_method: "card" })).status, 400);
});

test("order page shows per-method instructions with the memo code", async () => {
  const { payRef } = require("../lib/orders");
  const h = await page(`/order/${order.id}`);
  assert.match(h, /pay@example\.com/);
  assert.match(h, /Name shown: LB Aminos/);
  assert.match(h, new RegExp(payRef(order)));
  assert.match(h, /\$158\.00/);
  const mk = async (pay_method) => (await (await post("/api/checkout", { items: [{ sku: "KPV-10", quantity: 1 }], email: "m@b.co", attest: true, pay_method })).json()).order_id;
  assert.match(await page(`/order/${await mk("cashapp")}`), /\$lbaminos[\s\S]*cash\.app\/%24lbaminos\/50\.00/);
  assert.match(await page(`/order/${await mk("venmo")}`), /@lb-aminos[\s\S]*venmo\.com\/u\/lb-aminos/);
  assert.match(await page(`/order/${await mk("card")}`), /secure Stripe payment link/);
});

test("admin: Stripe link on a card order, then mark paid (idempotent), and cancel", async () => {
  const orders = require("../lib/orders");
  const id = (await (await post("/api/checkout", { items: [{ sku: "KPV-10", quantity: 1 }], email: "card@b.co", attest: true, pay_method: "card" })).json()).order_id;
  assert.equal((await fetch(base + "/admin")).status, 401);
  const adm = await (await fetch(base + "/admin", { headers: adminAuth })).text();
  assert.match(adm, /Paste Stripe link/);
  assert.equal((await adminPost(`/admin/order/${id}/link`, "link=" + encodeURIComponent("https://evil.example.com/pay"))).status, 400);
  assert.equal((await adminPost(`/admin/order/${id}/link`, "link=" + encodeURIComponent("https://buy.stripe.com/test_abc123"))).status, 303);
  assert.equal((await (await fetch(`${base}/api/order/${id}`)).json()).pay_link, "https://buy.stripe.com/test_abc123");
  assert.match(await page(`/order/${id}`), /href="https:\/\/buy\.stripe\.com\/test_abc123"/);
  assert.equal((await adminPost(`/admin/order/${id}/paid`)).status, 303);
  assert.equal((await (await fetch(`${base}/api/order/${id}`)).json()).status, "paid");
  assert.equal(orders.markPaid({ orderId: id }).already, true);
  assert.match(await page(`/order/${id}`), /Payment received/);
  assert.equal(orders.markPaid({ orderId: order.id, amountCents: 100 }).mismatch, "amount", "underpaid refused");
  assert.equal((await adminPost(`/admin/order/${order.id}/cancel`)).status, 303);
  assert.equal((await (await fetch(`${base}/api/order/${order.id}`)).json()).status, "cancelled");
});

test("no card input fields, and no PeptidePay left anywhere", async () => {
  for (const p of ["/", "/shop", "/cart", "/lab-box", "/product/retatrutide-20mg", `/order/${order.id}`, "/legal/terms", "/legal/privacy", "/faq"]) {
    const h = await page(p);
    assert.doesNotMatch(h, /name="(card|cc|cvc|cvv|card_?number|exp(iry)?)/i, p);
    assert.doesNotMatch(h, /autocomplete="cc-/i, p);
    assert.doesNotMatch(h, /peptide-?pay/i, p);
  }
  const cart = await page("/cart");
  for (const m of ["card", "zelle", "cashapp", "venmo"]) assert.match(cart, new RegExp(`name="pay_method" value="${m}"`));
  const js = fs.readFileSync(path.join(__dirname, "..", "public", "app.js"), "utf8");
  assert.doesNotMatch(js, /peptide-?pay|sk_live|whsec/i);
});

test("Lab Box is hidden unless SHOW_LAB_BOX=true", async () => {
  delete process.env.SHOW_LAB_BOX;
  require("../routes/checkout")._resetRateLimit();
  for (const p of ["/", "/shop", "/links/"]) assert.doesNotMatch(await page(p), /lab-box|Lab Box/i, p);
  const r = await fetch(`${base}/lab-box`, { redirect: "manual" });
  assert.equal(r.status, 302);
  assert.equal(r.headers.get("location"), "/shop");
  assert.doesNotMatch(await page("/sitemap.xml"), /lab-box/);
  const res = await post("/api/checkout", { email: "box@lab.co", fulfillment: "pickup", attest: true, box_terms: true, pay_method: "venmo", box: ["RETA-20", "KLOW-80", "SELANK-10", "SELANK-10"] });
  assert.equal(res.status, 400, "new Lab Box orders refused while hidden");
  process.env.SHOW_LAB_BOX = "true";
  assert.match(await page("/"), /href="\/lab-box"/);
  assert.equal((await fetch(`${base}/lab-box`, { redirect: "manual" })).status, 200);
});

test("Lab Box: 4 picks at 20% off, free delivery, renewal after payment", async () => {
  process.env.SHOW_LAB_BOX = "true";
  require("../routes/checkout")._resetRateLimit();
  const box = ["RETA-20", "KLOW-80", "SELANK-10", "SELANK-10"];
  const ship = { email: "box@lab.co", fulfillment: "ship", attest: true, box_terms: true, pay_method: "venmo", address: { line1: "1 A", city: "LB", zip: "90802" } };
  assert.equal((await post("/api/checkout", { ...ship, box: box.slice(0, 3) })).status, 400);
  assert.equal((await post("/api/checkout", { ...ship, box: ["NOPE-1", ...box.slice(1)] })).status, 400, "unknown SKU rejected");
  assert.equal((await post("/api/checkout", { ...ship, box, box_terms: undefined })).status, 400, "box terms required");
  const r = await post("/api/checkout", { ...ship, box, total: 1 });
  const d = await r.json();
  assert.equal(r.status, 200, JSON.stringify(d));
  const expected = (6000 + 7000 + 2 * 4000) * 0.8;
  assert.equal((await (await fetch(`${base}/api/order/${d.order_id}`)).json()).amount, expected, "20% off list, shipping free");
  const orders = require("../lib/orders");
  const { db } = require("../lib/db");
  orders.markPaid({ orderId: d.order_id, txid: "manual:venmo" });
  const boxId = db.prepare("SELECT box_id FROM orders WHERE id=?").get(d.order_id).box_id;
  assert.equal(orders.getBox(boxId).months_paid, 1);
  assert.equal(orders.getBox(boxId).status, "active");
  const renewal = orders.createBoxRenewal(boxId);
  assert.equal(renewal.total_cents, expected);
  assert.equal(renewal.pay_method, "venmo", "renewal keeps the box's payment method");
  assert.equal(orders.createBoxRenewal(boxId).id, renewal.id, "only one open invoice at a time");
});

test("multi-vial savings: 2nd vial 10% off, 3rd 20%, 4th and up capped at 30%", () => {
  const { linePrice, bySku, MULTI } = require("../lib/catalog");
  const kpv = bySku.get("KPV-10").variant; // $50
  assert.equal(linePrice(kpv, 1).totalCents, 5000);
  assert.equal(linePrice(kpv, 1).label, null);
  assert.equal(linePrice(kpv, 2).totalCents, 5000 + 4500);
  assert.equal(linePrice(kpv, 3).totalCents, 5000 + 4500 + 4000);
  assert.equal(linePrice(kpv, 4).totalCents, 5000 + 4500 + 4000 + 3500);
  assert.equal(linePrice(kpv, 6).totalCents, 5000 + 4500 + 4000 + 3500 * 3, "cap holds past the 4th vial");
  assert.equal(linePrice(kpv, 3).savedCents, 1500);
  assert.equal(linePrice(kpv, 3).label, "Saved $15.00");
  assert.equal(MULTI.capPct, 30);
  assert.equal(MULTI.summary, "2nd vial 10% off, 3rd 20% off, 4th and up 30% off");
});

test("cart quote reports total multi-vial savings", () => {
  const { priceCart } = require("../lib/orders");
  const q = priceCart([{ sku: "KPV-10", quantity: 2 }, { sku: "SELANK-10", quantity: 1 }], { fulfillment: "pickup" });
  assert.equal(q.multiSavings, 500);
});

test("Lab Box includes free bacteriostatic water line", async () => {
  process.env.SHOW_LAB_BOX = "true";
  const { priceBox } = require("../lib/orders");
  const q = priceBox(["KPV-10", "KPV-10", "SELANK-10", "KLOW-80"], { fulfillment: "pickup" });
  const w = q.items.find((i) => i.sku === "BACW-10");
  assert.ok(w); assert.equal(w.totalCents, 0); assert.equal(w.qty, 1);
});

test("homepage features most-viewed products once there is enough data", async () => {
  const popularity = require("../lib/popularity");
  const catalog = require("../lib/catalog");
  const before = popularity.ranked();
  const target = catalog.PRODUCTS[catalog.PRODUCTS.length - 1].slug;
  const mk = (ip, ua = "Mozilla/5.0") => ({ method: "GET", ip, get: (h) => (h === "user-agent" ? ua : undefined) });
  popularity.record(mk("1.1.1.1", "Googlebot/2.1"), target); // bots ignored
  for (let i = 0; i < 25; i++) popularity.record(mk(`10.0.0.${i}`), target);
  popularity.record(mk("10.0.0.1"), target); // same visitor within 6 h: not counted again
  assert.equal(popularity.counts().get(target) >= 25, true);
  const after = popularity.ranked();
  assert.equal(after.byViews, true);
  assert.equal(after.products[0].slug, target);
  assert.ok(before.products.length === after.products.length);
});

test("local ordering: text-to-order links, delivery area/hours, Telegram prompt instead of email signup", async () => {
  const home = await page("/");
  assert.match(home, /href="sms:\+13108102013\?&amp;body=Hi%20LB%20Aminos/);
  assert.match(home, /Same-day delivery in Long Beach/);
  assert.match(home, /Pickup hours/);
  assert.match(home, /href="https:\/\/t\.me\/lbaminosgroup"[^>]*>.*Join on Telegram/);
  assert.match(home, /FIRST10/);
  assert.doesNotMatch(home, /data-subscribe|Get my code/);
  assert.match(home, /FOR LABORATORY RESEARCH USE ONLY/);
  const cart = await page("/cart");
  assert.match(cart, /data-sms data-sms-num="\+13108102013"/);
  assert.match(await page("/product/retatrutide-20mg"), /href="sms:\+13108102013\?&amp;body=[^"]*Retatrutide/);
});

test("FIRST10: 10% off a first order, once per email or phone", async () => {
  require("../routes/checkout")._resetRateLimit();
  const orders = require("../lib/orders");
  const buy = (extra) => post("/api/checkout", { items: [{ sku: "KPV-10", quantity: 1 }], attest: true, pay_method: "zelle", discount_code: "first10", ...extra });
  const q = await (await post("/api/quote", { items: [{ sku: "KPV-10", quantity: 1 }], discount_code: "FIRST10" })).json();
  assert.equal(q.discount, 500, "cart preview before contact details");
  const r = await buy({ email: "new@lab.co", phone: "(562) 555-0100" });
  const d = await r.json();
  assert.equal(r.status, 200, JSON.stringify(d));
  assert.equal(orders.getOrder(d.order_id).total_cents, 4500);
  assert.equal((await buy({ email: "new@lab.co" })).status, 400, "second open order with the code refused");
  orders.markPaid({ orderId: d.order_id });
  const again = await buy({ email: "other@lab.co", phone: "+1 562-555-0100" });
  assert.equal(again.status, 400, "same phone, different email: already a customer");
  assert.match((await again.json()).error, /first order only/);
  assert.equal((await buy({ email: "fresh@lab.co", phone: "5625550199" })).status, 200);
});

test("order lookup by order code, or by phone + email", async () => {
  require("../routes/checkout")._resetRateLimit();
  const orders = require("../lib/orders");
  const id = (await (await post("/api/checkout", { items: [{ sku: "SELANK-10", quantity: 1 }], email: "look@lab.co", phone: "562.555.0142", attest: true, pay_method: "cashapp" })).json()).order_id;
  const ref = orders.payRef({ id });
  const track = (body) => post("/api/track", body);
  let d = await (await track({ query: ref.toLowerCase() })).json();
  assert.ok(d.orders.some((o) => o.url === `/order/${id}`), "LB- code works, any case");
  d = await (await track({ query: ref.slice(3) })).json();
  assert.ok(d.orders.some((o) => o.url === `/order/${id}`), "code without LB- works");
  const noEmail = await track({ query: "(562) 555-0142" });
  assert.equal(noEmail.status, 400, "phone alone is not enough");
  assert.equal((await track({ query: "(562) 555-0142", email: "someone@else.co" })).status, 404);
  d = await (await track({ query: "+1 (562) 555-0142", email: "LOOK@lab.co" })).json();
  assert.equal(d.orders.length, 1);
  assert.equal(d.orders[0].ref, ref);
  assert.equal(d.orders[0].status, "pending");
  assert.equal((await track({ query: "12345" })).status, 400);
  const pageHtml = await page("/track");
  assert.match(pageHtml, /Order code or phone number/);
});

test("fulfillment: paid -> out for delivery -> delivered, shown on admin, order page and lookup", async () => {
  require("../routes/checkout")._resetRateLimit();
  const orders = require("../lib/orders");
  const id = (await (await post("/api/checkout", {
    items: [{ sku: "RETA-20", quantity: 1 }], email: "ship@lab.co", name: "Dana Lee", phone: "562-555-0199", attest: true, pay_method: "venmo",
    fulfillment: "delivery", address: { line1: "1 Ocean Blvd", city: "Long Beach", zip: "90802" },
  })).json()).order_id;
  const ref = orders.payRef({ id });
  const stage = (s) => adminPost(`/admin/order/${id}/stage`, `stage=${s}`);
  const api = async () => (await fetch(`${base}/api/order/${id}`)).json();
  const lookup = async () => (await (await post("/api/track", { query: ref })).json()).orders[0];

  assert.equal((await stage("ready")).status, 303);
  assert.equal((await api()).stage, "pending", "can't skip payment");
  assert.match(await page(`/order/${id}`), /class="order-progress"/);

  await adminPost(`/admin/order/${id}/paid`);
  let adm = await (await fetch(base + "/admin", { headers: adminAuth })).text();
  const queue = adm.slice(adm.indexOf('id="fulfill"'), adm.indexOf("All orders"));
  assert.match(queue, new RegExp(ref), "paid order is in the To fulfill list");
  assert.match(queue, /Out for delivery/);
  assert.match(queue, /sms:\+15625550199/, "Text customer link");
  assert.equal((await lookup()).label, "Paid, preparing your order");

  assert.equal((await stage("ready")).status, 303);
  assert.deepEqual([(await api()).status, (await api()).stage], ["paid", "ready"]);
  assert.match(await page(`/order/${id}`), /Your order is out for delivery/);
  assert.equal((await lookup()).label, "Out for delivery");
  assert.ok(orders.getOrder(id).ready_at);

  assert.equal((await stage("fulfilled")).status, 303);
  assert.match(await page(`/order/${id}`), /Delivered\. Thank you!/);
  assert.equal((await lookup()).label, "Delivered");
  assert.ok(orders.getOrder(id).fulfilled_at);
  adm = await (await fetch(base + "/admin", { headers: adminAuth })).text();
  assert.doesNotMatch(adm.slice(adm.indexOf('id="fulfill"'), adm.indexOf("All orders")), new RegExp(ref), "done orders leave the queue");

  assert.equal((await stage("ready")).status, 303, "undo");
  assert.equal(orders.getOrder(id).fulfilled_at, null);
  assert.equal((await stage("bogus")).status, 400);
  assert.equal(orders.stageLabel({ status: "ready", fulfillment: "pickup" }), "Ready for pickup");

  // A paid-and-delivered order still counts as a past order for FIRST10.
  await stage("fulfilled");
  const again = await post("/api/checkout", { items: [{ sku: "KPV-10", quantity: 1 }], email: "ship@lab.co", attest: true, pay_method: "zelle", discount_code: "FIRST10" });
  assert.equal(again.status, 400);
});
