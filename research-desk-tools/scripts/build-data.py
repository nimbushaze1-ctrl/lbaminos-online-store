#!/usr/bin/env python3
"""Build the tools' prices.json from the private vendor workbook.

Usage: python3 build-data.py <vendor-database.xlsx> <out.json>

The output is uploaded to the running service (POST /api/admin/data); it is
never committed to git. Labels that name the groups the data was compiled from
(source columns, their ratings, their trust tags, their discount codes) are
removed here.
"""
import json, re, sys, datetime
import openpyxl

SRC_WORDS = re.compile(r"peptide buyer'?s guide|\bpbg\b|rueben|hacksmith|genx|grey hub|\bpgh\b|peptide source|\bpbb\b|brand builders|launchpad|skool|secret society", re.I)
CODE = re.compile(r"\b(code|coupon|promo)\s*[:#]?\s*[A-Z0-9_-]{3,}\b", re.I)


def clean(text):
    if not text:
        return ''
    parts = re.split(r'\s*;\s*', str(text))
    keep = [CODE.sub('', p).strip(' ,.-') for p in parts if not SRC_WORDS.search(p)]
    return '; '.join(p for p in keep if p)


def slug(s):
    return re.sub(r'[^a-z0-9]+', '-', s.lower()).strip('-')


def norm(s):
    return re.sub(r'[^a-z0-9]', '', (s or '').lower())


def link_for(contact):
    c = contact or ''
    m = re.search(r'https?://\S+', c)
    if m:
        return m.group(0).rstrip(').,;')
    m = re.search(r't\.me/\S+', c)
    if m:
        return 'https://' + m.group(0).rstrip(').,;')
    m = re.search(r'whatsapp[^+\d]*(\+?[\d][\d\s()-]{7,})', c, re.I) or re.search(r'(\+\d[\d\s()-]{7,})', c)
    if m:
        digits = re.sub(r'\D', '', m.group(1))
        if len(digits) >= 8:
            return 'https://wa.me/' + digits
    m = re.search(r'[\w.+-]+@[\w-]+\.[\w.]+', c)
    if m:
        return 'mailto:' + m.group(0)
    m = re.search(r'\b([a-z0-9-]+\.(?:com|net|org|bio|io|co|shop|store)(?:/\S*)?)', c, re.I)
    if m:
        return 'https://' + m.group(1)
    return ''


def rep_for(contact):
    m = re.match(r'\s*([A-Z][a-zA-Z]+)\s*[:(]', contact or '') or re.match(r'\s*([A-Z][a-z]+)\s+(WhatsApp|Telegram|\+)', contact or '')
    return m.group(1) if m else ''


def main(src, out):
    wb = openpyxl.load_workbook(src, read_only=True, data_only=True)
    rows = list(wb['All Prices'].iter_rows(values_only=True))
    hdr = rows[0]
    ix = {h: i for i, h in enumerate(hdr)}
    contacts = {}
    for r in list(wb['Vendor Contacts'].iter_rows(values_only=True))[1:]:
        if r[0]:
            contacts[norm(r[0])] = {'rep': r[1] or '', 'link': r[4] or ''}

    vendors, offers = {}, []
    for r in rows[1:]:
        g = lambda k: r[ix[k]]
        name, pv, price = g('Vendor'), g('Per-vial $'), g('Price $')
        if not name or pv is None or not g('Product'):
            continue
        vid = slug(name)
        contact = g('Direct contact') or ''
        v = vendors.setdefault(vid, {'id': vid, 'name': name, 'contact': clean(contact), 'link': '', 'rep': '', 'ships': g('Ships from') or '', 'status': ''})
        extra = contacts.get(norm(name)) or {}
        xl = str(extra.get('link') or '')
        v['link'] = v['link'] or (xl if xl.startswith('http') else '') or link_for(xl + ' ' + contact)
        rep = str(extra.get('rep') or '') or rep_for(contact)
        m = re.match(r'([A-Z][a-z]+)\b', rep)
        v['rep'] = v['rep'] or (m.group(1) if m and m.group(1) not in ('WhatsApp', 'Telegram', 'Email') else '')
        if 'CAUTION' in str(g('Trust') or '').upper():
            v['status'] = 'Caution'
        d = g('Date')
        if isinstance(d, (datetime.date, datetime.datetime)):
            d = d.strftime('%Y-%m-%d')
        offers.append({
            'c': g('Category') or 'Other', 'p': str(g('Product')).strip(), 's': str(g('Strength') or '').strip(),
            'pv': round(float(pv), 2), 'price': round(float(price if price is not None else pv), 2), 'q': int(g('Vials in price') or 1),
            'v': vid, 'f': g('Ships from') or '', 'o': g('Offer type') or '', 'd': str(d or ''),
            't': clean(g('Shipping / terms')), 'n': clean(g('Notes')),
        })
    data = {'updated': datetime.date.today().isoformat(), 'vendors': sorted(vendors.values(), key=lambda v: v['name'].lower()), 'offers': offers}
    leftovers = [o for o in offers if SRC_WORDS.search(o['t'] + ' ' + o['n'])]
    assert not leftovers, leftovers[:3]
    with open(out, 'w') as f:
        json.dump(data, f, separators=(',', ':'))
    print(f"{len(data['vendors'])} vendors, {len(offers)} offers -> {out}")


if __name__ == '__main__':
    main(sys.argv[1], sys.argv[2])
