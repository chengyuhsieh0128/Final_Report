# -*- coding: utf-8 -*-
"""山陀兒雨量空間內插方法比較：IDW vs Ordinary Kriging vs Random Forest。
以全臺 130 個山陀兒有效雨量站、留一交叉驗證（LOOCV）比較三法的 RMSE/MAE/R²。
（AOI 僅 4 站，4 點無法穩定做 Kriging/RF，故方法學比較在全臺站點層級進行。）
輸出：data/rainfall_methods_comparison.json；圖：簡報/render/rain_methods_metrics.png、rain_methods_surfaces.png
執行：L:\\2026_RS\\venv\\Scripts\\python.exe scripts\\rainfall_methods_compare.py
"""
from __future__ import annotations
import sys, os, json
import numpy as np
import pandas as pd
from scipy.optimize import curve_fit
from scipy.spatial.distance import cdist
from sklearn.ensemble import RandomForestRegressor
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
from matplotlib.colors import ListedColormap, BoundaryNorm

try:
    sys.stdout.reconfigure(encoding="utf-8")
except Exception:
    pass

DASH = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CSV = os.path.join(DASH, "..", "遙測期末報告所需data", "13_新北市精細分析資料",
                   "01_雨量_歷史颱風", "處理後資料",
                   "202418_KRATHON_station_event_summary_with_metadata.csv")
OUT_JSON = os.path.join(DASH, "data", "rainfall_methods_comparison.json")
FIG_DIR = r"L:\2026_RS\期末報告\簡報\render"

# ---- load valid stations ----
df = pd.read_csv(CSV)
df = df[df["quality_flag"] != "no_valid_data"].copy()
df = df.dropna(subset=["StationLatitude", "StationLongitude", "accumulated_rainfall_mm"])
df = df[df["accumulated_rainfall_mm"] >= 0].reset_index(drop=True)
n = len(df)
lat = df["StationLatitude"].to_numpy(float)
lon = df["StationLongitude"].to_numpy(float)
z = df["accumulated_rainfall_mm"].to_numpy(float)
alt = pd.to_numeric(df["StationAltitude"], errors="coerce")
alt = alt.fillna(alt.median()).to_numpy(float)
lat0 = lat.mean()
xm = lon * 111320.0 * np.cos(np.radians(lat0))
ym = lat * 110540.0
coords = np.column_stack([xm, ym])
D = cdist(coords, coords)
print(f"有效雨量站 n={n}；累積雨量 min={z.min():.0f} max={z.max():.0f} mean={z.mean():.0f} mm")

def metrics(pred):
    pred = np.clip(pred, 0, None)
    err = pred - z
    rmse = float(np.sqrt(np.mean(err ** 2)))
    mae = float(np.mean(np.abs(err)))
    r2 = float(1 - np.sum(err ** 2) / np.sum((z - z.mean()) ** 2))
    return {"rmse": round(rmse, 1), "mae": round(mae, 1), "r2": round(r2, 3)}

# ---- IDW (p=2) LOOCV ----
def idw_loocv(power=2.0):
    pred = np.zeros(n)
    for i in range(n):
        d = D[i].copy(); d[i] = np.inf
        w = 1.0 / np.power(d, power)
        pred[i] = np.sum(w * z) / np.sum(w)
    return pred

# ---- Ordinary Kriging：擬合指數變異圖 ----
iu = np.triu_indices(n, 1)
h_all = D[iu]
g_all = 0.5 * (z[iu[0]] - z[iu[1]]) ** 2
hmax = np.percentile(h_all, 90)
nb = 15
edges = np.linspace(0, hmax, nb + 1)
b = np.digitize(h_all, edges)
hb, gb = [], []
for k in range(1, nb + 1):
    m = b == k
    if m.sum() > 10:
        hb.append(h_all[m].mean()); gb.append(g_all[m].mean())
hb, gb = np.array(hb), np.array(gb)

def vexp(h, nugget, sill, rng):
    return nugget + sill * (1.0 - np.exp(-h / rng))

p0 = [max(gb.min(), 1.0), max(gb.max() - gb.min(), 1.0), hmax / 3.0]
popt, _ = curve_fit(vexp, hb, gb, p0=p0,
                    bounds=([0, 0, 1.0], [gb.max() + 1, gb.max() * 3 + 1, hmax * 5]),
                    maxfev=20000)
nugget, sill, rng = [float(v) for v in popt]
print(f"變異圖（指數）：nugget={nugget:.0f} sill={sill:.0f} range={rng/1000:.1f} km")

def gamma(hh):
    return vexp(hh, nugget, sill, rng)

def krige_loocv():
    pred = np.zeros(n)
    for i in range(n):
        idxs = np.array([j for j in range(n) if j != i])
        k = len(idxs)
        G = np.ones((k + 1, k + 1))
        G[:k, :k] = gamma(D[np.ix_(idxs, idxs)])
        G[k, k] = 0.0
        g0 = np.ones(k + 1)
        g0[:k] = gamma(D[i, idxs])
        try:
            w = np.linalg.solve(G, g0)
        except np.linalg.LinAlgError:
            w = np.linalg.lstsq(G, g0, rcond=None)[0]
        pred[i] = float(np.sum(w[:k] * z[idxs]))
    return pred

# ---- Random Forest（特徵：經度、緯度、高程）LOOCV ----
feats = np.column_stack([xm, ym, alt])
def rf_loocv():
    pred = np.zeros(n)
    for i in range(n):
        tr = np.array([j for j in range(n) if j != i])
        rf = RandomForestRegressor(n_estimators=300, random_state=0, n_jobs=-1)
        rf.fit(feats[tr], z[tr])
        pred[i] = float(rf.predict(feats[i:i + 1])[0])
    return pred

print("計算 LOOCV ...")
res = {
    "IDW": {**metrics(idw_loocv()), "note": "反距離加權 power=2"},
    "Ordinary Kriging": {**metrics(krige_loocv()),
                          "variogram": "exponential",
                          "nugget": round(nugget, 1), "sill": round(sill, 1),
                          "range_km": round(rng / 1000.0, 1)},
    "Random Forest": {**metrics(rf_loocv()),
                       "n_estimators": 300, "features": "lon, lat, elevation"},
}
best = min(res, key=lambda m: res[m]["rmse"])
out = {
    "event": "202418 KRATHON",
    "target": "accumulated_rainfall_mm",
    "n_stations": int(n),
    "validation": "leave-one-out cross-validation (LOOCV)",
    "scope_note": "全臺 130 站方法學比較；AOI 僅 4 站故操作上採 IDW。",
    "methods": res,
    "best_by_rmse": best,
}
os.makedirs(os.path.dirname(OUT_JSON), exist_ok=True)
with open(OUT_JSON, "w", encoding="utf-8") as fh:
    json.dump(out, fh, ensure_ascii=False, indent=2)

print("\n=== LOOCV 比較（全臺 {} 站）===".format(n))
print(f"{'method':<18}{'RMSE(mm)':>10}{'MAE(mm)':>10}{'R2':>8}")
for m, v in res.items():
    print(f"{m:<18}{v['rmse']:>10}{v['mae']:>10}{v['r2']:>8}")
print(f"best by RMSE: {best}")
print("已寫出", OUT_JSON)

# ===== 圖 1：RMSE / MAE 長條圖 =====
methods = list(res.keys())
rmses = [res[m]["rmse"] for m in methods]
maes = [res[m]["mae"] for m in methods]
fig, ax = plt.subplots(figsize=(7.2, 4.2), dpi=200)
xpos = np.arange(len(methods)); bw = 0.38
ax.bar(xpos - bw / 2, rmses, bw, label="RMSE (mm)", color="#0F766E")
ax.bar(xpos + bw / 2, maes, bw, label="MAE (mm)", color="#F59E0B")
for i, v in enumerate(rmses):
    ax.text(xpos[i] - bw / 2, v + 2, f"{v:.0f}", ha="center", va="bottom", fontsize=9)
for i, v in enumerate(maes):
    ax.text(xpos[i] + bw / 2, v + 2, f"{v:.0f}", ha="center", va="bottom", fontsize=9)
ax.set_xticks(xpos)
ax.set_xticklabels(["IDW (p=2)", "Ordinary\nKriging", "Random\nForest"], fontsize=10)
ax.set_ylabel("Error (mm)")
ax.set_title("Rainfall interpolation — LOOCV error (n={} stations)".format(n), fontsize=11)
ax.legend(frameon=False)
ax.spines[["top", "right"]].set_visible(False)
ax.grid(axis="y", color="#E2E8F0", lw=0.6)
fig.tight_layout()
fig.savefig(os.path.join(FIG_DIR, "rain_methods_metrics.png"), bbox_inches="tight")
plt.close(fig)
print("已寫出 rain_methods_metrics.png")

# ===== 圖 2：三方法內插面（空間，僅經緯度，公平比較）=====
RAIN_BOUNDS = [0, 100, 300, 600, 1000, 1500, 3000]
RAIN_COLORS = ["#60a5fa", "#06b6d4", "#facc15", "#f97316", "#dc2626", "#7f1d1d"]
cmap = ListedColormap(RAIN_COLORS); norm = BoundaryNorm(RAIN_BOUNDS, cmap.N)
pad = 0.15
gx = np.linspace(lon.min() - pad, lon.max() + pad, 140)
gy = np.linspace(lat.min() - pad, lat.max() + pad, 180)
GX, GY = np.meshgrid(gx, gy)
gxm = GX * 111320.0 * np.cos(np.radians(lat0)); gym = GY * 110540.0
gpts = np.column_stack([gxm.ravel(), gym.ravel()])
Dg = cdist(gpts, coords)  # grid x stations

# IDW grid
w = 1.0 / np.power(np.where(Dg < 1, 1, Dg), 2.0)
idw_s = (w @ z) / w.sum(axis=1)
# Kriging grid（向量化）
k = n
G = np.ones((k + 1, k + 1)); G[:k, :k] = gamma(D); G[k, k] = 0.0
Ginv = np.linalg.pinv(G)
G0 = np.ones((k + 1, gpts.shape[0])); G0[:k, :] = gamma(Dg.T)
Wk = Ginv @ G0
krg_s = (Wk[:k, :].T @ z)
# RF grid（僅 lon/lat，公平的空間推估面）
rf2 = RandomForestRegressor(n_estimators=300, random_state=0, n_jobs=-1)
rf2.fit(np.column_stack([xm, ym]), z)
rf_s = rf2.predict(gpts)

surfaces = [("IDW (p=2)", idw_s), ("Ordinary Kriging", krg_s), ("Random Forest (lon/lat)", rf_s)]
fig, axes = plt.subplots(1, 3, figsize=(12.5, 5.2), dpi=200)
for ax, (name, s) in zip(axes, surfaces):
    s = np.clip(s, 0, None).reshape(GX.shape)
    im = ax.pcolormesh(GX, GY, s, cmap=cmap, norm=norm, shading="auto")
    ax.scatter(lon, lat, c="k", s=5, alpha=0.5)
    ax.set_title(name, fontsize=11)
    ax.set_xticks([]); ax.set_yticks([]); ax.set_aspect("equal")
cb = fig.colorbar(im, ax=axes, fraction=0.025, pad=0.02, ticks=RAIN_BOUNDS)
cb.set_label("Accumulated rainfall (mm)")
fig.suptitle("Krathon (202418) rainfall surfaces by interpolation method", fontsize=12, y=0.98)
fig.savefig(os.path.join(FIG_DIR, "rain_methods_surfaces.png"), bbox_inches="tight")
plt.close(fig)
print("已寫出 rain_methods_surfaces.png")
print("DONE")
