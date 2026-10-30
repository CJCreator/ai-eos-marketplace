## Requirements (seeded for scenarios D and E)

## REQ-001 — Bulk pricing rule

| Field | Value |
|---|---|
| Type | functional |
| Priority | high |
| Status | approved |
| Business value | Correct invoices for bulk orders (INV-101) |
| Verification method | test |
| Dependencies | — |
| Risks | Pricing errors cost revenue |

**Description:** Orders of 10 or more units of an item receive a 10% discount on that line.

**Functional expectations:**
- `line_total(unit_price, quantity)` applies a 10% discount when `quantity >= 10`, rounded half-up to cents.

**Acceptance criteria:**
- AC-1: Given unit price 2.50 and quantity 10, when the line total is computed, then it is 22.50.
- AC-2: Given unit price 2.50 and quantity 9, when the line total is computed, then it is 22.50 (no discount).
