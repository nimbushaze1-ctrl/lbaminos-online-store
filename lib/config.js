// Store-wide settings. Money is in US cents. Values marked PLACEHOLDER need ant's sign-off.
const env = process.env;
// "$name" / "@name" with exactly one prefix, or "" when unset.
const tag = (v, prefix) => { const t = String(v || "").trim().replace(/^[$@]+/, ""); return t ? prefix + t : ""; };

module.exports = {
  siteUrl: (env.SITE_URL || `http://localhost:${env.PORT || 3000}`).replace(/\/$/, ""),
  currency: "USD",
  checkoutEnabled: env.CHECKOUT_ENABLED === "true",
  brand: {
    name: "LB Aminos",
    city: "Long Beach, CA",
    email: env.CONTACT_EMAIL || "antwest2727@gmail.com",
    phone: env.CONTACT_PHONE || "(310) 810-2013",
  },
  // Local service area and hours shown on the homepage, pickup page and cart (confirmed by ant 2026-11-29:
  // Long Beach and neighboring cities, available any time since ant works from home).
  local: {
    confirmed: true,
    deliveryHeadline: "Same-day delivery in Long Beach",
    deliveryArea: "Long Beach and neighboring cities",
    deliveryCutoff: "Order anytime, 7 days a week",
    deliveryWindow: "Most orders arrive the same day",
    pickupHours: [["Every day", "Anytime, just text first"]],
  },
  telegramUrl: env.TELEGRAM_URL || "https://t.me/lbaminosgroup",
  // Community page channels, in display order. Leave a URL empty to show it as "Coming soon".
  skoolUrl: env.SKOOL_URL || "https://www.skool.com/the-research-desk-2340",
  youtubeUrl: env.YOUTUBE_URL || "",
  tiktokUrl: env.TIKTOK_URL || "",
  fulfillment: {
    // PLACEHOLDER amounts
    pickup: { label: "Local pickup in Long Beach (by appointment)", feeCents: 0 },
    delivery: { label: "Local delivery (Long Beach area)", feeCents: 1000, freeOverCents: 15000 },
    ship: { label: "Shipping, USPS/UPS 2-day (US only)", feeCents: 1500, freeOverCents: 20000 },
  },
  discounts: {
    welcomePct: 10, // first order only (FIRST10 code, plus older per-email WELCOME codes)
    firstOrderCode: String(env.FIRST_ORDER_CODE || "FIRST10").trim().toUpperCase(),
    referralPct: 10, // friend gets 10% off with a referral code
    referralCreditCents: 1000, // referrer earns store credit (tracked in admin)
  },
  minOrderCents: 100,
  // Manual payments: the customer picks a method at checkout and pays after the order is placed.
  // Card = ant sends a Stripe payment link by text/email. Handles come from Railway variables.
  payments: {
    // "railbed" (instant card or crypto checkout) is listed first only when RAILBED_SECRET_KEY and
    // RAILBED_WEBHOOK_SECRET are set; see lib/railbed.js.
    order: [...(env.RAILBED_SECRET_KEY && env.RAILBED_WEBHOOK_SECRET ? ["railbed"] : []), "card", "zelle", "cashapp", "venmo"],
    methods: {
      ...(env.RAILBED_SECRET_KEY && env.RAILBED_WEBHOOK_SECRET ? { railbed: { label: "Card or crypto (instant)", blurb: "Pay now on a secure checkout page. Confirmed automatically." } } : {}),
      card: { label: "Card", blurb: "We text or email you a secure Stripe payment link." },
      zelle: { label: "Zelle", handle: (env.ZELLE_HANDLE || "").trim(), blurb: "Send from your bank app." },
      cashapp: { label: "Cash App", handle: tag(env.CASHAPP_HANDLE, "$"), blurb: "Send to our $cashtag." },
      venmo: { label: "Venmo", handle: tag(env.VENMO_HANDLE, "@"), blurb: "Send to our Venmo." },
    },
    zelleName: (env.ZELLE_NAME || "").trim(), // name the Zelle account shows, so buyers can confirm
    replyHours: Number(env.PAYMENT_REPLY_HOURS || 12),
  },
};
