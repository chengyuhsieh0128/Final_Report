# -*- coding: utf-8 -*-
"""
建置「封路衝擊（孤島 / 繞道 / 分流）」預計算資料。

設計依據：commander-features-design workflow 規格 + 正確性審查（blocking）修正。
重點正確性原則（指揮官決策用，寧保守不誤報）：
  - 全頂點建圖（OSM 路口共用節點），純 Python，無 shapely/geopandas/networkx。
  - 對外錨點「多方向」：degree-1 邊界端點且其路段為 motorway/trunk/primary/secondary 類，
    不限北向，避免把往宜蘭(南)/桶後(東)仍可通的村里誤判為孤島。
  - 真孤島 = 封路後對「任一方向錨點」皆不可達；只對北向錨點不可達僅稱「往台北方向中斷」。
  - 孤島人口採村里質心整村「設籍」口徑（可加總），離網 >1.5km 村里不給數字，標需現地確認。
  - 元件數等以 WARNING 提示而非 assert 中止（資料更新不致整個壞掉）。
  - 繞道未含單行道/轉向/壅塞/AOI 外路網 → 一律標近似；不把 x1.0 當「可安全封閉」。
輸出：data/closure_impact.json，並把它併入 data/data_bundle.js；更新 dashboard_v2.json 摘要。
執行：L:\\2026_RS\\venv\\Scripts\\python.exe scripts\\build_closure_impact.py
"""
from __future__ import annotations

import sys
import os
import csv
import json
import math
import heapq
from collections import defaultdict, deque

try:
    sys.stdout.reconfigure(encoding="utf-8")
except Exception:
    pass

DASH = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA = os.path.join(DASH, "data")
POP_CSV = os.path.join(
    DASH, "..", "遙測期末報告所需data", "13_新北市精細分析資料",
    "03_人口村里", "處理後資料", "ntpc_village_population_centroids_wgs84.csv",
)

AOI_DISTRICTS = {"新店區", "烏來區", "石碇區", "坪林區", "深坑區"}
EXIT_HIGHWAYS = {
    "motorway", "trunk", "primary", "secondary",
    "motorway_link", "trunk_link", "primary_link", "secondary_link",
}
SNAP_DP = 5          # 約 1.1m，落在實測 0.5-10m 穩定區間
FAR_NODE_M = 1500.0  # 村里質心距最近路網節點 > 此值視為路網覆蓋不足
# 衝擊分析只對「平台建議封閉的候選」(告警以上) 評估。
# 主因：本圖層僅含 motorway~tertiary 主要道路，市區密集巷弄未納入，
# 對市區段做孤島判定會嚴重高估(假孤島，如安一路封後「孤立2萬人」)；
# 山區聯外道(告警多集中於此)的主要道路圖層接近實際完整路網，分析才可靠。
CLOSURE_CANDIDATE_ACTIONS = {"建議封路", "告警"}
DETOUR_ACTIONS = CLOSURE_CANDIDATE_ACTIONS
NEAR_SEG_M = 1500.0  # 非孤島候選段，取此範圍內最大村里做代表繞道
EXPECTED_COMPONENTS = 3


def load_json(path):
    with open(path, encoding="utf-8") as fh:
        return json.load(fh)


def hav(lon1, lat1, lon2, lat2):
    R = 6371000.0
    p1 = math.radians(lat1)
    p2 = math.radians(lat2)
    dp = math.radians(lat2 - lat1)
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * R * math.asin(min(1.0, math.sqrt(a)))


def nkey(lon, lat):
    return (round(lon, SNAP_DP), round(lat, SNAP_DP))


def main():
    roads = load_json(os.path.join(DATA, "south_aoi_roads_priority.geojson"))
    feats = roads["features"]
    print(f"道路 features: {len(feats)}")

    adj = defaultdict(list)        # node -> [(nbr, weight_min, seg_id)]
    und = defaultdict(set)         # node -> {nbr}
    seg_edges = defaultdict(list)  # seg_id -> [(u,v)]
    seg_node_set = defaultdict(set)
    node_segs = defaultdict(set)
    edge_seg = {}                  # (u,v) -> seg_id（供繞道路徑找出封閉段位置）
    node_ll = {}
    seg_info = {}

    for f in feats:
        p = f["properties"]
        sid = p["segment_id"]
        seg_info[sid] = p
        coords = f["geometry"]["coordinates"]
        pts = [(float(c[0]), float(c[1])) for c in coords]
        btt = float(p.get("baseline_travel_time_min") or 0.0)
        seglen = sum(hav(pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1])
                     for i in range(len(pts) - 1)) or 1e-9
        for i in range(len(pts) - 1):
            a, b = pts[i], pts[i + 1]
            ka, kb = nkey(*a), nkey(*b)
            node_ll[ka] = a
            node_ll[kb] = b
            if ka == kb:
                continue
            d = hav(a[0], a[1], b[0], b[1])
            w = btt * (d / seglen)
            adj[ka].append((kb, w, sid))
            adj[kb].append((ka, w, sid))
            und[ka].add(kb)
            und[kb].add(ka)
            seg_edges[sid].append((ka, kb))
            seg_node_set[sid].update((ka, kb))
            node_segs[ka].add(sid)
            node_segs[kb].add(sid)
            edge_seg[(ka, kb)] = sid
            edge_seg[(kb, ka)] = sid

    nodes = list(und.keys())
    degree = {n: len(und[n]) for n in nodes}
    print(f"節點: {len(nodes)}  邊(有向): {sum(len(v) for v in adj.values())}")

    # --- 連通元件（軟性警示）---
    seen = set()
    comp_sizes = []
    for n in nodes:
        if n in seen:
            continue
        q = deque([n]); seen.add(n); size = 0
        while q:
            x = q.popleft(); size += 1
            for y in und[x]:
                if y not in seen:
                    seen.add(y); q.append(y)
        comp_sizes.append(size)
    comp_sizes.sort(reverse=True)
    print(f"連通元件: {len(comp_sizes)}  前五大: {comp_sizes[:5]}")
    warnings = []
    if len(comp_sizes) != EXPECTED_COMPONENTS:
        msg = f"WARNING: 連通元件數 {len(comp_sizes)} != 預期 {EXPECTED_COMPONENTS}（資料可能已更新，請複核拓撲）"
        print(msg); warnings.append(msg)

    # --- 對外錨點（多方向，不限北向）---
    anchors = set()
    anchor_list = []
    for n in nodes:
        if degree[n] != 1:
            continue
        for sid in node_segs[n]:
            hw = str(seg_info[sid].get("highway") or "")
            if hw in EXIT_HIGHWAYS:
                anchors.add(n)
                lon, lat = node_ll[n]
                anchor_list.append({
                    "lon": lon, "lat": lat, "segment_id": sid,
                    "highway": hw, "ref": seg_info[sid].get("ref"),
                    "name": seg_info[sid].get("name"),
                })
                break
    print(f"對外錨點(多方向): {len(anchors)}")
    if not anchors:
        warnings.append("WARNING: 找不到任何對外錨點，孤島判定不可靠")

    def bfs_reach(blocked=None, sources=None):
        src = sources if sources is not None else anchors
        seen_ = set(src)
        q = deque(src)
        while q:
            x = q.popleft()
            for (y, _w, sid) in adj[x]:
                if blocked is not None and sid == blocked:
                    continue
                if y not in seen_:
                    seen_.add(y); q.append(y)
        return seen_

    base_reach = bfs_reach()
    pre_isolated = set(nodes) - base_reach
    print(f"基線可達錨點節點: {len(base_reach)} / {len(nodes)}  基線已孤立: {len(pre_isolated)}")

    # --- 最近節點指派（haversine 暴力）---
    node_items = [(n, node_ll[n][0], node_ll[n][1]) for n in nodes]

    def nearest(lon, lat):
        best, bd = None, 1e18
        for (n, nl, na) in node_items:
            d = hav(lon, lat, nl, na)
            if d < bd:
                bd = d; best = n
        return best, bd

    # 村里
    villages = []
    if os.path.exists(POP_CSV):
        with open(POP_CSV, encoding="utf-8") as fh:
            for row in csv.DictReader(fh):
                if (row.get("district") or "") not in AOI_DISTRICTS:
                    continue
                try:
                    lon = float(row["lon"]); lat = float(row["lat"])
                    tot = int(round(float(row.get("total") or 0)))
                except Exception:
                    continue
                villages.append({"district": row.get("district"), "village": row.get("village"),
                                 "total": tot, "lon": lon, "lat": lat})
    else:
        warnings.append(f"WARNING: 找不到人口檔 {POP_CSV}")
    for v in villages:
        n, d = nearest(v["lon"], v["lat"])
        v["node"] = n; v["dist"] = d; v["far"] = d > FAR_NODE_M
    print(f"AOI 村里: {len(villages)}  其中離網>1.5km: {sum(1 for v in villages if v['far'])}")

    # 設施 / 避難所
    def load_points(fname, cap_key=None, name_key=None, type_key=None):
        out = []
        path = os.path.join(DATA, fname)
        if not os.path.exists(path):
            return out
        gj = load_json(path)
        for f in gj.get("features", []):
            g = f.get("geometry") or {}
            if g.get("type") != "Point":
                continue
            lon, lat = g["coordinates"][0], g["coordinates"][1]
            p = f.get("properties") or {}
            rec = {"lon": lon, "lat": lat}
            if type_key:
                rec["type"] = p.get(type_key)
            if name_key:
                rec["name"] = p.get(name_key)
            if cap_key:
                try:
                    rec["cap"] = int(round(float(p.get(cap_key) or 0)))
                except Exception:
                    rec["cap"] = 0
            out.append(rec)
        return out

    facilities = load_points("south_aoi_facilities.geojson", name_key="facility_name", type_key="facility_type")
    shelters = load_points("south_aoi_shelters.geojson", cap_key="預計收容人數", name_key="避難收容處所名稱")
    for pt in facilities + shelters:
        n, d = nearest(pt["lon"], pt["lat"])
        pt["node"] = n
    print(f"設施: {len(facilities)}  避難所: {len(shelters)}")

    # 北向錨點集合（用於「往台北方向中斷」判定，與真孤島區分）
    north_anchors = {nkey(a["lon"], a["lat"]) for a in anchor_list if a["lat"] > 24.99}

    # --- Dijkstra（含封段，回傳距離與前驅以便重建路徑）---
    def dijkstra(src, blocked=None):
        dist = {src: 0.0}
        prev = {}
        pq = [(0.0, src)]
        while pq:
            d, x = heapq.heappop(pq)
            if d > dist.get(x, 1e18):
                continue
            for (y, w, sid) in adj[x]:
                if blocked is not None and sid == blocked:
                    continue
                nd = d + w
                if nd < dist.get(y, 1e18):
                    dist[y] = nd
                    prev[y] = x
                    heapq.heappush(pq, (nd, y))
        return dist, prev

    base_dist_cache = {}

    def base_dist(node):
        if node not in base_dist_cache:
            base_dist_cache[node] = dijkstra(node)
        return base_dist_cache[node]

    def path_nodes(prev, src, dst):
        if dst != src and dst not in prev:
            return None
        seq = [dst]
        cur = dst
        guard = 0
        while cur != src and guard < 100000:
            cur = prev.get(cur)
            guard += 1
            if cur is None:
                return None
            seq.append(cur)
        seq.reverse()
        return seq

    def diversion_point(base_path, closed_sid):
        """封閉段在原最短路上的上游、最近的高 degree(>=3) 路口 = 建議分流點。"""
        if not base_path:
            return None
        cut_idx = None
        for i in range(len(base_path) - 1):
            if edge_seg.get((base_path[i], base_path[i + 1])) == closed_sid:
                cut_idx = i
                break
        if cut_idx is None:
            return None
        for j in range(cut_idx, -1, -1):
            node = base_path[j]
            if degree.get(node, 0) >= 3:
                lon, lat = node_ll[node]
                roads = [seg_info[s].get("name") or seg_info[s].get("ref")
                         for s in node_segs[node]
                         if (seg_info[s].get("name") or seg_info[s].get("ref"))]
                road = "／".join(sorted(set(r for r in roads if r))[:2]) or "路口"
                return {"lon": lon, "lat": lat, "road": road}
        return None

    FAC_LABEL = {"hospital": "醫院", "emergency_hospital": "急救責任醫院",
                 "fire": "消防", "police": "警察", "school": "學校",
                 "school_landmark": "學校"}

    impact = {}
    island_alert_segments = []
    for sid in seg_edges:
        rec = seg_info[sid].get("recommended_action")
        if rec not in CLOSURE_CANDIDATE_ACTIONS:
            impact[sid] = {
                "segment_id": sid,
                "name": seg_info[sid].get("name"),
                "recommended_action": rec,
                "applicable": False,
                "note": "非建議封閉候選；孤島/繞道衝擊分析適用於『告警』以上山區聯外道（市區巷弄未納入主要道路圖層，做孤島判定會高估）。",
            }
            continue
        after = bfs_reach(blocked=sid)
        lost = base_reach - after  # 封 sid 後從可達變不可達的節點
        iso_v = [v for v in villages if v["node"] in base_reach and v["node"] in lost]
        iso_pop = sum(v["total"] for v in iso_v if not v["far"])
        far_v = [v for v in iso_v if v["far"]]
        # 孤立道路：其他段（≠sid）的所有節點都落在 lost
        iso_segs = [s for s in seg_node_set
                    if s != sid and seg_node_set[s] and seg_node_set[s] <= lost]
        iso_km = round(sum(float(seg_info[s].get("length_km") or 0) for s in iso_segs), 2)
        fac_in = [fa for fa in facilities if fa["node"] in lost]
        sh_in = [sh for sh in shelters if sh["node"] in lost]
        fac_counts = defaultdict(int)
        for fa in fac_in:
            fac_counts[FAC_LABEL.get(str(fa.get("type")), "其他")] += 1
        shelter_cap = sum(sh.get("cap", 0) for sh in sh_in)

        has_island = bool(iso_v) or bool(iso_segs)
        # 防禦：孤立設籍人口異常大(>5000)多為市區路網不完整造成的假孤島 → 降可信度並註記
        suspect_urban = iso_pop > 5000
        island_conf = "低" if (any(v["far"] for v in iso_v) or suspect_urban or not anchors) else "中"

        entry = {
            "segment_id": sid,
            "name": seg_info[sid].get("name"),
            "recommended_action": rec,
            "applicable": True,
            "has_island": has_island,
            "suspect_urban_artifact": suspect_urban,
            "isolated_population": iso_pop,                       # 設籍口徑，可加總
            "isolated_villages": [{"village": v["village"], "district": v["district"],
                                   "total": v["total"]} for v in iso_v if not v["far"]],
            "uncertain_villages": [{"village": v["village"], "district": v["district"]}
                                   for v in far_v],               # 離網，不給人口數
            "islanded_road_km": iso_km,
            "islanded_segment_count": len(iso_segs),
            "islanded_segment_ids": iso_segs,                     # 供地圖畫孤立路段
            "isolated_village_points": [                          # 供地圖標孤島村里
                {"village": v["village"], "total": v["total"], "lon": v["lon"], "lat": v["lat"]}
                for v in iso_v if not v["far"]
            ],
            "island_facilities": dict(fac_counts),
            "island_shelter_count": len(sh_in),
            "island_shelter_capacity": shelter_cap,
            "island_confidence": island_conf,
            "detour": None,
        }

        if rec in DETOUR_ACTIONS:
            relv = None
            if iso_v:
                relv = max(iso_v, key=lambda v: v["total"])
            else:
                segnodes = seg_node_set[sid]
                best, bestpop = None, -1
                for v in villages:
                    if v["far"]:
                        continue
                    dmin = min((hav(v["lon"], v["lat"], node_ll[u][0], node_ll[u][1])
                                for u in segnodes), default=1e18)
                    if dmin <= NEAR_SEG_M and v["total"] > bestpop:
                        bestpop = v["total"]; best = v
                relv = best
            if relv is not None:
                src = relv["node"]
                d0, p0 = base_dist(src)
                reach_anchors = [a for a in anchors if a in d0]
                if reach_anchors:
                    dst = max(reach_anchors, key=lambda a: node_ll[a][1])  # 最北 = 朝台北
                    base_min = d0[dst]
                    d1, p1 = dijkstra(src, blocked=sid)
                    no_path = dst not in d1
                    after_min = None if no_path else d1[dst]
                    mult = None if (no_path or base_min <= 0) else round(after_min / base_min, 2)
                    # 區分「真孤島」與「僅往台北方向中斷」
                    reach_any_anchor_after = any(a in d1 for a in anchors)
                    direction_note = None
                    if no_path:
                        if reach_any_anchor_after:
                            direction_note = "往台北方向聯外中斷，但仍可經其他方向錨點（南/東），需現地確認"
                        else:
                            direction_note = "封閉後對所有方向對外錨點皆不可達（AOI 內），潛在真孤島，需確認 AOI 外聯外道"
                    # 繞道路徑幾何（封閉後）供地圖；分流點由原最短路推導
                    detour_path = None
                    diversion = None
                    if not no_path:
                        seq = path_nodes(p1, src, dst)
                        if seq:
                            detour_path = [[round(node_ll[n][0], 6), round(node_ll[n][1], 6)] for n in seq]
                        base_seq = path_nodes(p0, src, dst)
                        diversion = diversion_point(base_seq, sid)
                    entry["detour"] = {
                        "src_village": relv["village"],
                        "src_point": [round(node_ll[src][0], 6), round(node_ll[src][1], 6)],
                        "baseline_min": round(base_min, 1),
                        "after_min": None if after_min is None else round(after_min, 1),
                        "delta_min": None if after_min is None else round(after_min - base_min, 1),
                        "multiplier": mult,
                        "no_path": no_path,
                        "direction_note": direction_note,
                        "detour_path": detour_path,
                        "diversion_point": diversion,
                    }

        impact[sid] = entry
        if rec in ("告警", "建議封路") and (iso_pop > 0 or iso_segs):
            island_alert_segments.append(sid)

    # 驗證輸出（印關鍵案例）
    print("\n=== 驗證關鍵案例 ===")
    for sid in ("SNTC0196", "SNTC0666", "SNTC0258", "SNTC0228", "SNTC0181"):
        e = impact.get(sid)
        if e:
            det = e.get("detour") or {}
            print(f"{sid} {e['name']}: 孤立人口={e['isolated_population']} "
                  f"村={[v['village'] for v in e['isolated_villages']]} "
                  f"孤立道路={e['islanded_road_km']}km/{e['islanded_segment_count']}段 "
                  f"繞道 no_path={det.get('no_path')} mult={det.get('multiplier')}")
    n_island_alert = len(island_alert_segments)
    print(f"\n告警以上且封後切斷人口/道路的段數: {n_island_alert}  -> {island_alert_segments}")
    max_iso = max((e.get("isolated_population", 0) for e in impact.values()), default=0)
    print(f"最大單段孤立設籍人口: {max_iso}")

    out = {
        "meta": {
            "method": "全頂點建圖 + 多方向對外錨點 + 封段 BFS 連通/Dijkstra 繞道（純 Python）",
            "snap_decimal_places": SNAP_DP,
            "far_node_threshold_m": FAR_NODE_M,
            "anchor_rule": "degree-1 邊界端點且路段為 motorway/trunk/primary/secondary 類（多方向）",
            "components": len(comp_sizes),
            "component_sizes_top": comp_sizes[:5],
            "anchor_count": len(anchors),
            "base_reach_nodes": len(base_reach),
            "pre_isolated_nodes": len(pre_isolated),
            "village_count": len(villages),
            "village_far_count": sum(1 for v in villages if v["far"]),
            "potential_island_alert_count": n_island_alert,
            "max_isolated_population": max_iso,
            "honesty_notes": [
                "孤立人口為村里設籍數，非災時實際在地人數，須現地清查。",
                "繞道未含單行道/路口轉向/壅塞/雨天降速/AOI 外路網，連通偏樂觀、為相對近似。",
                "孤島判定基於主要道路圖層（次要/產業道未納），一律視為潛在孤島，需現地確認。",
                "離網 >1.5km 村里不估人口，僅標需現地確認。",
            ],
            "warnings": warnings,
        },
        "anchors": anchor_list,
        "impact": impact,
    }

    out_path = os.path.join(DATA, "closure_impact.json")
    with open(out_path, "w", encoding="utf-8") as fh:
        json.dump(out, fh, ensure_ascii=False, separators=(",", ":"))
    print(f"\n已寫出 {out_path}  ({os.path.getsize(out_path)/1024:.0f} KB)")

    update_data_bundle(out)
    update_dashboard_summary(out["meta"])


def update_data_bundle(closure_obj):
    """把 closure_impact.json 併入 data_bundle.js 的 window.V2_DATA_BUNDLE（離線 file:// 用）。"""
    bundle_path = os.path.join(DATA, "data_bundle.js")
    if not os.path.exists(bundle_path):
        print("略過 data_bundle.js（不存在）")
        return
    text = open(bundle_path, encoding="utf-8").read()
    prefix = "window.V2_DATA_BUNDLE = "
    start = text.find(prefix)
    if start < 0:
        print("WARNING: data_bundle.js 格式非預期，未更新")
        return
    json_start = start + len(prefix)
    end = text.rfind(";")
    try:
        bundle = json.loads(text[json_start:end])
    except Exception as exc:
        print(f"WARNING: 解析 data_bundle.js 失敗，未更新：{exc}")
        return
    bundle["closure_impact.json"] = closure_obj
    new_text = prefix + json.dumps(bundle, ensure_ascii=False, separators=(",", ":")) + ";\n"
    with open(bundle_path, "w", encoding="utf-8") as fh:
        fh.write(new_text)
    print(f"已更新 data_bundle.js（含 closure_impact.json，{os.path.getsize(bundle_path)/1024/1024:.1f} MB）")


def update_dashboard_summary(meta):
    path = os.path.join(DATA, "dashboard_v2.json")
    if not os.path.exists(path):
        return
    db = load_json(path)
    summary = db.get("south_aoi", {}).get("summary", {})
    summary["potential_island_alert_count"] = meta["potential_island_alert_count"]
    summary["max_isolated_population"] = meta["max_isolated_population"]
    summary["closure_impact_method"] = meta["method"]
    with open(path, "w", encoding="utf-8") as fh:
        json.dump(db, fh, ensure_ascii=False, indent=2)
    print("已更新 dashboard_v2.json 摘要（potential_island_alert_count / max_isolated_population）")


if __name__ == "__main__":
    main()
