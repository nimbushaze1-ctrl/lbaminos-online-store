// Auto payment matching from receipt emails (Cash App, Venmo, Zelle bank alerts).
// Your Gmail forwards those receipts to an address on lbaminos.com; a Cloudflare Email Worker posts the raw email
// to /api/inbound/payment-email; this module checks it is a real receipt and matches it to a pending order.
//
// Safety rules (a fake email must never mark an order paid):
//  - The original email must carry a valid DKIM signature from a payment sender domain (PAYMENT_SENDER_DOMAINS),
//    and that domain must match the From address. Forged emails can't produce that signature.
//  - Auto "Mark paid" only when the email has the order's memo code (LB-XXXXXX) AND the amount covers the total.
//  - No code, or anything else odd: nothing is marked; you get an alert with the likely order to check by hand.
// Every email is kept in the payment_emails table and shown on /admin, so nothing disappears silently.
const crypto = require("node:crypto");
const { db, now } = require("./db");

db.exec(`CREATE TABLE IF NOT EXISTS payment_emails (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  msg_key TEXT UNIQUE,
  received_at TEXT NOT NULL,
  from_addr TEXT, subject TEXT, snippet TEXT,
  verified INTEGER NOT NULL DEFAULT 0,
  source TEXT, amount_cents INTEGER, ref TEXT,
  result TEXT NOT NULL, order_id TEXT, detail TEXT
)`);

const DEFAULT_DOMAINS = [
  "cash.app", "square.com", "squareup.com", "venmo.com", "zellepay.com",
  "chase.com", "bankofamerica.com", "wellsfargo.com", "capitalone.com", "usbank.com", "citi.com", "pnc.com",
  "tdbank.com", "navyfederal.org", "usaa.com", "schwab.com", "ally.com", "discover.com", "becu.org", "golden1.com",
];
const senderDomains = () => (process.env.PAYMENT_SENDER_DOMAINS || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean).concat(DEFAULT_DOMAINS);
const domainOk = (d, list = senderDomains()) => !!d && list.some((x) => d === x || d.endsWith(`.${x}`));
const orgDomain = (d) => String(d || "").toLowerCase().split(".").slice(-2).join(".");

function sourceOf(fromDomain, text) {
  if (/(^|\.)(cash\.app|square\.com|squareup\.com)$/.test(fromDomain)) return "cashapp";
  if (/(^|\.)venmo\.com$/.test(fromDomain)) return "venmo";
  if (/zelle/i.test(text)) return "zelle";
  return null;
}

const INCOMING = /(paid you|sent you|you received|you've received|you have received|received \$|received a payment|money received|deposited|has sent you|is on its way to you|sent money to you)/i;
const OUTGOING = /(^|\b)(you paid|you sent|you requested|requests? \$|request(ed)? from|refund|declined|failed|cancel+ed|reminder|your zelle\W* payment (has been deposited|is on its way|was sent)|statement)/i;

// Pulls the facts out of a parsed email. Pure function, easy to test.
function readReceipt({ fromDomain, subject, text }) {
  const subj = String(subject || "");
  const body = String(text || "").replace(/\s+/g, " ");
  const all = `${subj} ${body}`;
  const incoming = INCOMING.test(subj) ? !OUTGOING.test(subj) : (!OUTGOING.test(subj) && INCOMING.test(body.slice(0, 600)));
  const money = (s) => { const m = s.match(/\$\s?(\d{1,3}(?:,\d{3})*|\d+)(\.\d{2})?/); return m ? Math.round(parseFloat(m[1].replace(/,/g, "") + (m[2] || "")) * 100) : null; };
  const amountCents = money(subj) ?? money(body);
  const m = all.match(/\bLB[\s\-_#:]*([A-F0-9]{6})\b/i);
  return { incoming, amountCents, ref: m ? `LB-${m[1].toUpperCase()}` : null, source: sourceOf(fromDomain, all) };
}

// Verifies DKIM on the raw email. Returns the signing domains that passed and are aligned with the From domain.
async function verify(raw, fromDomain, resolver) {
  const { dkimVerify } = require("mailauth");
  const r = await dkimVerify(raw, resolver ? { resolver } : {});
  const passed = (r.results || []).filter((x) => x.status?.result === "pass").map((x) => String(x.signingDomain || "").toLowerCase());
  const aligned = passed.filter((d) => orgDomain(d) === orgDomain(fromDomain) && domainOk(d));
  return { passed, aligned };
}

const money2 = (c) => `$${(c / 100).toFixed(2)}`;

// Main entry: raw email Buffer in, a record of what happened out. `deps` = { orders, notify, resolver } (injected for tests).
async function handleEmail(raw, { orders, alert, resolver } = {}) {
  const { simpleParser } = require("mailparser");
  const mail = await simpleParser(raw, { skipImageLinks: true, skipTextToHtml: true });
  const fromAddr = (mail.from?.value?.[0]?.address || "").toLowerCase();
  const fromDomain = fromAddr.split("@")[1] || "";
  const text = mail.text || String(mail.html || "").replace(/<style[\s\S]*?<\/style>|<[^>]+>/gi, " ");
  const subject = mail.subject || "";
  const msgKey = mail.messageId || crypto.createHash("sha256").update(raw).digest("hex");
  const snippet = text.replace(/\s+/g, " ").trim().slice(0, 400);

  const dup = db.prepare("SELECT * FROM payment_emails WHERE msg_key = ?").get(msgKey);
  if (dup) return { result: "duplicate", id: dup.id };

  const rec = { from_addr: fromAddr, subject: subject.slice(0, 300), snippet, verified: 0, source: null, amount_cents: null, ref: null, result: "ignored", order_id: null, detail: null };
  const save = () => {
    const r = db.prepare(`INSERT INTO payment_emails (msg_key, received_at, from_addr, subject, snippet, verified, source, amount_cents, ref, result, order_id, detail)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(msgKey, now(), rec.from_addr, rec.subject, rec.snippet, rec.verified, rec.source, rec.amount_cents, rec.ref, rec.result, rec.order_id, rec.detail);
    return { ...rec, id: Number(r.lastInsertRowid) };
  };

  // Gmail's "confirm forwarding" email: show its code on /admin so the forwarding address can be verified.
  if (fromAddr === "forwarding-noreply@google.com") {
    const c = text.match(/confirmation code:\s*(\d{6,12})/i) || subject.match(/#(\d{6,12})/);
    rec.result = "gmail_confirm";
    const link = (`${text} ${mail.html || ""}`.match(/https:\/\/(?:mail-settings\.google\.com|mail\.google\.com|isolated\.mail\.google\.com)\/[^\s"'<>]+/i) || [])[0];
    rec.detail = [c ? `Gmail forwarding confirmation code: ${c[1]}` : "", link ? `Confirm link: ${link.replace(/&amp;/g, "&")}` : ""].filter(Boolean).join(" · ") || "Gmail forwarding confirmation (no code or link found).";
    return save();
  }
  if (!domainOk(fromDomain)) { rec.detail = "Sender isn't a payment app or bank on the list (PAYMENT_SENDER_DOMAINS)."; return save(); }
  let v;
  try { v = await verify(raw, fromDomain, resolver); } catch (e) { v = { passed: [], aligned: [], error: e.message }; }
  rec.verified = v.aligned.length ? 1 : 0;
  const facts = readReceipt({ fromDomain, subject, text });
  Object.assign(rec, { source: facts.source, amount_cents: facts.amountCents, ref: facts.ref });
  if (!facts.incoming || facts.amountCents == null) { rec.detail = "Not an incoming payment (or no amount found)."; return save(); }

  const pending = db.prepare("SELECT * FROM orders WHERE status = 'pending' AND created_at >= ? ORDER BY created_at DESC")
    .all(new Date(Date.now() - 14 * 86400_000).toISOString());
  const byRef = facts.ref ? db.prepare("SELECT * FROM orders WHERE status != 'cancelled' ORDER BY created_at DESC LIMIT 500").all().find((o) => orders.payRef(o) === facts.ref) : null;
  const via = { cashapp: "Cash App", venmo: "Venmo", zelle: "Zelle" }[facts.source] || "payment";
  const head = `${money2(facts.amountCents)} ${via}`;

  if (!rec.verified) {
    rec.result = "unverified";
    rec.detail = `Couldn't verify this email came from ${fromDomain} (DKIM ${v.error ? `error: ${v.error}` : v.passed.length ? `passed for ${v.passed.join(", ")} only` : "missing or failed"}). Nothing marked paid.`;
    const r = save();
    await alert({ title: `Check payment: ${head} (not verified)`, body: `${rec.subject}\n${rec.detail}${byRef ? `\nMemo matches ${facts.ref}.` : ""}` });
    return r;
  }

  if (byRef) {
    rec.order_id = byRef.id;
    if (byRef.status !== "pending") { rec.result = "already_paid"; rec.detail = `${facts.ref} was already ${byRef.status}.`; return save(); }
    if (facts.amountCents < byRef.total_cents) {
      rec.result = "short";
      rec.detail = `Got ${money2(facts.amountCents)} for ${facts.ref}, total is ${money2(byRef.total_cents)}. Not marked paid.`;
      const r = save();
      await alert({ title: `Short payment: ${facts.ref} ${head}`, body: `${rec.detail}\n${byRef.name || byRef.email}${byRef.phone ? ` · ${byRef.phone}` : ""}` });
      return r;
    }
    const res = orders.markPaid({ orderId: byRef.id, txid: `auto:${facts.source || "email"}:${rec.amount_cents}`, amountCents: facts.amountCents });
    if (res.already) { rec.result = "already_paid"; return save(); }
    rec.result = "auto_paid";
    rec.detail = `Matched memo ${facts.ref}, marked paid.`;
    const r = save();
    await alert({ title: `Paid ✓ ${facts.ref} ${head}`, body: `Marked paid automatically from the ${via} receipt.\n${byRef.name || byRef.email}${byRef.phone ? ` · ${byRef.phone}` : ""} · ${byRef.fulfillment}` });
    return r;
  }

  const sameAmount = pending.filter((o) => o.total_cents === facts.amountCents);
  const likely = sameAmount.filter((o) => !facts.source || o.pay_method === facts.source);
  const guess = (likely.length ? likely : sameAmount).slice(0, 3);
  rec.result = "needs_check";
  rec.order_id = guess.length === 1 ? guess[0].id : null;
  rec.detail = facts.ref ? `Memo ${facts.ref} doesn't match any order.` : "No LB- code in the payment note.";
  if (guess.length) rec.detail += ` Same amount: ${guess.map((o) => `${orders.payRef(o)} (${o.name || o.email})`).join(", ")}.`;
  const r = save();
  await alert({ title: `Check payment: ${head}`, body: `${rec.detail}\nFrom email: ${rec.subject}\nIf it's for an order, press Mark paid in /admin.` });
  return r;
}

const recent = (n = 30) => db.prepare("SELECT * FROM payment_emails ORDER BY id DESC LIMIT ?").all(n);

module.exports = { handleEmail, readReceipt, recent, domainOk };
