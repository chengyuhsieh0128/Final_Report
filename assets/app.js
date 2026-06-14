const DATA_BASE = "data";
const CWA_RAIN_API_URL = "https://opendata.cwa.gov.tw/api/v1/rest/datastore/O-A0002-001";
const CWA_RADAR_ECHO_IMAGE_URL = "https://cwaopendata.s3.ap-northeast-1.amazonaws.com/Observation/O-A0058-005.png";
const CWA_RADAR_FRAME_BASE_URL = "https://south.cwa.gov.tw/uploads/Wdata/radarpic/newvol/";
const CWA_RADAR_ANIMATION_LATENCY_MINUTES = 30;
const CWA_RADAR_ANIMATION_HOURS = 2;
const KRATHON_EVENT_START_LOCAL = "2024-09-29T09:00:00+08:00";
const KRATHON_EVENT_END_LOCAL = "2024-10-04T06:00:00+08:00";
const RAMMB_KRATHON_IR_BASE_URL = "https://rammb-data.cira.colostate.edu/tc_realtime/products/storms/2024wp20/4kmirimg/";
const RAMMB_KRATHON_IR_PREFIX = "2024wp20_4kmirimg_";

const state = {
  mode: "south",
  dashboard: null,
  layers: {},
  southRoadIndex: new Map(),
  southRoadFeatures: [],
  southBoundaryFeatures: [],
  krathonAllStationFeatures: [],
  currentStationFeatures: [],
  krathonStationFeatures: [],
  historyFeatures: [],
  facilityFeatures: [],
  shelterFeatures: [],
  maxKrathonRain: 1,
  realtimeSource: "snapshot",
  realtimeUpdatedAt: null,
  radarTimer: null,
  radarAnimating: false,
  radarFrames: [],
  radarFrameIndex: 0,
  krathonCloudTimer: null,
  krathonCloudAnimating: false,
  krathonCloudFrames: [],
  krathonCloudFrameIndex: 0,
  selectedSegmentId: null,
  districtFilter: "all",
  riskFilter: "all",
  closureImpact: null,
};

const AOI_DISTRICTS = ["新店區", "烏來區", "石碇區", "坪林區"];
const DISTRICT_LABELS = {
  all: "新店-烏來-石碇-坪林",
  新店區: "新店區",
  烏來區: "烏來區",
  石碇區: "石碇區",
  坪林區: "坪林區",
};

const DISTRICT_COLORS = {
  新店區: "#0f766e",
  烏來區: "#2563eb",
  石碇區: "#7c3aed",
  坪林區: "#c2410c",
};

const ROAD_ACTION_COLORS = {
  closure: "#dc2626",
  alert: "#ea580c",
  warning: "#f59e0b",
  watch: "#374151",
};

const map = L.map("map", {
  zoomControl: true,
  preferCanvas: true,
}).setView([23.75, 121.0], 7);

L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
  maxZoom: 19,
  attribution: "&copy; OpenStreetMap contributors",
}).addTo(map);

const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => Array.from(document.querySelectorAll(selector));

function fmt(value, digits = 0) {
  if (value === null || value === undefined || Number.isNaN(Number(value))) return "-";
  return Number(value).toLocaleString("zh-TW", {
    maximumFractionDigits: digits,
    minimumFractionDigits: digits,
  });
}

function getLevelConfig(level) {
  const key = String(level || "").toLowerCase();
  if (key === "extreme") return { label: "建議封路", color: ROAD_ACTION_COLORS.closure };
  if (key === "high") return { label: "告警", color: ROAD_ACTION_COLORS.alert };
  if (key === "moderate") return { label: "預警", color: ROAD_ACTION_COLORS.warning };
  return { label: "觀察", color: ROAD_ACTION_COLORS.watch };
}

function getActionConfig(action) {
  if (action === "建議封路") return { color: ROAD_ACTION_COLORS.closure, label: "建議封路" };
  if (action === "告警") return { color: ROAD_ACTION_COLORS.alert, label: "告警" };
  if (action === "預警") return { color: ROAD_ACTION_COLORS.warning, label: "預警" };
  return { color: ROAD_ACTION_COLORS.watch, label: "觀察" };
}

function scoreColor(value) {
  if (value >= 80) return ROAD_ACTION_COLORS.closure;
  if (value >= 65) return ROAD_ACTION_COLORS.alert;
  if (value >= 50) return ROAD_ACTION_COLORS.warning;
  return ROAD_ACTION_COLORS.watch;
}

function actionMeaning(action) {
  if (action === "建議封路") return "危害很高，建議進行交通管制";
  if (action === "告警") return "優先巡查，必要時準備管制";
  if (action === "預警") return "加密監測，持續追蹤雨量與路況";
  return "維持注意，暫不需優先處置";
}

function facilityTypeLabel(type) {
  const labels = {
    fire: "消防單位",
    police: "警察單位",
    hospital: "醫院",
    emergency_hospital: "急救責任醫院",
    school: "學校",
  };
  return labels[type] || type || "關鍵設施";
}

function aadtSourceLabel(source) {
  if (source === "traffic_station_nearest_osm") return "交通量站對接";
  if (source === "highway_class_proxy") return "道路等級推估";
  return source || "未標示";
}

// === 資料可信度（指揮官決策用）===
// 每個因子標註高/中/低，並彙整成一句可信度說明，寫進建議文字。
function confLevel(score) {
  if (score >= 0.75) return { label: "高", color: "#15803d" };
  if (score >= 0.5) return { label: "中", color: "#b45309" };
  return { label: "低", color: "#dc2626" };
}

function rainfallConfidence(p) {
  const d = Number(p.nearest_station_distance_km);
  if (!Number.isFinite(d)) return { factor: "雨量推估", label: "低", score: 0.3, color: "#dc2626", note: "缺最近雨量站距離" };
  if (d <= 3) return { factor: "雨量推估", label: "高", score: 0.9, color: "#15803d", note: `最近雨量站 ${fmt(d, 1)} km` };
  if (d <= 8) return { factor: "雨量推估", label: "中", score: 0.6, color: "#b45309", note: `最近雨量站 ${fmt(d, 1)} km，4 站 IDW 推估` };
  return { factor: "雨量推估", label: "低", score: 0.3, color: "#dc2626", note: `最近雨量站 ${fmt(d, 1)} km，4 站 IDW 外推` };
}

function trafficConfidence(p) {
  if (p.AADT_source === "traffic_station_nearest_osm") return { factor: "交通量", label: "高", score: 0.9, color: "#15803d", note: "實際交通量站對接" };
  return { factor: "交通量", label: "低", score: 0.3, color: "#dc2626", note: "道路等級推估，非實測" };
}

function terrainConfidence() {
  return { factor: "地形地質", label: "高", score: 0.9, color: "#15803d", note: "DEM 20m 坡度＋環境地質基本圖＋官方歷史災害" };
}

function exposureConfidence(p) {
  const buildings = Number(p.building_count_250m);
  const hasBuildings = Number.isFinite(buildings) && buildings > 0;
  return {
    factor: "人口設施",
    label: "中",
    score: hasBuildings ? 0.65 : 0.55,
    color: "#b45309",
    note: hasBuildings ? "人口為村里界面積分攤；含建物輪廓" : "人口為村里界面積分攤；建物輪廓僅烏來完整",
  };
}

function travelConfidence() {
  return { factor: "行車時間", label: "低", score: 0.3, color: "#dc2626", note: "長度/速率推估，尚未做封路繞道 routing" };
}

function computeConfidence(p, impact) {
  const weighted = [
    { f: terrainConfidence(), w: 0.30 },
    { f: rainfallConfidence(p), w: 0.25 },
    { f: trafficConfidence(p), w: 0.20 },
    { f: exposureConfidence(p), w: 0.15 },
    { f: travelConfidence(), w: 0.10 },
  ];
  const overallScore = weighted.reduce((sum, item) => sum + item.f.score * item.w, 0);
  let overall = confLevel(overallScore);
  // 高風險封路保險：告警以上候選若關鍵輸入薄弱，整體可信度不得顯示「高」。
  const isCandidate = p.recommended_action === "告警" || p.recommended_action === "建議封路";
  if (isCandidate && overall.label === "高") {
    const trafficLow = trafficConfidence(p).score <= 0.3;
    const rainfallLow = rainfallConfidence(p).score <= 0.3;
    const islandLow = impact && impact.applicable && impact.island_confidence === "低";
    if ((trafficLow && rainfallLow) || islandLow) overall = confLevel(0.6);
  }
  return { overall, overallScore, factors: weighted.map((item) => item.f) };
}

// === 封路衝擊（孤島 / 繞道 / 分流）===
function getClosureImpact(segmentId) {
  const root = state.closureImpact;
  if (!root || !root.impact) return null;
  return root.impact[segmentId] || null;
}

function impactRow(color, label, text) {
  return `<div class="impact-row"><i style="background:${color}"></i><div><strong>${label}</strong>${text}</div></div>`;
}

function renderImpactInner(e) {
  if (!e) return `<p class="impact-note">尚無此路段的封路衝擊資料。</p>`;
  if (e.applicable === false) {
    return `<div class="impact-block impact-na">
      <p class="impact-note">${e.note || "此路段未評估封路衝擊。"}</p>
    </div>`;
  }
  const RED = ROAD_ACTION_COLORS.closure;
  const ORANGE = ROAD_ACTION_COLORS.alert;
  const GREEN = "#15803d";
  const GREY = "#475651";
  const rows = [];

  if (Number(e.isolated_population) > 0) {
    const vs = (e.isolated_villages || []).map((v) => `${v.village}（${fmt(v.total)} 人）`).join("、");
    const extra = (e.uncertain_villages || []).length ? `；另 ${e.uncertain_villages.length} 個離網村里需現地確認` : "";
    rows.push(impactRow(RED, "潛在孤島", `約 <b>${fmt(e.isolated_population)}</b> 人（設籍）恐失聯：${vs}${extra}。設籍數非災時實際在地人數，須現地清查。`));
    const fac = e.island_facilities || {};
    const facStr = Object.keys(fac).length ? Object.entries(fac).map(([k, v]) => `${k} ${v}`).join("、") : "無登錄主要設施";
    rows.push(impactRow(GREY, "孤島內資源", `（資料登錄）${facStr}；避難所 ${fmt(e.island_shelter_count)} 處（約可收容 ${fmt(e.island_shelter_capacity)} 人）。實際在地收容能量須現地確認。`));
  } else if (Number(e.islanded_road_km) > 0) {
    rows.push(impactRow(ORANGE, "孤立道路", `約 ${fmt(e.islanded_road_km, 1)} km／${fmt(e.islanded_segment_count)} 段道路將失去聯外（無設籍人口）。`));
  } else if ((e.uncertain_villages || []).length) {
    rows.push(impactRow(ORANGE, "潛在影響", `可能影響 ${e.uncertain_villages.length} 個離網村里，但主要道路圖層覆蓋不足，無法可靠估計受困人數，須現地確認。`));
  } else {
    rows.push(impactRow(GREEN, "不致新增孤島", `封閉後相關區域仍可經其他主要道路聯外。`));
  }

  const d = e.detour;
  if (d) {
    if (d.no_path) {
      if (d.direction_note && d.direction_note.indexOf("其他方向") >= 0) {
        rows.push(impactRow(ORANGE, "聯外受阻", `${d.src_village} 往台北方向聯外中斷（AOI 內無替代）；可能仍可經南／東向，須現地確認。`));
      } else {
        rows.push(impactRow(RED, "對外中斷", `${d.src_village} 封閉後 AOI 內各方向皆無替代路徑 → 潛在真孤島，須確認 AOI 外聯外道。`));
      }
    } else if (d.multiplier !== null && d.multiplier !== undefined) {
      if (d.multiplier <= 1.05) {
        rows.push(impactRow(GREEN, "有替代道", `${d.src_village} 對外行車時間幾乎不變（約 ${fmt(d.baseline_min, 0)} 分）；圖上有平行路徑，惟未驗證單行管制，須現地確認。`));
      } else {
        const col = d.multiplier >= 1.5 ? RED : ORANGE;
        rows.push(impactRow(col, "繞道增時", `${d.src_village} 對外行車時間約 ${fmt(d.baseline_min, 0)}→${fmt(d.after_min, 0)} 分（約 ${d.multiplier} 倍，proxy 近似）。`));
      }
    }
  }

  if (d && d.diversion_point && !d.no_path) {
    rows.push(impactRow("#2563eb", "建議分流", `於 <b>${d.diversion_point.road}</b> 路口引導改道至替代路徑（圖結構推估，須交管現地評估）。`));
  } else if (d && d.no_path) {
    rows.push(impactRow(GREY, "分流", `AOI 內無替代路徑可分流；建議對潛在孤島區預置物資／醫療／避難能量，並確認 AOI 外聯外道。`));
  }

  const confColor = e.island_confidence === "低" ? ORANGE : "#b45309";
  return `<div class="impact-block">
    <div class="impact-conf-row"><span class="impact-conf" style="background:${confColor}">孤島判定可信度 ${e.island_confidence || "中"}</span></div>
    ${rows.join("")}
    <p class="impact-note">衝擊為路網圖結構相對推估，未含單行道／路口轉向／壅塞／AOI 外路網；僅供指揮研判，須交管與現地評估。</p>
  </div>`;
}

function confidenceSentence(conf) {
  const high = conf.factors.filter((f) => f.label === "高").map((f) => f.factor);
  const low = conf.factors.filter((f) => f.label === "低");
  const parts = [];
  if (high.length) parts.push(`可信度高：${high.join("、")}（官方圖資）`);
  if (low.length) parts.push(`需留意：${low.map((f) => `${f.factor}（${f.note}）`).join("；")}`);
  const tail = conf.overall.label === "高"
    ? "整體資料可信度高，可作為決策主要依據。"
    : "封路或交通管制決策前，建議以現地巡查校正上述較不確定項目。";
  return `資料可信度整體【${conf.overall.label}】。${parts.join("。")}。${tail}`;
}

function rainIcon(rain, maxRain) {
  const size = Math.max(18, Math.min(34, 18 + (Number(rain || 0) / Math.max(maxRain, 1)) * 18));
  return L.divIcon({
    className: "",
    html: `<div class="map-icon map-icon-rain" style="width:${size}px;height:${size}px"><span></span></div>`,
    iconSize: [size, size],
    iconAnchor: [size / 2, size / 2],
  });
}

function disasterIcon() {
  return L.divIcon({
    className: "",
    html: `<div class="map-icon map-icon-history"><span>!</span></div>`,
    iconSize: [14, 12],
    iconAnchor: [7, 11],
  });
}

function facilityIcon() {
  return L.divIcon({
    className: "",
    html: `<div class="map-icon map-icon-facility"></div>`,
    iconSize: [24, 24],
    iconAnchor: [12, 12],
  });
}

function shelterIcon() {
  return L.divIcon({
    className: "",
    html: `<div class="map-icon map-icon-shelter"></div>`,
    iconSize: [24, 24],
    iconAnchor: [12, 18],
  });
}

function rankIcon(rank) {
  return L.divIcon({
    className: "",
    html: `<div class="top-rank-marker">${rank}</div>`,
    iconSize: [28, 28],
    iconAnchor: [14, 14],
  });
}

function setMetric(id, value, note) {
  const el = $(`#${id}`);
  if (el) el.textContent = value;
  if (note !== undefined) {
    const noteEl = $(`#${id.replace("m-", "m-")}-note`);
    if (noteEl) noteEl.textContent = note;
  }
}

function setText(id, text) {
  const el = document.getElementById(id);
  if (el && text !== undefined) el.textContent = text;
}

async function fetchJson(path) {
  const bundled = window.V2_DATA_BUNDLE && window.V2_DATA_BUNDLE[path];
  if (window.location.protocol === "file:" && bundled) {
    return structuredCloneSafe(bundled);
  }
  try {
    const response = await fetch(`${DATA_BASE}/${path}`, { cache: "no-cache" });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response.json();
  } catch (error) {
    if (bundled) return structuredCloneSafe(bundled);
    throw new Error(`Failed to load ${path}: ${error.message}`);
  }
}

function structuredCloneSafe(value) {
  if (typeof structuredClone === "function") return structuredClone(value);
  return JSON.parse(JSON.stringify(value));
}

function addLayer(name, layer, visible = true) {
  state.layers[name] = layer;
  if (visible) layer.addTo(map);
}

function showLayer(name, visible) {
  const layer = state.layers[name];
  if (!layer) return;
  if (visible) {
    if (!map.hasLayer(layer)) layer.addTo(map);
  } else if (map.hasLayer(layer)) {
    map.removeLayer(layer);
  }
}

function syncLayerCheckboxes() {
  $$("[data-layer]").forEach((input) => {
    showLayer(input.dataset.layer, input.checked);
  });
  refreshContextLayers();
}

function setLayerDefault(name, checked) {
  const input = document.querySelector(`[data-layer="${name}"]`);
  if (input) input.checked = checked;
}

function styleCounty() {
  if (state.mode !== "taiwan") {
    return {
      color: "rgba(78, 88, 84, 0.18)",
      weight: 0.7,
      fillColor: "#e5e7eb",
      fillOpacity: 0.035,
      dashArray: "3,5",
    };
  }
  return {
    color: "rgba(88, 112, 106, 0.24)",
    weight: 0.8,
    fillColor: "#0f766e",
    fillOpacity: 0.01,
    dashArray: "3,4",
  };
}

function styleTaiwanRisk(feature) {
  const p = feature.properties || {};
  const visible = featureInActiveAoi(feature);
  const color = getLevelConfig(p.risk_level).color;
  return {
    color,
    weight: p.risk_level === "High" || p.risk_level === "Extreme" ? 3.4 : 2.2,
    opacity: visible ? 0.78 : 0,
    className: "road-risk-line",
  };
}

function styleSouthBoundary(feature) {
  const district = feature.properties?.district;
  const selected = state.districtFilter === "all" || state.districtFilter === district;
  const color = DISTRICT_COLORS[district] || "#0f766e";
  return {
    color: selected ? color : "rgba(107, 114, 128, 0.25)",
    weight: selected ? 2 : 0.8,
    fillColor: selected ? color : "#d1d5db",
    fillOpacity: selected ? 0.045 : 0.018,
    opacity: selected ? 0.88 : 0.35,
    dashArray: selected ? "5,3" : "3,5",
  };
}

function styleSouthRoad(feature) {
  const p = feature.properties || {};
  const action = getActionConfig(p.recommended_action);
  const selected = p.segment_id === state.selectedSegmentId;
  const districtVisible = state.districtFilter === "all" || p.district === state.districtFilter;
  const visible = matchesSouthFilter(p);
  const weight = Math.max(3.2, Math.min(7, Number(p.priority_score || 0) / 11));
  return {
    color: selected ? "#111827" : visible ? action.color : ROAD_ACTION_COLORS.watch,
    weight: selected ? 7 : visible ? weight : 1.8,
    opacity: districtVisible ? (visible ? 1 : 0.48) : 0,
    lineCap: "round",
    lineJoin: "round",
    className: visible ? "road-risk-line" : "road-context-line",
  };
}

function matchesSouthFilter(props) {
  if (state.districtFilter !== "all" && props.district !== state.districtFilter) return false;
  const action = props.recommended_action;
  if (state.riskFilter === "high") return action === "告警" || action === "建議封路";
  if (state.riskFilter === "moderate") return action === "預警" || action === "告警" || action === "建議封路";
  if (state.riskFilter === "low") return action === "觀察";
  return true;
}

function districtLabel() {
  if (state.mode === "realtime" && state.realtimeSource === "cwa-live" && state.districtFilter === "all") return "全臺";
  return DISTRICT_LABELS[state.districtFilter] || state.districtFilter || "新店-烏來-石碇-坪林";
}

function syncDistrictOptionLabel() {
  const option = $("#district-filter option[value='all']");
  if (!option) return;
  option.textContent = state.mode === "realtime" && state.realtimeSource === "cwa-live"
    ? "全臺即時雨量站"
    : "全部南側山區";
}

function riskFilterLabel() {
  if (state.riskFilter === "high") return "告警以上";
  if (state.riskFilter === "moderate") return "預警以上";
  if (state.riskFilter === "low") return "觀察";
  return "全部道路";
}

function getFilteredSouthRows() {
  return (state.southRoadFeatures || [])
    .map((feature) => feature.properties || {})
    .filter(matchesSouthFilter)
    .sort((a, b) => Number(b.priority_score || 0) - Number(a.priority_score || 0));
}

function average(values) {
  const clean = values.map(Number).filter((value) => Number.isFinite(value));
  if (!clean.length) return null;
  return clean.reduce((sum, value) => sum + value, 0) / clean.length;
}

function activeDistricts() {
  if (state.mode === "taiwan") return null;
  if (state.districtFilter === "all") return AOI_DISTRICTS;
  return [state.districtFilter];
}

function featureDistrict(props = {}) {
  const district =
    props.district ||
    props.TownName ||
    props.town ||
    props.ADMIT ||
    props["縣市及鄉鎮市區"] ||
    "";
  const match = AOI_DISTRICTS.find((name) => String(district).includes(name));
  return match || district;
}

function geometryCoordinates(geometry) {
  if (!geometry) return [];
  if (geometry.type === "Point") return [geometry.coordinates];
  if (geometry.type === "MultiPoint" || geometry.type === "LineString") return geometry.coordinates || [];
  if (geometry.type === "MultiLineString" || geometry.type === "Polygon") return (geometry.coordinates || []).flat();
  if (geometry.type === "MultiPolygon") return (geometry.coordinates || []).flat(2);
  return [];
}

function pointInRing(point, ring) {
  const x = point[0];
  const y = point[1];
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0];
    const yi = ring[i][1];
    const xj = ring[j][0];
    const yj = ring[j][1];
    const intersects = yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi || 1e-12) + xi;
    if (intersects) inside = !inside;
  }
  return inside;
}

function pointInPolygonGeometry(point, geometry) {
  if (!geometry) return false;
  const polygons = geometry.type === "Polygon" ? [geometry.coordinates] : geometry.coordinates || [];
  return polygons.some((polygon) => polygon?.[0] && pointInRing(point, polygon[0]));
}

function featureTouchesDistrict(feature, district) {
  const boundary = state.southBoundaryFeatures.find((item) => item.properties?.district === district);
  if (!boundary) return false;
  return geometryCoordinates(feature.geometry).some((coord) => pointInPolygonGeometry(coord, boundary.geometry));
}

function featureInActiveAoi(feature) {
  if (state.mode === "taiwan") return true;
  const districts = activeDistricts();
  if (!districts) return true;
  const props = feature.properties || {};
  const district = featureDistrict(props);
  if (AOI_DISTRICTS.includes(district)) return districts.includes(district);
  return districts.some((name) => featureTouchesDistrict(feature, name));
}

function bindSouthRoad(feature, layer) {
  const p = feature.properties;
  state.southRoadIndex.set(p.segment_id, layer);
  layer.on("click", () => selectRoad(p.segment_id, true));
  layer.bindTooltip(
    `<div class="popup-title">預警道路：${p.name || p.ref || "未命名路段"}</div>
     <div>${p.district} | ${p.highway || "-"}</div>
     <div>處置：${p.recommended_action}，優先分數 ${fmt(p.priority_score, 1)}</div>
     <div style="color:#66736f">點擊查看原因</div>`,
    { sticky: true }
  );
}

function buildTopRankLabels(rows = getFilteredSouthRows()) {
  const markers = [];
  const topRoads = rows.slice(0, 5);
  topRoads.forEach((road, index) => {
    const layer = state.southRoadIndex.get(road.segment_id);
    if (!layer || !layer.getBounds) return;
    const center = layer.getBounds().getCenter();
    const marker = L.marker(center, {
      icon: rankIcon(index + 1),
      interactive: true,
      zIndexOffset: 1000,
    });
    marker.on("click", () => selectRoad(road.segment_id, true));
    marker.bindTooltip(
      `Top ${index + 1}：${road.name || road.ref || road.segment_id}<br>建議：${road.recommended_action}，優先分數 ${fmt(road.priority_score, 1)}`,
      { sticky: true }
    );
    markers.push(marker);
  });
  return L.layerGroup(markers);
}

function updateTopRankLabels() {
  const oldLayer = state.layers.topRoadLabels;
  const shouldShow = state.mode === "south" && Boolean(document.querySelector('[data-layer="topRoadLabels"]')?.checked);
  if (oldLayer && map.hasLayer(oldLayer)) map.removeLayer(oldLayer);
  state.layers.topRoadLabels = buildTopRankLabels();
  if (shouldShow) state.layers.topRoadLabels.addTo(map);
}

function popupForStation(feature) {
  const p = feature.properties || {};
  const isKrathon = p.accumulated_rainfall_mm !== undefined;
  return `<div class="popup-title">${isKrathon ? "山陀兒雨量站" : "即時雨量站"}：${p.StationName || p.station_name || "雨量站"}</div>
    <div class="popup-note">${isKrathon ? "用來推估山陀兒期間道路附近雨量；圓點越大代表累積雨量越高。" : "即時監測參考，不取代山陀兒歷史事件分析。"}</div>
    <div class="popup-grid">
      <span>行政區</span><strong>${p.TownName || p.town || "-"}</strong>
      <span>總雨量</span><strong>${fmt(p.accumulated_rainfall_mm || p.rainfall_24hr, 1)} mm</strong>
      <span>最大 1hr</span><strong>${fmt(p.max_1hr_rainfall_mm, 1)} mm</strong>
      <span>品質</span><strong>${p.quality_flag || "current"}</strong>
    </div>`;
}

function buildCurrentStationsLayer(features) {
  return L.geoJSON(
    {
      type: "FeatureCollection",
      features,
    },
    {
      pointToLayer: (feature, latlng) => L.marker(latlng, { icon: rainIcon(feature.properties?.rainfall_24hr || 0, 100) }),
      onEachFeature: (feature, layer) => {
        const p = feature.properties || {};
        layer.bindTooltip(`即時雨量站：${p.station_name || p.StationName || "-"}`, { sticky: true });
        layer.bindPopup(popupForStation(feature));
      },
    }
  );
}

function rainValue(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) return 0;
  return number;
}

function rainfallElementValue(rainfallElement, keys) {
  for (const key of keys) {
    const item = rainfallElement?.[key];
    const value = item?.Precipitation ?? item?.precipitation ?? item?.Value ?? item?.value ?? item;
    if (value !== undefined && value !== null) return rainValue(value);
  }
  return 0;
}

function weatherElementValue(elements, names) {
  const list = Array.isArray(elements) ? elements : [];
  const item = list.find((element) => names.includes(element.ElementName || element.elementName));
  const value = item?.ElementValue ?? item?.elementValue ?? item?.Value ?? item?.value;
  return rainValue(value);
}

function normalizeCwaRainStation(station) {
  const geo = station.GeoInfo || station.geoInfo || {};
  const coords = geo.Coordinates || geo.coordinates || [];
  const coordinate = coords.find((item) => String(item.CoordinateName || item.coordinateName || "").includes("WGS84")) || coords[0] || geo;
  const lat = Number(
    coordinate.StationLatitude ??
    coordinate.stationLatitude ??
    coordinate.Latitude ??
    coordinate.latitude ??
    geo.StationLatitude ??
    station.StationLatitude
  );
  const lng = Number(
    coordinate.StationLongitude ??
    coordinate.stationLongitude ??
    coordinate.Longitude ??
    coordinate.longitude ??
    geo.StationLongitude ??
    station.StationLongitude
  );
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;

  const rainfall = station.RainfallElement || station.rainfallElement || {};
  const weatherElements = station.WeatherElement || station.weatherElement || [];
  const obsTime = station.ObsTime?.DateTime || station.obsTime?.DateTime || station.ObsTime || station.obsTime || station.time?.obsTime;
  const county = geo.CountyName || geo.countyName || station.CountyName || station.county || "";
  const town = geo.TownName || geo.townName || station.TownName || station.town || "";

  return {
    type: "Feature",
    geometry: {
      type: "Point",
      coordinates: [lng, lat],
    },
    properties: {
      station_id: station.StationId || station.stationId || station.StationID || "",
      station_name: station.StationName || station.stationName || "-",
      latitude: lat,
      longitude: lng,
      county,
      town,
      timestamp: obsTime || new Date().toISOString(),
      rainfall_10min: rainfallElementValue(rainfall, ["Past10Min", "past10Min", "Past10MIN"]) || weatherElementValue(weatherElements, ["10分鐘雨量", "Past10Min"]),
      rainfall_1hr: rainfallElementValue(rainfall, ["Past1hr", "Past1Hr", "past1hr", "Past1Hour"]) || weatherElementValue(weatherElements, ["1小時雨量", "Past1hr"]),
      rainfall_3hr: rainfallElementValue(rainfall, ["Past3hr", "Past3Hr", "past3hr", "Past3Hour"]) || weatherElementValue(weatherElements, ["3小時雨量", "Past3hr"]),
      rainfall_6hr: rainfallElementValue(rainfall, ["Past6hr", "Past6Hr", "past6hr", "Past6Hour"]) || weatherElementValue(weatherElements, ["6小時雨量", "Past6hr"]),
      rainfall_12hr: rainfallElementValue(rainfall, ["Past12hr", "Past12Hr", "past12hr", "Past12Hour"]) || weatherElementValue(weatherElements, ["12小時雨量", "Past12hr"]),
      rainfall_24hr: rainfallElementValue(rainfall, ["Past24hr", "Past24Hr", "past24hr", "Past24Hour"]) || weatherElementValue(weatherElements, ["24小時雨量", "Past24hr"]),
      cumulative_rainfall: rainfallElementValue(rainfall, ["Now", "now", "Daily", "daily"]) || weatherElementValue(weatherElements, ["本日累積雨量", "Now"]),
      source: "CWA O-A0002-001",
    },
  };
}

function cwaRecords(payload) {
  const records = payload?.records || payload?.Records || {};
  if (Array.isArray(records.Station)) return records.Station;
  if (Array.isArray(records.station)) return records.station;
  if (Array.isArray(records.location)) return records.location;
  if (Array.isArray(records.locations?.[0]?.location)) return records.locations[0].location;
  return [];
}

function setCwaStatus(message, tone = "") {
  const el = $("#cwa-api-status");
  if (!el) return;
  el.textContent = message;
  el.classList.toggle("is-ok", tone === "ok");
  el.classList.toggle("is-error", tone === "error");
}

function setRadarStatus(message, tone = "") {
  const el = $("#radar-status");
  if (!el) return;
  el.textContent = message;
  el.classList.toggle("is-ok", tone === "ok");
  el.classList.toggle("is-error", tone === "error");
}

function pad2(value) {
  return String(value).padStart(2, "0");
}

function radarTimestamp(date) {
  return `${date.getFullYear()}${pad2(date.getMonth() + 1)}${pad2(date.getDate())}${pad2(date.getHours())}${pad2(date.getMinutes())}00`;
}

function radarDisplayTime(url) {
  const match = String(url).match(/(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})00\.png$/);
  if (!match) return "最新";
  return `${match[2]}/${match[3]} ${match[4]}:${match[5]}`;
}

function roundedRadarDate(date) {
  const rounded = new Date(date);
  rounded.setSeconds(0, 0);
  rounded.setMinutes(Math.floor(rounded.getMinutes() / 10) * 10);
  return rounded;
}

function buildRealtimeRadarFrames() {
  const end = roundedRadarDate(new Date(Date.now() - CWA_RADAR_ANIMATION_LATENCY_MINUTES * 60000));
  const start = new Date(end.getTime() - CWA_RADAR_ANIMATION_HOURS * 3600000);
  const frames = [];
  for (let time = start.getTime(); time <= end.getTime(); time += 10 * 60000) {
    const date = new Date(time);
    frames.push(`${CWA_RADAR_FRAME_BASE_URL}${radarTimestamp(date)}.png`);
  }
  return frames;
}

function preloadRadarNeighbors(index) {
  const frames = state.radarFrames || [];
  [1, 2, 3].forEach((offset) => {
    const url = frames[(index + offset) % frames.length];
    if (!url) return;
    const image = new Image();
    image.src = url;
  });
}

function setRadarFrame(url, options = {}) {
  const { cacheBust = false, animation = false } = options;
  const layer = state.layers.radarEcho;
  if (layer?.setUrl) layer.setUrl(cacheBust ? `${url}?t=${Date.now()}` : url);
  const prefix = animation ? "即時雷達動畫" : "透明即時雷達";
  setRadarStatus(`${prefix}：${radarDisplayTime(url)}`, "ok");
}

function refreshLiveRadarOverlay() {
  state.radarAnimating = false;
  clearInterval(state.radarTimer);
  state.radarTimer = null;
  setLayerDefault("radarEcho", true);
  showLayer("radarEcho", true);
  const button = $("#radar-play-btn");
  if (button) button.textContent = "播放即時雷達";
  setRadarFrame(CWA_RADAR_ECHO_IMAGE_URL, { cacheBust: true });
  setRadarStatus("已更新 CWA O-A0058-005 透明即時雷達；此圖層不是山陀兒歷史雷達。", "ok");
}

function stopRadarAnimation(message) {
  state.radarAnimating = false;
  clearInterval(state.radarTimer);
  state.radarTimer = null;
  const button = $("#radar-play-btn");
  if (button) button.textContent = "播放即時雷達";
  if (message) setRadarStatus(message, "ok");
}

function startRadarAnimation() {
  state.radarFrames = buildRealtimeRadarFrames();
  state.radarFrameIndex = 0;
  setLayerDefault("radarEcho", true);
  showLayer("radarEcho", true);
  if (!state.radarFrames.length) {
    setRadarStatus("沒有可播放的即時雷達影像。", "error");
    return;
  }
  setRadarFrame(state.radarFrames[state.radarFrameIndex], { animation: true });
  preloadRadarNeighbors(state.radarFrameIndex);
  state.radarAnimating = true;
  clearInterval(state.radarTimer);
  state.radarTimer = setInterval(() => {
    state.radarFrameIndex = (state.radarFrameIndex + 1) % state.radarFrames.length;
    setRadarFrame(state.radarFrames[state.radarFrameIndex], { animation: true });
    preloadRadarNeighbors(state.radarFrameIndex);
  }, 650);
  const button = $("#radar-play-btn");
  if (button) button.textContent = "停止即時雷達";
  const first = radarDisplayTime(state.radarFrames[0]);
  const last = radarDisplayTime(state.radarFrames[state.radarFrames.length - 1]);
  setRadarStatus(`播放 CWA 南區近 ${CWA_RADAR_ANIMATION_HOURS} 小時雷達：${first} 至 ${last}，每 10 分鐘一張。`, "ok");
}

function toggleRadarAnimation() {
  if (state.radarAnimating) {
    const frame = state.radarFrames[state.radarFrameIndex];
    stopRadarAnimation(frame ? `已暫停於 ${radarDisplayTime(frame)}。` : "已停止即時雷達動畫。");
  } else {
    startRadarAnimation();
  }
}

function setKrathonCloudStatus(message, tone = "") {
  const el = $("#krathon-cloud-status");
  if (!el) return;
  el.textContent = message;
  el.classList.toggle("is-ok", tone === "ok");
  el.classList.toggle("is-error", tone === "error");
}

function utcImageStamp(date) {
  return `${date.getUTCFullYear()}${pad2(date.getUTCMonth() + 1)}${pad2(date.getUTCDate())}${pad2(date.getUTCHours())}${pad2(date.getUTCMinutes())}`;
}

function formatTimeInZone(date, timeZone) {
  const parts = new Intl.DateTimeFormat("zh-TW", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date).reduce((acc, part) => {
    if (part.type !== "literal") acc[part.type] = part.value;
    return acc;
  }, {});
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`;
}

function buildKrathonCloudFrames() {
  if (state.krathonCloudFrames.length) return state.krathonCloudFrames;

  const start = new Date(KRATHON_EVENT_START_LOCAL);
  const end = new Date(KRATHON_EVENT_END_LOCAL);
  const frames = [];
  for (let time = start.getTime(); time <= end.getTime(); time += 3600000) {
    const date = new Date(time);
    const stamp = utcImageStamp(date);
    frames.push({
      url: `${RAMMB_KRATHON_IR_BASE_URL}${RAMMB_KRATHON_IR_PREFIX}${stamp}.gif`,
      localLabel: `${formatTimeInZone(date, "Asia/Taipei")} UTC+8`,
      utcLabel: `${formatTimeInZone(date, "UTC")} UTC`,
      stamp,
    });
  }
  state.krathonCloudFrames = frames;
  return frames;
}

function preloadKrathonCloudNeighbors(index) {
  const frames = buildKrathonCloudFrames();
  [1, 2].forEach((offset) => {
    const frame = frames[(index + offset) % frames.length];
    if (!frame) return;
    const image = new Image();
    image.src = frame.url;
  });
}

function setKrathonCloudFrame(index, options = {}) {
  const { showPanel = true } = options;
  const frames = buildKrathonCloudFrames();
  if (!frames.length) return;
  const safeIndex = ((Number(index) || 0) % frames.length + frames.length) % frames.length;
  const frame = frames[safeIndex];
  state.krathonCloudFrameIndex = safeIndex;

  const panel = $("#krathon-cloud-panel");
  if (panel && showPanel) panel.hidden = false;

  const image = $("#krathon-cloud-image");
  if (image && image.src !== frame.url) image.src = frame.url;
  const localTime = $("#krathon-cloud-local-time");
  if (localTime) localTime.textContent = frame.localLabel;
  const utcTime = $("#krathon-cloud-utc-time");
  if (utcTime) utcTime.textContent = frame.utcLabel;
  const counter = $("#krathon-cloud-counter");
  if (counter) counter.textContent = `${safeIndex + 1} / ${frames.length}`;
  const slider = $("#krathon-cloud-slider");
  if (slider) {
    slider.max = String(frames.length - 1);
    slider.value = String(safeIndex);
  }

  preloadKrathonCloudNeighbors(safeIndex);
  return frame;
}

function stopKrathonCloudAnimation(message) {
  state.krathonCloudAnimating = false;
  clearInterval(state.krathonCloudTimer);
  state.krathonCloudTimer = null;
  const button = $("#krathon-cloud-play-btn");
  if (button) button.textContent = "播放山陀兒雲圖";
  if (message) setKrathonCloudStatus(message, "ok");
}

function startKrathonCloudAnimation() {
  const frames = buildKrathonCloudFrames();
  if (!frames.length) {
    setKrathonCloudStatus("沒有可播放的山陀兒歷史雲圖序列。", "error");
    return;
  }
  const frame = setKrathonCloudFrame(state.krathonCloudFrameIndex, { showPanel: true });
  state.krathonCloudAnimating = true;
  clearInterval(state.krathonCloudTimer);
  state.krathonCloudTimer = setInterval(() => {
    setKrathonCloudFrame(state.krathonCloudFrameIndex + 1, { showPanel: true });
  }, 900);
  const button = $("#krathon-cloud-play-btn");
  if (button) button.textContent = "停止山陀兒雲圖";
  setKrathonCloudStatus(`播放中：${frames.length} 張逐 1 小時雲圖；目前 ${frame.localLabel}。`, "ok");
}

function toggleKrathonCloudAnimation() {
  if (state.krathonCloudAnimating) {
    const frame = buildKrathonCloudFrames()[state.krathonCloudFrameIndex];
    stopKrathonCloudAnimation(frame ? `已暫停於 ${frame.localLabel}。` : "已暫停山陀兒歷史雲圖。");
  } else {
    startKrathonCloudAnimation();
  }
}

function initKrathonCloudControls() {
  const frames = buildKrathonCloudFrames();
  setKrathonCloudFrame(0, { showPanel: false });
  setKrathonCloudStatus(`山陀兒歷史雲圖已就緒：${frames.length} 張，台灣時間 2024-09-29 09:00 至 2024-10-04 06:00。`, "ok");

  $("#krathon-cloud-play-btn")?.addEventListener("click", toggleKrathonCloudAnimation);
  $("#krathon-cloud-prev")?.addEventListener("click", () => {
    stopKrathonCloudAnimation();
    const frame = setKrathonCloudFrame(state.krathonCloudFrameIndex - 1, { showPanel: true });
    if (frame) setKrathonCloudStatus(`目前顯示 ${frame.localLabel}。`, "ok");
  });
  $("#krathon-cloud-next")?.addEventListener("click", () => {
    stopKrathonCloudAnimation();
    const frame = setKrathonCloudFrame(state.krathonCloudFrameIndex + 1, { showPanel: true });
    if (frame) setKrathonCloudStatus(`目前顯示 ${frame.localLabel}。`, "ok");
  });
  $("#krathon-cloud-slider")?.addEventListener("input", (event) => {
    stopKrathonCloudAnimation();
    const frame = setKrathonCloudFrame(Number(event.target.value), { showPanel: true });
    if (frame) setKrathonCloudStatus(`目前顯示 ${frame.localLabel}。`, "ok");
  });
  $("#krathon-cloud-close")?.addEventListener("click", () => {
    stopKrathonCloudAnimation("山陀兒歷史雲圖已關閉；可再次按播放開啟。");
    const panel = $("#krathon-cloud-panel");
    if (panel) panel.hidden = true;
  });
  $("#krathon-cloud-image")?.addEventListener("error", () => {
    setKrathonCloudStatus("山陀兒歷史雲圖載入失敗，可能是影像伺服器暫時無法連線。", "error");
  });
}

function getCwaApiKey() {
  return ($("#cwa-api-key")?.value || "").trim() || localStorage.getItem("CWA_API_KEY") || window.CWA_API_KEY || "";
}

async function updateRealtimeRainFromCwa() {
  const apiKey = getCwaApiKey();
  if (!apiKey) {
    setCwaStatus("需要先貼上中央氣象署 OpenData API 授權碼。", "error");
    return;
  }

  const button = $("#cwa-update-btn");
  if (button) button.disabled = true;
  setCwaStatus("連線中央氣象署 O-A0002-001 中...");

  try {
    localStorage.setItem("CWA_API_KEY", apiKey);
    const url = new URL(CWA_RAIN_API_URL);
    url.searchParams.set("Authorization", apiKey);
    url.searchParams.set("format", "JSON");
    const response = await fetch(url.toString(), { cache: "no-store" });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const payload = await response.json();
    const features = cwaRecords(payload).map(normalizeCwaRainStation).filter(Boolean);
    if (!features.length) throw new Error("API 回傳格式中沒有可用雨量站");

    state.currentStationFeatures = features;
    state.realtimeSource = "cwa-live";
    state.realtimeUpdatedAt = latestCurrentRainTime(features.map((feature) => feature.properties));
    state.districtFilter = "all";
    const districtSelect = $("#district-filter");
    if (districtSelect) districtSelect.value = "all";
    syncDistrictOptionLabel();
    replaceLayer("currentStations", buildCurrentStationsLayer(state.currentStationFeatures));
    setLayerDefault("currentStations", true);
    showLayer("currentStations", true);
    if (state.mode !== "realtime") setMode("realtime");
    else refreshRealtimeView({ fit: true });
    fitCurrentRainStations();

    const latest = state.realtimeUpdatedAt ? formatDateTime(state.realtimeUpdatedAt) : "-";
    setCwaStatus(`已更新 ${fmt(features.length)} 站；最新時間 ${latest}`, "ok");
  } catch (error) {
    setCwaStatus(`即時雨量更新失敗：${error.message}`, "error");
  } finally {
    if (button) button.disabled = false;
  }
}

function initCwaControls() {
  const input = $("#cwa-api-key");
  if (input) input.value = localStorage.getItem("CWA_API_KEY") || window.CWA_API_KEY || "";
  const rows = currentRainRows();
  const latestTime = latestCurrentRainTime(rows);
  setCwaStatus(latestTime ? `目前使用本機快照：${formatDateTime(latestTime)}` : "目前使用本機雨量快照。");
  $("#cwa-update-btn")?.addEventListener("click", updateRealtimeRainFromCwa);
  $("#radar-play-btn")?.addEventListener("click", toggleRadarAnimation);
  initKrathonCloudControls();
}

function popupForPoint(feature, type) {
  const p = feature.properties || {};
  if (type === "history") {
    return `<div class="popup-title">歷史道路災害</div>
      <div class="popup-note">過去曾通報落石、崩塌、封路或道路災情的位置。</div>
      <div class="popup-grid">
        <span>路線</span><strong>${p["路線"] || p.placemark_name || "-"}</strong>
        <span>類別</span><strong>${p["災害主次類別"] || "-"}</strong>
        <span>原因</span><strong>${p["管制原因"] || "-"}</strong>
      </div>`;
  }
  if (type === "shelter") {
    return `<div class="popup-title">${p["避難收容處所名稱"] || "避難收容處所"}</div>
      <div class="popup-note">災害時可作為居民暫時避難或收容的地點。</div>
      <div class="popup-grid">
        <span>行政區</span><strong>${p.district || "-"}</strong>
        <span>容量</span><strong>${fmt(p["預計收容人數"], 0)} 人</strong>
        <span>災害類別</span><strong>${p["適用災害類別"] || "-"}</strong>
      </div>`;
  }
  return `<div class="popup-title">${facilityTypeLabel(p.facility_type)}：${p.facility_name || "關鍵設施"}</div>
    <div class="popup-note">道路阻斷時，會影響救災、醫療、警消或學校可及性。</div>
    <div class="popup-grid">
      <span>類型</span><strong>${facilityTypeLabel(p.facility_type)}</strong>
    </div>`;
}

function rainSurfaceColor(rain) {
  if (rain >= 1500) return "#7f1d1d";
  if (rain >= 1000) return "#dc2626";
  if (rain >= 600) return "#f97316";
  if (rain >= 300) return "#facc15";
  if (rain >= 100) return "#06b6d4";
  return "#60a5fa";
}

// 24 小時「日雨量」色階，對齊中央氣象署大雨/豪雨分級（與「事件累積雨量」色階不同）。
function rain24hColor(mm) {
  if (mm >= 500) return "#7f1d1d"; // 超大豪雨
  if (mm >= 350) return "#dc2626"; // 大豪雨
  if (mm >= 200) return "#f97316"; // 豪雨
  if (mm >= 80) return "#f59e0b";  // 大雨
  if (mm >= 40) return "#06b6d4";  // 明顯降雨
  return "#60a5fa";                // 小雨/一般
}

function rain24hLabel(mm) {
  if (mm >= 500) return "超大豪雨";
  if (mm >= 350) return "大豪雨";
  if (mm >= 200) return "豪雨";
  if (mm >= 80) return "大雨";
  if (mm >= 40) return "明顯降雨";
  return "";
}

function rainCircleRadius(rain) {
  if (rain >= 1500) return 22;
  if (rain >= 1000) return 19;
  if (rain >= 600) return 16;
  if (rain >= 300) return 13;
  if (rain >= 100) return 10;
  return 7;
}

function rainSurfaceOpacity(rain) {
  if (rain >= 1000) return 0.38;
  if (rain >= 600) return 0.32;
  if (rain >= 300) return 0.26;
  if (rain >= 100) return 0.20;
  return 0.12;
}

function hexToRgb(hex) {
  const value = String(hex).replace("#", "");
  return [
    parseInt(value.slice(0, 2), 16),
    parseInt(value.slice(2, 4), 16),
    parseInt(value.slice(4, 6), 16),
  ];
}

// 與 rainSurfaceColor()（離散圓點）、圖例色階 bar、README 同一套權威色階：
// 0 藍→100 青→300 黃→600 橘→1000 紅→1500+ 深紅（無綠色），確保平滑面與圖例一致。
const RAIN_SURFACE_STOPS = [
  { value: 0, color: hexToRgb("#60a5fa") },
  { value: 100, color: hexToRgb("#06b6d4") },
  { value: 300, color: hexToRgb("#facc15") },
  { value: 600, color: hexToRgb("#f97316") },
  { value: 1000, color: hexToRgb("#dc2626") },
  { value: 1500, color: hexToRgb("#7f1d1d") },
];

function rainSurfaceRgba(rain) {
  const value = Math.max(0, Number(rain) || 0);
  let lower = RAIN_SURFACE_STOPS[0];
  let upper = RAIN_SURFACE_STOPS[RAIN_SURFACE_STOPS.length - 1];
  for (let index = 0; index < RAIN_SURFACE_STOPS.length - 1; index += 1) {
    if (value >= RAIN_SURFACE_STOPS[index].value && value <= RAIN_SURFACE_STOPS[index + 1].value) {
      lower = RAIN_SURFACE_STOPS[index];
      upper = RAIN_SURFACE_STOPS[index + 1];
      break;
    }
  }
  const range = Math.max(1, upper.value - lower.value);
  const ratio = Math.max(0, Math.min(1, (value - lower.value) / range));
  const rgb = lower.color.map((channel, index) => Math.round(channel + (upper.color[index] - channel) * ratio));
  const alpha = Math.round(rainSurfaceOpacity(value) * 255);
  return [...rgb, alpha];
}

function idwRainFast(lng, lat, stations) {
  let numerator = 0;
  let denominator = 0;
  for (const station of stations) {
    const dx = lng - station.lng;
    const dy = lat - station.lat;
    const d2 = dx * dx + dy * dy;
    if (d2 < 1e-10) return station.rain;
    const weight = 1 / d2;
    numerator += station.rain * weight;
    denominator += weight;
  }
  return denominator ? numerator / denominator : 0;
}

function canvasPoint(lng, lat, bounds, width, height) {
  const x = ((lng - bounds.getWest()) / (bounds.getEast() - bounds.getWest())) * width;
  const y = ((bounds.getNorth() - lat) / (bounds.getNorth() - bounds.getSouth())) * height;
  return [x, y];
}

function addGeometryPath(ctx, geometry, bounds, width, height) {
  if (!geometry) return;
  const polygons = geometry.type === "Polygon" ? [geometry.coordinates] : geometry.coordinates || [];
  polygons.forEach((polygon) => {
    const ring = polygon?.[0];
    if (!ring?.length) return;
    ring.forEach(([lng, lat], index) => {
      const [x, y] = canvasPoint(lng, lat, bounds, width, height);
      if (index === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.closePath();
  });
}

function rainSurfaceCanvasSize(bounds) {
  const lngSpan = Math.max(0.001, bounds.getEast() - bounds.getWest());
  const latSpan = Math.max(0.001, bounds.getNorth() - bounds.getSouth());
  const aspect = lngSpan / latSpan;
  const maxDimension = 1400;
  if (aspect >= 1) {
    return {
      width: maxDimension,
      height: Math.max(640, Math.round(maxDimension / aspect)),
    };
  }
  return {
    width: Math.max(640, Math.round(maxDimension * aspect)),
    height: maxDimension,
  };
}

function buildSmoothRainSurface(boundaryFeatures, bounds, stations) {
  if (!bounds.isValid() || !stations.length) return L.layerGroup();
  const { width, height } = rainSurfaceCanvasSize(bounds);
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  const image = ctx.createImageData(width, height);
  const data = image.data;

  for (let y = 0; y < height; y += 1) {
    const lat = bounds.getNorth() - ((y + 0.5) / height) * (bounds.getNorth() - bounds.getSouth());
    for (let x = 0; x < width; x += 1) {
      const lng = bounds.getWest() + ((x + 0.5) / width) * (bounds.getEast() - bounds.getWest());
      const rain = idwRainFast(lng, lat, stations);
      const [r, g, b, a] = rainSurfaceRgba(rain);
      const offset = (y * width + x) * 4;
      data[offset] = r;
      data[offset + 1] = g;
      data[offset + 2] = b;
      data[offset + 3] = a;
    }
  }
  ctx.putImageData(image, 0, 0);

  const mask = document.createElement("canvas");
  mask.width = width;
  mask.height = height;
  const maskCtx = mask.getContext("2d");
  maskCtx.fillStyle = "#000";
  maskCtx.beginPath();
  boundaryFeatures.forEach((feature) => addGeometryPath(maskCtx, feature.geometry, bounds, width, height));
  maskCtx.fill();

  ctx.globalCompositeOperation = "destination-in";
  ctx.drawImage(mask, 0, 0);
  ctx.globalCompositeOperation = "source-over";

  return L.imageOverlay(
    canvas.toDataURL("image/png"),
    [
      [bounds.getSouth(), bounds.getWest()],
      [bounds.getNorth(), bounds.getEast()],
    ],
    {
      opacity: 0.88,
      interactive: false,
      className: "rain-surface-overlay",
    }
  );
}

function stationRainPoint(feature) {
  const [lng, lat] = feature.geometry.coordinates;
  return {
    lng,
    lat,
    rain: Number(feature.properties?.accumulated_rainfall_mm || 0),
  };
}

function idwRain(lng, lat, stations, nearestCount = 8) {
  let numerator = 0;
  let denominator = 0;
  const nearest = stations
    .map((station) => ({
      ...station,
      d2: (lng - station.lng) ** 2 + (lat - station.lat) ** 2,
    }))
    .sort((a, b) => a.d2 - b.d2)
    .slice(0, nearestCount);

  for (const station of nearest) {
    const dx = lng - station.lng;
    const dy = lat - station.lat;
    const d2 = dx * dx + dy * dy;
    if (d2 < 1e-10) return station.rain;
    const weight = 1 / d2;
    numerator += station.rain * weight;
    denominator += weight;
  }
  return denominator ? numerator / denominator : 0;
}

function activeBoundaryFeatures() {
  const districts = activeDistricts();
  if (!districts) return state.southBoundaryFeatures;
  return state.southBoundaryFeatures.filter((feature) => districts.includes(feature.properties?.district));
}

function boundsFromFeatures(features) {
  const bounds = L.latLngBounds([]);
  features.forEach((feature) => {
    geometryCoordinates(feature.geometry).forEach(([lng, lat]) => bounds.extend([lat, lng]));
  });
  return bounds;
}

function buildKrathonRainLayer() {
  if (state.mode === "south" || state.mode === "realtime") {
    const boundaryFeatures = activeBoundaryFeatures();
    const bounds = boundsFromFeatures(boundaryFeatures);
    const stations = (state.krathonStationFeatures.length ? state.krathonStationFeatures : state.krathonAllStationFeatures).map(stationRainPoint);
    if (!bounds.isValid() || !stations.length) return L.layerGroup();
    return buildSmoothRainSurface(boundaryFeatures, bounds, stations);
  }

  return L.layerGroup((state.krathonAllStationFeatures || []).map((feature) => {
    const [lng, lat] = feature.geometry.coordinates;
    const rain = Number(feature.properties?.accumulated_rainfall_mm || 0);
    return L.circleMarker([lat, lng], {
      radius: rainCircleRadius(rain),
      color: "rgba(17, 24, 39, 0.50)",
      weight: 1.2,
      fillColor: rainSurfaceColor(rain),
      fillOpacity: 0.62,
      interactive: true,
    }).bindTooltip(`${feature.properties?.StationName || "-"}：${fmt(rain, 1)} mm`, { sticky: true })
      .bindPopup(popupForStation(feature));
  }));
}

function replaceLayer(name, layer) {
  const oldLayer = state.layers[name];
  const wasVisible = oldLayer && map.hasLayer(oldLayer);
  if (oldLayer && wasVisible) map.removeLayer(oldLayer);
  state.layers[name] = layer;
  if (wasVisible) layer.addTo(map);
}

function updateRainHeatLayer() {
  if (!state.krathonAllStationFeatures.length) return;
  replaceLayer("rainHeat", buildKrathonRainLayer());
}

async function buildLayers() {
  const [
    counties,
    taiwanRoads,
    krathonAllStations,
    currentStations,
    southBoundary,
    southRoads,
    krathonStations,
    history,
    facilities,
    shelters,
  ] = await Promise.all([
    fetchJson("county_simplified.geojson"),
    fetchJson("road_risk_lines.geojson"),
    fetchJson("krathon_all_stations.geojson"),
    fetchJson("rainfall_stations.geojson"),
    fetchJson("south_aoi_boundary.geojson"),
    fetchJson("south_aoi_roads_priority.geojson"),
    fetchJson("krathon_ntpc_stations.geojson"),
    fetchJson("south_aoi_history.geojson"),
    fetchJson("south_aoi_facilities.geojson"),
    fetchJson("south_aoi_shelters.geojson"),
  ]);

  state.southBoundaryFeatures = southBoundary.features || [];
  state.southRoadFeatures = southRoads.features || [];
  state.krathonAllStationFeatures = krathonAllStations.features || [];
  state.currentStationFeatures = currentStations.features || [];
  state.krathonStationFeatures = krathonStations.features || [];
  state.historyFeatures = history.features || [];
  state.facilityFeatures = facilities.features || [];
  state.shelterFeatures = shelters.features || [];

  addLayer("counties", L.geoJSON(counties, { style: styleCounty }), true);

  addLayer(
    "taiwanRisk",
    L.geoJSON(taiwanRoads, {
      style: styleTaiwanRisk,
      onEachFeature: (feature, layer) => {
        const p = feature.properties || {};
        layer.bindTooltip(
          `<div class="popup-title">全臺風險路段</div>
           <div>${p.county || "-"} | ${p.risk_level || "-"}</div>
           <div>Risk ${fmt(p.risk_score, 1)} | ${p.closure_recommendation || "-"}</div>`,
          { sticky: true }
        );
      },
    }),
    true
  );

  const maxKrathonRain = Math.max(
    ...(krathonAllStations.features || []).map((feature) => Number(feature.properties?.accumulated_rainfall_mm || 0)),
    1
  );
  state.maxKrathonRain = maxKrathonRain;
  addLayer(
    "rainHeat",
    buildKrathonRainLayer(),
    true
  );

  addLayer(
    "krathonAllStations",
    L.geoJSON(krathonAllStations, {
      pointToLayer: (feature, latlng) => {
        const rain = Number(feature.properties?.accumulated_rainfall_mm || 0);
        return L.marker(latlng, { icon: rainIcon(rain, maxKrathonRain) });
      },
      onEachFeature: (feature, layer) => {
        const p = feature.properties || {};
        layer.bindTooltip(`山陀兒雨量站：${p.StationName || "-"}，累積 ${fmt(p.accumulated_rainfall_mm, 1)} mm`, { sticky: true });
        layer.bindPopup(popupForStation(feature));
      },
    }),
    true
  );

  addLayer(
    "currentStations",
    buildCurrentStationsLayer(state.currentStationFeatures),
    false
  );

  addLayer(
    "radarEcho",
    L.imageOverlay(
      `${CWA_RADAR_ECHO_IMAGE_URL}?t=${Date.now()}`,
      [
        [17.75, 115.0],
        [29.25, 126.5],
      ],
      {
        opacity: 0.78,
        interactive: false,
        className: "radar-echo-overlay",
      }
    ).on("error", () => setRadarStatus("雷達影像載入失敗，可能該時刻影像尚未產製。", "error")),
    false
  );

  addLayer(
    "southBoundary",
    L.geoJSON(southBoundary, {
      style: styleSouthBoundary,
    }),
    false
  );

  const southRoadLayer = L.geoJSON(southRoads, {
    style: styleSouthRoad,
    onEachFeature: bindSouthRoad,
  });
  addLayer("southRoads", southRoadLayer, false);
  addLayer("topRoadLabels", buildTopRankLabels(), false);
  addLayer("impactOverlay", L.layerGroup(), false);
  addLayer("anchors", buildAnchorsLayer(), false);

  addLayer(
    "krathonStations",
    L.geoJSON(krathonStations, {
      pointToLayer: (feature, latlng) => L.marker(latlng, { icon: rainIcon(feature.properties?.accumulated_rainfall_mm || 0, maxKrathonRain) }),
      onEachFeature: (feature, layer) => {
        const p = feature.properties || {};
        layer.bindTooltip(`新北山陀兒雨量站：${p.StationName || "-"}，累積 ${fmt(p.accumulated_rainfall_mm, 1)} mm`, { sticky: true });
        layer.bindPopup(popupForStation(feature));
      },
    }),
    false
  );

  addLayer(
    "history",
    L.geoJSON(history, {
      pointToLayer: (feature, latlng) => L.marker(latlng, { icon: disasterIcon() }),
      onEachFeature: (feature, layer) => {
        layer.bindTooltip("歷史道路災害點", { sticky: true });
        layer.bindPopup(popupForPoint(feature, "history"));
      },
    }),
    false
  );

  addLayer(
    "facilities",
    L.geoJSON(facilities, {
      pointToLayer: (feature, latlng) => L.marker(latlng, { icon: facilityIcon() }),
      onEachFeature: (feature, layer) => {
        const p = feature.properties || {};
        layer.bindTooltip(`${facilityTypeLabel(p.facility_type)}：${p.facility_name || "-"}`, { sticky: true });
        layer.bindPopup(popupForPoint(feature, "facility"));
      },
    }),
    false
  );

  addLayer(
    "shelters",
    L.geoJSON(shelters, {
      pointToLayer: (feature, latlng) => L.marker(latlng, { icon: shelterIcon() }),
      onEachFeature: (feature, layer) => {
        const p = feature.properties || {};
        layer.bindTooltip(`避難收容處所：${p["避難收容處所名稱"] || "-"}`, { sticky: true });
        layer.bindPopup(popupForPoint(feature, "shelter"));
      },
    }),
    false
  );
}

function updateMetricsForTaiwan() {
  const summary = state.dashboard.taiwan_overview.summary || {};
  const krathon = state.dashboard.taiwan_overview.krathon_summary || {};
  setText("m-road-label", "道路路段");
  setText("m-road-count", fmt(summary.total_road_segments));
  setText("m-road-note", "全臺道路風險框架");
  setText("m-max-label", "極高風險");
  setText("m-max-score", fmt(summary.extreme_risk_segments));
  setText("m-max-note", "極高風險路段（條）");
  setText("m-alerts-label", "高風險");
  setText("m-alerts", fmt(summary.high_risk_segments));
  setText("m-alerts-note", "高風險路段（含極高）");
  setText("m-warnings-label", "建議封路");
  setText("m-warnings", fmt(summary.recommended_closures));
  setText("m-warnings-note", "建議封路路段");
  setText("m-rainfall-label", "最大累積雨量");
  setText("m-rainfall", fmt(krathon.max_accumulated_rainfall_mm, 1));
  setText("m-rainfall-note", `${krathon.max_station_county || ""} ${krathon.max_station_name || ""}`.trim() || "山陀兒最大站雨量 mm");
  setText("m-quality-label", "山陀兒雨量站");
  setText("m-quality", fmt(krathon.station_count));
  setText("m-quality-note", "全臺有效雨量站數");
}

function updateMetricsForSouth() {
  const summary = state.dashboard.south_aoi.summary;
  const rows = getFilteredSouthRows();
  const maxPriority = Math.max(...rows.map((row) => Number(row.priority_score || 0)), 0);
  const maxRain = Math.max(...rows.map((row) => Number(row.krathon_total_rainfall_mm || 0)), 0);
  const meanDistance = average(rows.map((row) => row.nearest_station_distance_km));
  const alerts = rows.filter((row) => row.recommended_action === "告警" || row.recommended_action === "建議封路").length;
  const warnings = rows.filter((row) => row.recommended_action === "預警").length;

  setText("m-road-label", "道路路段");
  setText("m-road-count", fmt(rows.length));
  setText("m-road-note", `${districtLabel()}；${riskFilterLabel()}`);
  setText("m-max-label", "最高優先");
  setText("m-max-score", rows.length ? fmt(maxPriority, 1) : "-");
  setText("m-max-note", "篩選後最高優先分數");
  setText("m-alerts-label", "告警");
  setText("m-alerts", fmt(alerts));
  setText("m-alerts-note", "需優先巡查");
  setText("m-warnings-label", "預警");
  setText("m-warnings", fmt(warnings));
  setText("m-warnings-note", "加密監測");
  setText("m-rainfall-label", "最大累積雨量");
  setText("m-rainfall", rows.length ? fmt(maxRain, 1) : "-");
  setText("m-rainfall-note", "篩選路段最大累積雨量 mm");
  const islandCandidates = rows.filter((row) => {
    if (row.recommended_action !== "告警" && row.recommended_action !== "建議封路") return false;
    const imp = getClosureImpact(row.segment_id);
    return imp && imp.applicable && (Number(imp.isolated_population) > 0 || Number(imp.islanded_segment_count) > 0);
  }).length;
  setText("m-quality-label", "潛在孤島候選");
  setText("m-quality", fmt(islandCandidates));
  setText("m-quality-note", "告警中封後恐切斷聚落（段）");
  setText("q-rain-method", "IDW");
  setText("q-stations", fmt(summary.stations_used));
  setText("q-distance", meanDistance === null ? "-" : `${fmt(meanDistance, 1)} km`);
}

function currentRainRows() {
  return (state.currentStationFeatures || [])
    .filter((feature) => state.mode === "realtime" && state.realtimeSource === "cwa-live" && state.districtFilter === "all" ? true : featureInActiveAoi(feature))
    .map((feature) => feature.properties || {})
    .sort((a, b) => Number(b.rainfall_24hr || 0) - Number(a.rainfall_24hr || 0));
}

function latestCurrentRainTime(rows = currentRainRows()) {
  const times = rows
    .map((row) => Date.parse(row.timestamp))
    .filter((value) => Number.isFinite(value));
  if (!times.length) return null;
  return new Date(Math.max(...times));
}

function formatDateTime(date) {
  if (!date) return "-";
  return date.toLocaleString("zh-TW", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

function updateMetricsForRealtime() {
  const rows = currentRainRows();
  const latestTime = latestCurrentRainTime(rows);
  const max24 = Math.max(...rows.map((row) => Number(row.rainfall_24hr || 0)), 0);
  const heavy = rows.filter((row) => Number(row.rainfall_24hr || 0) >= 80).length;
  const watch = rows.filter((row) => Number(row.rainfall_24hr || 0) >= 40).length;
  const ageDays = latestTime ? Math.max(0, (Date.now() - latestTime.getTime()) / 86400000) : null;

  setText("m-road-label", "雨量站數");
  setText("m-road-count", fmt(rows.length));
  setText("m-road-note", `${districtLabel()} 雨量站`);
  setText("m-max-label", "最大 24hr 雨量");
  setText("m-max-score", fmt(max24, 1));
  setText("m-max-note", "最大 24hr 累積雨量 mm");
  setText("m-alerts-label", "大雨站");
  setText("m-alerts", fmt(heavy));
  setText("m-alerts-note", "24hr ≥ 80 mm 站數");
  setText("m-warnings-label", "注意站");
  setText("m-warnings", fmt(watch));
  setText("m-warnings-note", "24hr ≥ 40 mm 站數");
  setText("m-rainfall-label", "資料時間");
  setText("m-rainfall", latestTime ? formatDateTime(latestTime) : "-");
  setText("m-rainfall-note", state.realtimeSource === "cwa-live" ? "CWA API 最新資料時間" : "本機快照時間，非即時串流");
  setText("m-quality-label", "資料新鮮度");
  setText("m-quality", ageDays === null ? "-" : `${fmt(ageDays, 0)} 天`);
  setText("m-quality-note", state.realtimeSource === "cwa-live" ? "已連線 O-A0002-001" : "距今天數，需接 API 更新");
}

function renderTaiwanTable() {
  $("#table-title").textContent = "全臺縣市風險排行";
  $("#table-subtitle").textContent = "依 v1 全臺風險框架（非山陀兒重算）排序，用於篩選高風險地區";
  const rows = state.dashboard.taiwan_overview.county_risk_summary.slice(0, 16);
  const thead = $("#priority-table thead");
  const tbody = $("#priority-table tbody");
  thead.innerHTML = "<tr><th>排名</th><th>縣市</th><th>高風險</th><th>極高風險</th><th>平均分數</th><th>最高分數</th></tr>";
  tbody.innerHTML = rows.map((row, index) => `
    <tr>
      <td>${index + 1}</td>
      <td>${row.county || row.county_name || "-"}</td>
      <td>${fmt(row.high_risk_segments)}</td>
      <td>${fmt(row.extreme_risk_segments)}</td>
      <td>${fmt(row.mean_risk_score, 1)}</td>
      <td><span class="score-pill" style="background:${scoreColor(Number(row.max_risk_score || 0))}">${fmt(row.max_risk_score, 1)}</span></td>
    </tr>
  `).join("");
}

function renderRealtimeTable() {
  const rows = currentRainRows().slice(0, 20);
  const latestTime = latestCurrentRainTime(rows);
  $("#table-title").textContent = `${districtLabel()} 即時雨量快照`;
  $("#table-subtitle").textContent = latestTime
    ? `${state.realtimeSource === "cwa-live" ? "CWA API" : "本機檔案"}最新時間 ${formatDateTime(latestTime)}`
    : "目前沒有可顯示的雨量站";
  const thead = $("#priority-table thead");
  const tbody = $("#priority-table tbody");
  thead.innerHTML = "<tr><th>排名</th><th>雨量站</th><th>區</th><th>10min</th><th>1hr</th><th>24hr</th><th>資料時間</th></tr>";

  if (!rows.length) {
    tbody.innerHTML = `<tr class="empty-row"><td colspan="7">此 AOI 目前沒有雨量站快照資料。</td></tr>`;
    return;
  }

  tbody.innerHTML = rows.map((row, index) => `
    <tr>
      <td>${index + 1}</td>
      <td>${row.station_name || row.StationName || "-"}</td>
      <td>${row.town || row.TownName || "-"}</td>
      <td>${fmt(row.rainfall_10min, 1)}</td>
      <td>${fmt(row.rainfall_1hr, 1)}</td>
      <td><span class="score-pill" style="background:${rain24hColor(Number(row.rainfall_24hr || 0))}" title="${rain24hLabel(Number(row.rainfall_24hr || 0))}">${fmt(row.rainfall_24hr, 1)}</span></td>
      <td>${formatDateTime(row.timestamp ? new Date(row.timestamp) : null)}</td>
    </tr>
  `).join("");
}

function rowIndicators(row) {
  const impact = getClosureImpact(row.segment_id);
  const conf = computeConfidence(row, impact);
  const dot = `<span class="row-conf-dot" style="background:${conf.overall.color}" title="資料可信度：${conf.overall.label}"></span>`;
  const island = impact && impact.applicable && Number(impact.isolated_population) > 0
    ? `<span class="row-island-flag" title="封路恐致孤島（約 ${fmt(impact.isolated_population)} 人）">⚠</span>`
    : "";
  return dot + island;
}

function renderSouthTable() {
  const filteredRows = getFilteredSouthRows();
  const rows = filteredRows.slice(0, 20);
  $("#table-title").textContent = `${districtLabel()} Top 20`;
  $("#table-subtitle").textContent = `${riskFilterLabel()}，共 ${fmt(filteredRows.length)} 條符合；列首 ●=可信度、⚠=封路恐孤島，點選可定位`;
  const thead = $("#priority-table thead");
  const tbody = $("#priority-table tbody");
  thead.innerHTML = "<tr><th>排名</th><th>路段</th><th>區</th><th>道路</th><th>危害</th><th>影響</th><th>優先</th><th>建議</th></tr>";

  if (!rows.length) {
    tbody.innerHTML = `<tr class="empty-row"><td colspan="8">目前篩選沒有符合路段，請放寬 AOI 或風險等級。</td></tr>`;
    return;
  }

  tbody.innerHTML = rows.map((row, index) => {
    const action = getActionConfig(row.recommended_action);
    return `
      <tr data-segment-id="${row.segment_id}">
        <td>${index + 1}</td>
        <td>${rowIndicators(row)}${row.name || row.ref || row.segment_id}</td>
        <td>${row.district || "-"}</td>
        <td>${row.highway || "-"}</td>
        <td>${fmt(row.hazard_score, 1)}</td>
        <td>${fmt(row.impact_score, 1)}</td>
        <td><span class="score-pill" style="background:${scoreColor(Number(row.priority_score || 0))}">${fmt(row.priority_score, 1)}</span></td>
        <td><span class="action-pill" style="background:${action.color}">${action.label}</span></td>
      </tr>
    `;
  }).join("");

  tbody.querySelectorAll("[data-segment-id]").forEach((row) => {
    row.addEventListener("click", () => selectRoad(row.dataset.segmentId, true));
  });
}

function setMode(mode) {
  state.mode = mode;
  const rtSec = document.getElementById("realtime-section");
  if (rtSec) rtSec.classList.toggle("is-collapsed", mode !== "realtime");
  syncDistrictOptionLabel();
  $$(".mode-tab").forEach((button) => button.classList.toggle("is-active", button.dataset.mode === mode));

  const defaults = {
    counties: true,
    taiwanRisk: mode === "taiwan",
    rainHeat: mode === "taiwan",
    krathonAllStations: mode === "taiwan",
    currentStations: mode === "realtime",
    radarEcho: mode === "realtime",
    southRoads: mode === "south",
    topRoadLabels: mode === "south",
    impactOverlay: mode === "south",
    anchors: false,
    krathonStations: mode === "south",
    history: mode === "south",
    facilities: false,
    shelters: false,
  };
  Object.entries(defaults).forEach(([name, checked]) => setLayerDefault(name, checked));
  showLayer("krathonAllStations", mode === "taiwan");
  showLayer("southBoundary", mode === "south" || mode === "realtime");

  if (mode === "taiwan") {
    updateMetricsForTaiwan();
    renderTaiwanTable();
    $("#map-title").textContent = "全臺總覽";
    $("#map-subtitle").textContent = "全臺道路風險為 v1 框架（非山陀兒事件重算）；疊加之山陀兒雨量站／熱區僅供事件參考對照";
    $("#decision-content").hidden = true;
    $("#decision-empty").hidden = false;
    $("#decision-content").style.display = "none";
    $("#decision-empty").style.display = "";
    $("#decision-empty").innerHTML = "全臺總覽負責找出高風險熱區；逐路段決策請切到新北南側山區主案例。";
    map.setView([23.75, 121.0], 7);
  } else if (mode === "south") {
    $("#map-title").textContent = "山陀兒預警道路";
    $("#map-subtitle").textContent = "新店-烏來-石碇-坪林：點道路看預警原因與處置建議";
    refreshSouthView({ fit: true });
  } else {
    $("#map-title").textContent = "即時雨量監測";
    $("#map-subtitle").textContent = "AOI 內雨量站快照展示；正式版建議串接 CWA 逐 10 分鐘雨量與雷達回波";
    refreshRealtimeView({ fit: true });
  }

  syncLayerCheckboxes();
  refreshContextLayers();
}

function renderPlaceholderTable(title, subtitle) {
  $("#table-title").textContent = title;
  $("#table-subtitle").textContent = subtitle;
  $("#priority-table thead").innerHTML = "<tr><th>項目</th><th>狀態</th><th>說明</th></tr>";
  $("#priority-table tbody").innerHTML = `
    <tr><td>主線</td><td>山陀兒歷史事件</td><td>支撐正式風險分數與門檻</td></tr>
    <tr><td>延伸</td><td>規劃中</td><td>補足資料後可重跑同一套方法</td></tr>
    <tr><td>UI</td><td>保留入口</td><td>避免第一版主軸分散</td></tr>
  `;
}

function fitLayer(name) {
  const layer = state.layers[name];
  if (!layer || !layer.getBounds) return;
  const bounds = layer.getBounds();
  if (bounds.isValid()) map.fitBounds(bounds.pad(0.12), { animate: true });
}

function fitActiveAoi() {
  const bounds = boundsFromFeatures(activeBoundaryFeatures());
  if (bounds.isValid()) map.fitBounds(bounds.pad(0.12), { animate: true, maxZoom: state.districtFilter === "all" ? 12 : 13 });
  else fitLayer("southBoundary");
}

function fitCurrentRainStations() {
  const rows = currentRainRows();
  const bounds = L.latLngBounds([]);
  rows.forEach((row) => {
    const lat = Number(row.latitude);
    const lng = Number(row.longitude);
    if (Number.isFinite(lat) && Number.isFinite(lng)) bounds.extend([lat, lng]);
  });
  if (bounds.isValid()) {
    map.fitBounds(bounds.pad(0.14), { animate: true, maxZoom: state.districtFilter === "all" ? 8 : 13 });
  } else {
    fitActiveAoi();
  }
}

function fitFilteredSouthRoads() {
  const rows = getFilteredSouthRows();
  const bounds = L.latLngBounds([]);
  let hasBounds = false;
  rows.forEach((row) => {
    const layer = state.southRoadIndex.get(row.segment_id);
    if (!layer || !layer.getBounds) return;
    bounds.extend(layer.getBounds());
    hasBounds = true;
  });
  if (hasBounds && bounds.isValid()) {
    map.fitBounds(bounds.pad(0.14), {
      animate: true,
      maxZoom: state.districtFilter === "all" ? 12 : 13,
    });
  } else {
    fitLayer("southBoundary");
  }
}

function applySouthFilters() {
  const layer = state.layers.southRoads;
  if (!layer) return;
  layer.setStyle(styleSouthRoad);
}

function setMarkerVisibility(layer, visible) {
  if (layer.setOpacity) layer.setOpacity(visible ? 1 : 0);
  const element = layer.getElement?.();
  if (element) element.style.pointerEvents = visible ? "" : "none";
}

function filterPointLayer(name) {
  const layer = state.layers[name];
  if (!layer || !layer.eachLayer) return;
  layer.eachLayer((child) => {
    if (!child.feature) return;
    const showAllLiveRain = name === "currentStations" && state.mode === "realtime" && state.realtimeSource === "cwa-live" && state.districtFilter === "all";
    setMarkerVisibility(child, showAllLiveRain || featureInActiveAoi(child.feature));
  });
}

function updateBasemapTone() {
  const tilePane = map.getPane("tilePane");
  if (!tilePane) return;
  tilePane.classList.toggle("is-muted-basemap", state.mode !== "taiwan");
}

function refreshContextLayers() {
  updateBasemapTone();
  if (state.layers.counties?.setStyle) state.layers.counties.setStyle(styleCounty);
  if (state.layers.southBoundary?.setStyle) state.layers.southBoundary.setStyle(styleSouthBoundary);
  if (state.layers.taiwanRisk?.setStyle) state.layers.taiwanRisk.setStyle(styleTaiwanRisk);
  applySouthFilters();
  ["krathonAllStations", "currentStations", "krathonStations", "history", "facilities", "shelters"].forEach(filterPointLayer);
  updateRainHeatLayer();
}

function clearDecisionPanel(message = "目前篩選沒有符合路段，請放寬 AOI 或風險等級。") {
  state.selectedSegmentId = null;
  applySouthFilters();
  $("#decision-content").hidden = true;
  $("#decision-empty").hidden = false;
  $("#decision-content").style.display = "none";
  $("#decision-empty").style.display = "";
  $("#decision-empty").textContent = message;
  $$("#priority-table tbody tr").forEach((row) => row.classList.remove("is-selected"));
}

function refreshSouthView({ fit = false } = {}) {
  updateMetricsForSouth();
  renderSouthTable();
  updateTopRankLabels();
  refreshContextLayers();

  const rows = getFilteredSouthRows();
  if (!rows.length) {
    clearDecisionPanel();
    if (fit) fitLayer("southBoundary");
    return;
  }

  const selectedStillVisible = rows.some((row) => row.segment_id === state.selectedSegmentId);
  selectRoad(selectedStillVisible ? state.selectedSegmentId : rows[0].segment_id, false);
  if (fit) fitFilteredSouthRoads();
}

function refreshRealtimeView({ fit = false } = {}) {
  updateMetricsForRealtime();
  renderRealtimeTable();
  refreshContextLayers();
  $("#decision-content").hidden = true;
  $("#decision-empty").hidden = false;
  $("#decision-content").style.display = "none";
  $("#decision-empty").style.display = "";
  $("#decision-empty").innerHTML = `
    <div class="placeholder-banner">
      ${state.realtimeSource === "cwa-live"
        ? "目前已使用 CWA O-A0002-001 更新雨量站資料。雲雨系統展示仍建議優先串雷達回波圖，因為雷達比衛星雲圖更適合判讀降雨強度。"
        : "目前載入的是本機雨量站快照，不是自動連線到現在當下。貼上 CWA OpenData 授權碼並按「更新即時雨量」後，會改用 O-A0002-001 逐 10 分鐘雨量站資料。"}
    </div>
  `;
  if (fit) {
    if (state.realtimeSource === "cwa-live" && state.districtFilter === "all") fitCurrentRainStations();
    else fitActiveAoi();
  }
}

function setRiskPreset(value) {
  state.riskFilter = value;
  const select = $("#risk-filter");
  if (select) select.value = value;
  $$(".quick-filter-btn").forEach((button) => {
    button.classList.toggle("is-active", button.dataset.riskPreset === value);
  });
  if (state.mode === "south") refreshSouthView({ fit: true });
  else applySouthFilters();
}

function islandVillageIcon(pop) {
  return L.divIcon({
    className: "",
    html: `<div class="island-village-marker">孤島 <b>${fmt(pop)}</b></div>`,
    iconSize: [60, 26],
    iconAnchor: [30, 13],
  });
}

function diversionIcon() {
  return L.divIcon({
    className: "",
    html: `<div class="diversion-marker">分流</div>`,
    iconSize: [34, 22],
    iconAnchor: [17, 11],
  });
}

function anchorIcon() {
  return L.divIcon({ className: "", html: `<div class="anchor-marker">↗</div>`, iconSize: [18, 18], iconAnchor: [9, 9] });
}

function buildAnchorsLayer() {
  const group = L.layerGroup();
  const anchors = (state.closureImpact && state.closureImpact.anchors) || [];
  anchors.forEach((a) => {
    if (!Number.isFinite(a.lat) || !Number.isFinite(a.lon)) return;
    const label = a.name || (a.ref ? `${a.ref} 線` : a.highway) || "對外聯絡道";
    L.marker([a.lat, a.lon], { icon: anchorIcon(), zIndexOffset: 800 })
      .bindTooltip(`對外聯絡出口：${label}（往 AOI 外主幹道；孤島判定依此）`, { direction: "top" })
      .addTo(group);
  });
  return group;
}

function buildImpactOverlay(segmentId) {
  const group = L.layerGroup();
  const e = getClosureImpact(segmentId);
  if (!e || e.applicable === false) return group;

  // 封閉路段以紅色強調
  const sel = state.southRoadIndex.get(segmentId);
  if (sel && sel.getLatLngs) {
    L.polyline(sel.getLatLngs(), { color: ROAD_ACTION_COLORS.closure, weight: 7, opacity: 0.95 })
      .bindTooltip(`擬封閉：${e.name || segmentId}`, { sticky: true })
      .addTo(group);
  }
  // 孤立道路（紅虛線）
  (e.islanded_segment_ids || []).forEach((sid) => {
    const lyr = state.southRoadIndex.get(sid);
    if (lyr && lyr.getLatLngs) {
      L.polyline(lyr.getLatLngs(), { color: ROAD_ACTION_COLORS.closure, weight: 4, opacity: 0.8, dashArray: "6,5" }).addTo(group);
    }
  });
  // 孤島村里（紅標＋人口）
  (e.isolated_village_points || []).forEach((v) => {
    L.marker([v.lat, v.lon], { icon: islandVillageIcon(v.total), zIndexOffset: 1200 })
      .bindTooltip(`潛在孤島：${v.village}（約 ${fmt(v.total)} 人設籍恐失聯）`, { sticky: true })
      .addTo(group);
  });
  // 繞道路徑（藍）＋分流點
  const d = e.detour;
  if (d && d.detour_path && d.detour_path.length) {
    const latlngs = d.detour_path.map((c) => [c[1], c[0]]);
    L.polyline(latlngs, { color: "#2563eb", weight: 4, opacity: 0.85 })
      .bindTooltip(`封路後${d.src_village}對外繞道路徑`, { sticky: true })
      .addTo(group);
  }
  if (d && d.diversion_point) {
    L.marker([d.diversion_point.lat, d.diversion_point.lon], { icon: diversionIcon(), zIndexOffset: 1200 })
      .bindTooltip(`建議分流點：${d.diversion_point.road}`, { sticky: true })
      .addTo(group);
  }
  return group;
}

function updateImpactOverlay(segmentId) {
  const checkbox = document.querySelector('[data-layer="impactOverlay"]');
  const shouldShow = state.mode === "south" && Boolean(checkbox?.checked);
  const old = state.layers.impactOverlay;
  if (old && map.hasLayer(old)) map.removeLayer(old);
  state.layers.impactOverlay = buildImpactOverlay(segmentId);
  if (shouldShow) state.layers.impactOverlay.addTo(map);
}

function selectRoad(segmentId, panToRoad) {
  const layer = state.southRoadIndex.get(segmentId);
  if (!layer) return;
  state.selectedSegmentId = segmentId;
  applySouthFilters();
  const props = layer.feature.properties;
  renderDecisionPanel(props);
  updateImpactOverlay(segmentId);
  $("#decision-empty").hidden = true;
  $("#decision-content").hidden = false;
  $("#decision-empty").style.display = "none";
  $("#decision-content").style.display = "";
  $$("#priority-table tbody tr").forEach((row) => {
    row.classList.toggle("is-selected", row.dataset.segmentId === segmentId);
  });
  if (panToRoad && layer.getBounds) {
    map.fitBounds(layer.getBounds().pad(0.8), { animate: true, maxZoom: 15 });
  }
}

function scoreRow(label, value) {
  const color = scoreColor(Number(value || 0));
  return `<div class="score-row">
    <span>${label}</span>
    <div class="score-track"><div class="score-fill" style="width:${Math.min(100, Number(value || 0))}%;background:${color}"></div></div>
    <strong class="score-value">${fmt(value, 1)}</strong>
  </div>`;
}

function detailItem(label, value, unit = "") {
  return `<div class="detail-item"><span>${label}</span><strong>${value}${unit}</strong></div>`;
}

function collapseBlock(title, bodyHtml) {
  return `<div class="collapsible is-collapsed dpanel">
    <div class="collapse-head" data-collapse><span>${title}</span><span class="chev">▾</span></div>
    <div class="collapse-body">${bodyHtml}</div>
  </div>`;
}

function priorityRank(segmentId) {
  if (!state._priorityRankMap) {
    const sorted = state.southRoadFeatures
      .map((f) => f.properties)
      .slice()
      .sort((a, b) => Number(b.priority_score || 0) - Number(a.priority_score || 0));
    state._priorityRankMap = {};
    sorted.forEach((p, i) => { state._priorityRankMap[p.segment_id] = i + 1; });
  }
  return state._priorityRankMap[segmentId] || null;
}

function decisionReasonText(p) {
  const reasons = topReasons(p);
  const reasonText = reasons.length ? reasons.join("、") : "未出現單一極端因子，但仍納入整體排序";
  return `建議「${p.recommended_action}」：${actionMeaning(p.recommended_action)}。主要依據：${reasonText}。`;
}

function renderDecisionPanel(p) {
  const action = getActionConfig(p.recommended_action);
  const impact = getClosureImpact(p.segment_id);
  const conf = computeConfidence(p, impact);
  const rank = priorityRank(p.segment_id);
  const rankText = rank ? `　｜　全 AOI 優先排序 #${rank}` : "";

  const scoresBody = `
    <div class="score-stack">
      ${scoreRow("危害可能性", p.hazard_score)}
      ${scoreRow("影響程度", p.impact_score)}
      ${scoreRow("處置優先度", p.priority_score)}
      ${scoreRow("降雨因子", p.rainfall_score)}
      ${scoreRow("坡度因子", p.slope_score)}
      ${scoreRow("地質因子", p.geology_score)}
      ${scoreRow("歷史災點", p.history_score)}
    </div>
    <div class="detail-grid">
      ${detailItem("山陀兒總雨量", fmt(p.krathon_total_rainfall_mm, 1), " mm")}
      ${detailItem("最大 1hr 雨量", fmt(p.krathon_max_1hr_mm, 1), " mm")}
      ${detailItem("平均坡度", fmt(p.mean_slope_deg, 1), " deg")}
      ${detailItem("P90 坡度", fmt(p.p90_slope_deg, 1), " deg")}
      ${detailItem("AADT", fmt(p.AADT_total_vehicles_per_day), " veh/day")}
      ${detailItem("500m 人口", fmt(p.population_500m), " 人")}
      ${detailItem("1km 關鍵設施", fmt(p.facility_count_1000m), " 處")}
      ${detailItem("500m 歷史災點", fmt(p.history_count_500m), " 筆")}
      ${detailItem("雨量推估", p.rainfall_method || "IDW")}
      ${detailItem("最近雨量站", fmt(p.nearest_station_distance_km, 1), " km")}
      ${detailItem("交通量來源", aadtSourceLabel(p.AADT_source))}
      ${detailItem("基準行車時間", fmt(p.baseline_travel_time_min, 1), " min")}
    </div>
    <p class="decision-text">${decisionReasonText(p)}</p>`;

  const confBody = `
    <div class="conf-chips">
      ${conf.factors.map((f) => `<span class="conf-chip"><i style="background:${f.color}"></i>${f.factor}<strong>${f.label}</strong></span>`).join("")}
    </div>
    <p class="conf-note">${confidenceSentence(conf)}</p>`;

  $("#decision-content").innerHTML = `
    <div class="road-title">
      <strong>${p.name || p.ref || p.segment_id}</strong>
      <span>${p.district || "-"} | ${p.highway || "-"} | ${p.segment_id}${rankText}</span>
    </div>
    <div class="action-pill" style="background:${action.color}">${action.label}</div>
    <div class="decision-summary">${buildShortDecisionSummary(p, impact)}</div>
    ${collapseBlock("風險分數與計算依據", scoresBody)}
    ${collapseBlock("資料可信度：整體 " + conf.overall.label, confBody)}
    ${collapseBlock("封路衝擊：孤島・繞道・分流", renderImpactInner(impact))}
  `;
}

function buildShortDecisionSummary(p, impact) {
  const reasons = topReasons(p).slice(0, 2);
  const reasonText = reasons.length ? reasons.join("、") : "綜合風險排序較前";
  let flag = "";
  if (impact && impact.applicable) {
    if (Number(impact.isolated_population) > 0) {
      flag = `<span class="impact-flag">⚠ 封路恐使約 ${fmt(impact.isolated_population)} 人成孤島</span>`;
    } else if (impact.detour && impact.detour.no_path) {
      flag = `<span class="impact-flag">⚠ 封路恐致聯外中斷</span>`;
    } else if (impact.detour && Number(impact.detour.multiplier) >= 1.3) {
      flag = `<span class="impact-flag">⚠ 封路繞道約 ${impact.detour.multiplier} 倍</span>`;
    }
  }
  return `此路段目前建議「${p.recommended_action}」，主因為${reasonText}。${flag}`;
}

function topReasons(p) {
  const reasons = [];
  if (p.intersects_dip_slope) reasons.push("鄰近或穿越順向坡");
  if (Number(p.p90_slope_deg) >= 30) reasons.push("道路周邊坡度偏高");
  if (Number(p.krathon_total_rainfall_mm) >= 180) reasons.push("山陀兒累積雨量偏高");
  if (Number(p.history_count_500m) > 0) reasons.push("附近有歷史道路災害");
  if (Number(p.AADT_total_vehicles_per_day) >= 10000) reasons.push("交通量或道路重要性較高");
  if (Number(p.population_500m) >= 1000) reasons.push("附近人口暴露較高");
  return reasons;
}

function buildDecisionText(p, conf) {
  const reasons = topReasons(p);
  const reasonText = reasons.length ? reasons.join("、") : "未出現單一極端因子，但仍納入整體排序";
  conf = conf || computeConfidence(p, getClosureImpact(p.segment_id));
  return `建議動作為「${p.recommended_action}」：${actionMeaning(p.recommended_action)}。主要依據：${reasonText}。<br>${confidenceSentence(conf)}`;
}

async function init() {
  state.dashboard = await fetchJson("dashboard_v2.json");
  try {
    state.closureImpact = await fetchJson("closure_impact.json");
  } catch (error) {
    state.closureImpact = null;
  }
  await buildLayers();
  initCwaControls();

  $$(".mode-tab").forEach((button) => {
    button.addEventListener("click", () => setMode(button.dataset.mode));
  });
  $$("#district-filter, #risk-filter").forEach((select) => {
    select.addEventListener("change", () => {
      state.districtFilter = $("#district-filter").value;
      state.riskFilter = $("#risk-filter").value;
      $$(".quick-filter-btn").forEach((button) => {
        button.classList.toggle("is-active", button.dataset.riskPreset === state.riskFilter);
      });
      if (state.mode === "south") refreshSouthView({ fit: true });
      else if (state.mode === "realtime") refreshRealtimeView({ fit: true });
      else refreshContextLayers();
    });
  });
  $$(".quick-filter-btn").forEach((button) => {
    button.addEventListener("click", () => setRiskPreset(button.dataset.riskPreset));
  });
  $$("[data-layer]").forEach((input) => {
    input.addEventListener("change", syncLayerCheckboxes);
  });

  // 漸進式揭露：點標題收合／展開（事件委派，亦適用動態產生的決策面板區塊）
  document.addEventListener("click", (event) => {
    const head = event.target.closest("[data-collapse]");
    if (!head) return;
    const section = head.closest(".collapsible");
    if (section) section.classList.toggle("is-collapsed");
  });

  setMode("south");
}

init().catch((error) => {
  console.error(error);
  $("#decision-empty").innerHTML = `<div class="placeholder-banner">資料載入失敗：${error.message}</div>`;
});
