// New-order alerts, sent to every channel that is set up, so one flaky app can't make you miss an order.
//   ntfy     NTFY_TOPIC (+ optional NTFY_SERVER). Free phone push, no account. Sent at "urgent" priority.
//   Telegram TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID. Make a bot with @BotFather, send it any message,
//            then open https://api.telegram.org/bot<token>/getUpdates to find your chat id.
//   Email    RESEND_API_KEY + ALERT_EMAIL_TO (+ optional ALERT_EMAIL_FROM). Free Resend account (resend.com).
//            Without a verified domain, Resend only delivers to the email you signed up with, which is fine here.
// Channels with no settings are skipped. The worker in orders.js retries any channel that fails.
const config = require("./config");

const money = (c) => `$${(c / 100).toFixed(2)}`;
const env = (k) => (process.env[k] || "").trim();

function orderMessage(o, ref) {
  const pay = config.payments.methods[o.pay_method]?.label || o.pay_method || "?";
  const lines = o.items.map((i) => `• ${i.name} × ${i.qty}`).join("\n");
  const a = o.address || {};
  const where = o.fulfillment === "ship" || o.fulfillment === "delivery"
    ? `${o.fulfillment === "ship" ? "Ship" : "Deliver"} to ${[a.line1, a.city, a.zip].filter(Boolean).join(", ")}`
    : "Local pickup";
  return {
    title: `New order! ${money(o.total_cents)} · ${pay}`,
    body: [
      `${ref}${o.notes ? ` (${o.notes})` : ""}`,
      lines,
      `Total ${money(o.total_cents)} · pay by ${pay}`,
      where,
      [o.name, o.phone, o.email].filter(Boolean).join(" · "),
      o.pay_method === "card" ? "Next: send them a Stripe link from /admin." : `Next: watch for ${pay} with memo ${ref}.`,
    ].join("\n"),
  };
}

function reminderMessage(o, ref, minutes) {
  const pay = config.payments.methods[o.pay_method]?.label || o.pay_method || "?";
  return {
    title: `Still waiting: ${ref} · ${money(o.total_cents)}`,
    body: [
      `Order ${ref} from ${o.name || o.email} is still unpaid after ${minutes} min.`,
      `Pay by ${pay}${o.phone ? ` · ${o.phone}` : ""}`,
      o.pay_method === "card" && !o.pay_link ? "No Stripe link sent yet." : `Check ${pay} for memo ${ref}, then Mark paid in /admin.`,
    ].join("\n"),
  };
}

const post = async (url, headers, body) => {
  const r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
};

const channels = {
  ntfy: {
    ready: () => !!env("NTFY_TOPIC"),
    // JSON publish (POST to the server root with the topic in the body) keeps emoji and non-ASCII titles intact.
    send: ({ title, body, click }) => post(`${(env("NTFY_SERVER") || "https://ntfy.sh").replace(/\/+$/, "")}/`, {},
      { topic: env("NTFY_TOPIC"), title, message: body, priority: 5, tags: ["moneybag"], ...(click ? { click } : {}) }),
  },
  telegram: {
    ready: () => !!(env("TELEGRAM_BOT_TOKEN") && env("TELEGRAM_CHAT_ID")),
    send: ({ title, body, click }) => post(`${env("TELEGRAM_API") || "https://api.telegram.org"}/bot${env("TELEGRAM_BOT_TOKEN")}/sendMessage`, {},
      { chat_id: env("TELEGRAM_CHAT_ID"), text: `${title}\n\n${body}${click ? `\n\n${click}` : ""}`, disable_web_page_preview: true }),
  },
  email: {
    ready: () => !!(env("RESEND_API_KEY") && env("ALERT_EMAIL_TO")),
    send: ({ title, body, click }) => post(`${env("RESEND_API") || "https://api.resend.com"}/emails`, { Authorization: `Bearer ${env("RESEND_API_KEY")}` },
      { from: env("ALERT_EMAIL_FROM") || "LB Aminos alerts <onboarding@resend.dev>", to: env("ALERT_EMAIL_TO").split(",").map((s) => s.trim()).filter(Boolean),
        subject: title, text: `${body}${click ? `\n\n${click}` : ""}` }),
  },
};

const configured = () => Object.keys(channels).filter((k) => channels[k].ready());

// Sends to every configured channel not in `skip`. Returns { sent: [names], failed: { name: error } }.
async function sendAll(msg, skip = []) {
  const names = configured().filter((n) => !skip.includes(n));
  const res = await Promise.allSettled(names.map((n) => channels[n].send(msg)));
  const out = { sent: [], failed: {} };
  res.forEach((r, i) => (r.status === "fulfilled" ? out.sent.push(names[i]) : (out.failed[names[i]] = r.reason?.message || String(r.reason))));
  return out;
}

// Kept for older callers: ntfy only.
async function push(msg) {
  if (!channels.ntfy.ready()) return false;
  await channels.ntfy.send(msg);
  return true;
}

module.exports = { orderMessage, reminderMessage, sendAll, configured, push };
