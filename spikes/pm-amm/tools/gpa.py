import sys, os, json, base64
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import sol
pid = sys.argv[1]
url = sys.argv[2] if len(sys.argv) > 2 else sol.RPC
res = sol.rpc("getProgramAccounts", [pid, {"encoding": "base64", "dataSlice": {"offset": 0, "length": 8}, "withContext": True}], url=url)
ctx = res["context"]; vals = res["value"]
print("context slot", ctx["slot"], "n", len(vals))
from collections import Counter
c = Counter()
rows = []
for v in vals:
    disc = base64.b64decode(v["account"]["data"][0]).hex()
    c[disc] += 1
    rows.append((v["pubkey"], disc, v["account"]["lamports"], v["account"].get("space")))
for k, n in c.most_common():
    print(k, n)
for r in rows:
    if r[0].startswith("E4Fm"):
        print("FOUND E4Fm", r)
json.dump(rows, open(sys.argv[3], "w"), indent=1) if len(sys.argv) > 3 else None
