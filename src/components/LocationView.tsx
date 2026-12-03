import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  aiGenerateAddresses,
  aiTestConnection,
  apiCall,
  geoReverse,
  geoSearch,
} from "../lib/ipc";
import type {
  AiConfig,
  DeviceInfo,
  DeviceLocationConfig,
  GeneratedAddress,
  GeoSearchItem,
  MapTileSource,
  SavedRegion,
} from "../types";
import { InteractiveMap, type DeviceMapPin } from "./InteractiveMap";
import { deviceDisplayName } from "../lib/deviceUtils";

interface LocationViewProps {
  devices: DeviceInfo[];
  aliases: Record<string, string>;
  selectedSerials: Set<string>;
  locations: Record<string, DeviceLocationConfig>;
  savedRegions: SavedRegion[];
  aiConfig: AiConfig;
  onSaveLocations: (next: Record<string, DeviceLocationConfig>) => void;
  onSaveRegions: (next: SavedRegion[]) => void;
  onSaveAiConfig: (next: AiConfig) => void;
  onToast: (msg: string, level?: "info" | "ok" | "error") => void;
}

interface ActiveLocInfo {
  serial: string;
  lat: number;
  lng: number;
  injectedLat: number;
  injectedLng: number;
  address: string;
  engine: string;
  jitter: boolean;
}

const CITY_PRESETS: { name: string; lat: number; lng: number; coord: "gcj02" | "wgs84" }[] = [
  { name: "北京·朝阳国贸", lat: 39.908823, lng: 116.460785, coord: "gcj02" },
  { name: "上海·静安南京西路", lat: 31.22984, lng: 121.45478, coord: "gcj02" },
  { name: "深圳·南山科技园", lat: 22.540821, lng: 113.954723, coord: "gcj02" },
  { name: "广州·天河珠江新城", lat: 23.12463, lng: 113.32485, coord: "gcj02" },
  { name: "杭州·西湖/滨江", lat: 30.248963, lng: 120.205234, coord: "gcj02" },
  { name: "成都·锦江春熙路", lat: 30.657349, lng: 104.081534, coord: "gcj02" },
  { name: "重庆·渝中解放碑", lat: 29.55721, lng: 106.57705, coord: "gcj02" },
  { name: "武汉·武昌光谷", lat: 30.50561, lng: 114.40062, coord: "gcj02" },
  { name: "西安·雁塔高新", lat: 34.23154, lng: 108.88842, coord: "gcj02" },
  { name: "南京·新街口", lat: 32.0418, lng: 118.7841, coord: "gcj02" },
  { name: "苏州·工业园区", lat: 31.3189, lng: 120.6844, coord: "gcj02" },
  { name: "长沙·五一广场", lat: 28.1948, lng: 112.9762, coord: "gcj02" },
  { name: "香港·中环", lat: 22.2819, lng: 114.1588, coord: "wgs84" },
  { name: "纽约·曼哈顿", lat: 40.754932, lng: -73.984016, coord: "wgs84" },
  { name: "洛杉矶·市中心", lat: 34.052235, lng: -118.243683, coord: "wgs84" },
  { name: "伦敦·威斯敏斯特", lat: 51.507351, lng: -0.127758, coord: "wgs84" },
  { name: "东京·涩谷", lat: 35.659494, lng: 139.700554, coord: "wgs84" },
  { name: "新加坡·乌节路", lat: 1.304833, lng: 103.831833, coord: "wgs84" },
];

const AI_PROVIDER_PRESETS: { label: string; baseUrl: string; model: string }[] = [
  { label: "DeepSeek", baseUrl: "https://api.deepseek.com/v1", model: "deepseek-chat" },
  {
    label: "通义千问 (DashScope)",
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    model: "qwen-plus",
  },
  { label: "OpenAI", baseUrl: "https://api.openai.com/v1", model: "gpt-4o-mini" },
  { label: "硅基流动", baseUrl: "https://api.siliconflow.cn/v1", model: "Qwen/Qwen2.5-72B-Instruct" },
  { label: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1", model: "google/gemini-2.5-flash" },
  { label: "本地 Ollama", baseUrl: "http://127.0.0.1:11434/v1", model: "qwen2.5:7b" },
];

function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLng = ((lng2 - lng1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

function generateLocalPoints(params: {
  regionName: string;
  shape: "circle" | "bbox";
  centerLat: number;
  centerLng: number;
  radiusKm: number;
  minLat: number;
  maxLat: number;
  minLng: number;
  maxLng: number;
  count: number;
}): GeneratedAddress[] {
  const res: GeneratedAddress[] = [];
  const cosLat = Math.max(0.15, Math.cos((params.centerLat * Math.PI) / 180));

  for (let i = 0; i < params.count; i++) {
    let lat = params.centerLat;
    let lng = params.centerLng;
    if (params.shape === "bbox") {
      const loLat = Math.min(params.minLat, params.maxLat);
      const hiLat = Math.max(params.minLat, params.maxLat);
      const loLng = Math.min(params.minLng, params.maxLng);
      const hiLng = Math.max(params.minLng, params.maxLng);
      lat = loLat + Math.random() * (hiLat - loLat);
      lng = loLng + Math.random() * (hiLng - loLng);
    } else {
      const rKm = params.radiusKm * Math.sqrt(Math.random());
      const theta = Math.random() * 2 * Math.PI;
      const dLat = (rKm * Math.cos(theta)) / 111.32;
      const dLng = (rKm * Math.sin(theta)) / (111.32 * cosLat);
      lat = params.centerLat + dLat;
      lng = params.centerLng + dLng;
    }
    const dist = haversineKm(params.centerLat, params.centerLng, lat, lng);
    res.push({
      name: `${params.regionName || "目标区域"} · 点位 #${i + 1}`,
      address: `${params.regionName || "自定义范围"}（距中心 ${dist.toFixed(2)} km）`,
      lat: Number(lat.toFixed(6)),
      lng: Number(lng.toFixed(6)),
      distanceKm: Number(dist.toFixed(2)),
    });
  }
  return res;
}

export const LocationView: React.FC<LocationViewProps> = ({
  devices,
  aliases,
  selectedSerials,
  locations,
  savedRegions,
  aiConfig,
  onSaveLocations,
  onSaveRegions,
  onSaveAiConfig,
  onToast,
}) => {
  // Map & search state
  const [tileSource, setTileSource] = useState<MapTileSource>("amap");
  const [mapTall, setMapTall] = useState(false);
  const [drawBboxActive, setDrawBboxActive] = useState(false);
  const [focusNonce, setFocusNonce] = useState(1);
  const [searchQuery, setSearchQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [searchResults, setSearchResults] = useState<GeoSearchItem[]>([]);
  const [reversing, setReversing] = useState(false);
  const [activeSavedId, setActiveSavedId] = useState<string | null>(null);
  const [saveNameDraft, setSaveNameDraft] = useState("");

  // Range selector state (neutral default city)
  const [regionName, setRegionName] = useState("北京·朝阳国贸");
  const [shape, setShape] = useState<"circle" | "bbox">("circle");
  const [centerLat, setCenterLat] = useState(39.908823);
  const [centerLng, setCenterLng] = useState(116.460785);
  const [radiusKm, setRadiusKm] = useState(3);
  const [minLat, setMinLat] = useState(39.88);
  const [maxLat, setMaxLat] = useState(39.94);
  const [minLng, setMinLng] = useState(116.42);
  const [maxLng, setMaxLng] = useState(116.50);
  const [genCount, setGenCount] = useState(5);

  // Injection options
  const [convertGcj02, setConvertGcj02] = useState(true);
  const [jitter, setJitter] = useState(true);
  const [engine, setEngine] = useState<"cmd" | "broadcast">("cmd");
  const [helperPackage, setHelperPackage] = useState("io.appium.settings");
  const [broadcastAction, setBroadcastAction] = useState("com.mirrorhub.SET_LOCATION");

  // AI & Generated results
  const [showKey, setShowKey] = useState(false);
  const [testingAi, setTestingAi] = useState(false);
  const [generatingAi, setGeneratingAi] = useState(false);
  const [candidates, setCandidates] = useState<GeneratedAddress[]>([]);

  // Active status
  const [activeLocs, setActiveLocs] = useState<Record<string, ActiveLocInfo>>({});
  const [busy, setBusy] = useState(false);

  const onlineDevices = devices.filter((d) => d.state === "device");
  const targetSerials =
    selectedSerials.size > 0
      ? onlineDevices.map((d) => d.serial).filter((s) => selectedSerials.has(s))
      : onlineDevices.map((d) => d.serial);

  useEffect(() => {
    if (targetSerials.length > 0) {
      setGenCount(targetSerials.length);
    }
  }, [targetSerials.length]);

  const refreshStatus = useCallback(async () => {
    try {
      const res = await apiCall<{ active: Record<string, ActiveLocInfo> }>({
        action: "LocationStatus",
      });
      setActiveLocs(res.active || {});
    } catch {
      // ignore in preview
    }
  }, []);

  useEffect(() => {
    refreshStatus();
  }, [refreshStatus]);

  const coordSys: "gcj02" | "wgs84" = convertGcj02 ? "gcj02" : "wgs84";

  const devicePins = useMemo<DeviceMapPin[]>(() => {
    const out: DeviceMapPin[] = [];
    devices.forEach((d, idx) => {
      const loc = locations[d.serial];
      if (!loc || (!loc.lat && !loc.lng)) return;
      out.push({
        serial: d.serial,
        label: `#${idx + 1} ${deviceDisplayName(d, aliases)}`,
        shortTag: `D${idx + 1}`,
        lat: loc.lat,
        lng: loc.lng,
        address: loc.address,
        active: !!activeLocs[d.serial],
      });
    });
    return out;
  }, [devices, locations, aliases, activeLocs]);

  const handleTileChange = (src: MapTileSource) => {
    setTileSource(src);
    setConvertGcj02(src !== "osm");
  };

  // Click or drag center pin on map -> update center + auto reverse-geocode street name
  const handlePickCenterOnMap = useCallback(
    async (lat: number, lng: number) => {
      setCenterLat(lat);
      setCenterLng(lng);
      setActiveSavedId(null);
      setReversing(true);
      try {
        const addr = await geoReverse(lat, lng, coordSys);
        if (addr) setRegionName(addr);
      } catch {
        // non-fatal if offline
      } finally {
        setReversing(false);
      }
    },
    [coordSys]
  );

  const handleDrawBboxComplete = useCallback(
    async (loLat: number, hiLat: number, loLng: number, hiLng: number) => {
      const cLat = Number(((loLat + hiLat) / 2).toFixed(6));
      const cLng = Number(((loLng + hiLng) / 2).toFixed(6));
      setShape("bbox");
      setMinLat(loLat);
      setMaxLat(hiLat);
      setMinLng(loLng);
      setMaxLng(hiLng);
      setCenterLat(cLat);
      setCenterLng(cLng);
      setDrawBboxActive(false);
      setActiveSavedId(null);
      onToast("已框选矩形范围，可直接生成地址或保存此区域", "ok");
      try {
        const addr = await geoReverse(cLat, cLng, coordSys);
        if (addr) setRegionName(addr);
      } catch {
        // ignore
      }
    },
    [coordSys, onToast]
  );

  const handleSearchPlace = async () => {
    const q = searchQuery.trim();
    if (!q) return;
    setSearching(true);
    try {
      const items = await geoSearch(q, coordSys);
      setSearchResults(items);
      if (items.length === 1) {
        applySearchResult(items[0], false);
      }
    } catch (e) {
      onToast(`搜索失败: ${String(e)}`, "error");
    } finally {
      setSearching(false);
    }
  };

  const applySearchResult = (item: GeoSearchItem, useBbox: boolean) => {
    setRegionName(item.name);
    setCenterLat(item.lat);
    setCenterLng(item.lng);
    if (item.bbox) {
      setMinLat(item.bbox[0]);
      setMaxLat(item.bbox[1]);
      setMinLng(item.bbox[2]);
      setMaxLng(item.bbox[3]);
      if (useBbox) setShape("bbox");
    }
    setActiveSavedId(null);
    setSearchResults([]);
    setFocusNonce((n) => n + 1);
    onToast(`地图已定位到「${item.name}」`, "ok");
  };

  const handleSaveCurrentRegion = () => {
    const label =
      saveNameDraft.trim() ||
      `${regionName.trim() || "自定义区域"} (${shape === "circle" ? `${radiusKm}km` : "矩形"})`;
    const existing = savedRegions.find((r) => r.name === label);
    const entry: SavedRegion = {
      id: existing?.id || `reg-${Date.now()}`,
      name: label,
      shape,
      centerLat,
      centerLng,
      radiusKm,
      minLat,
      maxLat,
      minLng,
      maxLng,
      coordSystem: coordSys,
      tileSource,
      createdAt: new Date().toLocaleString(),
    };
    const next = existing
      ? savedRegions.map((r) => (r.id === existing.id ? entry : r))
      : [entry, ...savedRegions];
    onSaveRegions(next);
    setActiveSavedId(entry.id);
    setSaveNameDraft("");
    onToast(`已保存常用区域「${label}」`, "ok");
  };

  const handleLoadSavedRegion = (r: SavedRegion) => {
    setRegionName(r.name);
    setShape(r.shape);
    setCenterLat(r.centerLat);
    setCenterLng(r.centerLng);
    setRadiusKm(r.radiusKm);
    if (r.minLat !== undefined) setMinLat(r.minLat);
    if (r.maxLat !== undefined) setMaxLat(r.maxLat);
    if (r.minLng !== undefined) setMinLng(r.minLng);
    if (r.maxLng !== undefined) setMaxLng(r.maxLng);
    setConvertGcj02(r.coordSystem === "gcj02");
    if (r.tileSource) setTileSource(r.tileSource);
    setActiveSavedId(r.id);
    setDrawBboxActive(false);
    setFocusNonce((n) => n + 1);
    onToast(`已加载保存区域「${r.name}」`, "ok");
  };

  const handleDeleteSavedRegion = (id: string) => {
    onSaveRegions(savedRegions.filter((r) => r.id !== id));
    if (activeSavedId === id) setActiveSavedId(null);
  };

  const handlePickCity = (c: (typeof CITY_PRESETS)[number]) => {
    setRegionName(c.name);
    setCenterLat(c.lat);
    setCenterLng(c.lng);
    setMinLat(Number((c.lat - 0.025).toFixed(6)));
    setMaxLat(Number((c.lat + 0.025).toFixed(6)));
    setMinLng(Number((c.lng - 0.025).toFixed(6)));
    setMaxLng(Number((c.lng + 0.025).toFixed(6)));
    setConvertGcj02(c.coord === "gcj02");
    setTileSource(c.coord === "gcj02" ? "amap" : "osm");
    setActiveSavedId(null);
    setFocusNonce((n) => n + 1);
  };

  const handleLocalGenerate = () => {
    const count = Math.max(1, Math.min(80, genCount || targetSerials.length || 5));
    const list = generateLocalPoints({
      regionName,
      shape,
      centerLat,
      centerLng,
      radiusKm,
      minLat,
      maxLat,
      minLng,
      maxLng,
      count,
    });
    setCandidates(list);
    setFocusNonce((n) => n + 1);
    onToast(`已通过本地算法在地图范围内生成 ${list.length} 个分散坐标`, "ok");
  };

  const handleAiGenerate = async () => {
    if (!aiConfig.baseUrl.trim() || !aiConfig.model.trim()) {
      onToast("请先在右侧填写你的 AI Base URL、API Key 和模型名称", "error");
      return;
    }
    const count = Math.max(1, Math.min(80, genCount || targetSerials.length || 5));
    setGeneratingAi(true);
    try {
      const list = await aiGenerateAddresses({
        config: aiConfig,
        regionName: regionName.trim() || "指定区域",
        shape,
        centerLat,
        centerLng,
        radiusKm,
        minLat,
        maxLat,
        minLng,
        maxLng,
        count,
        coordSystem: coordSys,
      });
      setCandidates(list);
      setFocusNonce((n) => n + 1);
      onToast(`AI 成功生成 ${list.length} 个范围内真实地址与坐标`, "ok");
    } catch (e) {
      onToast(`AI 生成失败: ${String(e)}`, "error");
    } finally {
      setGeneratingAi(false);
    }
  };

  const handleTestAi = async () => {
    setTestingAi(true);
    try {
      const reply = await aiTestConnection(aiConfig);
      onToast(`AI 接口连通正常！模型响应：${reply}`, "ok");
    } catch (e) {
      onToast(`AI 连通测试失败: ${String(e)}`, "error");
    } finally {
      setTestingAi(false);
    }
  };

  const assignCandidatesToDevices = (autoApply: boolean) => {
    if (candidates.length === 0) {
      onToast("请先点击生成范围地址", "error");
      return;
    }
    if (targetSerials.length === 0) {
      onToast("请先连接或勾选至少一台在线设备", "error");
      return;
    }
    const next = { ...locations };
    targetSerials.forEach((serial, i) => {
      const item = candidates[i % candidates.length];
      next[serial] = {
        lat: item.lat,
        lng: item.lng,
        address: item.address ? `${item.name} · ${item.address}` : item.name,
      };
    });
    onSaveLocations(next);
    onToast(`已将生成地址按顺序分配给 ${targetSerials.length} 台设备`, "ok");
    if (autoApply) {
      batchApplyLocations(targetSerials, next);
    }
  };

  const applyOneLocation = async (serial: string, override?: DeviceLocationConfig) => {
    const loc = override || locations[serial];
    if (!loc || (!loc.lat && !loc.lng)) {
      onToast("请先为该设备填写或分配经纬度", "error");
      return;
    }
    setBusy(true);
    try {
      const res = await apiCall<Record<string, { ok: boolean; error?: string }>>({
        action: "SetLocation",
        devices: [serial],
        location: {
          lat: loc.lat,
          lng: loc.lng,
          address: loc.address,
          accuracy: 5.0,
          convertGcj02,
          jitter,
          engine,
          helperPackage,
          broadcastAction,
        },
      });
      const r = res[serial];
      if (r?.ok) {
        onToast(`已为 ${aliases[serial] || serial} 启用模拟定位`, "ok");
      } else {
        onToast(`模拟定位失败: ${r?.error || "未知错误"}`, "error");
      }
      await refreshStatus();
    } catch (e) {
      onToast(`模拟定位失败: ${String(e)}`, "error");
    } finally {
      setBusy(false);
    }
  };

  const batchApplyLocations = async (
    serials = targetSerials,
    locMap: Record<string, DeviceLocationConfig> = locations
  ) => {
    const ready = serials.filter((s) => locMap[s] && (locMap[s].lat !== 0 || locMap[s].lng !== 0));
    if (ready.length === 0) {
      onToast("当前目标设备尚未分配任何定位坐标", "error");
      return;
    }
    setBusy(true);
    let okCount = 0;
    let failCount = 0;
    try {
      for (const serial of ready) {
        const loc = locMap[serial];
        const res = await apiCall<Record<string, { ok: boolean }>>({
          action: "SetLocation",
          devices: [serial],
          location: {
            lat: loc.lat,
            lng: loc.lng,
            address: loc.address,
            accuracy: 5.0,
            convertGcj02,
            jitter,
            engine,
            helperPackage,
            broadcastAction,
          },
        }).catch(() => null);
        if (res?.[serial]?.ok) okCount++;
        else failCount++;
      }
      onToast(
        `批量模拟定位完成：成功 ${okCount} 台，失败 ${failCount} 台`,
        failCount > 0 ? "error" : "ok"
      );
      await refreshStatus();
    } finally {
      setBusy(false);
    }
  };

  const clearLocations = async (serials: string[]) => {
    if (serials.length === 0) return;
    setBusy(true);
    try {
      await apiCall({ action: "ClearLocation", devices: serials });
      onToast(`已停止 ${serials.length} 台设备的模拟定位并恢复真实定位`, "ok");
      await refreshStatus();
    } catch (e) {
      onToast(`恢复真实定位失败: ${String(e)}`, "error");
    } finally {
      setBusy(false);
    }
  };

  const updateDeviceLoc = (serial: string, patch: Partial<DeviceLocationConfig>) => {
    const cur = locations[serial] || { lat: centerLat, lng: centerLng, address: "" };
    onSaveLocations({ ...locations, [serial]: { ...cur, ...patch } });
  };

  return (
    <div className="workspace">
      {/* Top Toolbar */}
      <div className="toolbar">
        <span className="pill ok">
          目标设备：{selectedSerials.size > 0 ? `已勾选 ${targetSerials.length} 台` : `全部在线 ${targetSerials.length} 台`}
        </span>
        <label className="row" style={{ fontSize: 12, color: "var(--text-dim)", cursor: "pointer" }}>
          <input
            type="checkbox"
            checked={convertGcj02}
            onChange={(e) => setConvertGcj02(e.target.checked)}
          />
          高德/腾讯(GCJ-02) 自动转 GPS(WGS-84)
        </label>
        <label className="row" style={{ fontSize: 12, color: "var(--text-dim)", cursor: "pointer" }}>
          <input
            type="checkbox"
            checked={jitter}
            onChange={(e) => setJitter(e.target.checked)}
          />
          心跳保活 ±2m 微抖动
        </label>
        <select
          className="select"
          style={{ width: "auto", padding: "3px 7px", fontSize: 12 }}
          value={engine}
          onChange={(e) => setEngine(e.target.value as "cmd" | "broadcast")}
        >
          <option value="cmd">原生 cmd location（Android 11-15 免装 App）</option>
          <option value="broadcast">广播助手模式（兼容旧 Android 8-10）</option>
        </select>

        <div style={{ flex: 1 }} />

        <button
          className="btn btn-sm btn-primary"
          disabled={busy || targetSerials.length === 0}
          onClick={() => batchApplyLocations()}
        >
          ▶ 批量启用模拟定位
        </button>
        <button
          className="btn btn-sm btn-danger"
          disabled={busy || targetSerials.length === 0}
          onClick={() => clearLocations(targetSerials)}
        >
          ■ 批量恢复真实定位
        </button>
      </div>

      <div className="page-scroll">
        <div className="col" style={{ gap: 14 }}>
          {engine === "broadcast" && (
            <div className="panel-card">
              <h3>📡 广播助手兼容参数（仅 Android 8–10 无原生 cmd location 时使用）</h3>
              <div className="row">
                <input
                  className="input mono"
                  value={helperPackage}
                  onChange={(e) => setHelperPackage(e.target.value)}
                  placeholder="模拟定位助手包名（自动授予 android:mock_location）"
                />
                <input
                  className="input mono"
                  value={broadcastAction}
                  onChange={(e) => setBroadcastAction(e.target.value)}
                  placeholder="广播 Action，如 com.mirrorhub.SET_LOCATION"
                />
              </div>
            </div>
          )}

          {/* Full-Width Interactive Map Picker + Search + Saved Regions */}
          <div className="panel-card">
            <h3>
              <span>
                🗺️ 地图选点、地点搜索与保存区域
                {reversing && (
                  <span style={{ fontSize: 11.5, color: "var(--accent)", marginLeft: 8, fontWeight: 400 }}>
                    正在反查地址...
                  </span>
                )}
              </span>
              <span style={{ fontSize: 11.5, color: "var(--text-dim)", fontWeight: 400 }}>
                点击地图选中心 · 拖动橙点微调 · 滚轮缩放 · 橙=中心 / 蓝=生成点 / 绿=设备定位中
              </span>
            </h3>

            {/* Search bar + Tile Switcher + BBox Draw */}
            <div className="row" style={{ flexWrap: "wrap" }}>
              <input
                className="input"
                style={{ flex: 1, minWidth: 220 }}
                placeholder="🔍 搜索任意地名、商圈、写字楼、小区或海外城市（如：深圳万象天地 / 上海静安寺 / Tokyo Shibuya）"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && handleSearchPlace()}
              />
              <button
                className="btn btn-sm btn-primary"
                disabled={searching}
                onClick={handleSearchPlace}
              >
                {searching ? "搜索中..." : "🔍 搜索地点"}
              </button>
              <select
                className="select"
                style={{ width: "auto", padding: "5px 8px", fontSize: 12 }}
                value={tileSource}
                onChange={(e) => handleTileChange(e.target.value as MapTileSource)}
              >
                <option value="amap">高德标准图 (国内精准 · GCJ-02)</option>
                <option value="amap_sat">高德卫星路网 (GCJ-02)</option>
                <option value="osm">OpenStreetMap 全球图 (WGS-84)</option>
              </select>
              <button
                className={`btn btn-sm ${drawBboxActive ? "btn-sync-on" : ""}`}
                onClick={() => {
                  setShape("bbox");
                  setDrawBboxActive((v) => !v);
                }}
                title="在地图上依次点击左上角和右下角两点，直接框选出矩形范围"
              >
                {drawBboxActive ? "取消框选" : "🖱️ 地图拉框选矩形"}
              </button>
              <button className="btn btn-sm" onClick={() => setMapTall((v) => !v)}>
                {mapTall ? "收起高度" : "放大地图"}
              </button>
            </div>

            {/* Search results dropdown */}
            {searchResults.length > 0 && (
              <div className="map-search-results">
                <div
                  className="row-between"
                  style={{
                    padding: "5px 10px",
                    fontSize: 11.5,
                    color: "var(--text-dim)",
                    borderBottom: "1px solid var(--border)",
                  }}
                >
                  <span>找到 {searchResults.length} 个匹配地点（点击立即定位）</span>
                  <button className="btn btn-xs" onClick={() => setSearchResults([])}>
                    关闭
                  </button>
                </div>
                {searchResults.map((item, idx) => (
                  <div
                    key={idx}
                    className="map-search-item"
                    onClick={() => applySearchResult(item, false)}
                  >
                    <div className="row-between">
                      <strong>{item.name}</strong>
                      <div className="row" style={{ gap: 6 }}>
                        <span className="mono" style={{ fontSize: 11, color: "#7dd3fc" }}>
                          {item.lat.toFixed(5)}, {item.lng.toFixed(5)}
                        </span>
                        {item.bbox && (
                          <button
                            className="btn btn-xs"
                            onClick={(e) => {
                              e.stopPropagation();
                              applySearchResult(item, true);
                            }}
                          >
                            用此区域边界
                          </button>
                        )}
                      </div>
                    </div>
                    <div style={{ fontSize: 11, color: "var(--text-dim)" }}>{item.displayName}</div>
                  </div>
                ))}
              </div>
            )}

            {/* Real Interactive Leaflet Map */}
            <InteractiveMap
              tileSource={tileSource}
              shape={shape}
              centerLat={centerLat}
              centerLng={centerLng}
              radiusKm={radiusKm}
              minLat={minLat}
              maxLat={maxLat}
              minLng={minLng}
              maxLng={maxLng}
              focusNonce={focusNonce}
              drawBboxActive={drawBboxActive}
              candidates={candidates}
              devicePins={devicePins}
              height={mapTall ? 540 : 370}
              onPickCenter={handlePickCenterOnMap}
              onDrawBboxComplete={handleDrawBboxComplete}
            />

            {/* Saved Regions Bar */}
            <div
              className="step-row"
              style={{ gap: 8, background: "var(--bg-input)", padding: "10px 12px" }}
            >
              <div className="row" style={{ flexWrap: "wrap" }}>
                <strong style={{ fontSize: 12.5 }}>📌 已保存常用区域 ({savedRegions.length})</strong>
                <input
                  className="input"
                  style={{ width: 240, padding: "4px 8px", fontSize: 12 }}
                  placeholder={`保存名称（留空默认「${regionName || "自定义区域"}」）`}
                  value={saveNameDraft}
                  onChange={(e) => setSaveNameDraft(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && handleSaveCurrentRegion()}
                />
                <button className="btn btn-sm btn-ok" onClick={handleSaveCurrentRegion}>
                  💾 保存当前地图区域
                </button>
              </div>
              {savedRegions.length === 0 ? (
                <div style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                  在地图上选好中心点+半径或拉框选好矩形后，点击「保存当前地图区域」即可长期收藏，下次一键切回此范围。
                </div>
              ) : (
                <div className="group-chips">
                  {savedRegions.map((r) => (
                    <span
                      key={r.id}
                      className={`chip ${activeSavedId === r.id ? "active" : ""}`}
                      title={`中心 ${r.centerLat.toFixed(4)}, ${r.centerLng.toFixed(4)} · ${r.coordSystem.toUpperCase()} · 保存于 ${r.createdAt}`}
                      onClick={() => handleLoadSavedRegion(r)}
                    >
                      📌 {r.name}
                      <span style={{ fontSize: 10.5, opacity: 0.7 }}>
                        [{r.shape === "circle" ? `圆${r.radiusKm}km` : "矩形"}]
                      </span>
                      <span
                        title="删除此保存区域"
                        style={{ opacity: 0.65, marginLeft: 2 }}
                        onClick={(e) => {
                          e.stopPropagation();
                          handleDeleteSavedRegion(r.id);
                        }}
                      >
                        ×
                      </span>
                    </span>
                  ))}
                </div>
              )}
            </div>
          </div>

          {/* Middle Row: Range Parameters & Generator + Custom AI Configuration */}
          <div className="cards-grid" style={{ gridTemplateColumns: "1.25fr 1fr" }}>
            {/* Left: Range Selector & Generator */}
            <div className="panel-card">
              <h3>🎯 范围参数微调 & 自动生成地址</h3>

              <div className="group-chips">
                {CITY_PRESETS.map((c) => (
                  <button
                    key={c.name}
                    className={`chip ${regionName === c.name ? "active" : ""}`}
                    onClick={() => handlePickCity(c)}
                  >
                    {c.name}
                  </button>
                ))}
              </div>

              <div className="row">
                <label className="col" style={{ flex: 1 }}>
                  <span style={{ fontSize: 11.5, color: "var(--text-dim)" }}>
                    当前区域/商圈名称（点地图自动反查，AI 将参考此描述）
                  </span>
                  <input
                    className="input"
                    value={regionName}
                    onChange={(e) => setRegionName(e.target.value)}
                    placeholder="例如：深圳市南山区科技园 / 上海市徐家汇"
                  />
                </label>
                <label className="col" style={{ width: 120 }}>
                  <span style={{ fontSize: 11.5, color: "var(--text-dim)" }}>范围形态</span>
                  <select
                    className="select"
                    value={shape}
                    onChange={(e) => {
                      const next = e.target.value as "circle" | "bbox";
                      setShape(next);
                      if (next === "circle") setDrawBboxActive(false);
                    }}
                  >
                    <option value="circle">中心 + 半径</option>
                    <option value="bbox">矩形经纬度</option>
                  </select>
                </label>
                <label className="col" style={{ width: 84 }}>
                  <span style={{ fontSize: 11.5, color: "var(--text-dim)" }}>生成数量</span>
                  <input
                    type="number"
                    min={1}
                    max={80}
                    className="input mono"
                    value={genCount}
                    onChange={(e) =>
                      setGenCount(Math.max(1, Math.min(80, Number(e.target.value) || 1)))
                    }
                  />
                </label>
              </div>

              {shape === "circle" ? (
                <div className="row">
                  <label className="col" style={{ flex: 1 }}>
                    <span style={{ fontSize: 11.5, color: "var(--text-dim)" }}>中心纬度 (Lat)</span>
                    <input
                      type="number"
                      step="0.0001"
                      className="input mono"
                      value={centerLat}
                      onChange={(e) => setCenterLat(Number(e.target.value))}
                    />
                  </label>
                  <label className="col" style={{ flex: 1 }}>
                    <span style={{ fontSize: 11.5, color: "var(--text-dim)" }}>中心经度 (Lng)</span>
                    <input
                      type="number"
                      step="0.0001"
                      className="input mono"
                      value={centerLng}
                      onChange={(e) => setCenterLng(Number(e.target.value))}
                    />
                  </label>
                  <label className="col" style={{ flex: 1.2 }}>
                    <span style={{ fontSize: 11.5, color: "var(--text-dim)" }}>
                      分布半径：{radiusKm} km
                    </span>
                    <div className="row">
                      <input
                        type="range"
                        min={0.5}
                        max={50}
                        step={0.5}
                        value={radiusKm}
                        onChange={(e) => setRadiusKm(Number(e.target.value))}
                        style={{ flex: 1 }}
                      />
                      <input
                        type="number"
                        min={0.1}
                        max={200}
                        step={0.5}
                        className="input mono"
                        style={{ width: 64 }}
                        value={radiusKm}
                        onChange={(e) => setRadiusKm(Math.max(0.1, Number(e.target.value) || 1))}
                      />
                    </div>
                  </label>
                </div>
              ) : (
                <div className="row">
                  <label className="col" style={{ flex: 1 }}>
                    <span style={{ fontSize: 11, color: "var(--text-dim)" }}>最小纬度</span>
                    <input
                      type="number"
                      step="0.001"
                      className="input mono"
                      value={minLat}
                      onChange={(e) => setMinLat(Number(e.target.value))}
                    />
                  </label>
                  <label className="col" style={{ flex: 1 }}>
                    <span style={{ fontSize: 11, color: "var(--text-dim)" }}>最大纬度</span>
                    <input
                      type="number"
                      step="0.001"
                      className="input mono"
                      value={maxLat}
                      onChange={(e) => setMaxLat(Number(e.target.value))}
                    />
                  </label>
                  <label className="col" style={{ flex: 1 }}>
                    <span style={{ fontSize: 11, color: "var(--text-dim)" }}>最小经度</span>
                    <input
                      type="number"
                      step="0.001"
                      className="input mono"
                      value={minLng}
                      onChange={(e) => setMinLng(Number(e.target.value))}
                    />
                  </label>
                  <label className="col" style={{ flex: 1 }}>
                    <span style={{ fontSize: 11, color: "var(--text-dim)" }}>最大经度</span>
                    <input
                      type="number"
                      step="0.001"
                      className="input mono"
                      value={maxLng}
                      onChange={(e) => setMaxLng(Number(e.target.value))}
                    />
                  </label>
                </div>
              )}

              <div className="row" style={{ flexWrap: "wrap" }}>
                <button
                  className="btn btn-primary"
                  disabled={generatingAi}
                  onClick={handleAiGenerate}
                >
                  {generatingAi ? "🤖 AI 正在生成真实地址..." : `🤖 AI 生成 ${genCount} 个范围内真实地址`}
                </button>
                <button className="btn" onClick={handleLocalGenerate}>
                  ⚡ 本地算法随机生成 {genCount} 个点
                </button>
                {candidates.length > 0 && (
                  <>
                    <button
                      className="btn btn-ok"
                      onClick={() => assignCandidatesToDevices(false)}
                    >
                      分配给目标设备（一机一址）
                    </button>
                    <button
                      className="btn btn-primary"
                      disabled={busy || targetSerials.length === 0}
                      onClick={() => assignCandidatesToDevices(true)}
                    >
                      ⚡ 分配并立即全部定位
                    </button>
                  </>
                )}
              </div>

              {candidates.length > 0 && (
                <div className="table-wrap" style={{ maxHeight: 220, overflowY: "auto" }}>
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th style={{ width: 38 }}>#</th>
                        <th>地标 / 地址</th>
                        <th style={{ width: 175 }}>经纬度 (Lat, Lng)</th>
                        <th style={{ width: 72 }}>距中心</th>
                      </tr>
                    </thead>
                    <tbody>
                      {candidates.map((c, idx) => (
                        <tr key={idx}>
                          <td className="mono">{idx + 1}</td>
                          <td>
                            <div style={{ fontWeight: 600 }}>{c.name}</div>
                            <div style={{ fontSize: 11, color: "var(--text-dim)" }}>{c.address}</div>
                          </td>
                          <td className="mono" style={{ fontSize: 11.5, color: "#7dd3fc" }}>
                            {c.lat.toFixed(6)}, {c.lng.toFixed(6)}
                          </td>
                          <td className="mono" style={{ fontSize: 11.5 }}>
                            {c.distanceKm} km
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>

            {/* Right: Custom AI Configuration Card */}
            <div className="panel-card">
              <h3>
                <span>🤖 自定义 AI 接口配置（OpenAI 兼容协议）</span>
                <button
                  className="btn btn-xs btn-ok"
                  disabled={testingAi}
                  onClick={handleTestAi}
                >
                  {testingAi ? "测试中..." : "测试 AI 连通"}
                </button>
              </h3>
              <div className="group-chips">
                {AI_PROVIDER_PRESETS.map((p) => (
                  <button
                    key={p.label}
                    className={`chip ${aiConfig.baseUrl === p.baseUrl ? "active" : ""}`}
                    onClick={() =>
                      onSaveAiConfig({
                        ...aiConfig,
                        baseUrl: p.baseUrl,
                        model: p.model,
                      })
                    }
                  >
                    {p.label}
                  </button>
                ))}
              </div>

              <label className="col">
                <span style={{ fontSize: 11.5, color: "var(--text-dim)" }}>
                  API Base URL（支持任意 OpenAI 兼容中转站）
                </span>
                <input
                  className="input mono"
                  placeholder="https://api.deepseek.com/v1"
                  value={aiConfig.baseUrl}
                  onChange={(e) => onSaveAiConfig({ ...aiConfig, baseUrl: e.target.value })}
                />
              </label>

              <div className="row">
                <label className="col" style={{ flex: 1.4 }}>
                  <span style={{ fontSize: 11.5, color: "var(--text-dim)" }}>API Key（仅保存在本机）</span>
                  <div className="row" style={{ gap: 4 }}>
                    <input
                      type={showKey ? "text" : "password"}
                      className="input mono"
                      placeholder="sk-..."
                      value={aiConfig.apiKey}
                      onChange={(e) => onSaveAiConfig({ ...aiConfig, apiKey: e.target.value })}
                    />
                    <button className="btn btn-xs" onClick={() => setShowKey((v) => !v)}>
                      {showKey ? "隐藏" : "显示"}
                    </button>
                  </div>
                </label>
                <label className="col" style={{ flex: 1 }}>
                  <span style={{ fontSize: 11.5, color: "var(--text-dim)" }}>模型名称 (Model)</span>
                  <input
                    className="input mono"
                    placeholder="deepseek-chat / gpt-4o-mini"
                    value={aiConfig.model}
                    onChange={(e) => onSaveAiConfig({ ...aiConfig, model: e.target.value })}
                  />
                </label>
              </div>

              <label className="col">
                <span style={{ fontSize: 11.5, color: "var(--text-dim)" }}>
                  生成偏好提示词（选填，例如：只生成商场、咖啡厅或高档小区）
                </span>
                <input
                  className="input"
                  value={aiConfig.extraPrompt}
                  onChange={(e) => onSaveAiConfig({ ...aiConfig, extraPrompt: e.target.value })}
                  placeholder="优先生成商业写字楼、住宅小区、商圈等真实分散地点"
                />
              </label>
            </div>
          </div>

          {/* Per-Device Location Table */}
          <div className="panel-card">
            <h3>
              <span>📍 每台设备模拟定位管理 ({devices.length} 台)</span>
              <span style={{ fontSize: 11.5, color: "var(--text-dim)", fontWeight: 400 }}>
                每台机器可单独编辑经纬度或通过上方地图范围一键批量分配
              </span>
            </h3>

            {devices.length === 0 ? (
              <div style={{ padding: 24, textAlign: "center", color: "var(--text-muted)" }}>
                暂无已连接设备，连接安卓手机或主板机后即可逐台或批量注入模拟定位。
              </div>
            ) : (
              <div className="table-wrap">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th style={{ width: 160 }}>设备</th>
                      <th>目标地址 / 地标备注</th>
                      <th style={{ width: 130 }}>纬度 (Lat)</th>
                      <th style={{ width: 130 }}>经度 (Lng)</th>
                      <th style={{ width: 210 }}>定位状态</th>
                      <th style={{ width: 145 }}>操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {devices.map((d, idx) => {
                      const loc = locations[d.serial] || { lat: 0, lng: 0, address: "" };
                      const act = activeLocs[d.serial];
                      const online = d.state === "device";
                      const name = deviceDisplayName(d, aliases);

                      return (
                        <tr key={d.serial}>
                          <td>
                            <div className="row" style={{ gap: 5 }}>
                              <span className={`dot ${online ? "ok" : "warn"}`} />
                              <strong>
                                #{idx + 1} {name}
                              </strong>
                            </div>
                            <div className="mono" style={{ fontSize: 10.5, color: "var(--text-muted)" }}>
                              {d.serial}
                            </div>
                          </td>
                          <td>
                            <input
                              className="input"
                              style={{ padding: "4px 7px", fontSize: 12 }}
                              placeholder="地址备注（点击上方生成或手填）"
                              value={loc.address}
                              onChange={(e) => updateDeviceLoc(d.serial, { address: e.target.value })}
                            />
                          </td>
                          <td>
                            <input
                              type="number"
                              step="0.00001"
                              className="input mono"
                              style={{ padding: "4px 7px", fontSize: 12 }}
                              value={loc.lat || ""}
                              placeholder="纬度"
                              onChange={(e) =>
                                updateDeviceLoc(d.serial, { lat: Number(e.target.value) || 0 })
                              }
                            />
                          </td>
                          <td>
                            <input
                              type="number"
                              step="0.00001"
                              className="input mono"
                              style={{ padding: "4px 7px", fontSize: 12 }}
                              value={loc.lng || ""}
                              placeholder="经度"
                              onChange={(e) =>
                                updateDeviceLoc(d.serial, { lng: Number(e.target.value) || 0 })
                              }
                            />
                          </td>
                          <td>
                            {act ? (
                              <div style={{ fontSize: 11, color: "#86efac" }} className="mono">
                                ● 模拟中 {act.jitter ? "· 心跳保活" : ""}
                                <div style={{ color: "var(--text-dim)", fontSize: 10.5 }}>
                                  GPS: {act.injectedLat.toFixed(5)}, {act.injectedLng.toFixed(5)}
                                </div>
                              </div>
                            ) : (
                              <span style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                                真实定位（未模拟）
                              </span>
                            )}
                          </td>
                          <td>
                            <div className="row" style={{ gap: 4 }}>
                              <button
                                className="btn btn-xs btn-primary"
                                disabled={busy || !online}
                                onClick={() => applyOneLocation(d.serial)}
                              >
                                启用
                              </button>
                              <button
                                className="btn btn-xs btn-danger"
                                disabled={busy || !online}
                                onClick={() => clearLocations([d.serial])}
                              >
                                恢复真实
                              </button>
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
