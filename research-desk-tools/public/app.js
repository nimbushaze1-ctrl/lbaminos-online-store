'use strict';
(() => {
  const $ = s => document.querySelector(s);
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const money = n => n == null || isNaN(n) ? '–' : '$' + (Math.round(n * 100) / 100).toFixed(n < 100 && n % 1 ? 2 : 0);
  let D = null, V = {};

  // ---------- gate ----------
  async function load() {
    const r = await fetch('/api/data', { credentials: 'same-origin' });
    if (r.status === 401) { $('#gate').hidden = false; $('#app').hidden = true; $('#logout').hidden = true; return; }
    D = await r.json();
    V = Object.fromEntries(D.vendors.map(v => [v.id, v]));
    $('#gate').hidden = true; $('#app').hidden = false; $('#logout').hidden = false;
    init();
  }
  $('#gate-form').addEventListener('submit', async e => {
    e.preventDefault();
    $('#gate-err').textContent = '';
    const r = await fetch('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: $('#code').value }) });
    if (r.ok) return load();
    const j = await r.json().catch(() => ({}));
    $('#gate-err').textContent = j.error || 'Something went wrong.';
  });
  $('#logout').addEventListener('click', async () => { await fetch('/api/logout', { method: 'POST' }); location.reload(); });

  // ---------- tabs ----------
  document.querySelectorAll('.tabs button').forEach(b => b.addEventListener('click', () => {
    document.querySelectorAll('.tabs button').forEach(x => x.setAttribute('aria-selected', x === b));
    document.querySelectorAll('.tab').forEach(t => { t.hidden = t.id !== 'tab-' + b.dataset.tab; });
    try { localStorage.setItem('rd-tab', b.dataset.tab); } catch {}
  }));

  // ---------- shared ----------
  const key = o => o.p + '|' + o.s;
  let groups = new Map();
  function init() {
    groups = new Map();
    for (const o of D.offers) { const k = key(o); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(o); }
    for (const g of groups.values()) g.sort((a, b) => a.pv - b.pv);
    const prods = [...new Set(D.offers.map(o => o.p))].sort((a, b) => a.localeCompare(b));
    $('#products').innerHTML = prods.map(p => `<option value="${esc(p)}">`).join('');
    const cats = [...new Set(D.offers.map(o => o.c))].sort();
    $('#cat').innerHTML = '<option value="">All categories</option>' + cats.map(c => `<option>${esc(c)}</option>`).join('');
    const ships = [...new Set(D.vendors.map(v => v.ships).concat(D.offers.map(o => o.f)).filter(Boolean))].sort();
    $('#ship').innerHTML = '<option value="">Ships from: any</option>' + ships.map(c => `<option>${esc(c)}</option>`).join('');
    $('#meta').textContent = `${D.offers.length.toLocaleString()} prices from ${D.vendors.length} vendors · data updated ${D.updated}`;
    renderPrices(); renderOrder(); renderMath();
    let t; try { t = localStorage.getItem('rd-tab'); } catch {}
    if (t) document.querySelector(`.tabs button[data-tab="${t}"]`)?.click();
  }
  const statusTag = v => v && v.status ? `<span class="tag ${v.status === 'Caution' ? 'avoid' : ''}">${esc(v.status)}</span>` : '';
  const contactLink = v => v && v.link ? `<a href="${esc(v.link)}" target="_blank" rel="noopener noreferrer">Contact</a>` : '';

  // ---------- price checker ----------
  let shown = 25;
  function renderPrices() {
    const q = $('#q').value.trim().toLowerCase(), cat = $('#cat').value, ship = $('#ship').value;
    const list = [];
    for (const [k, g] of groups) {
      const o0 = g[0];
      if (cat && o0.c !== cat) continue;
      if (q && !(o0.p.toLowerCase().includes(q) || (o0.p + ' ' + o0.s).toLowerCase().includes(q))) continue;
      const rows = ship ? g.filter(o => o.f === ship) : g;
      if (rows.length) list.push([k, rows]);
    }
    const rank = r => { const n = r[1][0].p.toLowerCase(); return !q ? 0 : n === q ? 0 : n.startsWith(q + ' ') || n.startsWith(q) ? 1 : 2; };
    list.sort((a, b) => rank(a) - rank(b) || a[1][0].p.localeCompare(b[1][0].p) || parseFloat(a[1][0].s) - parseFloat(b[1][0].s) || a[0].localeCompare(b[0], undefined, { numeric: true }));
    if (!list.length) { $('#results').innerHTML = '<p class="muted">No matches. Try a shorter search.</p>'; return; }
    $('#results').innerHTML = list.slice(0, shown).map(([, rows]) => {
      const o0 = rows[0];
      return `<div class="group"><div class="ghead"><b>${esc(o0.p)} · ${esc(o0.s)}</b><span>${rows.length} offer${rows.length > 1 ? 's' : ''} · from <span class="best">${money(o0.pv)}/vial</span></span></div>
      <table><thead><tr><th>Vendor</th><th>Per vial</th><th class="hide-sm">Price</th><th class="hide-sm">Ships from</th><th class="hide-sm">Date</th><th></th></tr></thead><tbody>
      ${rows.slice(0, 12).map(o => { const v = V[o.v]; return `<tr><td>${esc(v ? v.name : o.v)} ${statusTag(v)}${o.n ? `<div class="miss">${esc(o.n)}</div>` : ''}</td><td class="num">${money(o.pv)}</td><td class="hide-sm">${money(o.price)}${o.q > 1 ? ` / ${o.q} vials` : ''}</td><td class="hide-sm">${esc(o.f || (v && v.ships) || '')}</td><td class="hide-sm">${esc(o.d || '')}</td><td>${contactLink(v)}</td></tr>`; }).join('')}
      </tbody></table>${rows.length > 12 ? `<p class="muted small pad">+${rows.length - 12} more, filter by ships-from to narrow.</p>` : ''}</div>`;
    }).join('') + (list.length > shown ? `<button class="ghost more" id="more">Show more (${list.length - shown})</button>` : '');
    $('#more')?.addEventListener('click', () => { shown += 25; renderPrices(); });
  }
  ['#q', '#cat', '#ship'].forEach(s => $(s).addEventListener('input', () => { shown = 25; renderPrices(); }));

  // ---------- order builder ----------
  let order = [];
  try { order = JSON.parse(localStorage.getItem('rd-order') || '[]'); } catch {}
  const saveOrder = () => { try { localStorage.setItem('rd-order', JSON.stringify(order)); } catch {} };
  $('#o-product').addEventListener('input', () => {
    const p = $('#o-product').value.trim().toLowerCase();
    const strengths = [...new Set(D.offers.filter(o => o.p.toLowerCase() === p).map(o => o.s))].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    $('#o-strength').innerHTML = strengths.length ? strengths.map(s => `<option>${esc(s)}</option>`).join('') : '<option value="">Strength</option>';
  });
  $('#o-add').addEventListener('click', () => {
    const pIn = $('#o-product').value.trim();
    const match = D.offers.find(o => o.p.toLowerCase() === pIn.toLowerCase());
    const s = $('#o-strength').value, qty = Math.max(1, parseInt($('#o-qty').value, 10) || 1);
    if (!match || !s) { $('#o-product').focus(); return; }
    const ex = order.find(i => i.p === match.p && i.s === s);
    if (ex) ex.qty += qty; else order.push({ p: match.p, s, qty });
    $('#o-product').value = ''; $('#o-qty').value = 1; $('#o-strength').innerHTML = '<option value="">Strength</option>';
    saveOrder(); renderOrder();
  });
  let chosen = null;
  function renderOrder() {
    $('#o-list').innerHTML = order.map((i, n) => `<li><span><b>${i.qty} ×</b> ${esc(i.p)} ${esc(i.s)}</span><button data-n="${n}">Remove</button></li>`).join('');
    $('#o-list').querySelectorAll('button').forEach(b => b.addEventListener('click', () => { order.splice(+b.dataset.n, 1); saveOrder(); renderOrder(); }));
    if (!order.length) { $('#o-compare').innerHTML = '<p class="muted">Add at least one item.</p>'; $('#o-msg-card').hidden = true; return; }
    // best offer per vendor per item
    const byVendor = new Map();
    order.forEach((it, idx) => {
      for (const o of groups.get(it.p + '|' + it.s) || []) {
        if (!byVendor.has(o.v)) byVendor.set(o.v, new Map());
        const m = byVendor.get(o.v);
        const kit = o.price;
        if (!m.has(idx) || kit / (o.q || 1) < m.get(idx).price / (m.get(idx).q || 1)) m.set(idx, o);
      }
    });
    const rows = [...byVendor].map(([vid, m]) => {
      let total = 0; const missing = [];
      order.forEach((it, idx) => { const o = m.get(idx); if (o) total += o.price * it.qty; else missing.push(it.p + ' ' + it.s); });
      return { vid, m, total, missing };
    }).sort((a, b) => a.missing.length - b.missing.length || a.total - b.total);
    const full = rows.filter(r => !r.missing.length);
    // cheapest split
    let split = 0, splitOk = true;
    order.forEach((it, idx) => { let best = null; for (const r of rows) { const o = r.m.get(idx); if (o && (!best || o.price < best.price)) best = o; } if (best) split += best.price * it.qty; else splitOk = false; });
    $('#o-compare').innerHTML = `
      <p>${full.length ? `<b>${full.length}</b> vendor${full.length > 1 ? 's carry' : ' carries'} everything on your list.` : 'No single vendor carries everything. Partial matches are shown.'}
      ${splitOk && order.length > 1 ? ` Cheapest possible if you split across vendors: <b>${money(split)}</b> before shipping.` : ''}</p>
      <table class="cmp"><thead><tr><th>Vendor</th><th>Items total</th><th class="hide-sm">Shipping / terms</th><th></th></tr></thead><tbody>
      ${rows.slice(0, 12).map(r => { const v = V[r.vid] || {}; return `<tr><td>${esc(v.name || r.vid)} ${statusTag(v)}${r.missing.length ? `<div class="miss">Missing: ${esc(r.missing.join(', '))}</div>` : ''}</td><td class="num">${money(r.total)}</td><td class="hide-sm small">${esc([...r.m.values()].find(o => o.t)?.t || v.ship_terms || '')}</td><td><button data-v="${esc(r.vid)}">Use</button></td></tr>`; }).join('')}
      </tbody></table><p class="muted small">Totals use each vendor's listed kit price × your quantity. Shipping is extra unless noted.</p>`;
    $('#o-compare').querySelectorAll('button[data-v]').forEach(b => b.addEventListener('click', () => { chosen = rows.find(r => r.vid === b.dataset.v); writeMsg(); }));
    if (chosen && !byVendor.has(chosen.vid)) chosen = null;
    if (chosen) { chosen = rows.find(r => r.vid === chosen.vid); writeMsg(); } else $('#o-msg-card').hidden = true;
  }
  function writeMsg() {
    const v = V[chosen.vid] || {};
    const lines = order.map((it, idx) => { const o = chosen.m.get(idx); return o ? `- ${it.qty} x ${it.p} ${it.s}${o.q > 1 ? ` (${o.q}-vial kit)` : ''} @ ${money(o.price)}` : null; }).filter(Boolean);
    $('#o-msg').value = `Hi${v.rep ? ' ' + v.rep : ''}, I'd like to place a research order:\n\n${lines.join('\n')}\n\nItems total (from your list): ${money(chosen.total)}\nShip to: [your city, state/country]\n\nCan you confirm the final total with shipping, current batch COAs, and which payment methods you accept? Thanks!`;
    const a = $('#o-contact');
    if (v.link) { a.href = v.link; a.hidden = false; a.textContent = `Open ${v.name} contact`; } else a.hidden = true;
    $('#o-msg-card').hidden = false;
  }
  $('#o-copy').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText($('#o-msg').value); $('#o-copy').textContent = 'Copied'; } catch { $('#o-msg').select(); }
    setTimeout(() => { $('#o-copy').textContent = 'Copy message'; }, 1500);
  });

  // ---------- vial math ----------
  function renderMath() {
    const mg = parseFloat($('#m-mg').value), ml = parseFloat($('#m-ml').value), mcg = parseFloat($('#m-mcg').value);
    if (!(mg > 0 && ml > 0)) { $('#m-out').innerHTML = '<p class="muted">Enter the vial amount and water volume.</p>'; return; }
    const mgPerMl = mg / ml, mcgPerUnit = mgPerMl * 1000 / 100;
    const vol = mcg > 0 ? mcg / 1000 / mgPerMl : null;
    const units = vol != null ? vol * 100 : null;
    $('#m-out').innerHTML = `
      <div class="stat"><span class="small muted">Concentration</span><b>${+mgPerMl.toFixed(3)} mg/mL</b><span class="small">${+(mgPerMl * 1000).toFixed(1)} mcg per mL</span></div>
      <div class="stat"><span class="small muted">Volume for ${isFinite(mcg) && mcg > 0 ? mcg + ' mcg' : '–'}</span><b>${vol != null ? +vol.toFixed(3) + ' mL' : '–'}</b><span class="small">${units != null ? +units.toFixed(1) + ' units on a U-100 syringe' : ''}</span></div>
      <div class="stat"><span class="small muted">Per syringe unit</span><b>${+mcgPerUnit.toFixed(1)} mcg</b><span class="small">1 unit = 0.01 mL (U-100)</span></div>`;
  }
  ['#m-mg', '#m-ml', '#m-mcg'].forEach(s => $(s).addEventListener('input', renderMath));

  load();
})();
