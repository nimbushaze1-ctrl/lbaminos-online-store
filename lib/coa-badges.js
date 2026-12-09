// COA Coalition verification badges (https://coacoalition.com, vendor "lb-aminos").
// Maps each variant SKU to the COA Coalition search code of its latest lab report.
// A code only verifies if that COA is set to "Show on my profile" in the COA Coalition vendor portal.
// Pulled 2026-12-09. To update: vendor portal > product > latest version > Get badge, copy data-coa.
// No badge yet: ARA-10 (no ARA-290 COA on file), WOLV-20 (only a Wolverine 10mg COA on file).
const VENDOR = "lb-aminos";
const ORIGIN = "https://coacoalition.com";
const CODES = {
  "RETA-10": "071116RT10",
  "RETA-20": "01112426RT20",
  "RETA-30": "08111726RT30",
  "KLOW-80": "08111826KLOW80",
  "SS31-10": "SS-31-10-261010PRIS",
  "SELANK-10": "Selank-10-261010PRIS",
  "KPV-10": "011105KP10",
  "TIRZ-30": "081026TR30",
  "CAGRI-10": "ATRF",
  "TESA-10": "COAC2610090505",
  "BPC-10": "071119BPC10",
  "WOLV-10": "tNKw",
  "GHK-100": "EAnX",
  "MOTS-40": "COAC2609040028",
  "NAD-1000": "081026NJ1000",
  "PT141-10": "coac2611111131",
};

module.exports = { VENDOR, ORIGIN, CODES, codeFor: (sku) => CODES[sku] || null };
