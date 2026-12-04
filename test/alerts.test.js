// New-order alerts: every channel gets it, a failed channel is retried without re-sending the others,
// and an unpaid order gets one reminder. Uses a local stand-in for ntfy, Telegram and Resend. Run: npm test
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");

const hits = [];
let failTelegram = 0;
const mock = http.createServer((req, res) => {
  let b = "";
  req.on("data", (c) => (b += c));
  req.on("end", () => {
    const ch = req.url.startsWith("/bot") ? "telegram" : req.url === "/emails" ? "email" : "ntfy";
    if (ch === "telegram" && failTelegram > 0) { failTelegram--; res.statusCode = 502; return res.end("{}"); }
    hits.push({ ch, url: req.url, auth: req.headers.authorization, body: JSON.parse(b) });
    res.end("{}");
  });
});

let base, server, orders, db;
test.before(async () => {
  await new Promise((r) => mock.listen(0, "127.0.0.1", r));
  const m = `http://127.0.0.1:${mock.address().port}`;
  Object.assign(process.env, {
    CHECKOUT_ENABLED: "true", DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), "lbalerts-")), SITE_URL: "https://shop.example.com",
    ZELLE_HANDLE: "pay@example.com", CASHAPP_HANDLE: "lbaminos", VENMO_HANDLE: "@lb-aminos", ADMIN_PASSWORD: "pw",
    NTFY_SERVER: m, NTFY_TOPIC: "lb-test", TELEGRAM_API: m, TELEGRAM_BOT_TOKEN: "123:abc", TELEGRAM_CHAT_ID: "42",
    RESEND_API: m, RESEND_API_KEY: "re_test", ALERT_EMAIL_TO: "me@example.com", ALERT_REMINDER_MIN: "20",
  });
  const app = require("../server.js");
  orders = require("../lib/orders");
  db = require("../lib/db").db;
  await new Promise((r) => (server = app.listen(0, r)));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => { server.close(); mock.close(); });

const tick = () => orders.startWorker()();
const checkout = async () => {
  const r = await fetch(base + "/api/checkout", { method: "POST", headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ items: [{ sku: "KPV-10", quantity: 1 }], email: "buyer@example.com", name: "Sam", phone: "5625550100", fulfillment: "pickup", pay_method: "cashapp", attest: true }) });
  assert.equal(r.status, 200, await r.clone().text());
  return orders.getOrder((await r.json()).order_id);
};
const dueNow = (kind) => {
  for (const j of db.prepare("SELECT * FROM jobs WHERE kind = ? AND done_at IS NULL").all(kind)) {
    const p = JSON.parse(j.payload); p.nextAt = 0;
    db.prepare("UPDATE jobs SET payload = ? WHERE id = ?").run(JSON.stringify(p), j.id);
  }
};
const forRef = (o) => hits.filter((h) => JSON.stringify(h.body).includes(orders.payRef(o)));

test("a new order goes to ntfy, Telegram and email; a failed channel is retried alone", async () => {
  failTelegram = 1;
  const o = await checkout();
  await tick();
  let h = forRef(o);
  assert.deepEqual(h.map((x) => x.ch).sort(), ["email", "ntfy"]);
  assert.equal(h.find((x) => x.ch === "ntfy").body.priority, 5);
  const em = h.find((x) => x.ch === "email");
  assert.equal(em.auth, "Bearer re_test");
  assert.deepEqual(em.body.to, ["me@example.com"]);
  assert.match(em.body.subject, /New order! \$\d+\.\d\d · Cash App/);
  const job = db.prepare("SELECT * FROM jobs WHERE kind = 'order.placed' AND done_at IS NULL").get();
  assert.ok(job, "job stays open after a failed channel");
  assert.equal(JSON.parse(job.payload).tries, 1);

  dueNow("order.placed");
  await tick();
  assert.deepEqual(forRef(o).map((x) => x.ch).sort(), ["email", "ntfy", "telegram"], "telegram retried, others not re-sent");
  const tg = forRef(o).find((x) => x.ch === "telegram");
  assert.equal(tg.url, "/bot123:abc/sendMessage");
  assert.equal(tg.body.chat_id, "42");
  assert.equal(db.prepare("SELECT COUNT(*) n FROM jobs WHERE kind = 'order.placed' AND done_at IS NULL").get().n, 0);
});

test("an order still unpaid after the reminder delay gets one reminder; a paid one doesn't", async () => {
  hits.length = 0;
  const unpaid = await checkout();
  const paid = await checkout();
  await tick();
  orders.markPaid({ orderId: paid.id, txid: "manual:cashapp" });
  await tick();
  assert.equal(hits.filter((x) => /Still waiting/.test(JSON.stringify(x.body))).length, 0, "not before the delay");
  dueNow("order.reminder");
  await tick();
  const rem = (o) => hits.filter((x) => /Still waiting/.test(JSON.stringify(x.body)) && JSON.stringify(x.body).includes(orders.payRef(o)));
  assert.equal(rem(unpaid).length, 3, "one reminder per channel");
  assert.equal(rem(paid).length, 0, "no reminder once paid");
  dueNow("order.reminder");
  await tick();
  assert.equal(rem(unpaid).length, 3, "only once");
});

test("admin can send a test alert and see each channel's result", async () => {
  hits.length = 0;
  failTelegram = 1;
  const r = await fetch(base + "/admin/test-alert", { method: "POST", headers: { authorization: "Basic " + Buffer.from("a:pw").toString("base64") } });
  const t = await r.text();
  assert.match(t, /ntfy<\/b>: sent/);
  assert.match(t, /email<\/b>: sent/);
  assert.match(t, /telegram<\/b>: FAILED \(HTTP 502\)/);
  const adm = await (await fetch(base + "/admin", { headers: { authorization: "Basic " + Buffer.from("a:pw").toString("base64") } })).text();
  assert.match(adm, /Order alerts:<\/b> ntfy, telegram, email/);
});
