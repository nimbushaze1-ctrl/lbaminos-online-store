const path = require("node:path");
const crypto = require("node:crypto");
const express = require("express");
const config = require("./lib/config");
const catalog = require("./lib/catalog");
const views = require("./lib/views");
const orders = require("./lib/orders");
const notify = require("./lib/notify");
const { db, now } = require("./lib/db");

const app = express();
app.disable("x-powered-by");
app.set("trust proxy", 1);

app.use((req, res, next) => {
  res.set({
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "X-Frame-Options": "DENY",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
    "Content-Security-Policy": "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; script-src 'self' https://coacoalition.com; connect-src 'self' https://coacoalition.com; form-action 'self'; frame-ancestors 'none'; base-uri 'self'",
  });
  if (req.secure) res.set("Strict-Transport-Security", "max-age=31536000");
  next();
});

// Payment receipt emails, posted raw by the Cloudflare Email Worker (cloudflare/payment-email-worker.js).
// Auth: "Authorization: Bearer <INBOUND_EMAIL_SECRET>". Matching rules are in lib/paymatch.js.
const paymatch = require("./lib/paymatch");
app.post("/api/inbound/payment-email", express.raw({ type: () => true, limit: "5mb" }), async (req, res) => {
  const secret = (process.env.INBOUND_EMAIL_SECRET || "").trim();
  if (!secret) return res.status(503).json({ error: "INBOUND_EMAIL_SECRET not set" });
  const given = String(req.get("authorization") || "").replace(/^Bearer\s+/i, "");
  const a = crypto.createHash("sha256").update(given).digest();
  const b = crypto.createHash("sha256").update(secret).digest();
  if (!crypto.timingSafeEqual(a, b)) return res.status(401).json({ error: "unauthorized" });
  if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ error: "empty email" });
  try {
    const r = await paymatch.handleEmail(req.body, { orders, alert: orders.queueAlert });
    console.log(`[paymatch] ${r.result}${r.ref ? ` ${r.ref}` : ""}${r.amount_cents != null ? ` $${(r.amount_cents / 100).toFixed(2)}` : ""} from ${r.from_addr || "?"}`);
    res.json({ ok: true, result: r.result });
  } catch (e) {
    console.error("[paymatch] failed", e.message);
    res.status(500).json({ error: "couldn't read email" });
  }
});

// Railbed webhook (card or crypto checkout). Raw body is required for the signature check.
const railbed = require("./lib/railbed");
app.post("/api/railbed/webhook", express.raw({ type: () => true, limit: "1mb" }), async (req, res) => {
  if (!railbed.enabled()) return res.status(503).json({ error: "railbed not configured" });
  const raw = Buffer.isBuffer(req.body) ? req.body.toString("utf8") : "";
  if (!railbed.verifySignature(raw, req.get("railbed-signature"), railbed.cfg().webhookSecret)) return res.status(400).json({ error: "invalid signature" });
  let event;
  try { event = JSON.parse(raw); } catch { return res.status(400).json({ error: "bad json" }); }
  try {
    const result = await railbed.handleEvent(event, { orders, alert: orders.queueAlert });
    console.log(`[railbed] ${event.type} ${event.id} -> ${result}`);
    res.json({ ok: true, result });
  } catch (e) {
    console.error("[railbed] webhook failed", event.id, e.message);
    res.status(500).json({ error: "try again" });
  }
});

// Checkout (manual payment: card via Stripe link, Zelle, Cash App, Venmo).
app.use(require("./routes/checkout"));

app.use(express.static(path.join(__dirname, "public"), { maxAge: "1h" }));

const popularity = require("./lib/popularity");
const html = (res, s, code = 200) => res.status(code).type("html").send(s);

// ---------- pages ----------
app.get("/", (req, res) => html(res, views.home()));
app.get("/shop", (req, res) => html(res, views.shop(String(req.query.cat || ""))));
app.get("/product/:slug", (req, res) => {
  const p = catalog.bySlug.get(req.params.slug);
  if (!p) return html(res, views.notFound(), 404);
  try { popularity.record(req, p.slug); } catch (e) { console.error("view count failed", e.message); }
  return html(res, views.product(p));
});
app.get("/cart", (req, res) => html(res, views.cart()));
app.get("/lab-box", (req, res) => html(res, views.labBox()));
app.get("/order/:id", (req, res) => {
  const o = orders.getOrder(req.params.id);
  res.set("Cache-Control", "no-store");
  return o ? html(res, views.orderPage(o)) : html(res, views.notFound(), 404);
});
// "Pay now" on the order page: start (or reuse) a Railbed checkout for this order and send the buyer there.
app.get("/order/:id/pay", async (req, res) => {
  const o = orders.getOrder(req.params.id);
  if (!o) return html(res, views.notFound(), 404);
  res.set("Cache-Control", "no-store");
  if (o.status !== "pending" || o.pay_method !== "railbed" || !railbed.enabled()) return res.redirect(303, `/order/${o.id}`);
  try {
    res.redirect(303, await railbed.checkoutUrl(o, { siteUrl: config.siteUrl, payRef: orders.payRef }));
  } catch (e) {
    console.error("[railbed] checkout start failed", o.id, e.message);
    res.status(502).send(`We couldn't open the payment page just now. Please try again in a minute, or text us at ${config.brand.phone}.`);
  }
});
app.get("/coa", (req, res) => html(res, views.coaPage()));
app.get("/pickup", (req, res) => html(res, views.pickupPage()));
app.get("/contact", (req, res) => html(res, views.contactPage(String(req.query.topic || ""))));
app.get("/track", (req, res) => html(res, views.trackPage()));
app.get("/research", (req, res) => html(res, views.researchPage()));
app.get(["/blog", "/blog/"], (req, res) => (req.path === "/blog/" ? html(res, views.blogIndex()) : res.redirect(301, "/blog/")));
app.get("/blog/:slug", (req, res) => {
  const page = views.blogPost(req.params.slug);
  if (!page) return html(res, views.notFound(), 404);
  if (!req.path.endsWith("/")) return res.redirect(301, `/blog/${req.params.slug}/`);
  return html(res, page);
});
app.get("/help", (req, res) => html(res, views.helpPage()));
app.get("/faq", (req, res) => res.redirect(301, "/help"));
for (const [p, [title, body, eyebrow]] of Object.entries(views.PAGES)) {
  app.get(p, (req, res) => html(res, views.article(title, p, body, eyebrow)));
}

// ---------- public JSON ----------
// Prices here are for display only; checkout re-prices from the catalog on the server.
app.get("/api/catalog", (req, res) => {
  res.json({
    pricesConfirmed: catalog.PRICES_CONFIRMED,
    checkoutEnabled: config.checkoutEnabled,
    multi: catalog.MULTI,
    box: catalog.BOX,
    boxBundle: catalog.BOX_BUNDLE,
    fulfillment: config.fulfillment,
    products: catalog.PRODUCTS.map((p) => ({ slug: p.slug, name: p.name, img: p.img, color: p.color, variants: p.variants })),
  });
});

const jsonBody = express.json({ limit: "16kb" });
const clean = (s, n = 200) => (typeof s === "string" ? s.trim().slice(0, n) : "");

// Server-side quote for the cart page: same pricing function checkout uses.
app.post("/api/quote", jsonBody, (req, res) => {
  try {
    const b = req.body || {};
    const q = orders.priceCart(b.items, { fulfillment: clean(b.fulfillment, 20) || "pickup", discountCode: b.discount_code, email: b.email, phone: b.phone });
    res.json(q);
  } catch (e) {
    res.status(400).json({ error: e.userFacing ? e.message : "Couldn't price the cart." });
  }
});

app.post("/api/box-quote", jsonBody, (req, res) => {
  try {
    res.json(orders.priceBox(req.body?.box, { fulfillment: clean(req.body?.fulfillment, 20) || "pickup" }));
  } catch (e) {
    res.status(400).json({ error: e.userFacing ? e.message : "Couldn't price the box." });
  }
});

app.post("/api/subscribe", jsonBody, (req, res) => {
  try {
    const s = orders.subscribe(req.body?.email);
    res.json({ code: s.code });
  } catch (e) {
    res.status(400).json({ error: e.userFacing ? e.message : "Something went wrong." });
  }
});

// Order lookup: order code (LB-XXXXXX), or phone + email. Light per-IP limit so codes can't be guessed.
const trackHits = new Map();
app.post("/api/track", jsonBody, (req, res) => {
  const t = Date.now();
  const arr = (trackHits.get(req.ip) || []).filter((x) => t - x < 60_000);
  arr.push(t);
  trackHits.set(req.ip, arr);
  if (arr.length > 10) return res.status(429).json({ error: "Too many lookups. Try again in a minute." });
  try {
    const found = orders.findOrders({ query: req.body?.query, email: req.body?.email });
    if (!found.length) return res.status(404).json({ error: "We couldn't find an order with those details. Text us and we'll look it up." });
    res.set("Cache-Control", "no-store").json({
      orders: found.map((o) => ({ ref: orders.payRef(o), url: `/order/${o.id}`, date: o.created_at, status: o.status, label: orders.stageLabel(o), total: o.total_cents, items: o.items.reduce((a, i) => a + i.qty, 0) })),
    });
  } catch (e) {
    res.status(400).json({ error: e.userFacing ? e.message : "Something went wrong." });
  }
});

app.post("/api/pickup", jsonBody, (req, res) => {
  const b = req.body || {};
  if (!clean(b.name) || !clean(b.contact)) return res.status(400).json({ error: "Name and phone or email are required." });
  db.prepare("INSERT INTO pickup_requests (created_at, name, contact, preferred, order_id, note) VALUES (?,?,?,?,?,?)")
    .run(now(), clean(b.name, 120), clean(b.contact, 120), clean(b.preferred, 120), clean(b.order_id, 40), clean(b.note, 1000));
  console.log("[pickup] new request from", clean(b.name, 120));
  res.json({ ok: true, message: "Got it. We’ll confirm your pickup time shortly." });
});

app.post("/api/contact", jsonBody, (req, res) => {
  const b = req.body || {};
  if (!clean(b.contact) || !clean(b.body)) return res.status(400).json({ error: "Add a way to reach you and a message." });
  db.prepare("INSERT INTO messages (created_at, name, contact, topic, body) VALUES (?,?,?,?,?)")
    .run(now(), clean(b.name, 120), clean(b.contact, 120), clean(b.topic, 20), clean(b.body, 4000));
  res.json({ ok: true, message: "Thanks, we’ll get back to you soon." });
});

// ---------- SEO ----------
app.get("/robots.txt", (req, res) => res.type("text").send(`User-agent: *\nDisallow: /admin\nDisallow: /order/\nDisallow: /api/\nSitemap: ${config.siteUrl}/sitemap.xml\n`));
app.get("/sitemap.xml", (req, res) => {
  const urls = ["/", "/shop", "/lab-box", "/coa", "/pickup", "/research", "/help", "/contact", ...views.blogPaths, ...Object.keys(views.PAGES), ...catalog.PRODUCTS.map((p) => `/product/${p.slug}`)];
  res.type("application/xml").send(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls.map((u) => `<url><loc>${config.siteUrl}${u}</loc></url>`).join("")}</urlset>`);
});
app.get("/healthz", (req, res) => res.json({ ok: true }));

// ---------- admin (HTTP basic auth, ADMIN_PASSWORD env) ----------
function adminAuth(req, res, next) {
  const pw = process.env.ADMIN_PASSWORD;
  if (!pw) return res.status(503).send("Set ADMIN_PASSWORD to enable the admin dashboard.");
  const [, b64] = (req.get("authorization") || "").split(" ");
  const given = Buffer.from(b64 || "", "base64").toString().split(":").slice(1).join(":");
  const a = crypto.createHash("sha256").update(given).digest();
  const b = crypto.createHash("sha256").update(pw).digest();
  if (!crypto.timingSafeEqual(a, b)) return res.set("WWW-Authenticate", 'Basic realm="LB Aminos admin"').status(401).send("Auth required");
  next();
}
app.get("/admin", adminAuth, (req, res) => {
  const e = views.esc;
  const m = views.money2;
  const os = db.prepare("SELECT * FROM orders ORDER BY created_at DESC LIMIT 200").all();
  const pk = db.prepare("SELECT * FROM pickup_requests ORDER BY id DESC LIMIT 100").all();
  const ms = db.prepare("SELECT * FROM messages ORDER BY id DESC LIMIT 100").all();
  const subs = db.prepare("SELECT COUNT(*) n FROM subscribers").get().n;
  const refs = orders.referralReport();
  const P = config.payments;
  const handles = P.order.filter((k) => k !== "card").map((k) => `${P.methods[k].label} ${P.methods[k].handle ? e(P.methods[k].handle) : "<b>not set</b>"}`).join(" · ");
  const pending = os.filter((o) => o.status === "pending").length;
  // Admin times in Long Beach time (stored as UTC).
  const la = (iso) => new Date(iso).toLocaleString("en-US", { timeZone: "America/Los_Angeles", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  // Fulfillment queue: every paid order not yet handed over, oldest payment first (not limited to the latest 200).
  const queue = db.prepare("SELECT * FROM orders WHERE status IN ('paid','ready') ORDER BY COALESCE(paid_at, created_at)").all().map((o) => orders.getOrder(o.id));
  const readyWord = (o) => (o.fulfillment === "pickup" ? "Ready for pickup" : o.fulfillment === "delivery" ? "Out for delivery" : "Shipped");
  const doneWord = (o) => (o.fulfillment === "pickup" ? "Picked up" : "Delivered");
  const stageBtn = (o, stage, label, primary) => `<form method="post" action="/admin/order/${e(o.id)}/stage" class="inline"><input type="hidden" name="stage" value="${stage}"><button class="btn ${primary ? "btn-primary" : "btn-ghost"} btn-sm">${e(label)}</button></form>`;
  const stageCell = (o) => o.status === "paid" ? stageBtn(o, "ready", readyWord(o), true) + stageBtn(o, "fulfilled", doneWord(o), false)
    : o.status === "ready" ? stageBtn(o, "fulfilled", doneWord(o), true) + stageBtn(o, "paid", "Undo", false)
    : o.status === "fulfilled" ? stageBtn(o, "ready", "Undo", false) : "";
  const textCustomer = (o) => {
    const digits = orders.phoneDigits(o.phone);
    if (digits.length !== 10) return "";
    const first = o.name ? ` ${o.name.split(" ")[0]}` : "";
    const msg = o.status === "ready"
      ? `Hi${first}, your LB Aminos order ${orders.payRef(o)} is ${o.fulfillment === "pickup" ? "ready for pickup" : o.fulfillment === "delivery" ? "out for delivery" : "on its way"}. ${config.siteUrl}/order/${o.id}`
      : `Hi${first}, this is LB Aminos about your order ${orders.payRef(o)}. ${config.siteUrl}/order/${o.id}`;
    return `<a class="small" href="sms:+1${digits}?&body=${encodeURIComponent(msg)}">Text customer</a>`;
  };
  const statusPill = (o) => `<span class="pill ${o.status === "ready" ? "pill-warn" : o.status === "fulfilled" ? "pill-ok" : ""}">${e(o.status === "pending" ? "awaiting payment" : orders.stageLabel(o).replace(/^Paid, preparing your order$/, "paid, to fulfill"))}</span>`;
  const payCell = (o) => {
    const meth = P.methods[o.pay_method]?.label || o.pay_method || "—";
    if (o.status !== "pending") return `<span class="small">${e(meth)}</span>`;
    const link = o.pay_method === "card"
      ? `<form method="post" action="/admin/order/${e(o.id)}/link" class="inline"><input name="link" placeholder="Paste Stripe link" value="${e(o.pay_link || "")}" style="min-width:12rem"><button class="btn btn-ghost btn-sm">${o.pay_link ? "Update" : "Save"}</button></form>`
      : "";
    return `<b>${e(meth)}</b> <span class="mono small">${e(orders.payRef(o))}</span>${link}
      <form method="post" action="/admin/order/${e(o.id)}/paid" class="inline"><button class="btn btn-primary btn-sm">Mark paid</button></form>
      <form method="post" action="/admin/order/${e(o.id)}/cancel" class="inline"><button class="btn btn-ghost btn-sm">Cancel</button></form>`;
  };
  const body = `<section class="block"><div class="wrap admin">
  <h1>Admin</h1>
  <div class="note-box ${!config.checkoutEnabled || /not set/.test(handles) ? "warn" : ""}"><b>Payments:</b> manual · ordering ${config.checkoutEnabled ? "ENABLED" : "disabled"} · ${handles} · prices ${catalog.PRICES_CONFIRMED ? "confirmed" : "PLACEHOLDER"}</div>
  <div class="note-box ${notify.configured().length < 2 ? "warn" : ""}"><b>Order alerts:</b> ${notify.configured().length ? notify.configured().join(", ") : "<b>none set up</b>"}${notify.configured().length < 2 ? " · add a second channel (Telegram or email) so a missed phone push can't lose an order" : ""}
  <form method="post" action="/admin/test-alert" class="inline"><button class="btn btn-ghost btn-sm">Send test alert</button></form></div>
  <p>${subs} email subscribers · <b>${pending}</b> order(s) awaiting payment · <b>${queue.length}</b> to fulfill.</p>
  <p class="small muted">Card orders: create a Stripe payment link for the exact total, paste it on the order and text/email the customer their order page. Zelle / Cash App / Venmo orders: match the memo code (LB-XXXXXX) and amount, then press Mark paid.</p>
  <h2 id="fulfill">To fulfill (${queue.length})</h2>
  <p class="small muted">Paid orders that haven’t been handed over yet, oldest first. Press the next step as you go: the customer’s order page and order lookup update right away. Use “Text customer” to send them a heads-up with their order link.</p>
  <div class="table-scroll"><table class="ledger"><thead><tr><th>Paid</th><th>Order</th><th>Customer</th><th>Items</th><th>How</th><th>Status</th><th>Next step</th></tr></thead><tbody>
  ${queue.map((o) => `<tr><td class="small">${e(la(o.paid_at || o.created_at))}</td><td class="mono small"><a href="/order/${e(o.id)}">${e(orders.payRef(o))}</a></td>
  <td class="small">${e(o.name || "")}<br>${e(o.phone || "")}<br>${e(o.email)}</td><td class="small">${o.items.map((i) => `${e(i.name)} ×${i.qty}`).join("<br>")}</td>
  <td class="small"><b>${e(o.fulfillment)}</b>${o.address ? `<br>${e(Object.values(o.address).filter(Boolean).join(", "))}` : ""}${o.notes ? `<br><i>${e(o.notes)}</i>` : ""}</td>
  <td>${statusPill(o)}</td><td class="small">${stageCell(o)}<br>${textCustomer(o)}</td></tr>`).join("") || `<tr><td colspan="7" class="muted">Nothing to fulfill right now.</td></tr>`}
  </tbody></table></div>
  <h2>All orders</h2><div class="table-scroll"><table class="ledger"><thead><tr><th>Created</th><th>Order</th><th>Status</th><th>Customer</th><th>Items</th><th>Total</th><th>How</th><th>Payment</th><th></th></tr></thead><tbody>
  ${os.map((o) => `<tr><td class="small">${e(la(o.created_at))}</td><td class="mono small"><a href="/order/${e(o.id)}">${e(orders.payRef(o))}</a></td><td>${statusPill(o)}</td><td class="small">${e(o.name || "")}${o.name ? "<br>" : ""}${e(o.email)}<br>${e(o.phone || "")}</td>
  <td class="small">${JSON.parse(o.items).map((i) => `${e(i.name)} ×${i.qty}`).join("<br>")}</td><td class="mono">${m(o.total_cents)}${o.discount_code ? `<br><span class="small">${e(o.discount_code)}</span>` : ""}${o.credit_cents ? `<br><span class="small">credit −${m(o.credit_cents)}</span>` : ""}</td><td class="small">${e(o.fulfillment)}${o.address ? `<br>${e(Object.values(JSON.parse(o.address)).filter(Boolean).join(", "))}` : ""}</td>
  <td class="small">${payCell(o)}</td><td class="small">${stageCell(o)}</td></tr>`).join("") || `<tr><td colspan="9" class="muted">No orders yet.</td></tr>`}
  </tbody></table></div>
  <h2 id="payment-emails">Payment emails</h2><p class="small muted">Receipts forwarded from Cash App, Venmo and your bank. An order is only marked paid automatically when the email is verified (✓) and has the LB- code with the full amount. Everything else sends you a "Check payment" alert.</p>
  <div class="table-scroll"><table class="ledger"><thead><tr><th>Received (UTC)</th><th>From / subject</th><th>Amount</th><th>Code</th><th>Result</th></tr></thead><tbody>
  ${paymatch.recent(30).map((x) => `<tr><td class="small">${e(x.received_at.slice(0, 16).replace("T", " "))}</td><td class="small">${e(x.from_addr || "")}${x.verified ? " ✓" : ""}<br>${e(x.subject || "")}<br><span class="muted">${e((x.snippet || "").slice(0, 160))}</span></td><td class="mono">${x.amount_cents != null ? m(x.amount_cents) : "—"}</td><td class="mono small">${e(x.ref || "—")}</td><td class="small"><b>${e(x.result.replace("_", " "))}</b>${x.detail ? `<br>${e(x.detail)}` : ""}</td></tr>`).join("") || `<tr><td colspan="5" class="muted">None yet.</td></tr>`}
  </tbody></table></div>
  <h2 id="boxes">Lab Boxes</h2><p class="small muted">Each month, press “Create invoice”, then send the customer their order page (and a Stripe link if they pay by card). Minimum ${catalog.BOX.months} months.</p>
  <div class="table-scroll"><table class="ledger"><thead><tr><th>Started</th><th>Box</th><th>Status</th><th>Customer</th><th>Compounds</th><th>Months paid</th><th>Next invoice</th><th></th></tr></thead><tbody>
  ${db.prepare("SELECT * FROM boxes ORDER BY created_at DESC LIMIT 200").all().map((b) => {
    const open = db.prepare("SELECT id, total_cents FROM orders WHERE box_id = ? AND status = 'pending' ORDER BY created_at DESC").get(b.id);
    const names = JSON.parse(b.skus).map((k) => { const x = catalog.bySku.get(k); return x ? `${x.product.name} ${x.variant.size}` : k; });
    return `<tr><td class="small">${e(b.created_at.slice(0, 10))}</td><td class="mono small">${e(b.id)}</td><td><b>${e(b.status)}</b></td><td class="small">${e(b.email)}<br>${e(b.phone || "")}</td><td class="small">${names.map(e).join("<br>")}</td><td class="mono">${b.months_paid}</td>
    <td class="small">${open ? `${m(open.total_cents)} <a href="${e(config.siteUrl)}/order/${e(open.id)}">order page</a><br><span class="mono">${e(open.id)}</span>` : "—"}</td>
    <td>${b.status === "active" && !open ? `<form method="post" action="/admin/box/${e(b.id)}/invoice"><button class="btn btn-ghost btn-sm">Create invoice</button></form>` : ""}${b.status !== "cancelled" && b.months_paid >= catalog.BOX.months ? `<form method="post" action="/admin/box/${e(b.id)}/cancel"><button class="btn btn-ghost btn-sm">Cancel</button></form>` : ""}</td></tr>`;
  }).join("") || `<tr><td colspan="8" class="muted">No Lab Boxes yet.</td></tr>`}
  </tbody></table></div>
  <h2>Product views (last 30 days)</h2><p class="small muted">The homepage features the top 8 by views once there are at least 20 views in total. Until then it uses the catalog order.</p><table class="ledger"><tbody>${(() => { const c = popularity.counts(); return catalog.PRODUCTS.map((p) => [p, c.get(p.slug) || 0]).sort((a, b) => b[1] - a[1]).map(([p, n], i) => `<tr><td class="mono">${i + 1}</td><td>${e(p.name)}</td><td class="mono">${n}</td></tr>`).join(""); })()}</tbody></table>
  <h2>Pickup requests</h2><table class="ledger"><tbody>${pk.map((p) => `<tr><td class="small">${e(p.created_at.slice(0, 16))}</td><td>${e(p.name)}</td><td>${e(p.contact)}</td><td>${e(p.preferred)}</td><td class="mono small">${e(p.order_id)}</td><td class="small">${e(p.note)}</td></tr>`).join("") || `<tr><td class="muted">None yet.</td></tr>`}</tbody></table>
  <h2>Messages</h2><table class="ledger"><tbody>${ms.map((p) => `<tr><td class="small">${e(p.created_at.slice(0, 16))}</td><td>${e(p.name)}</td><td>${e(p.contact)}</td><td>${e(p.topic)}</td><td class="small">${e(p.body)}</td></tr>`).join("") || `<tr><td class="muted">None yet.</td></tr>`}</tbody></table>
  <h2 id="referrals">Referrals</h2><p class="small muted">${refs.totalCodes} customer(s) have a referral code. A new customer using a code saves ${config.discounts.referralPct}% on their first order; once it’s marked paid, the referrer earns ${m(config.discounts.referralCreditCents)}, which comes off their next order automatically (same email and phone). Nothing to do by hand.</p>
  <div class="table-scroll"><table class="ledger"><thead><tr><th>Referrer</th><th>Code</th><th>Paid referrals</th><th>Credit earned</th><th>Credit used</th><th>Credit left</th></tr></thead><tbody>${refs.rows.map((r) => `<tr><td>${e(r.name || "")}<br><span class="small">${e(r.email)}</span></td><td class="mono small">${r.codes.map(e).join("<br>")}</td><td class="mono">${r.referrals}</td><td class="mono">${m(r.earned)}</td><td class="mono">${m(r.used)}</td><td class="mono"><b>${m(r.balance)}</b></td></tr>`).join("") || `<tr><td colspan="6" class="muted">No referrals yet.</td></tr>`}</tbody></table></div>
  <h3>Referred orders</h3><div class="table-scroll"><table class="ledger"><thead><tr><th>Placed</th><th>New customer</th><th>Code used</th><th>Referred by</th><th>Order</th><th>Status</th></tr></thead><tbody>${[...refs.pending.map((p) => ({ ...p, status: "pending", referrer: null })), ...refs.uses].map((u) => `<tr><td class="small">${e(u.created_at.slice(0, 10))}</td><td>${e(u.name || "")}<br><span class="small">${e(u.email)}</span></td><td class="mono small">${e(u.code)}</td><td class="small">${e(u.referrer || "")}</td><td class="mono small">${e(orders.payRef(u))} ${m(u.total_cents)}</td><td class="small">${u.status === "pending" ? "Awaiting payment (credit after paid)" : u.status === "cancelled" ? "Cancelled (no credit)" : `Paid, referrer earned ${m(u.credit_cents)}`}</td></tr>`).join("") || `<tr><td colspan="6" class="muted">None yet.</td></tr>`}</tbody></table></div>
  </div></section>`;
  res.set("Cache-Control", "no-store");
  html(res, views.layout({ title: "Admin", path: "/admin", body }));
});
app.post("/admin/box/:id/invoice", adminAuth, (req, res) => {
  try {
    orders.createBoxRenewal(req.params.id);
    res.redirect(303, "/admin#boxes");
  } catch (e) {
    res.status(400).send(e.userFacing ? e.message : `Couldn't create the invoice: ${e.message}`);
  }
});
app.post("/admin/box/:id/cancel", adminAuth, (req, res) => {
  db.prepare("UPDATE boxes SET status='cancelled' WHERE id=?").run(req.params.id);
  res.redirect(303, "/admin#boxes");
});
const form = express.urlencoded({ extended: false, limit: "8kb" });
app.post("/admin/order/:id/link", adminAuth, form, (req, res) => {
  try { orders.setPayLink(req.params.id, req.body.link); res.redirect(303, "/admin"); }
  catch (e) { res.status(400).send(e.userFacing ? e.message : "Couldn't save the link."); }
});
app.post("/admin/order/:id/paid", adminAuth, (req, res) => {
  const o = orders.getOrder(req.params.id);
  if (!o) return res.status(404).send("Order not found");
  const r = orders.markPaid({ orderId: o.id, txid: `manual:${o.pay_method || "other"}` });
  if (r.mismatch) return res.status(400).send(`Couldn't mark paid (${r.mismatch}).`);
  res.redirect(303, "/admin");
});
app.post("/admin/order/:id/cancel", adminAuth, (req, res) => {
  orders.cancelOrder(req.params.id);
  res.redirect(303, "/admin");
});
app.post("/admin/order/:id/stage", adminAuth, form, (req, res) => {
  try {
    orders.setStage(req.params.id, String(req.body?.stage || ""));
  } catch (e) {
    return res.status(400).send(e.userFacing ? e.message : "Couldn't update the order.");
  }
  res.redirect(303, "/admin#fulfill");
});
app.post("/admin/test-alert", adminAuth, async (req, res) => {
  const r = await notify.sendAll({ title: "Test alert from LB Aminos", body: "If you can read this, new-order alerts reach you here.", click: `${config.siteUrl}/admin` });
  const e = views.esc;
  const rows = [...r.sent.map((n) => `<li><b>${e(n)}</b>: sent</li>`), ...Object.entries(r.failed).map(([n, m]) => `<li><b>${e(n)}</b>: FAILED (${e(m)})</li>`)];
  res.set("Cache-Control", "no-store");
  html(res, views.layout({ title: "Test alert", path: "/admin", body: `<section class="block"><div class="wrap admin"><h1>Test alert</h1><ul>${rows.join("") || "<li>No alert channels are set up.</li>"}</ul><p class="small muted">Sent means the service accepted it. If it didn't show up on your phone, check that app's notification settings.</p><p><a class="btn btn-ghost btn-sm" href="/admin">Back to admin</a></p></div></section>` }));
});
// Older "Mark fulfilled" button, kept so a stale admin tab still works.
app.post("/admin/fulfill/:id", adminAuth, (req, res) => {
  orders.setStage(req.params.id, "fulfilled");
  res.redirect(303, "/admin#fulfill");
});

app.use((req, res) => html(res, views.notFound(), 404));
app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).send("Server error");
});

orders.startWorker();

if (require.main === module) {
  const port = Number(process.env.PORT || 3000);
  app.listen(port, () => {
    const P = config.payments.methods;
    console.log(`LB Aminos store on :${port} · ${config.siteUrl}`);
    console.log(`[payments] railbed=${railbed.enabled() ? (railbed.cfg().live ? "live" : "test") : "off"} · ordering=${config.checkoutEnabled} zelle=${P.zelle.handle || "unset"} cashapp=${P.cashapp.handle || "unset"} venmo=${P.venmo.handle || "unset"}`);
    if (!catalog.PRICES_CONFIRMED) console.warn("[catalog] Prices are PLACEHOLDERS.");
  });
}

module.exports = app;
