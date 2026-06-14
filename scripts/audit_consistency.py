# -*- coding: utf-8 -*-
"""內容一致性稽核：交叉比對 dashboard_v2.json / south_aoi_roads_priority.geojson /
district_summary.csv / top20_priority_roads.csv 的關鍵數值是否完全一致。
執行：L:\\2026_RS\\venv\\Scripts\\python.exe scripts\\audit_consistency.py
"""
from __future__ import annotations
import sys, os, json, csv
from collections import Counter

try:
    sys.stdout.reconfigure(encoding="utf-8")
except Exception:
    pass

DATA = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "data")

def load_json(name):
    with open(os.path.join(DATA, name), encoding="utf-8") as fh:
        return json.load(fh)

def load_csv(name):
    with open(os.path.join(DATA, name), encoding="utf-8-sig") as fh:
        return list(csv.DictReader(fh))

db = load_json("dashboard_v2.json")
roads = load_json("south_aoi_roads_priority.geojson")["features"]
dist_csv = load_csv("district_summary.csv")
top_csv = load_csv("top20_priority_roads.csv")

south = db["south_aoi"]
summary = south["summary"]
props = [f["properties"] for f in roads]
n = len(props)
issues = []
oks = []

def check(name, cond, detail=""):
    (oks if cond else issues).append(f"{'OK ' if cond else 'MISMATCH '} {name}{(' — ' + detail) if detail else ''}")

# 1) 路段總數
check("road_segments 總數", summary.get("road_segments") == n, f"summary={summary.get('road_segments')} geojson={n}")

# 2) recommended_action 計數：geojson vs summary.action_counts
geo_actions = Counter(p.get("recommended_action") for p in props)
sum_actions = summary.get("action_counts", {})
for act in ["觀察", "預警", "告警", "建議封路"]:
    check(f"action '{act}'", int(geo_actions.get(act, 0)) == int(sum_actions.get(act, 0)),
          f"geojson={geo_actions.get(act,0)} summary={sum_actions.get(act,0)}")
# summary 的 alerts/warnings/recommended_closures 一致性
check("summary.alerts == 告警數", int(summary.get("alerts", -1)) == int(geo_actions.get("告警", 0)),
      f"summary.alerts={summary.get('alerts')} geojson告警={geo_actions.get('告警',0)}")
check("summary.warnings == 預警數", int(summary.get("warnings", -1)) == int(geo_actions.get("預警", 0)))
check("summary.recommended_closures == 建議封路數", int(summary.get("recommended_closures", -1)) == int(geo_actions.get("建議封路", 0)))

# 3) risk_level 計數
geo_levels = Counter(p.get("risk_level") for p in props)
sum_levels = summary.get("level_counts", {})
for lv in set(list(geo_levels) + list(sum_levels)):
    check(f"risk_level '{lv}'", int(geo_levels.get(lv, 0)) == int(sum_levels.get(lv, 0)),
          f"geojson={geo_levels.get(lv,0)} summary={sum_levels.get(lv,0)}")

# 4) priority max/mean
geo_pmax = round(max(float(p.get("priority_score") or 0) for p in props), 2)
geo_pmean = round(sum(float(p.get("priority_score") or 0) for p in props) / n, 2)
check("priority_max", abs(float(summary.get("priority_max", -1)) - geo_pmax) < 0.05, f"summary={summary.get('priority_max')} geojson={geo_pmax}")
check("priority_mean", abs(float(summary.get("priority_mean", -1)) - geo_pmean) < 0.05, f"summary={summary.get('priority_mean')} geojson={geo_pmean}")

# 5) district_summary：geojson 分組 vs dashboard_v2.json.district_summary vs district_summary.csv
geo_dist = Counter(p.get("district") for p in props)
db_dist = {d["district"]: int(d["segments"]) for d in south.get("district_summary", [])}
csv_dist = {d["district"]: int(d["segments"]) for d in dist_csv}
for dname in set(list(geo_dist) + list(db_dist) + list(csv_dist)):
    g, b, c = int(geo_dist.get(dname, 0)), int(db_dist.get(dname, 0)), int(csv_dist.get(dname, 0))
    check(f"district '{dname}' segments", g == b == c, f"geojson={g} dashboard={b} csv={c}")
check("district_summary segments 加總 == 路段數", sum(geo_dist.values()) == n, f"sum={sum(geo_dist.values())} n={n}")

# 6) Top20：dashboard_v2.json.top20 vs top20_priority_roads.csv vs geojson 前 20
db_top = south.get("top20_priority_roads", [])
db_top_ids = [r.get("segment_id") for r in db_top]
csv_top_ids = [r.get("segment_id") for r in top_csv]
check("Top20 段數(dashboard)", len(db_top) == 20, f"len={len(db_top)}")
check("Top20 段數(csv)", len(top_csv) == 20, f"len={len(top_csv)}")
check("Top20 dashboard==csv 順序/ID", db_top_ids == csv_top_ids,
      f"first5 db={db_top_ids[:5]} csv={csv_top_ids[:5]}")
geo_sorted = sorted(props, key=lambda p: float(p.get("priority_score") or 0), reverse=True)
geo_top_ids = [p.get("segment_id") for p in geo_sorted[:20]]
check("Top20 == geojson 依 priority 前20(集合)", set(db_top_ids) == set(geo_top_ids),
      f"only_in_db={set(db_top_ids)-set(geo_top_ids)} only_in_geo={set(geo_top_ids)-set(db_top_ids)}")
check("Top1 priority == geojson 最大", abs(float(db_top[0].get("priority_score") or 0) - geo_pmax) < 0.05,
      f"top1={db_top[0].get('priority_score')} geomax={geo_pmax}")

print("=== 內容一致性稽核 ===")
print(f"通過 {len(oks)} 項；不一致 {len(issues)} 項\n")
for s in issues:
    print(s)
if not issues:
    print("（全部一致，無內容不一致問題）")
print("\n--- 摘要 ---")
print(f"路段 {n}；action {dict(geo_actions)}；risk_level {dict(geo_levels)}")
print(f"priority max={geo_pmax} mean={geo_pmean}")
print(f"district {dict(geo_dist)}")
