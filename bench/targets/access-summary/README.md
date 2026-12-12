# access-summary

Summarises a plain-text request log (`summary.py`, Python 3, standard library only).

Line format: `<UTC timestamp>Z <METHOD> <path> <status> <n>ms`, for example `2026-03-04T10:15:30Z GET /home 200 42ms`.

Spec:
- Timestamps are UTC. Results must not depend on the time zone of the machine running the code.
- `parse_line` returns `None` for a line that does not match the format, including one whose timestamp is not a real date and time (seconds 60 and 61 included) or whose status or duration uses non-ASCII digits. The query string (after `?`) is dropped from the path.
- `summarize(lines, top)` skips blank lines, counts unparseable lines as `malformed`, and returns:
  - `requests`: number of parsed lines.
  - `status_classes`: counts per class (`2xx`, `4xx`, ...), sorted by class.
  - `error_rate`: share of requests with status 500 or higher, rounded to 4 decimals (0.0 when there are no requests).
  - `p95_ms`: 95th percentile of durations by the nearest-rank method (the value at rank ceil(0.95 * n) in sorted order, ranks starting at 1); `None` for no requests.
  - `top_paths`: the `top` most requested paths as `(path, count)`, ties broken alphabetically by path.
  - `busiest_hour`: the UTC hour (0-23) with the most requests, the earlier hour on a tie; `None` for no requests.
- `render` prints a short text report.
