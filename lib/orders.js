const crypto = require("node:crypto");
const { db, now } = require("./db");
const catalog = require("./catalog");
const config = require("./config");
const notify = require("./notify");

const rid = (prefix, bytes = 8) => `${prefix}${crypto.randomBytes(bytes).toString("hex")}`;
const code = (prefix) => `${prefix}-${crypto.randomBytes(3).toString("hex").toUpperCase()}`;
const normEmail = (e) => String(e || "").trim().toLowerCase();
const phoneDigits = (p) => String(p || "").replace(/\D/g, "").replace(/^1(?=\d{10}$)/, "");
const isEmail = (e) => /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/.test(e);

/**
 * Price a cart from the catalog. `lines` is [{ sku | product_slug, quantity }].
 * Returns authoritative items and totals; throws on anything invalid.
 */
function priceCart(lines, { fulfillment, discountCode, email, phone }) {
  if (!Array.isArray(lines) || lines.length === 0) throw userErr("Your cart is empty.");
  if (lines.length > 30) throw userErr("Too many lines in the cart.");
  const merged = new Map();
  for (const l of lines) {
    let entry = l.sku ? catalog.bySku.get(String(l.sku)) : null;
    if (!entry && l.product_slug) {
      const p = catalog.bySlug.get(String(l.product_slug));
      if (p) entry = { product: p, variant: p.variants.find((v) => v.inStock) || p.variants[0] };
    }
    if (!entry) throw userErr("A product in your cart is no longer available.");
    if (!entry.variant.inStock) throw userErr(`${entry.product.name} ${entry.variant.size} is out of stock.`);
    const q = Number(l.quantity);
    if (!Number.isInteger(q) || q < 1 || q > 50) throw userErr("Quantity must be between 1 and 50.");
    merged.set(entry.variant.sku, { entry, qty: (merged.get(entry.variant.sku)?.qty || 0) + q });
  }
  const items = [];
  let listSubtotal = 0, multiSavings = 0;
  const vialUnits = []; // unit prices of individual vials (excludes supplies, bundles, kits)
  let glpUnits = 0, glpListCents = 0, bundleLine = null, bundleListCents = 0;
  for (const { entry, qty } of merged.values()) {
    const q = Math.min(qty, 50);
    const lp = catalog.linePrice(entry.variant, q);
    const item = {
      sku: entry.variant.sku, slug: entry.product.slug, name: `${entry.product.name} ${entry.variant.size}`,
      qty: q, listUnitCents: entry.variant.priceCents, unitCents: lp.unitCents, totalCents: lp.totalCents, tierPct: lp.tierPct, label: lp.label,
    };
    items.push(item);
    listSubtotal += entry.variant.priceCents * q;
    multiSavings += lp.savedCents || 0;
    if (entry.product.cat !== "supplies" && entry.product.cat !== "bundles") {
      for (let i = 0; i < q; i++) vialUnits.push(entry.variant.priceCents);
    }
    if (catalog.DEALS.glpSlugs.includes(entry.product.slug)) {
      glpUnits += q; glpListCents += entry.variant.priceCents * q;
    }
    if (entry.product.cat === "bundles") bundleListCents += entry.variant.priceCents * q;
    if (entry.variant.sku === catalog.DEALS.bundleSku) bundleLine = item;
  }

  // Deals (Dec 22, 2026): best single savings deal applies; deals do not stack
  // with each other. Candidates: multi-vial savings, buy 4 vials cheapest
  // free, any 3 Tirz/Reta vials 10% off those vials.
  const sortedVials = [...vialUnits].sort((a, b) => a - b);
  const freeVials = Math.floor(vialUnits.length / catalog.DEALS.buyNVials);
  const buy4Savings = sortedVials.slice(0, freeVials).reduce((a, b) => a + b, 0);
  const glpSavings = glpUnits >= catalog.DEALS.glpVials ? Math.round((glpListCents * catalog.DEALS.glpPct) / 100) : 0;
  let dealSavings = multiSavings, dealLabel = multiSavings ? "Multi-vial savings" : null;
  if (buy4Savings > dealSavings) { dealSavings = buy4Savings; dealLabel = "Buy 4 vials, cheapest free"; }
  if (glpSavings > dealSavings) { dealSavings = glpSavings; dealLabel = "3 Tirz/Reta vials, 10% off"; }
  let subtotal = listSubtotal - dealSavings;

  // Free Bundle Pack on orders over $100: discount it if in the cart,
  // otherwise add it as a free line so it ships with the order.
  let freeBundle = false;
  if (subtotal >= catalog.DEALS.freeBundleOverCents) {
    freeBundle = true;
    if (bundleLine) {
      dealSavings += bundleLine.listUnitCents;
      subtotal -= bundleLine.listUnitCents;
      bundleLine.label = "Free (order over $100)";
    } else {
      const e = catalog.bySku.get(catalog.DEALS.bundleSku);
      items.push({ sku: e.variant.sku, slug: e.product.slug, name: `${e.product.name} (free, order over $100)`, qty: 1, listUnitCents: e.variant.priceCents, unitCents: 0, totalCents: 0, tierPct: 100, label: "Free" });
    }
  }

  const disc = resolveDiscount(discountCode, email, phone);
  // FIRST10 / welcome codes do not stack with bundles or starter kits:
  // the code percentage applies only to the non-bundle portion.
  let discount = 0;
  if (disc) {
    const eligible = Math.max(0, subtotal - bundleListCents);
    if (!eligible) throw userErr(`${disc.code} does not apply to bundles or starter kits.`);
    discount = Math.round((eligible * disc.pct) / 100);
  }
  const after = subtotal - discount;
  // Referral credit the customer has earned comes off automatically (never below the minimum order).
  const credit = Math.max(0, Math.min(creditBalance(email, phone), after - config.minOrderCents));

  const f = config.fulfillment[fulfillment];
  if (!f) throw userErr("Choose pickup, local delivery or shipping.");
  const shipping = f.freeOverCents && after >= f.freeOverCents ? 0 : f.feeCents;
  const total = after - credit + shipping;
  return { items, subtotal, multiSavings: dealSavings, dealLabel, freeBundle, discount, discountCode: disc?.code || null, discountLabel: disc?.label || null, credit, shipping, total };
}

/** Price a Lab Box: exactly BOX.slots in-stock SKUs, each at BOX.pct off list, delivery/shipping free. */
function priceBox(skus, { fulfillment }) {
  const { BOX } = catalog;
  if (!Array.isArray(skus) || skus.length !== BOX.slots) throw userErr(`Pick ${BOX.slots} compounds for your Lab Box.`);
  if (!config.fulfillment[fulfillment]) throw userErr("Choose pickup, local delivery or shipping.");
  const counts = new Map();
  for (const raw of skus) {
    const e = catalog.bySku.get(String(raw));
    if (!e) throw userErr("A compound in your box is no longer available.");
    if (!e.variant.inStock) throw userErr(`${e.product.name} ${e.variant.size} is out of stock.`);
    counts.set(e.variant.sku, { e, qty: (counts.get(e.variant.sku)?.qty || 0) + 1 });
  }
  const items = [];
  let subtotal = 0, list = 0;
  for (const { e, qty } of counts.values()) {
    const unit = Math.round((e.variant.priceCents * (100 - BOX.pct)) / 100);
    items.push({ sku: e.variant.sku, slug: e.product.slug, name: `${e.product.name} ${e.variant.size}`, qty, listUnitCents: e.variant.priceCents, unitCents: unit, totalCents: unit * qty, tierPct: BOX.pct, label: `Lab Box −${BOX.pct}%` });
    subtotal += unit * qty;
    list += e.variant.priceCents * qty;
  }
  const W = catalog.BOX_BUNDLE;
  items.push({ sku: W.sku, slug: null, name: `${W.name} (bundled)`, qty: 1, listUnitCents: W.listCents, unitCents: 0, totalCents: 0, tierPct: 0, label: "Free" });
  return { items, subtotal, discount: 0, discountCode: null, discountLabel: null, shipping: 0, total: subtotal, listTotal: list, box: true };
}

function createBox({ email, name, phone, fulfillment, address, skus }) {
  const id = rid("box_");
  db.prepare("INSERT INTO boxes (id, created_at, email, name, phone, fulfillment, address, skus) VALUES (?,?,?,?,?,?,?,?)")
    .run(id, now(), normEmail(email), name || null, phone || null, fulfillment, address ? JSON.stringify(address) : null, JSON.stringify(skus));
  return getBox(id);
}

function getBox(id) {
  if (typeof id !== "string" || !/^box_[0-9a-f]{16}$/.test(id)) return null;
  const b = db.prepare("SELECT * FROM boxes WHERE id = ?").get(id);
  return b ? { ...b, skus: JSON.parse(b.skus), address: b.address ? JSON.parse(b.address) : null } : null;
}

/** Create the next month's invoice (order) for an active box, priced from the current catalog. */
function createBoxRenewal(boxId) {
  const b = getBox(boxId);
  if (!b || b.status !== "active") throw userErr("That box isn't active.");
  const open = db.prepare("SELECT id FROM orders WHERE box_id = ? AND status = 'pending'").get(b.id);
  if (open) return getOrder(open.id);
  const priced = priceBox(b.skus, { fulfillment: b.fulfillment });
  const first = db.prepare("SELECT pay_method FROM orders WHERE box_id = ? ORDER BY created_at LIMIT 1").get(b.id);
  return createOrder({ email: b.email, name: b.name, phone: b.phone, fulfillment: b.fulfillment, address: b.address, priced, notes: `Lab Box month ${b.months_paid + 1}`, boxId: b.id, payMethod: first?.pay_method });
}

function resolveDiscount(raw, email, phone) {
  const c = String(raw || "").trim().toUpperCase();
  if (!c) return null;
  const em = normEmail(email);
  // Shared first-order code shown on the site and in the Telegram group. One use per customer:
  // refused if this email or phone already has a paid order or another open order with the code.
  if (c === config.discounts.firstOrderCode) {
    const label = `First order ${config.discounts.welcomePct}% off`;
    if (!em && !phoneDigits(phone)) return { code: c, pct: config.discounts.welcomePct, label }; // cart preview before contact details
    const ph = phoneDigits(phone);
    const prior = db.prepare("SELECT email, phone, status, discount_code FROM orders WHERE status != 'cancelled' AND (email = ? OR (phone IS NOT NULL AND phone != ''))").all(em)
      .filter((o) => o.email === em || (ph && phoneDigits(o.phone) === ph));
    if (prior.some((o) => PAID_STATUSES.includes(o.status))) throw userErr(`${c} is for a first order only.`);
    if (prior.some((o) => o.discount_code === c)) throw userErr(`You already have an order using ${c}.`);
    return { code: c, pct: config.discounts.welcomePct, label };
  }
  const sub = db.prepare("SELECT * FROM subscribers WHERE code = ?").get(c);
  if (sub) {
    if (sub.used_order) throw userErr("That welcome code has already been used.");
    if (sub.email !== em) throw userErr("Welcome codes only work with the email they were sent to.");
    if (db.prepare("SELECT 1 FROM orders WHERE email = ? AND status IN ('paid','ready','fulfilled')").get(em)) {
      throw userErr("Welcome codes are for a first order only.");
    }
    return { code: c, pct: config.discounts.welcomePct, label: `Welcome ${config.discounts.welcomePct}% off` };
  }
  const ref = db.prepare("SELECT r.*, o.phone owner_phone FROM referral_codes r LEFT JOIN orders o ON o.id = r.owner_order WHERE r.code = ?").get(c);
  if (ref) {
    const label = `Referral ${config.discounts.referralPct}% off`;
    const ph = phoneDigits(phone);
    if (ref.owner_email === em || (ph && phoneDigits(ref.owner_phone) === ph)) throw userErr("You can't use your own referral code.");
    if (!em && !ph) return { code: c, pct: config.discounts.referralPct, label }; // cart preview before contact details
    const prior = customerOrders(em, ph);
    if (prior.some((o) => PAID_STATUSES.includes(o.status))) throw userErr("Referral codes are for a new customer's first order.");
    if (prior.some((o) => o.discount_code && o.discount_code !== c && isReferralCode(o.discount_code))) throw userErr("You already have an order using a referral code.");
    if (prior.some((o) => o.discount_code === c)) throw userErr(`You already have an order using ${c}.`);
    return { code: c, pct: config.discounts.referralPct, label };
  }
  throw userErr("That discount code isn't valid.");
}

// ---------- Referrals ----------
// Each customer (by email) gets one personal code after their first paid order. A new customer who uses it
// saves referralPct% on their first order; once that order is paid, the code's owner earns referralCreditCents,
// which comes off their next order automatically (same email and phone as their earlier paid order).
const isReferralCode = (c) => !!db.prepare("SELECT 1 FROM referral_codes WHERE code = ?").get(String(c || ""));

function customerOrders(email, phone) {
  const em = normEmail(email), ph = phoneDigits(phone);
  if (!em && !ph) return [];
  return db.prepare("SELECT email, phone, status, discount_code FROM orders WHERE status != 'cancelled' AND (email = ? OR (phone IS NOT NULL AND phone != ''))").all(em)
    .filter((o) => (em && o.email === em) || (ph && phoneDigits(o.phone) === ph));
}

function referralCodeFor(email) {
  return db.prepare("SELECT code FROM referral_codes WHERE owner_email = ? ORDER BY created_at LIMIT 1").get(normEmail(email))?.code || null;
}

// Friendly, unique code: REF- + first name (letters, up to 6) + 2 digits, e.g. REF-SARAH42.
function newReferralCode(name) {
  const base = String(name || "").split(/\s+/)[0].toUpperCase().replace(/[^A-Z]/g, "").slice(0, 6);
  for (let i = 0; i < 20; i++) {
    const c = base.length >= 2 ? `REF-${base}${crypto.randomInt(10, 100)}` : code("REF");
    if (!isReferralCode(c) && c !== config.discounts.firstOrderCode) return c;
  }
  return code("REF");
}

/** Referral credit earned minus credit already used on non-cancelled orders. 0 unless email and phone match a paid order. */
function creditBalance(email, phone) {
  const em = normEmail(email), ph = phoneDigits(phone);
  if (!em || !ph) return 0;
  const owner = db.prepare("SELECT phone FROM orders WHERE email = ? AND status IN ('paid','ready','fulfilled')").all(em).some((o) => phoneDigits(o.phone) === ph);
  if (!owner) return 0;
  return creditSummary(em).balance;
}

function creditSummary(email) {
  const em = normEmail(email);
  const earned = db.prepare(`SELECT COALESCE(SUM(COALESCE(u.credit_cents, ?)), 0) n, COUNT(*) c FROM referral_uses u JOIN referral_codes r ON r.code = u.code
    JOIN orders o ON o.id = u.order_id WHERE r.owner_email = ? AND o.status IN ('paid','ready','fulfilled')`).get(config.discounts.referralCreditCents, em);
  const used = db.prepare("SELECT COALESCE(SUM(credit_cents), 0) n FROM orders WHERE email = ? AND status != 'cancelled'").get(em).n;
  return { referrals: earned.c, earned: earned.n, used, balance: Math.max(0, earned.n - used) };
}

/** Admin view: one row per code with referrals, credit earned/used/left, plus the recent referred orders. */
function referralReport() {
  const owners = db.prepare(`SELECT r.owner_email email, MIN(r.code) code, (SELECT name FROM orders WHERE email = r.owner_email AND name IS NOT NULL ORDER BY created_at LIMIT 1) name
    FROM referral_codes r GROUP BY r.owner_email`).all();
  const rows = owners.map((o) => ({ ...o, codes: db.prepare("SELECT code FROM referral_codes WHERE owner_email = ? ORDER BY created_at").all(o.email).map((r) => r.code), ...creditSummary(o.email) }))
    .filter((o) => o.referrals || o.used).sort((a, b) => b.referrals - a.referrals);
  const uses = db.prepare(`SELECT u.code, r.owner_email referrer, o.id, o.email, o.name, o.status, o.created_at, o.total_cents, COALESCE(u.credit_cents, ?) credit_cents
    FROM referral_uses u JOIN referral_codes r ON r.code = u.code JOIN orders o ON o.id = u.order_id ORDER BY o.created_at DESC LIMIT 50`).all(config.discounts.referralCreditCents);
  const pending = db.prepare(`SELECT o.id, o.email, o.name, o.discount_code code, o.created_at, o.total_cents FROM orders o JOIN referral_codes r ON r.code = o.discount_code
    WHERE o.status = 'pending' ORDER BY o.created_at DESC LIMIT 50`).all();
  return { rows, uses, pending, totalCodes: db.prepare("SELECT COUNT(DISTINCT owner_email) n FROM referral_codes").get().n };
}

function userErr(msg) {
  const e = new Error(msg);
  e.userFacing = true;
  return e;
}

function createOrder({ email, name, phone, fulfillment, address, priced, notes, boxId, payMethod }) {
  const id = rid("ord_");
  db.prepare(`INSERT INTO orders (id, created_at, email, name, phone, fulfillment, address, items, subtotal_cents, discount_cents,
      shipping_cents, total_cents, currency, discount_code, notes, box_id, pay_method, credit_cents) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    id, now(), normEmail(email), name || null, phone || null, fulfillment, address ? JSON.stringify(address) : null,
    JSON.stringify(priced.items), priced.subtotal, priced.discount, priced.shipping, priced.total, config.currency,
    priced.discountCode, notes || null, boxId || null, payMethod || null, priced.credit || 0);
  db.prepare("INSERT INTO jobs (kind, payload, created_at) VALUES ('order.placed', ?, ?)").run(JSON.stringify({ orderId: id }), now());
  return getOrder(id);
}

function getOrder(id) {
  if (typeof id !== "string" || !/^ord_[0-9a-f]{16}$/.test(id)) return null;
  const o = db.prepare("SELECT * FROM orders WHERE id = ?").get(id);
  if (!o) return null;
  return { ...o, items: JSON.parse(o.items), address: o.address ? JSON.parse(o.address) : null };
}

/** Short code buyers put in the Zelle / Cash App / Venmo memo, e.g. LB-3F9A1C. */
const payRef = (o) => `LB-${String(o.id).slice(4, 10).toUpperCase()}`;

/**
 * Order lookup for /track. Accepts the order code customers see (LB-3F9A1C), the full ord_ id,
 * or a phone number together with the order email (phone alone would let anyone see a stranger's orders).
 * Returns up to 10 orders, newest first.
 */
function findOrders({ query, email }) {
  const q = String(query || "").trim();
  if (/^ord_[0-9a-f]{16}$/i.test(q)) { const o = getOrder(q.toLowerCase()); return o ? [o] : []; }
  const ref = q.toUpperCase().replace(/\s+/g, "").match(/^(?:LB-?)?([0-9A-F]{6})$/);
  if (ref) {
    return db.prepare("SELECT id FROM orders WHERE id LIKE ? ORDER BY created_at DESC LIMIT 10").all(`ord_${ref[1].toLowerCase()}%`).map((r) => getOrder(r.id));
  }
  const ph = phoneDigits(q);
  if (ph.length !== 10) throw userErr("Enter your order code (like LB-3F9A1C) or the 10-digit phone number you ordered with.");
  const em = normEmail(email);
  if (!isEmail(em)) throw userErr("To look up by phone, also enter the email you used on the order.");
  return db.prepare("SELECT id, phone FROM orders WHERE email = ? ORDER BY created_at DESC").all(em)
    .filter((r) => phoneDigits(r.phone) === ph).slice(0, 10).map((r) => getOrder(r.id));
}

/** Card orders: ant pastes the Stripe payment link here; the order page then shows a Pay button. */
function setPayLink(orderId, raw) {
  const url = String(raw || "").trim();
  if (url && !/^https:\/\/(buy|checkout|pay|invoice)\.stripe\.com\/[\w\-./?=&%#]+$/.test(url)) {
    throw userErr("Paste a Stripe link (https://buy.stripe.com/..., checkout.stripe.com or invoice.stripe.com).");
  }
  db.prepare("UPDATE orders SET pay_link = ? WHERE id = ? AND status = 'pending'").run(url || null, orderId);
  return getOrder(orderId);
}

/**
 * Order lifecycle: pending -> paid -> ready -> fulfilled, or pending -> cancelled.
 * "ready" means ready for pickup / out for delivery; "fulfilled" means handed over / delivered.
 */
const PAID_STATUSES = ["paid", "ready", "fulfilled"];

/** Customer-facing name of an order's current step, worded for how it's being fulfilled. */
function stageLabel(o) {
  const f = o.fulfillment;
  switch (o.status) {
    case "pending": return "Awaiting payment";
    case "paid": return "Paid, preparing your order";
    case "ready": return f === "pickup" ? "Ready for pickup" : f === "delivery" ? "Out for delivery" : "Shipped";
    case "fulfilled": return f === "pickup" ? "Picked up" : "Delivered";
    case "cancelled": return "Cancelled";
    default: return o.status;
  }
}

/**
 * Admin moves a paid order between paid, ready and fulfilled (forward, or back to undo a mis-click).
 * Unpaid or cancelled orders are left alone. Returns the order, or null if nothing changed.
 */
function setStage(orderId, stage) {
  if (!PAID_STATUSES.includes(stage)) throw userErr("Unknown order stage.");
  const r = db.prepare(`UPDATE orders SET status = ?,
      ready_at = CASE WHEN ? = 'paid' THEN NULL WHEN ready_at IS NULL THEN ? ELSE ready_at END,
      fulfilled_at = CASE WHEN ? = 'fulfilled' THEN COALESCE(fulfilled_at, ?) ELSE NULL END
    WHERE id = ? AND status IN ('paid','ready','fulfilled')`).run(stage, stage, now(), stage, now(), orderId);
  return r.changes ? getOrder(orderId) : null;
}

function cancelOrder(orderId) {
  db.prepare("UPDATE orders SET status = 'cancelled' WHERE id = ? AND status = 'pending'").run(orderId);
  return getOrder(orderId);
}

/**
 * Marks an order paid after ant confirms the money arrived (admin "Mark paid").
 * Idempotent: a second call changes nothing and returns { already: true }.
 * amountCents defaults to the order total; less than the total is refused.
 */
function markPaid({ orderId, txid, amountCents, paidAt }) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const o = orderId ? db.prepare("SELECT * FROM orders WHERE id = ?").get(orderId) : null;
    if (!o) { db.exec("ROLLBACK"); return { found: false }; }
    if (o.status !== "pending") { db.exec("ROLLBACK"); return { found: true, already: true, order: o }; }
    if (amountCents == null) amountCents = o.total_cents;
    if (!Number.isInteger(amountCents) || amountCents < o.total_cents) { db.exec("ROLLBACK"); return { found: true, mismatch: "amount" }; }

    // One referral code per customer: reuse theirs if they already have one.
    let ref = referralCodeFor(o.email);
    if (!ref) {
      ref = newReferralCode(o.name);
      db.prepare("INSERT INTO referral_codes (code, owner_email, owner_order, created_at) VALUES (?,?,?,?)").run(ref, o.email, o.id, now());
    }
    db.prepare("UPDATE orders SET status='paid', txid=?, paid_amount_cents=?, paid_at=?, referral_code=? WHERE id=?")
      .run(txid || null, amountCents, paidAt || now(), ref, o.id);
    if (o.discount_code) {
      db.prepare("UPDATE subscribers SET used_order = ? WHERE code = ? AND used_order IS NULL").run(o.id, o.discount_code);
      if (isReferralCode(o.discount_code)) {
        db.prepare("INSERT OR IGNORE INTO referral_uses (code, order_id, credit_cents) VALUES (?,?,?)").run(o.discount_code, o.id, config.discounts.referralCreditCents);
      }
    }
    if (o.box_id) {
      db.prepare("UPDATE boxes SET status = CASE WHEN status = 'cancelled' THEN status ELSE 'active' END, months_paid = months_paid + 1, last_paid_at = ? WHERE id = ?").run(now(), o.box_id);
    }
    db.prepare("INSERT INTO jobs (kind, payload, created_at) VALUES ('order.paid', ?, ?)").run(JSON.stringify({ orderId: o.id }), now());
    db.exec("COMMIT");
    return { found: true, paid: true, order: getOrder(o.id) };
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

// Background worker: fulfillment/notification jobs run off the webhook's request path.
// New-order alerts go to every configured channel (lib/notify.js). A channel that fails is retried with backoff
// (30s, 1m, 2m, 4m ... about 8 tries) instead of being dropped, and channels that already got it aren't re-sent.
// If the order is still unpaid ALERT_REMINDER_MIN minutes later (default 20, 0 = off), one reminder goes out too.
const RETRY_DELAYS = [30, 60, 120, 240, 480, 900, 1800, 3600];
const reminderMin = () => {
  const v = Number(process.env.ALERT_REMINDER_MIN ?? 20);
  return Number.isFinite(v) && v > 0 ? v : 0;
};
const addJob = (kind, payload) => db.prepare("INSERT INTO jobs (kind, payload, created_at) VALUES (?, ?, ?)").run(kind, JSON.stringify(payload), now());

async function deliver(j, p, msg) {
  const r = await notify.sendAll(msg, p.sent || []);
  p.sent = [...(p.sent || []), ...r.sent];
  const failed = Object.keys(r.failed);
  if (!failed.length) return true;
  p.tries = (p.tries || 0) + 1;
  const giveUp = p.tries > RETRY_DELAYS.length;
  console.error(`[notify] ${j.kind} ${p.orderId} failed on ${failed.map((k) => `${k} (${r.failed[k]})`).join(", ")}; ${giveUp ? "giving up" : `retry ${p.tries} in ${RETRY_DELAYS[p.tries - 1]}s`}`);
  if (giveUp) return true;
  p.nextAt = Date.now() + RETRY_DELAYS[p.tries - 1] * 1000;
  return false;
}

const pacificDate = (iso) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(iso));
function paidRecord(o) {
  const c = (n) => Math.round(n) / 100;
  return {
    ref: payRef(o), id: o.id, date: pacificDate(o.paid_at || o.created_at), placed: pacificDate(o.created_at),
    customer: o.name || null, email: o.email, phone: o.phone || null, payMethod: o.pay_method, paidVia: String(o.txid || "").startsWith("railbed:") ? "railbed" : String(o.txid || "").startsWith("auto:") ? "auto" : "manual",
    fulfillment: o.fulfillment, subtotal: c(o.subtotal_cents), discount: c(o.discount_cents || 0), discountCode: o.discount_code || null, credit: c(o.credit_cents || 0),
    shipping: c(o.shipping_cents || 0), total: c(o.total_cents), notes: o.notes || null,
    items: o.items.map((i) => ({ sku: i.sku, name: i.name, qty: i.qty, lineTotal: c(i.totalCents), listUnit: c(i.listUnitCents) })),
  };
}
const queueAlert = (msg) => addJob("alert", { msg });

async function runJob(j, p) {
  const o = p.orderId ? getOrder(p.orderId) : null;
  if (j.kind === "order.paid") {
    if (o) {
      console.log(`[orders] PAID ${o.id} ${o.email} $${(o.total_cents / 100).toFixed(2)} via ${o.fulfillment} ref=${o.txid}`);
      // One JSON line per paid order, read by the nightly tracker log job (Railway logs). Keep the format stable.
      console.log(`[orders] PAID_JSON ${JSON.stringify(paidRecord(o))}`);
    }
    return true;
  }
  if (j.kind === "alert") return deliver(j, p, { ...p.msg, click: `${config.siteUrl}/admin` });
  if (j.kind === "order.placed") {
    if (!o) return true;
    if (!p.logged) {
      console.log(`[orders] NEW ${o.id} (${payRef(o)}) ${o.email} ${o.phone || ""} $${(o.total_cents / 100).toFixed(2)} pay=${o.pay_method} ${o.fulfillment}`);
      p.logged = true;
      const renewal = o.box_id && (db.prepare("SELECT months_paid FROM boxes WHERE id = ?").get(o.box_id)?.months_paid || 0) > 0;
      if (reminderMin() && !renewal) addJob("order.reminder", { orderId: o.id, nextAt: Date.now() + reminderMin() * 60_000 });
    }
    return deliver(j, p, { ...notify.orderMessage(o, payRef(o)), click: `${config.siteUrl}/admin` });
  }
  if (j.kind === "order.reminder") {
    if (!o || o.status !== "pending") return true;
    return deliver(j, p, { ...notify.reminderMessage(o, payRef(o), reminderMin() || 20), click: `${config.siteUrl}/admin` });
  }
  return true;
}

let workerBusy = false;
function startWorker() {
  const tick = async () => {
    if (workerBusy) return;
    workerBusy = true;
    try {
      const jobs = db.prepare("SELECT * FROM jobs WHERE done_at IS NULL ORDER BY id LIMIT 200").all();
      for (const j of jobs) {
        let p;
        try { p = JSON.parse(j.payload); } catch { p = {}; }
        if (p.nextAt && p.nextAt > Date.now()) continue;
        try {
          const done = await runJob(j, p);
          db.prepare("UPDATE jobs SET payload = ?, done_at = ? WHERE id = ?").run(JSON.stringify(p), done ? now() : null, j.id);
        } catch (e) {
          console.error("[worker] job failed", j.id, e.message);
          db.prepare("UPDATE jobs SET done_at = ? WHERE id = ?").run(now(), j.id);
        }
      }
    } finally {
      workerBusy = false;
    }
  };
  const t = setInterval(tick, 5000);
  t.unref();
  return tick;
}

function subscribe(email) {
  const em = normEmail(email);
  if (!isEmail(em)) throw userErr("Enter a valid email address.");
  const existing = db.prepare("SELECT * FROM subscribers WHERE email = ?").get(em);
  if (existing) return existing;
  const c = code("WELCOME");
  db.prepare("INSERT INTO subscribers (email, code, created_at) VALUES (?,?,?)").run(em, c, now());
  return { email: em, code: c };
}

module.exports = { creditSummary, creditBalance, referralReport, referralCodeFor, PAID_STATUSES, stageLabel, setStage, priceBox, createBox, getBox, createBoxRenewal, priceCart, createOrder, getOrder, setPayLink, cancelOrder, payRef, findOrders, phoneDigits, markPaid, startWorker, queueAlert, paidRecord, subscribe, userErr, isEmail, normEmail };
