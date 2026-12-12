"""Summarise a plain-text request log."""
import re
import time
from collections import Counter
from typing import Dict, Iterable, List, Optional

LINE_RE = re.compile(
    r"^([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-5][0-9]Z) (GET|POST|PUT|DELETE|PATCH) (\S+) ([0-9]{3}) ([0-9]+)ms$"
)
TIME_FORMAT = "%Y-%m-%dT%H:%M:%SZ"


def parse_line(line: str) -> Optional[Dict[str, object]]:
    match = LINE_RE.match(line.strip())
    if not match:
        return None
    stamp, method, path, status, millis = match.groups()
    try:
        ts = time.mktime(time.strptime(stamp, TIME_FORMAT))
    except (ValueError, OverflowError):
        return None
    return {
        "ts": ts,
        "method": method,
        "path": path.split("?", 1)[0],
        "status": int(status),
        "ms": int(millis),
    }


def percentile(values: List[int], pct: float) -> Optional[int]:
    if not values:
        return None
    ordered = sorted(values)
    rank = int(pct / 100 * len(ordered))
    return ordered[min(rank, len(ordered) - 1)]


def summarize(lines: Iterable[str], top: int = 3) -> Dict[str, object]:
    records = []
    malformed = 0
    for line in lines:
        if not line.strip():
            continue
        record = parse_line(line)
        if record is None:
            malformed += 1
        else:
            records.append(record)

    classes = Counter(f"{r['status'] // 100}xx" for r in records)
    paths = Counter(r["path"] for r in records)
    per_hour = Counter(time.gmtime(r["ts"]).tm_hour for r in records)
    server_errors = sum(1 for r in records if r["status"] >= 500)
    durations = [r["ms"] for r in records]

    return {
        "requests": len(records),
        "malformed": malformed,
        "status_classes": dict(sorted(classes.items())),
        "error_rate": round(server_errors / len(records), 4) if records else 0.0,
        "p95_ms": percentile(durations, 95),
        "top_paths": paths.most_common(top),
        "busiest_hour": max(per_hour.items(), key=lambda kv: (kv[1], -kv[0]))[0] if per_hour else None,
    }


def render(summary: Dict[str, object]) -> str:
    out = [
        f"requests: {summary['requests']} (malformed: {summary['malformed']})",
        f"error rate: {summary['error_rate'] * 100:.2f}%",
        f"p95: {summary['p95_ms']} ms",
    ]
    for path, count in summary["top_paths"]:
        out.append(f"  {count:>5}  {path}")
    return "\n".join(out)


if __name__ == "__main__":
    sample = [
        "2026-03-04T10:15:30Z GET /home 200 42ms",
        "2026-03-04T10:16:02Z POST /login 500 310ms",
        "not a log line",
    ]
    print(render(summarize(sample)))
