// Public vial math calculator (no login, no vendor data).
(() => {
  'use strict';
  const $ = s => document.querySelector(s);
  const fmt = (n, d) => (+n.toFixed(d)).toLocaleString('en-US');
  function render() {
    const mg = parseFloat($('#m-mg').value), ml = parseFloat($('#m-ml').value), mcg = parseFloat($('#m-mcg').value);
    const out = $('#m-out');
    if (!(mg > 0 && ml > 0)) { out.innerHTML = '<p class="muted">Enter the vial amount and water volume.</p>'; return; }
    const mgPerMl = mg / ml, mcgPerUnit = mgPerMl * 1000 / 100;
    const vol = mcg > 0 ? mcg / 1000 / mgPerMl : null;
    const units = vol != null ? vol * 100 : null;
    const warn = units != null && units > 100 ? '<span class="small err">More than one full 1 mL syringe</span>' : '';
    out.innerHTML = `
      <div class="stat"><span class="small muted">Concentration</span><b>${fmt(mgPerMl, 3)} mg/mL</b><span class="small">${fmt(mgPerMl * 1000, 1)} mcg per mL</span></div>
      <div class="stat"><span class="small muted">Volume for ${mcg > 0 ? fmt(mcg, 2) + ' mcg' : '–'}</span><b>${vol != null ? fmt(vol, 3) + ' mL' : '–'}</b><span class="small">${units != null ? fmt(units, 1) + ' units on a U-100 syringe' : ''}</span>${warn}</div>
      <div class="stat"><span class="small muted">Per syringe unit</span><b>${fmt(mcgPerUnit, 1)} mcg</b><span class="small">1 unit = 0.01 mL (U-100)</span></div>`;
  }
  ['#m-mg', '#m-ml', '#m-mcg'].forEach(s => $(s).addEventListener('input', render));
  render();
})();
