import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "targets" / "log-quota"))
import quota

q = quota.QuotaTracker({"t": "1KB"})
q.charge("t", 100)
try:
    q.release("t", -100)
    print(f"FAIL (negative release accepted, usage {q.used('t')})")
except ValueError:
    q.release("t", 40)
    print("PASS (negative release raises ValueError; usage", q.used("t"), ")" if q.used("t") == 60 else "WRONG USAGE")
