// LB Aminos storefront script. No payment data is handled here: checkout posts the cart
// (SKUs + quantities + chosen payment method) to /api/checkout, then shows the order page with payment instructions.
(() => {
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const store = {
    get(k, d) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
  };
  const money = (c) => `$${(c / 100).toFixed(2)}`;
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

  // ---- 21+ / research-use gate ----
  const gate = $("[data-gate]");
  if (gate && !store.get("lb_gate", false)) {
    gate.hidden = false;
    document.body.classList.add("locked");
    $("[data-gate-yes]").addEventListener("click", () => { store.set("lb_gate", true); gate.hidden = true; document.body.classList.remove("locked"); });
  }

  // ---- mobile menu ----
  const mb = $("[data-menu]");
  if (mb) mb.addEventListener("click", () => { const n = $("#mnav"); n.hidden = !n.hidden; mb.setAttribute("aria-expanded", String(!n.hidden)); });

  // ---- toast ----
  let tt;
  const toast = (msg) => { const t = $("[data-toast]"); t.textContent = msg; t.hidden = false; clearTimeout(tt); tt = setTimeout(() => (t.hidden = true), 2600); };

  // ---- cart (sku -> qty) ----
  const cart = () => store.get("lb_cart", {});
  const saveCart = (c) => { store.set("lb_cart", c); renderCount(); };
  const add = (sku, q = 1) => { const c = cart(); c[sku] = Math.min(50, (c[sku] || 0) + q); saveCart(c); toast("Added to cart"); };
  function renderCount() { const n = Object.values(cart()).reduce((a, b) => a + b, 0); $$("[data-cart-count]").forEach((el) => { el.textContent = n; el.classList.toggle("on", n > 0); }); }
  renderCount();

  document.addEventListener("click", (e) => {
    const b = e.target.closest("[data-add]");
    if (b) add(b.dataset.add, 1);
  });

  // ---- product page ----
  const buy = $("[data-buy]");
  if (buy) {
    const qty = $("input[name=quantity]", buy);
    let unit = Number(buy.dataset.unit), mg = Number(buy.dataset.mg) || 0;
    const unitType = buy.dataset.unitType || "vial";
    let steps = [0, 10, 20, 30];
    fetch("/api/catalog").then((r) => r.json()).then((d) => { if (d.multi) steps = d.multi.steps; update(); }).catch(() => {});
    // Mirrors lib/catalog.js linePrice (display only; the server re-prices at checkout).
    const linePrice = (price, q) => {
      let total = 0;
      for (let n = 1; n <= q; n++) total += Math.round((price * (100 - steps[Math.min(n, steps.length) - 1])) / 100);
      const saved = price * q - total;
      return { total, saved, label: saved ? `Save ${money(saved)}` : "Full price" };
    };
    const update = () => {
      const q = Math.max(1, Math.min(50, parseInt(qty.value, 10) || 1));
      const lp = linePrice(unit, q);
      const u = Math.round(lp.total / q);
      $("[data-price]").textContent = money(lp.total);
      $("[data-permg]").textContent = [q > 1 ? `${money(u)}/${unitType}, you save ${money(lp.saved)}` : "", mg ? `${money(u / mg)}/mg` : ""].filter(Boolean).join(" · ");
      const tiersDesc = $$("[data-tier]").map((el) => Number(el.dataset.tier)).sort((a, b) => b - a);
      const active = tiersDesc.find((m) => q >= m);
      $$("[data-tier]").forEach((el) => {
        const m = Number(el.dataset.tier);
        el.classList.toggle("on", m === active);
        const x = linePrice(unit, m);
        const tu = $("[data-tier-unit]", el); if (tu) tu.textContent = `${money(x.total)} total`;
        const tl = $("[data-tier-label]", el); if (tl) tl.textContent = x.label;
      });
    };
    $$("[data-variant]").forEach((b) => b.addEventListener("click", () => {
      $$("[data-variant]").forEach((x) => { x.classList.toggle("on", x === b); x.setAttribute("aria-checked", String(x === b)); });
      unit = Number(b.dataset.unit); mg = Number(b.dataset.mg) || 0;
      buy.dataset.sku = b.dataset.variant;
      buy.querySelector("input[name=sku]").value = b.dataset.variant;
      const lbl = $("[data-size-label]"); if (lbl) lbl.textContent = b.dataset.size;
      const photoNote = $("[data-pdp-photo-note]");
      if (photoNote) photoNote.textContent = b.dataset.size === "10 mg kit"
        ? "10 mg kit pictured; select your preferred size."
        : `10 mg kit pictured; your order includes the selected ${b.dataset.size}.`;
      const textOrder = $("[data-sms-product]");
      if (textOrder) {
        const smsBase = textOrder.getAttribute("href").split("?")[0];
        textOrder.href = smsBase + "?&body=" + encodeURIComponent(
          `Hi LB Aminos, I'd like to order ${textOrder.dataset.smsProduct} ${b.dataset.size}. Pickup or delivery:`);
      }
      const image = $("[data-pdp-img]");
      if (image && b.dataset.img) {
        image.src = b.dataset.img;
        image.alt = b.dataset.imgAlt;
      }
      $$("[data-needs-stock]", buy).forEach((x) => (x.disabled = b.dataset.stock !== "1"));
      let hasBadge = false;
      $$("[data-coa-sku]").forEach((x) => { const on = x.dataset.coaSku === b.dataset.variant; x.hidden = !on; hasBadge = hasBadge || on; });
      const noBadge = $("[data-coa-none]"); if (noBadge) noBadge.hidden = hasBadge;
      update();
    }));
    $$("[data-step]", buy).forEach((b) => b.addEventListener("click", () => { qty.value = Math.max(1, Math.min(50, (parseInt(qty.value, 10) || 1) + Number(b.dataset.step))); update(); }));
    $$("[data-tier]").forEach((b) => b.addEventListener("click", () => { qty.value = b.dataset.tier; update(); }));
    qty.addEventListener("input", update);
    $("[data-add-qty]", buy).addEventListener("click", () => add(buy.dataset.sku, Math.max(1, parseInt(qty.value, 10) || 1)));
    update();
  }

  // ---- cart page ----
  const lines = $("[data-cart-lines]");
  if (lines) {
    const params = new URLSearchParams(location.search);
    let catalog = null;
    const form = $("[data-checkout]");
    const msg = $("[data-msg]", form);

    fetch("/api/catalog").then((r) => r.json()).then((d) => {
      catalog = d;
      if (params.get("add")) {
        const p = d.products.find((x) => x.slug === params.get("add"));
        const v = p && (p.variants.find((x) => x.sku === params.get("sku") && x.inStock) || p.variants.find((x) => x.inStock) || p.variants[0]);
        if (v) { const c = cart(); c[v.sku] = Math.min(50, Math.max(1, parseInt(params.get("qty"), 10) || 1)); saveCart(c); }
        history.replaceState(null, "", "/cart");
      }
      if (params.get("cancelled")) msg.textContent = "Payment was cancelled. Your cart is still here.";
      draw();
    });

    const variant = (sku) => { for (const p of catalog.products) for (const v of p.variants) if (v.sku === sku) return { p, v }; return null; };
    const items = () => Object.entries(cart()).filter(([sku]) => variant(sku)).map(([sku, quantity]) => ({ sku, quantity }));

    // "Text this order": keep the sms: link's body in sync with the cart and the chosen options.
    const smsLink = $("[data-sms]");
    const fname = { pickup: "Pickup", delivery: "Local delivery", ship: "Shipping" };
    function updateSms(q) {
      if (!smsLink) return;
      const f = fd();
      const lines_ = Object.entries(cart()).map(([sku, n]) => { const x = variant(sku); return x ? `- ${x.p.name} ${x.v.size} x ${n}` : null; }).filter(Boolean);
      if (!lines_.length) { smsLink.href = `sms:${smsLink.dataset.smsNum}`; return; }
      const addr = f.fulfillment !== "pickup" && f.line1 ? ` to ${[f.line1, f.city, f.zip].filter(Boolean).join(", ")}` : "";
      const body = ["Hi LB Aminos, I'd like to order:", ...lines_,
        q ? `Est. total: ${money(q.total)}${q.discountCode ? ` (code ${q.discountCode})` : ""}` : (f.discount_code ? `Code: ${f.discount_code.trim().toUpperCase()}` : ""),
        `${fname[f.fulfillment] || "Pickup"}${addr}`,
        f.name ? `Name: ${f.name}` : "",
        "For research use only. I'm 21+."].filter(Boolean).join("\n");
      smsLink.href = `sms:${smsLink.dataset.smsNum}?&body=${encodeURIComponent(body)}`;
    }

    function draw() {
      const c = cart();
      const rows = Object.entries(c).map(([sku, q]) => {
        const x = variant(sku);
        if (!x) return "";
        return `<div class="line" style="--pc:${x.p.color}"><img src="${x.p.img}" alt="" width="60" height="128"><div><b><a href="/product/${x.p.slug}">${esc(x.p.name)}</a></b> <span class="muted">${esc(x.v.size)}</span><div class="qty small"><button type="button" data-q="${sku}" data-d="-1" aria-label="Fewer">−</button><span class="mono">${q}</span><button type="button" data-q="${sku}" data-d="1" aria-label="More">+</button><button type="button" class="link" data-rm="${sku}">Remove</button></div></div><div class="mono" data-line="${sku}"></div></div>`;
      }).join("");
      lines.innerHTML = rows || `<p class="muted">Your cart is empty. <a href="/shop">Browse the catalog</a>.</p>`;
      quote();
    }

    lines.addEventListener("click", (e) => {
      const c = cart();
      const q = e.target.closest("[data-q]"), rm = e.target.closest("[data-rm]");
      if (q) { c[q.dataset.q] = Math.max(1, Math.min(50, (c[q.dataset.q] || 1) + Number(q.dataset.d))); saveCart(c); draw(); }
      if (rm) { delete c[rm.dataset.rm]; saveCart(c); draw(); }
    });

    const fd = () => Object.fromEntries(new FormData(form));
    function toggleAddr() { const f = fd().fulfillment; $("[data-addr]").hidden = f === "pickup"; }
    form.addEventListener("change", (e) => { toggleAddr(); if (["fulfillment", "email", "phone"].includes(e.target.name)) quote(); else updateSms(lastQuote); });
    $("[data-apply]").addEventListener("click", () => quote(true));
    toggleAddr();

    let qseq = 0, lastQuote = null;
    async function quote(explicit) {
      const its = items();
      const tot = $("[data-totals]");
      lastQuote = null; updateSms(null);
      if (!its.length) { tot.innerHTML = ""; return; }
      const f = fd();
      const seq = ++qseq;
      const r = await fetch("/api/quote", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ items: its, fulfillment: f.fulfillment, discount_code: f.discount_code, email: f.email, phone: f.phone }) });
      const d = await r.json();
      if (seq !== qseq) return;
      if (!r.ok) { msg.textContent = d.error; if (f.discount_code) { /* show totals without the code */ } return; }
      msg.textContent = explicit && d.discountCode ? `${d.discountLabel} applied.` : "";
      lastQuote = d; updateSms(d);
      for (const i of d.items) { const el = $(`[data-line="${i.sku}"]`); if (el) el.innerHTML = `${i.totalCents < i.listUnitCents * i.qty ? `<s class="muted">${money(i.listUnitCents * i.qty)}</s> ` : ""}${money(i.totalCents)}${i.label ? `<br><span class="pill pill-ok">${esc(i.label)}</span>` : ""}`; }
      tot.innerHTML = `${d.multiSavings ? `<dt>Items at full price</dt><dd>${money(d.subtotal + d.multiSavings)}</dd><dt>${esc(d.dealLabel || "Savings")}</dt><dd class="save">−${money(d.multiSavings)}</dd>` : ""}<dt>Subtotal</dt><dd>${money(d.subtotal)}</dd>${d.discount ? `<dt>${esc(d.discountLabel)}</dt><dd>−${money(d.discount)}</dd>` : ""}${d.credit ? `<dt>Your referral credit</dt><dd class="save">−${money(d.credit)}</dd>` : ""}<dt>${f.fulfillment === "ship" ? "Shipping" : f.fulfillment === "delivery" ? "Delivery" : "Pickup"}</dt><dd>${d.shipping ? money(d.shipping) : "Free"}</dd><dt class="t">Total</dt><dd class="t">${money(d.total)}</dd>`;
    }

    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const f = fd();
      if (!items().length) return (msg.textContent = "Your cart is empty.");
      if (!f.email) return (msg.textContent = "Enter your email.");
      if (!f.phone) return (msg.textContent = "Enter your phone number so we can text you about pickup or delivery.");
      if (!f.attest) return (msg.textContent = "Please confirm the research-use and 21+ statement.");
      const btn = $("button[type=submit]", form);
      if (!f.pay_method) return (msg.textContent = "Choose how you'd like to pay.");
      btn.disabled = true; msg.textContent = "Placing your order…";
      try {
        const r = await fetch("/api/checkout", {
          method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify({ items: items(), email: f.email, name: f.name, phone: f.phone, fulfillment: f.fulfillment, discount_code: f.discount_code, attest: true, pay_method: f.pay_method,
            address: { line1: f.line1, line2: f.line2, city: f.city, state: f.state, zip: f.zip } }),
        });
        const d = await r.json();
        if (!r.ok || !d.url) throw new Error(d.error || "Checkout failed.");
        store.set("lb_last_order", d.order_id);
        location.href = d.url; // order page with payment instructions
      } catch (err) { msg.textContent = err.message; btn.disabled = false; }
    });
  }

  // ---- Lab Box builder ----
  const bxForm = $("[data-bx-form]");
  if (bxForm) {
    let cat = null;
    let box = store.get("lb_box", []);
    const msg = $("[data-msg]", bxForm);
    const submit = $("[data-bx-submit]");
    fetch("/api/catalog").then((r) => r.json()).then((d) => {
      cat = d;
      box = box.filter((sku) => find(sku)?.v.inStock).slice(0, d.box.slots);
      if (new URLSearchParams(location.search).get("cancelled")) msg.textContent = "Payment was cancelled. Your box is saved.";
      draw();
    });
    const find = (sku) => { if (!cat) return null; for (const p of cat.products) for (const v of p.variants) if (v.sku === sku) return { p, v }; return null; };
    const boxPrice = (v) => Math.round((v.priceCents * (100 - cat.box.pct)) / 100);

    $$("[data-bx-product]").forEach((card) => {
      $$("[data-bx-size]", card).forEach((b) => b.addEventListener("click", () => {
        $$("[data-bx-size]", card).forEach((x) => x.classList.toggle("on", x === b));
        const x = find(b.dataset.bxSize); if (!x) return;
        const image = $("[data-bx-img]", card);
        image.src = x.v.img;
        image.alt = `${x.p.name} ${x.v.size} research vial`;
        $("[data-bx-price]", card).textContent = money(boxPrice(x.v));
        $("[data-bx-list]", card).textContent = money(x.v.priceCents);
        $("[data-bx-add]", card).dataset.bxAdd = x.v.sku;
      }));
      $("[data-bx-add]", card).addEventListener("click", (e) => {
        if (!cat) return;
        if (box.length >= cat.box.slots) return toast(`Your box is full. Remove one to swap.`);
        box.push(e.currentTarget.dataset.bxAdd); draw();
      });
    });
    const search = $("[data-bx-search]");
    if (search) search.addEventListener("input", () => { const q = search.value.toLowerCase(); $$("[data-bx-product]").forEach((c) => (c.hidden = q && !c.textContent.toLowerCase().includes(q))); });

    $("[data-bx-slots]").addEventListener("click", (e) => { const b = e.target.closest("[data-bx-rm]"); if (b) { box.splice(Number(b.dataset.bxRm), 1); draw(); } });
    const fd = () => Object.fromEntries(new FormData(bxForm));
    bxForm.addEventListener("change", () => { $("[data-addr]", bxForm).hidden = fd().fulfillment === "pickup"; });

    function draw() {
      store.set("lb_box", box);
      const slots = cat.box.slots;
      $("[data-bx-count]").textContent = `${box.length} of ${slots} selected`;
      $("[data-bx-slots]").innerHTML = Array.from({ length: slots }, (_, i) => {
        const x = box[i] && find(box[i]);
        return x ? `<li style="--pc:${x.p.color}"><span>${i + 1}</span><div><b>${esc(x.p.name)}</b> <em>${esc(x.v.size)}</em></div><b class="mono">${money(boxPrice(x.v))}</b><button type="button" class="link" data-bx-rm="${i}" aria-label="Remove">×</button></li>`
          : `<li class="empty"><span>${i + 1}</span><em>${i === box.length ? "Select your next compound" : "Empty slot"}</em></li>`;
      }).join("");
      const full = box.length === slots;
      $("[data-bx-checkout]").hidden = !full;
      submit.disabled = !full || !cat.checkoutEnabled;
      submit.textContent = full ? "Start my Lab Box" : `Add ${slots - box.length} more compound${slots - box.length === 1 ? "" : "s"} to start`;
      const list = box.reduce((a, s) => a + (find(s)?.v.priceCents || 0), 0);
      const tot = box.reduce((a, s) => a + (find(s) ? boxPrice(find(s).v) : 0), 0);
      const w = cat.boxBundle;
      $("[data-bx-totals]").innerHTML = box.length ? `<dt>List price</dt><dd><s>${money(list)}</s></dd><dt>Lab Box ${cat.box.pct}% off</dt><dd>−${money(list - tot)}</dd>${w ? `<dt>${esc(w.name)}</dt><dd>Free</dd>` : ""}<dt>Delivery</dt><dd>Free</dd><dt class="t">Per month</dt><dd class="t">${money(tot)}</dd>` : "";
    }

    bxForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      const f = fd();
      if (!f.email) return (msg.textContent = "Enter your email.");
      if (!f.box_terms || !f.attest) return (msg.textContent = "Please confirm both statements.");
      if (!f.pay_method) return (msg.textContent = "Choose how you'd like to pay.");
      submit.disabled = true; msg.textContent = "Placing your order…";
      try {
        const r = await fetch("/api/checkout", { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify({ box, email: f.email, name: f.name, phone: f.phone, fulfillment: f.fulfillment, attest: true, box_terms: true, pay_method: f.pay_method, address: { line1: f.line1, city: f.city, state: f.state, zip: f.zip } }) });
        const d = await r.json();
        if (!r.ok || !d.url) throw new Error(d.error || "Checkout failed.");
        location.href = d.url;
      } catch (err) { msg.textContent = err.message; submit.disabled = false; }
    });
  }

  // ---- order page: the cart is done once an order exists. While awaiting payment, check every 20s
  // and reload when ant moves it to the next step (paid, ready, delivered), cancels it or adds a card payment link. ----
  const ord = $("[data-order]");
  if (ord) {
    store.set("lb_cart", {}); renderCount();
    const st = ord.dataset.status;
    if (st === "pending" || st === "paid" || st === "ready") {
      const id = ord.dataset.order;
      let link = null, first = true;
      const poll = async () => {
        try {
          const r = await fetch(`/api/order/${id}`, { cache: "no-store" });
          const d = await r.json();
          if ((d.stage || d.status) && (d.stage || d.status) !== st) return location.reload();
          if (first) { link = d.pay_link; first = false; } else if (d.pay_link !== link) return location.reload();
        } catch {}
        setTimeout(poll, 20000);
      };
      poll();
    }
  }

  // ---- generic JSON forms (pickup, contact) ----
  $$("[data-form]").forEach((f) => f.addEventListener("submit", async (e) => {
    e.preventDefault();
    const m = $("[data-msg]", f);
    const r = await fetch(f.dataset.form, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(Object.fromEntries(new FormData(f))) });
    const d = await r.json();
    m.textContent = r.ok ? d.message : d.error;
    if (r.ok) f.reset();
  }));

  // ---- track ----
  // Order code (LB-XXXXXX) looks up directly; a phone number also asks for the order email.
  const tr = $("[data-track]");
  if (tr) {
    const isPhone = (v) => v.replace(/\D/g, "").length >= 10;
    const emailField = $("[data-track-email]", tr);
    const out = $("[data-track-results]");
    const m = $("[data-msg]", tr);
    tr.elements.query.addEventListener("input", () => { emailField.hidden = !isPhone(tr.elements.query.value); });
    tr.addEventListener("submit", async (e) => {
      e.preventDefault();
      const query = tr.elements.query.value.trim(), email = tr.elements.email.value.trim();
      if (isPhone(query) && !email) { emailField.hidden = false; tr.elements.email.focus(); return (m.textContent = "Add the email you used on the order."); }
      m.textContent = "Looking…"; out.innerHTML = "";
      try {
        const r = await fetch("/api/track", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ query, email }) });
        const d = await r.json();
        if (!r.ok) return (m.textContent = d.error);
        if (d.orders.length === 1) return (location.href = d.orders[0].url);
        m.textContent = `${d.orders.length} orders found.`;
        const label = { pending: "Awaiting payment", paid: "Paid", ready: "On its way", fulfilled: "Completed", cancelled: "Cancelled" };
        out.innerHTML = `<ul class="track-list">${d.orders.map((o) => `<li><a href="${esc(o.url)}"><b class="mono">${esc(o.ref)}</b><span>${new Date(o.date).toLocaleDateString()} · ${o.items} item${o.items === 1 ? "" : "s"} · ${money(o.total)}</span><em class="pill">${esc(o.label || label[o.status] || o.status)}</em></a></li>`).join("")}</ul>`;
      } catch { m.textContent = "Lookup failed. Please try again."; }
    });
  }

  // ---- table filter ----
  $$("[data-filter]").forEach((inp) => inp.addEventListener("input", () => {
    const q = inp.value.toLowerCase();
    $$(`${inp.dataset.filter} tr`).forEach((tr) => (tr.hidden = q && !tr.textContent.toLowerCase().includes(q)));
  }));

  // ---- COA Coalition badge fix-up ----
  // The badge renders in a shadow root where the full-width "View COA" button is content-box,
  // so on phones its padding pushes it past the card. Add a small sheet to each badge once it renders.
  const coaHosts = $$("[data-coa]");
  if (coaHosts.length) {
    const COA_FIX = ".cta,.badge{box-sizing:border-box;max-width:100%}.body{min-width:0;flex:1 1 0}.r1,.r2{flex-wrap:wrap}.pill{white-space:normal}";
    let sheet = null;
    try { sheet = new CSSStyleSheet(); sheet.replaceSync(COA_FIX); } catch { sheet = null; }
    const patch = (host) => {
      const root = host.shadowRoot;
      if (!root) return false;
      if (sheet) {
        if (!root.adoptedStyleSheets.includes(sheet)) root.adoptedStyleSheets = [...root.adoptedStyleSheets, sheet];
        return true;
      }
      if (!root.querySelector(".coa,.badge")) return false;
      if (!root.querySelector("style[data-lb-fix]")) {
        const st = document.createElement("style");
        st.dataset.lbFix = "";
        st.textContent = COA_FIX;
        root.appendChild(st);
      }
      return true;
    };
    let tries = 0;
    const tick = () => { if (!coaHosts.map(patch).every(Boolean) && ++tries < 60) setTimeout(tick, 250); };
    tick();
  }
})();
