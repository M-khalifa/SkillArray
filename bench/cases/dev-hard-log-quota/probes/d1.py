import os, sys
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "..", "targets", "log-quota"))
from sizes import parse_size

got = parse_size("1.0006KB")
print(got)
print("PASS (defect present: 1000.6 bytes rounded to 1001, spec says 1000)" if got == 1001 else "FAIL (defect absent)")
