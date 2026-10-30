# Feature request: low-stock report

**From:** Purchasing · **Ticket:** INV-118

Purchasing wants to see which items need reordering.

1. Add a function that returns the items whose quantity is below a threshold (default 5), sorted by quantity
   ascending, then SKU.
2. Expose it as `GET /reports/low-stock?threshold=N` returning `{ "items": [{ "sku", "name", "quantity" }] }`.
   A missing or invalid threshold uses the default; a negative threshold is a 400 error.
3. Existing pricing behavior must not change.
