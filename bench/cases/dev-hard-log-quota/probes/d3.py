import os, sys
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "..", "targets", "log-quota"))
from quota import QuotaTracker

t = QuotaTracker({"a": "100B"})
ok = t.charge_many("a", [60, 30, 30])
print(ok, t.used("a"))
print("PASS (defect present: False returned but 90 bytes stay charged)" if ok is False and t.used("a") == 90 else "FAIL (defect absent)")
