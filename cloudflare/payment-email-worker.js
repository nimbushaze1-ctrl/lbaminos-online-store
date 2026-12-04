// Cloudflare Email Worker: passes payment receipt emails to the store so it can mark orders paid.
// Paste this into a new Worker in the Cloudflare dashboard (no build step, no packages), then:
//   Settings > Variables: STORE_URL = https://lbaminos.com, INBOUND_EMAIL_SECRET = same value as in Railway (as a Secret).
//   Email > Email Routing > Routing rules: send payments@lbaminos.com to this Worker.
// The store checks each email's DKIM signature itself, so a forged receipt can't mark anything paid.
export default {
  async email(message, env) {
    const raw = await new Response(message.raw).arrayBuffer();
    const r = await fetch(`${env.STORE_URL.replace(/\/+$/, "")}/api/inbound/payment-email`, {
      method: "POST",
      headers: { "Content-Type": "message/rfc822", Authorization: `Bearer ${env.INBOUND_EMAIL_SECRET}` },
      body: raw,
    });
    // A failure makes Cloudflare bounce the email, so Gmail keeps the original and you'd see a bounce notice.
    if (!r.ok && r.status >= 500) throw new Error(`store returned ${r.status}`);
  },
};
