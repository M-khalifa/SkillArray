# stock-ledger

In-memory stock ledger (`ledger.mjs`) for a small shop.

Spec:
- `receive(sku, qty)` adds stock; `qty` must be a positive integer.
- `available(sku)` is on-hand minus reserved.
- `reserve(orderId, items)` holds stock for an order, all or nothing: if any item cannot be covered, it throws and the ledger is exactly as before the call. Reserving the same `orderId` twice throws.
- `release(orderId)` gives the held stock back and forgets the order. An unknown or already released order throws.
- `ship(orderId)` removes the held stock from on-hand and forgets the order.
- `lowStock(threshold)` returns the SKUs whose available quantity is strictly below `threshold`, sorted by name (plain code-unit order, so `B` comes before `a`).
- `reorderReport(targets)` takes `{ sku: targetLevel }` and returns `{ sku, shortage }` for each SKU below its target, largest shortage first, ties by SKU name (same order as `lowStock`).
- `snapshot()` returns a `Map` from SKU to `{ onHand, available }`, iterated in SKU order (same order as `lowStock`).
