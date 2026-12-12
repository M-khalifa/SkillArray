# meeting-slots

Finds free meeting slots (`slots.mjs`). All times are epoch milliseconds (UTC).

Spec:
- `findSlots(calendars, options)`: each calendar is `{ busy: [{ start, end }] }`. Busy intervals are half-open: `[start, end)`. A slot that starts exactly when a busy interval ends, or ends exactly when one starts, is free.
- Candidate slots start at `windowStart` and step by `stepMin` minutes (default 15). A slot must fit completely inside `[windowStart, windowEnd]`.
- Working hours are local: `tzOffsetMin` is minutes east of UTC (UTC+2 is 120, UTC-5 is -300). A slot is acceptable only if it starts at or after `workStartHour` (default 9) and ends at or before `workEndHour` (default 17) local time, on a single local day. Times are compared to the millisecond, so a slot ending at 17:00:30 does not fit `workEndHour` 17. `workStartHour` is 0 to 23 and `workEndHour` is 1 to 24 (24 means local midnight); `tzOffsetMin` is whole minutes.
- The result holds the earliest free slots first, at most `limit` of them (default 5).
- `formatSlot(slot, tzOffsetMin)` returns `YYYY-MM-DD HH:MM-HH:MM` in local time.
- `mergeBusy(calendars)` returns one sorted list of busy intervals with overlapping or touching intervals merged.
