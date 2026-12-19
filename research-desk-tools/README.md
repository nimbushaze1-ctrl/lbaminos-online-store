# Research Desk Tools

Member tools for The Research Desk (Skool community): price checker, order builder and vial math.
Separate Railway service; no LB Aminos branding.

- Gate: members enter `ACCESS_CODE` (posted in the Premium Supplier Directory course). Changing the code signs everyone out.
- Price data is **not** in git. Build it from the private workbook and upload it:

```
python3 scripts/build-data.py LB-Aminos-Vendor-Database.xlsx /tmp/prices.json
curl -X POST -H "Authorization: Bearer $ADMIN_TOKEN" --data-binary @/tmp/prices.json https://<service-domain>/api/admin/data
```

Env vars: `ACCESS_CODE`, `ADMIN_TOKEN`, `SESSION_SECRET`, `DATA_FILE` (on a volume, e.g. `/data/prices.json`).
