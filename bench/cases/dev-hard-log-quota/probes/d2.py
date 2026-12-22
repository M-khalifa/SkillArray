import os, sys
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "..", "targets", "log-quota"))
from rotation import Policy, plan_rotation

policy = Policy(max_size=100, keep=5, max_age=None, compress_from=9)
entries = [
    {"name": "app.log", "size": 500, "mtime": 10},
    {"name": "app.log.1", "size": 10, "mtime": 9},
    {"name": "app.log.2", "size": 10, "mtime": 8},
]
ops = plan_rotation("app.log", entries, policy, 100)
renames = [(o["src"], o["dst"]) for o in ops if o["op"] == "rename"]
print(renames)
bad = renames.index(("app.log.1", "app.log.2")) < renames.index(("app.log.2", "app.log.3"))
print("PASS (defect present: .1 is moved onto .2 before .2 moves away)" if bad else "FAIL (defect absent)")
