# LB Aminos on WordPress

Two pieces, both uploaded from the WordPress dashboard:

- **lb-aminos-theme.zip**: the look (brand colors, fonts, homepage, product pages, 21+ entry screen, footer disclaimers).
- **lb-aminos-store-plugin.zip**: the shop setup. One button adds all 15 compounds with photos, prices and research details, the info and policy pages, pickup / delivery / shipping, bulk pricing and BOGO, Zelle / Venmo / Cash App and card-link payments, and the required "21+ and research only" checkbox at checkout.

The plugin also installs **WooCommerce** (WordPress's free shopping cart) for you, so there's nothing extra to download.

## Install (about 5 minutes)

1. Log in to your WordPress dashboard (yoursite.com/wp-admin).
2. **Plugins → Add New → Upload Plugin** → choose `lb-aminos-store-plugin.zip` → Install → Activate.
3. **Appearance → Themes → Add New → Upload Theme** → choose `lb-aminos-theme.zip` → Install → Activate.
4. Click **LB Aminos** in the left menu → **Install WooCommerce and set up my store**. Wait about a minute. Done.

If your host blocks the automatic install, the page tells you. Then do it by hand: Plugins → Add New → search **WooCommerce** → Install → Activate, come back to LB Aminos and click **Set up my store**.

## Everyday tasks

- **Change a price or mark something out of stock:** Products → click the product → Price / Inventory → Update.
- **Add a lab report (COA):** Media → Add New → upload the PDF → copy its link. Open the product, paste the link into "Lab report (COA) link" in the Research details box → Update.
- **New order comes in:** WooCommerce → Orders. It shows as **On hold** until you're paid. Each order has a memo code (LB-000123) the customer puts on their Zelle / Venmo / Cash App payment.
  - Card orders: open the order, paste a Stripe payment link in the "LB Aminos payment" box → Update. The customer gets it by email automatically.
  - When the money arrives, set the status to **Processing**. When it's picked up, delivered or shipped, set it to **Completed**.
- **Change your Zelle / Venmo / Cash App, phone, pickup hours, delivery prices, BOGO or bulk pricing:** LB Aminos in the left menu.
- **Phone alerts for new orders:** LB Aminos → section 5. Paste the same ntfy topic your current site uses (and/or a Telegram bot token + chat ID), Save, then click "Send a test alert".
- **First-order discount:** FIRST10 (10% off, once per customer) is created by setup. Manage it under Marketing → Coupons.
- **Lab reports:** hidden until you tick "Show lab reports" in LB Aminos, same as lbaminos.com today.
- **Delivery area:** ZIP codes starting 907 and 908 (Long Beach and neighboring cities) get same-day delivery at checkout. Change it under WooCommerce → Settings → Shipping.

## Notes

- Policy pages (terms, privacy, research-use) are template text; have a lawyer look before you rely on them.
- Running "Set up my store" again updates products from the built-in list but won't overwrite pages you've edited.
- Pickup hours default to "Every day, anytime, just text first", like the current site.
- Use a normal WordPress host (MySQL database). Tested on WordPress 7.1.5 + WooCommerce 11.3.1.
