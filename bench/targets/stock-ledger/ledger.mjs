// In-memory stock ledger with order reservations.

function assertPositiveInt(value, label) {
  if (!Number.isInteger(value) || value <= 0) {
    throw new RangeError(`${label} must be a positive integer, got ${value}`);
  }
}

export class Ledger {
  constructor() {
    this.onHand = new Map();
    this.reserved = new Map();
    this.orders = new Map();
  }

  receive(sku, qty) {
    assertPositiveInt(qty, "qty");
    this.onHand.set(sku, (this.onHand.get(sku) ?? 0) + qty);
  }

  available(sku) {
    return (this.onHand.get(sku) ?? 0) - (this.reserved.get(sku) ?? 0);
  }

  reserve(orderId, items) {
    if (this.orders.has(orderId)) {
      throw new Error(`order ${orderId} already reserved`);
    }
    const held = [];
    for (const { sku, qty } of items) {
      assertPositiveInt(qty, "qty");
      if (this.available(sku) < qty) {
        throw new Error(`insufficient stock for ${sku}`);
      }
      this.reserved.set(sku, (this.reserved.get(sku) ?? 0) + qty);
      held.push({ sku, qty });
    }
    this.orders.set(orderId, held);
  }

  release(orderId) {
    const held = this.orders.get(orderId);
    if (!held) {
      throw new Error(`unknown order ${orderId}`);
    }
    for (const { sku, qty } of held) {
      this.reserved.set(sku, this.reserved.get(sku) - qty);
    }
  }

  ship(orderId) {
    const held = this.orders.get(orderId);
    if (!held) {
      throw new Error(`unknown order ${orderId}`);
    }
    for (const { sku, qty } of held) {
      this.onHand.set(sku, this.onHand.get(sku) - qty);
      this.reserved.set(sku, this.reserved.get(sku) - qty);
    }
    this.orders.delete(orderId);
  }

  lowStock(threshold) {
    const skus = new Set([...this.onHand.keys(), ...this.reserved.keys()]);
    return [...skus].filter((sku) => this.available(sku) < threshold).sort(bySku);
  }

  reorderReport(targets) {
    const rows = [];
    for (const [sku, target] of Object.entries(targets)) {
      const shortage = target - this.available(sku);
      if (shortage > 0) {
        rows.push({ sku, shortage });
      }
    }
    return rows.sort((a, b) => a.shortage - b.shortage || bySku(a.sku, b.sku));
  }

  snapshot() {
    const out = new Map();
    for (const sku of [...this.onHand.keys()].sort(bySku)) {
      out.set(sku, { onHand: this.onHand.get(sku), available: this.available(sku) });
    }
    return out;
  }
}

function bySku(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}
