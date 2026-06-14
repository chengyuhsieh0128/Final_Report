# -*- coding: utf-8 -*-
"""重建離線打包 data/data_bundle.js：以 data/ 內現有檔案重新整包，
確保 file:// 離線版與線上版資料完全一致。保留現有 key，並確保納入 closure_impact.json。
執行：L:\\2026_RS\\venv\\Scripts\\python.exe scripts\\rebuild_bundle.py
"""
from __future__ import annotations
import sys, os, json

try:
    sys.stdout.reconfigure(encoding="utf-8")
except Exception:
    pass

DATA = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "data")
BUNDLE = os.path.join(DATA, "data_bundle.js")

text = open(BUNDLE, encoding="utf-8").read()
start = text.find("{")
end = text.rfind("}")
existing = json.loads(text[start:end + 1])
keys = list(existing.keys())
print("現有 bundle keys:", keys)

# 一律確保納入離線需要的檔（dashboard UI 會 fetch 的）
required = ["closure_impact.json"]
for r in required:
    if r not in keys and os.path.exists(os.path.join(DATA, r)):
        keys.append(r)
        print("補入 key:", r)

bundle = {}
refreshed, missing = [], []
for k in keys:
    fp = os.path.join(DATA, k)
    if os.path.exists(fp):
        with open(fp, encoding="utf-8") as fh:
            bundle[k] = json.load(fh)
        refreshed.append(k)
    else:
        bundle[k] = existing.get(k)  # 保留舊值（不應發生）
        missing.append(k)

js = "window.V2_DATA_BUNDLE = " + json.dumps(bundle, ensure_ascii=False, separators=(",", ":")) + ";\n"
with open(BUNDLE, "w", encoding="utf-8") as fh:
    fh.write(js)

print(f"已重建 {BUNDLE}  ({os.path.getsize(BUNDLE)/1024/1024:.1f} MB)")
print(f"重新整包 {len(refreshed)} 檔；找不到原始檔 {len(missing)} 個 -> {missing}")
# sanity：確認 dashboard_v2 與 closure_impact 為最新
dv = bundle.get("dashboard_v2.json", {}).get("south_aoi", {}).get("summary", {})
print("bundle dashboard_v2 summary 有 potential_island_alert_count:",
      "potential_island_alert_count" in dv, "->", dv.get("potential_island_alert_count"))
ci = bundle.get("closure_impact.json", {})
imp = ci.get("impact", {}) if isinstance(ci, dict) else {}
sample = imp.get("SNTC0196", {}) if isinstance(imp, dict) else {}
det = (sample.get("detour") or {}) if isinstance(sample, dict) else {}
print("bundle closure_impact 有 SNTC0196 孤立人口:", sample.get("isolated_population"),
      "；應為 applicable 段數:", sum(1 for v in imp.values() if isinstance(v, dict) and v.get("applicable")))
