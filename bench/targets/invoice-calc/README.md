# invoice-calc

Invoice totals in integer cents (`invoice.py`, Python 3, standard library only).

Spec:
- A line has `sku`, `unit_cents` (int, not negative; floats, strings, `None` and booleans are rejected), `qty` (int, at least 1; booleans rejected), optional `discount_pct` (a whole number from 0 to 100, default 0) and optional `category` (`general` default, `food`, `books`).
- Invalid input (including a line without `sku`, `unit_cents` or `qty`) raises `ValueError`; it must never produce a negative line amount.
- Line net = `unit_cents * qty` reduced by `discount_pct`, rounded to whole cents with ties rounded up (half up: 2.5 becomes 3, 0.5 becomes 1).
- A coupon (`SAVE10`, `SAVE25`, case-insensitive, surrounding spaces ignored) reduces every line net by its percentage, rounded half up per line. An unknown coupon raises `ValueError`.
- Tax is computed per line on the net after the coupon, rounded half up per line, using the category rate. Shipping is not taxed.
- Shipping is 499 cents, free when the subtotal (sum of nets after the coupon) is 5000 cents or more.
- `total = subtotal + tax + shipping`.
- A `coupon` that is not a string, and a `category` that is not a string or not a known category, raise `ValueError`.
- `render` lists each line's amount before the coupon (the line net with its own discount only); the subtotal, tax, shipping and total lines include the coupon.
- `format_cents` prints `$1,234.50`; negative amounts print as `-$0.50`.
