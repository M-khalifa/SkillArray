import os, sys
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "..", "targets", "log-quota"))
from quota import QuotaTracker

t = QuotaTracker({"a": "10MB"})
t.charge("a", 1_500_000)
row = t.report()[0]
print(row["used"], row["used_text"])
print("PASS (defect present: report shows 1.4MB for 1500000 bytes, spec says 1.5MB)" if row["used_text"] != "1.5MB" else "FAIL (defect absent)")
