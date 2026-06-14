from __future__ import annotations

import json
import math
import shutil
from pathlib import Path
from typing import Any

import geopandas as gpd
import numpy as np
import pandas as pd
import rasterio
from rasterio.features import geometry_mask
from rasterio.windows import Window, from_bounds
from shapely.geometry import LineString, MultiLineString, Point, mapping


SCRIPT_DIR = Path(__file__).resolve().parent
UI_DIR = SCRIPT_DIR.parent
PROJECT_DIR = UI_DIR.parents[1]
OUT_DIR = UI_DIR / "data"

TARGET_DISTRICTS = ["新店區", "烏來區", "石碇區", "坪林區"]
TARGET_MODE_NAME = "新北南側山區主案例"
WGS84 = "EPSG:4326"
TWD97_TM2 = "EPSG:3826"


def find_one(pattern: str, *, prefer: str | None = None) -> Path:
    matches = [p for p in PROJECT_DIR.rglob(pattern) if p.is_file()]
    if prefer:
        preferred = [p for p in matches if prefer in str(p)]
        if preferred:
            return preferred[0]
    if not matches:
        raise FileNotFoundError(f"Cannot find {pattern} under {PROJECT_DIR}")
    return matches[0]


def clean_number(value: Any, default: float = 0.0) -> float:
    if value is None:
        return default
    if isinstance(value, float) and math.isnan(value):
        return default
    try:
        return float(str(value).replace(",", "").strip())
    except Exception:
        return default


def clamp(value: float, low: float = 0.0, high: float = 100.0) -> float:
    return max(low, min(high, value))


def normalize(value: float, upper: float) -> float:
    if upper <= 0:
        return 0.0
    return clamp((value / upper) * 100.0)


def road_speed_kmh(row: pd.Series) -> float:
    explicit = clean_number(row.get("maxspeed"), default=0.0)
    if 10 <= explicit <= 110:
        return explicit
    highway = str(row.get("highway") or "")
    if "motorway" in highway:
        return 80.0
    if "trunk" in highway:
        return 60.0
    if "primary" in highway:
        return 50.0
    if "secondary" in highway:
        return 40.0
    return 30.0


def road_class_importance(highway: str) -> float:
    highway = highway or ""
    if "motorway" in highway:
        return 100.0
    if "trunk" in highway:
        return 88.0
    if "primary" in highway:
        return 74.0
    if "secondary" in highway:
        return 56.0
    if "tertiary" in highway:
        return 42.0
    return 30.0


def fallback_aadt(highway: str) -> float:
    highway = highway or ""
    if "motorway" in highway:
        return 50000.0
    if "trunk" in highway:
        return 26000.0
    if "primary" in highway:
        return 15000.0
    if "secondary" in highway:
        return 7000.0
    if "tertiary" in highway:
        return 3000.0
    return 1500.0


def risk_level(score: float) -> str:
    if score >= 80:
        return "extreme"
    if score >= 65:
        return "high"
    if score >= 50:
        return "moderate"
    return "low"


def recommended_action(hazard: float, impact: float, priority: float) -> str:
    if hazard >= 88 or (hazard >= 80 and priority >= 70):
        return "建議封路"
    if hazard >= 70 or priority >= 65:
        return "告警"
    if hazard >= 55 or priority >= 50:
        return "預警"
    return "觀察"


def load_geologic_layers() -> dict[str, gpd.GeoDataFrame]:
    ntpc_boundary = find_one("新北市界.shp")
    ntpc_dir = ntpc_boundary.parent
    layers = {
        "dip_slope": ntpc_dir / "順向坡﹍新北市.shp",
        "debris_slide": ntpc_dir / "岩屑崩滑﹍新北市.shp",
        "rock_slide": ntpc_dir / "岩體滑動﹍新北市.shp",
        "rockfall": ntpc_dir / "落石﹍新北市.shp",
    }
    result: dict[str, gpd.GeoDataFrame] = {}
    for key, path in layers.items():
        if path.exists():
            result[key] = gpd.read_file(path).to_crs(TWD97_TM2)
    return result


def idw_rainfall(
    point: Point,
    stations: gpd.GeoDataFrame,
    value_col: str,
    power: float = 2.0,
) -> tuple[float, float, str]:
    if stations.empty:
        return 0.0, math.nan, "missing"
    distances = stations.geometry.distance(point).replace(0, 0.001)
    nearest_m = float(distances.min())
    vals = pd.to_numeric(stations[value_col], errors="coerce").fillna(0.0).to_numpy()
    weights = 1.0 / np.power(distances.to_numpy(), power)
    estimate = float(np.sum(vals * weights) / np.sum(weights))
    method = "IDW_p2_4_NTPC_stations"
    return estimate, nearest_m / 1000.0, method


def sample_slope_for_buffers(
    roads_tm2: gpd.GeoDataFrame,
    dem_path: Path,
    buffer_m: float = 50.0,
) -> gpd.GeoDataFrame:
    roads_tm2 = roads_tm2.copy()
    buffered = roads_tm2.geometry.buffer(buffer_m)
    total_bounds = buffered.total_bounds
    pad = 200.0
    bounds = (
        total_bounds[0] - pad,
        total_bounds[1] - pad,
        total_bounds[2] + pad,
        total_bounds[3] + pad,
    )

    with rasterio.open(dem_path) as src:
        window = from_bounds(*bounds, transform=src.transform)
        window = window.round_offsets().round_lengths()
        data = src.read(1, window=window, masked=True).astype("float32")
        transform = src.window_transform(window)
        y_res, x_res = abs(src.res[1]), abs(src.res[0])

    elevation = np.asarray(data.filled(np.nan), dtype="float32")
    gy, gx = np.gradient(elevation, y_res, x_res)
    slope_deg = np.degrees(np.arctan(np.sqrt(gx**2 + gy**2)))
    slope_deg[~np.isfinite(elevation)] = np.nan

    means: list[float] = []
    maxs: list[float] = []
    p90s: list[float] = []
    counts: list[int] = []

    out_shape = slope_deg.shape
    for geom in buffered:
        geom_bounds = geom.bounds
        local_window = from_bounds(*geom_bounds, transform=transform)
        local_window = local_window.round_offsets().round_lengths()
        row_off = max(0, int(local_window.row_off))
        col_off = max(0, int(local_window.col_off))
        height = max(1, int(local_window.height))
        width = max(1, int(local_window.width))
        row_stop = min(out_shape[0], row_off + height)
        col_stop = min(out_shape[1], col_off + width)
        if row_off >= row_stop or col_off >= col_stop:
            means.append(math.nan)
            maxs.append(math.nan)
            p90s.append(math.nan)
            counts.append(0)
            continue

        subset = slope_deg[row_off:row_stop, col_off:col_stop]
        subset_transform = rasterio.windows.transform(
            Window(col_off, row_off, col_stop - col_off, row_stop - row_off),
            transform,
        )
        mask = geometry_mask(
            [mapping(geom)],
            out_shape=subset.shape,
            transform=subset_transform,
            invert=True,
        )
        vals = subset[mask]
        vals = vals[np.isfinite(vals)]
        counts.append(int(vals.size))
        if vals.size:
            means.append(float(np.nanmean(vals)))
            maxs.append(float(np.nanmax(vals)))
            p90s.append(float(np.nanpercentile(vals, 90)))
        else:
            means.append(math.nan)
            maxs.append(math.nan)
            p90s.append(math.nan)

    roads_tm2["slope_pixel_count"] = counts
    roads_tm2["mean_slope_deg"] = means
    roads_tm2["max_slope_deg"] = maxs
    roads_tm2["p90_slope_deg"] = p90s
    return roads_tm2


def count_points_within(
    roads_tm2: gpd.GeoDataFrame,
    points: gpd.GeoDataFrame,
    radius_m: float,
) -> list[int]:
    if points.empty:
        return [0] * len(roads_tm2)
    points = points.to_crs(TWD97_TM2)
    sindex = points.sindex
    counts: list[int] = []
    for geom in roads_tm2.geometry:
        buf = geom.buffer(radius_m)
        idx = list(sindex.query(buf, predicate="intersects"))
        if idx:
            counts.append(int(points.iloc[idx].geometry.within(buf).sum()))
        else:
            counts.append(0)
    return counts


def count_polygons_intersecting(
    roads_tm2: gpd.GeoDataFrame,
    polygons: gpd.GeoDataFrame,
    radius_m: float,
) -> list[int]:
    if polygons.empty:
        return [0] * len(roads_tm2)
    polygons = polygons.to_crs(TWD97_TM2)
    sindex = polygons.sindex
    counts: list[int] = []
    for geom in roads_tm2.geometry:
        buf = geom.buffer(radius_m)
        idx = list(sindex.query(buf, predicate="intersects"))
        counts.append(len(idx))
    return counts


def estimate_population_within(
    roads_tm2: gpd.GeoDataFrame,
    villages_tm2: gpd.GeoDataFrame,
    radius_m: float,
) -> list[float]:
    villages = villages_tm2.copy()
    villages["village_area_m2"] = villages.geometry.area.replace(0, np.nan)
    sindex = villages.sindex
    values: list[float] = []
    for geom in roads_tm2.geometry:
        buf = geom.buffer(radius_m)
        idx = list(sindex.query(buf, predicate="intersects"))
        total = 0.0
        for _, village in villages.iloc[idx].iterrows():
            inter_area = village.geometry.intersection(buf).area
            ratio = 0.0 if not village["village_area_m2"] else inter_area / village["village_area_m2"]
            total += clean_number(village.get("total")) * ratio
        values.append(float(total))
    return values


def build_south_aoi_dataset() -> dict[str, Any]:
    roads_path = find_one("osm_ntpc_major_roads_motorway_to_tertiary_wgs84.geojson")
    village_path = find_one("ntpc_village_population_boundary_wgs84.geojson")
    station_path = find_one("202418_KRATHON_new_taipei_station_summary_wgs84.geojson")
    facilities_path = find_one("ntpc_key_facilities_combined_wgs84.geojson")
    shelters_path = find_one("ntpc_shelters_from_windsurf_nfa_wgs84_spatial_checked.geojson")
    history_path = find_one("ntpc_historical_road_disaster_records_wgs84.geojson")
    aadt_path = find_one("ntpc_aadt_station_to_osm_major_roads_nearest.csv")
    buildings_path = find_one("osm_buildings_wulai_northeast_aoi_wgs84.geojson")
    dem_path = find_one("dem_20m.tif", prefer="遙測期末報告所需data")

    roads = gpd.read_file(roads_path).to_crs(WGS84)
    villages = gpd.read_file(village_path).to_crs(WGS84)
    stations = gpd.read_file(station_path).to_crs(WGS84)
    facilities = gpd.read_file(facilities_path).to_crs(WGS84)
    shelters = gpd.read_file(shelters_path).to_crs(WGS84)
    history = gpd.read_file(history_path).to_crs(WGS84)
    aadt = pd.read_csv(aadt_path)

    target_villages = villages[villages["district"].isin(TARGET_DISTRICTS)].copy()
    target_boundary = target_villages.dissolve(by="district", as_index=False)[["district", "geometry"]]
    boundary_union = target_boundary.union_all()

    roads = roads[roads.geometry.notna()].copy()
    roads = roads[roads.intersects(boundary_union)].copy()
    roads["segment_id"] = ["SNTC%04d" % i for i in range(1, len(roads) + 1)]

    roads_tm2 = roads.to_crs(TWD97_TM2)
    district_tm2 = target_boundary.to_crs(TWD97_TM2)
    district_join = gpd.sjoin(
        roads_tm2.set_geometry(roads_tm2.geometry.representative_point()),
        district_tm2[["district", "geometry"]],
        predicate="within",
        how="left",
    )
    roads_tm2["district"] = district_join["district"].fillna("跨區").to_numpy()

    roads_tm2 = sample_slope_for_buffers(roads_tm2, dem_path)

    geo_layers = load_geologic_layers()
    road_search_geom = roads_tm2.union_all().buffer(1000)
    for key, layer in geo_layers.items():
        try:
            layer = layer[layer.intersects(road_search_geom)]
        except Exception:
            pass
        joined = gpd.sjoin(
            roads_tm2[["segment_id", "geometry"]].set_geometry(roads_tm2.geometry.buffer(50)),
            layer[["geometry"]],
            predicate="intersects",
            how="left",
        )
        has_feature = joined.groupby("segment_id")["index_right"].apply(lambda s: s.notna().any())
        roads_tm2[f"intersects_{key}"] = roads_tm2["segment_id"].map(has_feature).fillna(False).astype(bool)

    stations_tm2 = stations.to_crs(TWD97_TM2)
    total_rain: list[float] = []
    max_1hr: list[float] = []
    nearest_km: list[float] = []
    rain_methods: list[str] = []
    for point in roads_tm2.geometry.representative_point():
        total, dist, method = idw_rainfall(point, stations_tm2, "accumulated_rainfall_mm")
        peak, _, _ = idw_rainfall(point, stations_tm2, "max_1hr_rainfall_mm")
        total_rain.append(total)
        max_1hr.append(peak)
        nearest_km.append(dist)
        rain_methods.append(method)
    roads_tm2["krathon_total_rainfall_mm"] = total_rain
    roads_tm2["krathon_max_1hr_mm"] = max_1hr
    roads_tm2["nearest_station_distance_km"] = nearest_km
    roads_tm2["rainfall_method"] = rain_methods

    roads_tm2["history_count_500m"] = count_points_within(roads_tm2, history, 500.0)
    roads_tm2["facility_count_1000m"] = count_points_within(roads_tm2, facilities, 1000.0)
    roads_tm2["shelter_count_1000m"] = count_points_within(roads_tm2, shelters, 1000.0)

    try:
        buildings = gpd.read_file(buildings_path).to_crs(WGS84)
        buildings = buildings[buildings.intersects(boundary_union)].copy()
        roads_tm2["building_count_250m"] = count_polygons_intersecting(roads_tm2, buildings, 250.0)
        building_note = "Only OSM building footprints already collected for Wulai are complete in this MVP."
    except Exception:
        roads_tm2["building_count_250m"] = np.nan
        building_note = "Building footprints not available for the full south AOI in this MVP."

    target_villages_tm2 = target_villages.to_crs(TWD97_TM2)
    roads_tm2["population_500m"] = estimate_population_within(roads_tm2, target_villages_tm2, 500.0)

    aadt_best = (
        aadt.sort_values("nearest_osm_distance_m")
        .drop_duplicates("osm_id")
        .set_index("osm_id")
    )
    aadt_values: list[float] = []
    aadt_sources: list[str] = []
    for _, row in roads_tm2.iterrows():
        osm_id = row.get("osm_id")
        if osm_id in aadt_best.index:
            val = clean_number(aadt_best.loc[osm_id].get("AADT_total_vehicles_per_day"))
            aadt_values.append(val)
            aadt_sources.append("traffic_station_nearest_osm")
        else:
            aadt_values.append(fallback_aadt(str(row.get("highway") or "")))
            aadt_sources.append("highway_class_proxy")
    roads_tm2["AADT_total_vehicles_per_day"] = aadt_values
    roads_tm2["AADT_source"] = aadt_sources

    lengths_km = roads_tm2.geometry.length / 1000.0
    speeds = roads_tm2.apply(road_speed_kmh, axis=1)
    roads_tm2["baseline_travel_time_min"] = (lengths_km / speeds) * 60.0

    roads_tm2["rainfall_score"] = [
        clamp(0.65 * normalize(total, 300.0) + 0.35 * normalize(peak, 40.0))
        for total, peak in zip(roads_tm2["krathon_total_rainfall_mm"], roads_tm2["krathon_max_1hr_mm"])
    ]
    roads_tm2["slope_score"] = [
        clamp(0.45 * normalize(clean_number(mean), 35.0) + 0.55 * normalize(clean_number(p90), 45.0))
        for mean, p90 in zip(roads_tm2["mean_slope_deg"], roads_tm2["p90_slope_deg"])
    ]
    roads_tm2["geology_score"] = [
        clamp(
            (45.0 if dip else 0.0)
            + (25.0 if debris else 0.0)
            + (20.0 if rock_slide else 0.0)
            + (18.0 if rockfall else 0.0)
        )
        for dip, debris, rock_slide, rockfall in zip(
            roads_tm2.get("intersects_dip_slope", False),
            roads_tm2.get("intersects_debris_slide", False),
            roads_tm2.get("intersects_rock_slide", False),
            roads_tm2.get("intersects_rockfall", False),
        )
    ]
    roads_tm2["history_score"] = [clamp(v * 35.0) for v in roads_tm2["history_count_500m"]]

    roads_tm2["hazard_score"] = (
        0.35 * roads_tm2["rainfall_score"]
        + 0.25 * roads_tm2["slope_score"]
        + 0.25 * roads_tm2["geology_score"]
        + 0.15 * roads_tm2["history_score"]
    ).round(2)

    roads_tm2["traffic_score"] = [clamp(math.log10(max(v, 1.0)) / math.log10(100000.0) * 100.0) for v in roads_tm2["AADT_total_vehicles_per_day"]]
    roads_tm2["population_score"] = [normalize(v, 5000.0) for v in roads_tm2["population_500m"]]
    roads_tm2["facility_score"] = [
        clamp(f * 10.0 + s * 6.0 + b * 1.0)
        for f, s, b in zip(
            roads_tm2["facility_count_1000m"],
            roads_tm2["shelter_count_1000m"],
            roads_tm2["building_count_250m"].fillna(0.0),
        )
    ]
    roads_tm2["travel_time_score"] = [normalize(v, 8.0) for v in roads_tm2["baseline_travel_time_min"]]
    roads_tm2["impact_score"] = (
        0.40 * roads_tm2["traffic_score"]
        + 0.25 * roads_tm2["population_score"]
        + 0.20 * roads_tm2["facility_score"]
        + 0.15 * roads_tm2["travel_time_score"]
    ).round(2)
    roads_tm2["priority_score"] = np.sqrt(roads_tm2["hazard_score"] * roads_tm2["impact_score"]).round(2)
    roads_tm2["risk_level"] = [risk_level(v) for v in roads_tm2["priority_score"]]
    roads_tm2["recommended_action"] = [
        recommended_action(h, i, p)
        for h, i, p in zip(roads_tm2["hazard_score"], roads_tm2["impact_score"], roads_tm2["priority_score"])
    ]

    roads_out = roads_tm2.to_crs(WGS84)
    keep_cols = [
        "segment_id",
        "osm_id",
        "name",
        "ref",
        "highway",
        "district",
        "length_km",
        "mean_slope_deg",
        "max_slope_deg",
        "p90_slope_deg",
        "krathon_total_rainfall_mm",
        "krathon_max_1hr_mm",
        "nearest_station_distance_km",
        "rainfall_method",
        "intersects_dip_slope",
        "intersects_debris_slide",
        "intersects_rock_slide",
        "intersects_rockfall",
        "history_count_500m",
        "AADT_total_vehicles_per_day",
        "AADT_source",
        "baseline_travel_time_min",
        "population_500m",
        "facility_count_1000m",
        "shelter_count_1000m",
        "building_count_250m",
        "rainfall_score",
        "slope_score",
        "geology_score",
        "history_score",
        "hazard_score",
        "traffic_score",
        "population_score",
        "facility_score",
        "travel_time_score",
        "impact_score",
        "priority_score",
        "risk_level",
        "recommended_action",
        "geometry",
    ]
    roads_out = roads_out[[c for c in keep_cols if c in roads_out.columns]]

    top20 = roads_out.drop(columns="geometry").sort_values("priority_score", ascending=False).head(20)
    level_counts = roads_out["risk_level"].value_counts().to_dict()
    action_counts = roads_out["recommended_action"].value_counts().to_dict()
    district_summary = (
        roads_out.drop(columns="geometry")
        .groupby("district", dropna=False)
        .agg(
            segments=("segment_id", "count"),
            mean_priority_score=("priority_score", "mean"),
            max_priority_score=("priority_score", "max"),
            recommended_closures=("recommended_action", lambda s: int((s == "建議封路").sum())),
            alerts=("recommended_action", lambda s: int((s == "告警").sum())),
            warnings=("recommended_action", lambda s: int((s == "預警").sum())),
        )
        .reset_index()
    )

    return {
        "roads": roads_out,
        "boundary": target_boundary,
        "stations": stations,
        "facilities": facilities[facilities.intersects(boundary_union)].copy(),
        "shelters": shelters[shelters.intersects(boundary_union)].copy(),
        "history": history[history.intersects(boundary_union)].copy(),
        "top20": top20,
        "summary": {
            "mode": TARGET_MODE_NAME,
            "event": "山陀兒 KRATHON",
            "event_id": "202418_KRATHON",
            "event_time_window": "2024-09-29 09:00 to 2024-10-04 06:00",
            "districts": TARGET_DISTRICTS,
            "road_segments": int(len(roads_out)),
            "stations_used": int(len(stations)),
            "rainfall_max_total_mm": round(float(roads_out["krathon_total_rainfall_mm"].max()), 2),
            "rainfall_min_total_mm": round(float(roads_out["krathon_total_rainfall_mm"].min()), 2),
            "nearest_station_distance_km_mean": round(float(roads_out["nearest_station_distance_km"].mean()), 2),
            "priority_max": round(float(roads_out["priority_score"].max()), 2),
            "priority_mean": round(float(roads_out["priority_score"].mean()), 2),
            "recommended_closures": int(action_counts.get("建議封路", 0)),
            "alerts": int(action_counts.get("告警", 0)),
            "warnings": int(action_counts.get("預警", 0)),
            "level_counts": {k: int(v) for k, v in level_counts.items()},
            "action_counts": {k: int(v) for k, v in action_counts.items()},
            "building_note": building_note,
        },
        "district_summary": district_summary,
    }


def load_taiwan_overview() -> dict[str, Any]:
    dashboard_dir = find_one("sample_dashboard_data.json", prefer="dashboard_ready").parent
    sample = json.loads((dashboard_dir / "sample_dashboard_data.json").read_text(encoding="utf-8"))
    county = pd.read_csv(dashboard_dir / "county_risk_summary.csv")
    levels = pd.read_csv(dashboard_dir / "risk_level_summary.csv")
    county = county.sort_values("max_risk_score", ascending=False)
    krathon_stations = pd.read_csv(find_one("202418_KRATHON_station_event_summary_with_metadata.csv"))
    valid = krathon_stations.dropna(subset=["StationLongitude", "StationLatitude"]).copy()
    valid = valid[valid["quality_flag"] != "no_valid_data"].copy()
    max_row = valid.sort_values("accumulated_rainfall_mm", ascending=False).head(1)
    if not max_row.empty:
        max_station = max_row.iloc[0]
        max_station_name = str(max_station.get("StationName") or "")
        max_station_county = str(max_station.get("CountyName") or "")
        max_total = clean_number(max_station.get("accumulated_rainfall_mm"))
    else:
        max_station_name = ""
        max_station_county = ""
        max_total = 0.0
    return {
        "source": str(dashboard_dir),
        "summary": sample.get("summary", {}),
        "krathon_summary": {
            "station_count": int(len(valid)),
            "max_accumulated_rainfall_mm": round(max_total, 1),
            "max_station_name": max_station_name,
            "max_station_county": max_station_county,
            "mean_accumulated_rainfall_mm": round(float(valid["accumulated_rainfall_mm"].mean()), 1),
            "event_time_window": "2024-09-29 09:00 to 2024-10-04 06:00",
        },
        "county_risk_summary": county.to_dict(orient="records"),
        "risk_level_summary": levels.to_dict(orient="records"),
    }


def write_geojson(path: Path, gdf: gpd.GeoDataFrame) -> None:
    gdf = gdf.copy()
    for col in gdf.columns:
        if col == "geometry":
            continue
        if pd.api.types.is_datetime64_any_dtype(gdf[col]):
            gdf[col] = gdf[col].astype(str)
    gdf.to_file(path, driver="GeoJSON")


def write_data_bundle(out_dir: Path) -> None:
    bundle_files = [
        "dashboard_v2.json",
        "county_simplified.geojson",
        "road_risk_lines.geojson",
        "krathon_all_stations.geojson",
        "rainfall_stations.geojson",
        "south_aoi_boundary.geojson",
        "south_aoi_roads_priority.geojson",
        "krathon_ntpc_stations.geojson",
        "south_aoi_history.geojson",
        "south_aoi_facilities.geojson",
        "south_aoi_shelters.geojson",
    ]
    bundle: dict[str, Any] = {}
    for filename in bundle_files:
        path = out_dir / filename
        if path.exists():
            bundle[filename] = json.loads(path.read_text(encoding="utf-8"))

    js = (
        "window.V2_DATA_BUNDLE = "
        + json.dumps(bundle, ensure_ascii=False, separators=(",", ":"))
        + ";\n"
    )
    (out_dir / "data_bundle.js").write_text(js, encoding="utf-8")


def main() -> None:
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    taiwan = load_taiwan_overview()
    south = build_south_aoi_dataset()
    krathon_station_csv = pd.read_csv(find_one("202418_KRATHON_station_event_summary_with_metadata.csv"))
    krathon_station_csv = krathon_station_csv.dropna(subset=["StationLongitude", "StationLatitude"]).copy()
    krathon_station_csv = krathon_station_csv[krathon_station_csv["quality_flag"] != "no_valid_data"].copy()
    krathon_all = gpd.GeoDataFrame(
        krathon_station_csv,
        geometry=gpd.points_from_xy(
            krathon_station_csv["StationLongitude"],
            krathon_station_csv["StationLatitude"],
        ),
        crs=WGS84,
    )

    dashboard_ready_dir = Path(taiwan["source"])
    for filename in [
        "county_simplified.geojson",
        "road_risk_lines.geojson",
        "risk_attrs.json",
        "rainfall_grid.geojson",
        "rainfall_stations.geojson",
    ]:
        src = dashboard_ready_dir / filename
        if src.exists():
            shutil.copy2(src, OUT_DIR / filename)

    write_geojson(OUT_DIR / "south_aoi_roads_priority.geojson", south["roads"])
    write_geojson(OUT_DIR / "south_aoi_boundary.geojson", south["boundary"])
    write_geojson(OUT_DIR / "krathon_ntpc_stations.geojson", south["stations"])
    write_geojson(OUT_DIR / "south_aoi_facilities.geojson", south["facilities"])
    write_geojson(OUT_DIR / "south_aoi_shelters.geojson", south["shelters"])
    write_geojson(OUT_DIR / "south_aoi_history.geojson", south["history"])
    write_geojson(OUT_DIR / "krathon_all_stations.geojson", krathon_all)
    south["top20"].to_csv(OUT_DIR / "top20_priority_roads.csv", index=False, encoding="utf-8-sig")
    south["district_summary"].to_csv(OUT_DIR / "district_summary.csv", index=False, encoding="utf-8-sig")

    dashboard = {
        "metadata": {
            "title": "山陀兒道路阻斷風險決策支援 Dashboard v2",
            "scope": "全臺總覽 + 新北新店-烏來-石碇-坪林精細分析",
            "generated_at": pd.Timestamp.now(tz="Asia/Taipei").isoformat(),
            "ui_modes": ["山陀兒預警道路", "全臺總覽", "即時雨量監測"],
        },
        "taiwan_overview": taiwan,
        "south_aoi": {
            "summary": south["summary"],
            "district_summary": south["district_summary"].to_dict(orient="records"),
            "top20_priority_roads": south["top20"].to_dict(orient="records"),
            "layers": {
                "roads": "south_aoi_roads_priority.geojson",
                "boundary": "south_aoi_boundary.geojson",
                "stations": "krathon_ntpc_stations.geojson",
                "facilities": "south_aoi_facilities.geojson",
                "shelters": "south_aoi_shelters.geojson",
                "history": "south_aoi_history.geojson",
            },
        },
        "method": {
            "hazard_score": "0.35*rainfall_score + 0.25*slope_score + 0.25*geology_score + 0.15*history_score",
            "impact_score": "0.40*traffic_score + 0.25*population_score + 0.20*facility_score + 0.15*travel_time_score",
            "priority_score": "sqrt(hazard_score * impact_score)",
            "thresholds": {
                "建議封路": "hazard_score >= 88 or (hazard_score >= 80 and priority_score >= 70)",
                "告警": "hazard_score >= 70 or priority_score >= 65",
                "預警": "hazard_score >= 55 or priority_score >= 50",
                "觀察": "otherwise",
            },
        },
    }
    (OUT_DIR / "dashboard_v2.json").write_text(
        json.dumps(dashboard, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
    write_data_bundle(OUT_DIR)
    print(f"Wrote UI v2 data to {OUT_DIR}")


if __name__ == "__main__":
    main()
