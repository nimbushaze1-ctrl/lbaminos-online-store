// Auto payment matching from receipt emails. Emails are DKIM-signed here with a test key and verified
// against a fake DNS resolver, so the real signature check runs without network. Run: npm test
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { dkimSign } = require("mailauth");

const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const pub = publicKey.export({ type: "spki", format: "der" }).toString("base64");
const priv = privateKey.export({ type: "pkcs8", format: "pem" });
const resolver = async (name, type) => {
  if (type === "TXT" && /^s1\._domainkey\.(cash\.app|venmo\.com|chase\.com)$/.test(name)) return [[`v=DKIM1; k=rsa; p=${pub}`]];
  const e = new Error("not found"); e.code = "ENOTFOUND"; throw e;
};

let n = 0;
async function email({ from, subject, text, sign = true, signAs }) {
  const domain = signAs || from.split("@")[1];
  const raw = `From: ${from}\r\nTo: me@gmail.com\r\nSubject: ${subject}\r\nMessage-ID: <t${++n}.${Date.now()}@${domain}>\r\nDate: ${new Date().toUTCString()}\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${text}\r\n`;
  if (!sign) return Buffer.from(raw);
  const r = await dkimSign(raw, { canonicalization: "relaxed/relaxed", algorithm: "rsa-sha256", signatureData: [{ signingDomain: domain, selector: "s1", privateKey: priv }] });
  return Buffer.from(r.signatures + raw);
}

let orders, paymatch, server, base;
const alerts = [];
test.before(async () => {
  Object.assign(process.env, { CHECKOUT_ENABLED: "true", DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), "lbpay-")), SITE_URL: "https://shop.example.com",
    CASHAPP_HANDLE: "lbaminos", VENMO_HANDLE: "@lb", ZELLE_HANDLE: "z@example.com", INBOUND_EMAIL_SECRET: "s3cret", NTFY_TOPIC: "" });
  const app = require("../server.js");
  orders = require("../lib/orders");
  paymatch = require("../lib/paymatch");
  await new Promise((r) => (server = app.listen(0, r)));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => server.close());

const place = (pay_method, sku = "KPV-10", qty = 1) => {
  const priced = orders.priceCart([{ sku, quantity: qty }], { fulfillment: "pickup" });
  return orders.createOrder({ email: `b${++n}@example.com`, name: "Sam", phone: "5625550100", fulfillment: "pickup", priced, payMethod: pay_method });
};
const handle = (raw) => paymatch.handleEmail(raw, { orders, resolver, alert: async (m) => alerts.push(m) });
const money = (c) => (c / 100).toFixed(2);

test("reads amount, memo code, source and direction from receipt text", () => {
  const r = paymatch.readReceipt({ fromDomain: "cash.app", subject: "Sam sent you $1,065.00", text: "For lb-41cc4b thanks" });
  assert.deepEqual(r, { incoming: true, amountCents: 106500, ref: "LB-41CC4B", source: "cashapp" });
  assert.equal(paymatch.readReceipt({ fromDomain: "venmo.com", subject: "You paid Sam $20.00", text: "" }).incoming, false);
  assert.equal(paymatch.readReceipt({ fromDomain: "venmo.com", subject: "Sam requests $20.00", text: "" }).incoming, false);
  assert.equal(paymatch.readReceipt({ fromDomain: "chase.com", subject: "You received money with Zelle®", text: "Sam sent you $65.00. Memo: LB 0A1B2C" }).source, "zelle");
});

test("verified Cash App receipt with the memo code and full amount marks the order paid", async () => {
  const o = place("cashapp");
  const ref = orders.payRef(o);
  const r = await handle(await email({ from: "cash@cash.app", subject: `Sam sent you $${money(o.total_cents)}`, text: `Payment for ${ref}` }));
  assert.equal(r.result, "auto_paid", r.detail);
  assert.equal(r.verified, 1);
  const after = orders.getOrder(o.id);
  assert.equal(after.status, "paid");
  assert.match(after.txid, /^auto:cashapp:/);
  assert.match(alerts.at(-1).title, new RegExp(`Paid ✓ ${ref}`));
  const again = await handle(await email({ from: "cash@cash.app", subject: `Sam sent you $${money(o.total_cents)}`, text: `Payment for ${ref}` }));
  assert.equal(again.result, "already_paid");
});

test("a forged or unsigned receipt never marks anything paid", async () => {
  const o = place("cashapp");
  const ref = orders.payRef(o);
  const unsigned = await handle(await email({ from: "cash@cash.app", subject: `Sam sent you $${money(o.total_cents)}`, text: ref, sign: false }));
  assert.equal(unsigned.result, "unverified");
  const wrongSigner = await handle(await email({ from: "cash@cash.app", subject: `Sam sent you $${money(o.total_cents)}`, text: ref, signAs: "venmo.com" }));
  assert.equal(wrongSigner.result, "unverified", "signature must match the From domain");
  const notBank = await handle(await email({ from: "cash@evil-cash.app.example", subject: `Sam sent you $${money(o.total_cents)}`, text: ref, sign: false }));
  assert.equal(notBank.result, "ignored");
  assert.equal(orders.getOrder(o.id).status, "pending");
  assert.match(alerts.at(-1).title, /not verified/);
});

test("short payments and payments with no code only alert", async () => {
  const o = place("venmo");
  const ref = orders.payRef(o);
  const short = await handle(await email({ from: "venmo@venmo.com", subject: `Sam paid you $${money(o.total_cents - 500)}`, text: ref }));
  assert.equal(short.result, "short");
  const noCode = await handle(await email({ from: "venmo@venmo.com", subject: `Sam paid you $${money(o.total_cents)}`, text: "peptides lol" }));
  assert.equal(noCode.result, "needs_check");
  assert.equal(noCode.order_id, o.id, "suggests the same-amount Venmo order");
  assert.match(alerts.at(-1).body, new RegExp(ref));
  assert.equal(orders.getOrder(o.id).status, "pending");
  const outgoing = await handle(await email({ from: "venmo@venmo.com", subject: `You paid Sam $${money(o.total_cents)}`, text: ref }));
  assert.equal(outgoing.result, "ignored");
});

test("Zelle alert from a bank works the same way", async () => {
  const o = place("zelle", "RETA-20", 2);
  const ref = orders.payRef(o);
  const r = await handle(await email({ from: "no.reply.alerts@chase.com", subject: "You received money with Zelle®", text: `Sam sent you $${money(o.total_cents)}. Memo: ${ref.replace("-", " ")}` }));
  assert.equal(r.result, "auto_paid", r.detail);
  assert.equal(orders.getOrder(o.id).status, "paid");
});

test("inbound endpoint needs the secret, and admin lists the emails", async () => {
  const raw = await email({ from: "cash@cash.app", subject: "Sam sent you $5.00", text: "hi" });
  assert.equal((await fetch(`${base}/api/inbound/payment-email`, { method: "POST", body: raw })).status, 401);
  assert.equal((await fetch(`${base}/api/inbound/payment-email`, { method: "POST", headers: { authorization: "Bearer nope" }, body: raw })).status, 401);
  const ok = await fetch(`${base}/api/inbound/payment-email`, { method: "POST", headers: { authorization: "Bearer s3cret", "content-type": "message/rfc822" }, body: raw });
  assert.equal(ok.status, 200);
  assert.ok(["unverified", "needs_check"].includes((await ok.json()).result), "real DNS isn't reachable in tests, so it can't verify");
  process.env.ADMIN_PASSWORD = "pw";
  const adm = await (await fetch(`${base}/admin`, { headers: { authorization: "Basic " + Buffer.from("a:pw").toString("base64") } })).text();
  assert.match(adm, /Payment emails/);
  assert.match(adm, /auto paid/);
});

test("paid orders log one JSON line for the tracker", () => {
  const o = place("cashapp", "RETA-20", 2);
  orders.markPaid({ orderId: o.id, txid: "manual:cashapp" });
  const rec = orders.paidRecord(orders.getOrder(o.id));
  assert.equal(rec.ref, orders.payRef(o));
  assert.equal(rec.paidVia, "manual");
  assert.match(rec.date, /^\d{4}-\d\d-\d\d$/);
  assert.equal(rec.items[0].name, "Retatrutide 20 mg");
  assert.equal(rec.items[0].qty, 2);
  assert.equal(rec.total, o.total_cents / 100);
});

test("U.S. Bank 'Your Zelle payment has been deposited' is money you sent, not received", () => {
  const r = paymatch.readReceipt({ fromDomain: "notifications.usbank.com", subject: "Your Zelle® payment has been deposited.", text: "Your Zelle® payment of $210.00 to Pep Plug La has been deposited." });
  assert.equal(r.incoming, false);
  assert.equal(paymatch.readReceipt({ fromDomain: "notifications.usbank.com", subject: "Your Zelle® payment is on its way", text: "" }).incoming, false);
  assert.equal(paymatch.readReceipt({ fromDomain: "square.com", subject: "Your November statements", text: "You received $5" }).incoming, false);
  assert.equal(paymatch.readReceipt({ fromDomain: "chase.com", subject: "You received money with Zelle®", text: "Sam sent you money. Amount: $65.00" }).incoming, true);
});

test("Gmail forwarding confirmation shows its code on admin", async () => {
  const raw = Buffer.from("From: Gmail Team <forwarding-noreply@google.com>\r\nTo: payments@lbaminos.com\r\nSubject: (#987654321) Gmail Forwarding Confirmation - Receive Mail from me@gmail.com\r\nMessage-ID: <fwd1@google.com>\r\n\r\nme@gmail.com has requested to automatically forward mail to your email address payments@lbaminos.com.\r\nConfirmation code: 987654321\r\nhttps://mail-settings.google.com/mail/vf-abc123-def\r\n");
  const r = await handle(raw);
  assert.equal(r.result, "gmail_confirm");
  assert.match(r.detail, /987654321/);
  assert.match(r.detail, /Confirm link: https:\/\/mail-settings\.google\.com\/mail\/vf-abc123-def/);
});
