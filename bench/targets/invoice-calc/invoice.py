"""Invoice totals in integer cents."""
from decimal import Decimal
from typing import Dict, List, Optional

TAX_RATES = {
    "general": Decimal("0.0825"),
    "food": Decimal("0"),
    "books": Decimal("0.04"),
}
COUPONS = {"SAVE10": Decimal("0.10"), "SAVE25": Decimal("0.25")}
SHIPPING_CENTS = 499
FREE_SHIPPING_MIN = 5000


def _round_cents(value: Decimal) -> int:
    return int(round(value))


def line_net(unit_cents: int, qty: int, discount_pct: int = 0) -> int:
    if not isinstance(unit_cents, int) or isinstance(unit_cents, bool) or unit_cents < 0:
        raise ValueError("unit_cents must be a non-negative int")
    if not isinstance(qty, int) or isinstance(qty, bool) or qty <= 0:
        raise ValueError("qty must be a positive whole number")
    gross = Decimal(unit_cents) * qty
    return _round_cents(gross * (100 - Decimal(discount_pct)) / 100)


def apply_coupon(nets: List[int], coupon: Optional[str]) -> List[int]:
    if coupon is None:
        return nets
    rate = COUPONS.get(coupon.strip().upper() if isinstance(coupon, str) else None)
    if rate is None:
        raise ValueError(f"unknown coupon: {coupon}")
    return [_round_cents(Decimal(n) * (1 - rate)) for n in nets]


def build_invoice(lines: List[dict], coupon: Optional[str] = None) -> Dict[str, int]:
    if not lines:
        raise ValueError("invoice needs at least one line")
    nets = [
        line_net(*_line_args(l)) for l in lines
    ]
    nets = apply_coupon(nets, coupon)
    subtotal = sum(nets)
    tax = 0
    for line, net in zip(lines, nets):
        category = line.get("category", "general")
        if not isinstance(category, str) or category not in TAX_RATES:
            raise ValueError(f"unknown category: {category}")
        rate = TAX_RATES[category]
        tax += _round_cents(Decimal(net) * rate)
    shipping = 0 if subtotal > FREE_SHIPPING_MIN else SHIPPING_CENTS
    return {
        "subtotal": subtotal,
        "tax": tax,
        "shipping": shipping,
        "total": subtotal + tax + shipping,
    }


def _line_args(line: dict) -> tuple:
    for key in ("sku", "unit_cents", "qty"):
        if key not in line:
            raise ValueError(f"line is missing {key}")
    return line["unit_cents"], line["qty"], line.get("discount_pct", 0)


def format_cents(cents: int) -> str:
    sign = "-" if cents < 0 else ""
    dollars, rest = divmod(abs(cents), 100)
    return f"{sign}${dollars:,}.{rest:02d}"


def render(lines: List[dict], coupon: Optional[str] = None) -> str:
    result = build_invoice(lines, coupon)
    out = []
    for line in lines:
        net = line_net(line["unit_cents"], line["qty"], line.get("discount_pct", 0))
        out.append(f"{line['sku']:<12} x{line['qty']:<3} {format_cents(net):>10}")
    for key in ("subtotal", "tax", "shipping", "total"):
        out.append(f"{key:<17} {format_cents(result[key]):>10}")
    return "\n".join(out)


if __name__ == "__main__":
    demo = [
        {"sku": "NOTEBOOK", "unit_cents": 450, "qty": 3, "category": "general"},
        {"sku": "COFFEE", "unit_cents": 1299, "qty": 2, "category": "food", "discount_pct": 10},
    ]
    print(render(demo, "SAVE10"))
