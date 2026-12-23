# ring-buffer

Fixed-capacity ring buffer and moving average (`ring.mjs`).

Spec:
- `new RingBuffer(capacity)` needs a positive integer capacity, otherwise `RangeError`.
- `push(value)` appends at the end. When the buffer is full the oldest item is dropped to make room and returned; otherwise `push` returns `undefined`.
- `shift()` removes and returns the oldest item, or `undefined` when empty.
- `at(index)` reads by position, oldest first (`0` is the oldest). Negative indexes count from the newest (`-1` is the newest). Out-of-range or non-integer indexes return `undefined`.
- `toArray()` returns the items oldest first. `clear()` empties the buffer. `isFull` is true at capacity.
- `MovingAverage(window)` keeps the last `window` numbers. `add(value)` rejects non-numbers, NaN and `Infinity`/`-Infinity` with `TypeError`, stores the value and returns the new average. `average()` is the arithmetic mean of the stored values (`null` when empty); it stays finite for any finite values, even when their sum would overflow (the result is the true mean up to ordinary floating-point rounding). `range()` returns `{ min, max }` of the stored values (`null` when empty); `0` and `-0` count as equal, and either may be returned.
