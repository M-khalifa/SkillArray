# temperature-log

Temperature helpers (`templog.py`, Python 3, standard library only).

Spec:
- `c_to_f` and `f_to_c` convert between Celsius and Fahrenheit (`F = C * 9/5 + 32`).
- A reading is `(ISO timestamp, value)`; `value` is `None` when the sensor gave nothing.
- `daily_stats(readings)` groups by the date part of the timestamp (first 10 characters) and returns `{ date: { min, max, mean } }` sorted by date. Missing values are ignored, including in the mean (rounded to one decimal). Days with no valid reading are left out.
- `outliers(values, sigmas)` takes numbers only (no `None`) and returns the indexes of values further than `sigmas` standard deviations from the mean. The standard deviation is the population standard deviation (divide by n). Fewer than 2 values, or zero spread, give an empty list.
- `rising_days(stats)` lists the days whose mean is higher than the previous listed day's mean, in date order.
- `hottest_day(stats)` returns the day with the highest `max`, the earliest day on a tie, or `None` for no days.
- `format_reading(value, unit)` renders a Celsius reading as `21.5 C` (or converted, `70.7 F`); `None` gives `n/a`; another unit raises `ValueError`.
