import React, { useCallback, useEffect, useState } from "react";
import { apiCall } from "../lib/ipc";
import { deviceDisplayName } from "../lib/deviceUtils";
import type { DeviceInfo, ProxyConfig, WifiPreset } from "../types";

interface NetworkProxyViewProps {
  devices: DeviceInfo[];
  aliases: Record<string, string>;
  selectedSerials: Set<string>;
  proxies: Record<string, ProxyConfig>;
  wifiPresets: WifiPreset[];
  onSaveProxies: (next: Record<string, ProxyConfig>) => void;
  onSaveWifiPresets: (next: WifiPreset[]) => void;
  onToast: (msg: string, level?: "info" | "ok" | "error") => void;
}

interface ActiveProxyInfo {
  serial: string;
  effectiveMode: string;
  localPort?: number | null;
  deviceProxy: string;
  config: ProxyConfig;
}

interface TestResult {
  ok: boolean;
  ip?: string;
  latencyMs?: number;
  error?: string;
}

interface WifiDeviceRow {
  enabled?: boolean;
  ssid?: string;
  ip?: string;
  note?: string;
  ok?: boolean;
}

const EMPTY_PROXY: ProxyConfig = {
  scheme: "socks5",
  host: "",
  port: 1080,
  username: "",
  password: "",
  mode: "bridge",
};

/**
 * Parse a single proxy line in common phone-farm vendor formats:
 *   - socks5://user:pass@1.2.3.4:1080
 *   - http://1.2.3.4:8080
 *   - 1.2.3.4:1080:user:pass
 *   - 1.2.3.4:1080
 */
function parseProxyLine(
  rawLine: string,
  defaultScheme: "socks5" | "http",
  defaultMode: "bridge" | "direct"
): ProxyConfig | null {
  const line = rawLine.trim();
  if (!line || line.startsWith("#")) return null;

  let scheme: "socks5" | "http" = defaultScheme;
  let body = line;

  const protoMatch = body.match(/^(socks5h?|https?):\/\/(.*)$/i);
  if (protoMatch) {
    scheme = protoMatch[1].toLowerCase().startsWith("socks") ? "socks5" : "http";
    body = protoMatch[2];
  }

  // Remove trailing slash
  body = body.replace(/\/+$/, "");

  let host = "";
  let port = 0;
  let username = "";
  let password = "";

  if (body.includes("@")) {
    const atIdx = body.lastIndexOf("@");
    const auth = body.slice(0, atIdx);
    const hp = body.slice(atIdx + 1);
    const colon = auth.indexOf(":");
    if (colon >= 0) {
      username = decodeURIComponent(auth.slice(0, colon));
      password = decodeURIComponent(auth.slice(colon + 1));
    } else {
      username = decodeURIComponent(auth);
    }
    const pIdx = hp.lastIndexOf(":");
    if (pIdx < 0) return null;
    host = hp.slice(0, pIdx);
    port = Number(hp.slice(pIdx + 1));
  } else {
    const parts = body.split(":");
    if (parts.length === 2) {
      host = parts[0];
      port = Number(parts[1]);
    } else if (parts.length >= 4) {
      host = parts[0];
      port = Number(parts[1]);
      username = parts[2];
      password = parts.slice(3).join(":");
    } else {
      return null;
    }
  }

  if (!host || !Number.isInteger(port) || port <= 0 || port > 65535) return null;

  const effectiveMode: "bridge" | "direct" =
    scheme === "socks5" || username ? "bridge" : defaultMode;

  return {
    scheme,
    host,
    port,
    username,
    password,
    mode: effectiveMode,
  };
}

export const NetworkProxyView: React.FC<NetworkProxyViewProps> = ({
  devices,
  aliases,
  selectedSerials,
  proxies,
  wifiPresets,
  onSaveProxies,
  onSaveWifiPresets,
  onToast,
}) => {
  const [subTab, setSubTab] = useState<"proxy" | "wifi">("proxy");

  // Proxy state
  const [poolText, setPoolText] = useState("");
  const [poolScheme, setPoolScheme] = useState<"socks5" | "http">("socks5");
  const [poolMode, setPoolMode] = useState<"bridge" | "direct">("bridge");
  const [activeProxies, setActiveProxies] = useState<Record<string, ActiveProxyInfo>>({});
  const [systemProxies, setSystemProxies] = useState<Record<string, string>>({});
  const [testResults, setTestResults] = useState<Record<string, TestResult>>({});
  const [busyProxy, setBusyProxy] = useState(false);

  // Wi-Fi state
  const [ssid, setSsid] = useState("");
  const [wifiPwd, setWifiPwd] = useState("");
  const [security, setSecurity] = useState<"wpa2" | "wpa3" | "open" | "owe">("wpa2");
  const [hidden, setHidden] = useState(false);
  const [enableTcpip, setEnableTcpip] = useState(false);
  const [busyWifi, setBusyWifi] = useState(false);
  const [wifiRows, setWifiRows] = useState<Record<string, WifiDeviceRow>>({});
  const [wifiLog, setWifiLog] = useState("");

  const onlineDevices = devices.filter((d) => d.state === "device");
  const targetSerials =
    selectedSerials.size > 0
      ? onlineDevices.map((d) => d.serial).filter((s) => selectedSerials.has(s))
      : onlineDevices.map((d) => d.serial);

  const refreshProxyStatus = useCallback(async () => {
    try {
      const res = await apiCall<{
        active: Record<string, ActiveProxyInfo>;
        system: Record<string, { ok: boolean; data?: string }>;
      }>({ action: "ProxyStatus", devices: "all" });
      setActiveProxies(res.active || {});
      const sys: Record<string, string> = {};
      for (const [serial, item] of Object.entries(res.system || {})) {
        if (item.ok) sys[serial] = item.data || "";
      }
      setSystemProxies(sys);
    } catch {
      // ignore on preview
    }
  }, []);

  const refreshWifiStatus = useCallback(async () => {
    if (onlineDevices.length === 0) return;
    setBusyWifi(true);
    try {
      const res = await apiCall<
        Record<string, { ok: boolean; data?: { enabled: boolean; ssid: string; ip: string; raw?: string }; error?: string }>
      >({ action: "WifiStatus", devices: targetSerials.length > 0 ? targetSerials : "all" });
      setWifiRows((prev) => {
        const next = { ...prev };
        for (const [serial, item] of Object.entries(res)) {
          if (item.ok && item.data) {
            next[serial] = {
              enabled: item.data.enabled,
              ssid: item.data.ssid,
              ip: item.data.ip,
              ok: true,
              note: item.data.ssid ? `已连接 ${item.data.ssid}` : item.data.enabled ? "已开启但未连接" : "Wi-Fi 已关闭",
            };
          } else {
            next[serial] = { ok: false, note: item.error || "查询失败" };
          }
        }
        return next;
      });
    } catch (e) {
      onToast(`查询 Wi-Fi 状态失败: ${String(e)}`, "error");
    } finally {
      setBusyWifi(false);
    }
  }, [onlineDevices.length, targetSerials, onToast]);

  useEffect(() => {
    refreshProxyStatus();
  }, [refreshProxyStatus]);

  const updateDeviceProxy = (serial: string, patch: Partial<ProxyConfig>) => {
    const cur = proxies[serial] || { ...EMPTY_PROXY };
    const nextCfg: ProxyConfig = { ...cur, ...patch };
    if (nextCfg.scheme === "socks5" || nextCfg.username.trim()) {
      nextCfg.mode = "bridge";
    }
    onSaveProxies({ ...proxies, [serial]: nextCfg });
  };

  const handleAssignPool = () => {
    const parsed = poolText
      .split(/\r?\n/)
      .map((l) => parseProxyLine(l, poolScheme, poolMode))
      .filter((x): x is ProxyConfig => x !== null);

    if (parsed.length === 0) {
      onToast("未解析到有效代理，请检查格式（如 socks5://user:pass@ip:port 或 ip:port:user:pass）", "error");
      return;
    }
    if (targetSerials.length === 0) {
      onToast("请先连接或勾选至少一台在线设备", "error");
      return;
    }

    const next = { ...proxies };
    const count = Math.min(targetSerials.length, parsed.length);
    for (let i = 0; i < count; i++) {
      next[targetSerials[i]] = parsed[i];
    }
    onSaveProxies(next);
    onToast(
      `已将 ${count} 条代理按顺序分配给前 ${count} 台设备（解析共 ${parsed.length} 条，目标 ${targetSerials.length} 台）`,
      "ok"
    );
  };

  const applyOneProxy = async (serial: string) => {
    const cfg = proxies[serial];
    if (!cfg || !cfg.host.trim() || !cfg.port) {
      onToast("请先为该设备填写代理 IP 和端口", "error");
      return;
    }
    setBusyProxy(true);
    try {
      const res = await apiCall<Record<string, { ok: boolean; error?: string }>>({
        action: "SetProxy",
        devices: [serial],
        proxy: cfg,
      });
      const r = res[serial];
      if (r?.ok) {
        onToast(`已为 ${aliases[serial] || serial} 启用代理 (${cfg.scheme}://${cfg.host}:${cfg.port})`, "ok");
      } else {
        onToast(`启用代理失败: ${r?.error || "未知错误"}`, "error");
      }
      await refreshProxyStatus();
    } catch (e) {
      onToast(`启用代理失败: ${String(e)}`, "error");
    } finally {
      setBusyProxy(false);
    }
  };

  const clearOneProxy = async (serial: string) => {
    setBusyProxy(true);
    try {
      await apiCall({ action: "ClearProxy", devices: [serial] });
      onToast(`已清除 ${aliases[serial] || serial} 的代理`, "ok");
      await refreshProxyStatus();
    } catch (e) {
      onToast(`清除代理失败: ${String(e)}`, "error");
    } finally {
      setBusyProxy(false);
    }
  };

  const testOneProxy = async (serial: string) => {
    const cfg = proxies[serial];
    if (!cfg || !cfg.host.trim() || !cfg.port) {
      onToast("请先填写该设备的代理地址", "error");
      return;
    }
    setTestResults((prev) => ({ ...prev, [serial]: { ok: true, ip: "测速中..." } }));
    try {
      const res = await apiCall<{ ip: string; latencyMs: number }>({
        action: "TestProxy",
        proxy: cfg,
      });
      setTestResults((prev) => ({
        ...prev,
        [serial]: { ok: true, ip: res.ip, latencyMs: res.latencyMs },
      }));
    } catch (e) {
      setTestResults((prev) => ({
        ...prev,
        [serial]: { ok: false, error: String(e) },
      }));
    }
  };

  const handleBatchApplyProxies = async () => {
    const ready = targetSerials.filter((s) => proxies[s]?.host.trim() && proxies[s]?.port > 0);
    if (ready.length === 0) {
      onToast("当前目标设备尚未配置任何代理，请先逐台填写或使用上方代理池批量分配", "error");
      return;
    }
    setBusyProxy(true);
    let okCount = 0;
    let failCount = 0;
    try {
      for (const serial of ready) {
        const res = await apiCall<Record<string, { ok: boolean }>>({
          action: "SetProxy",
          devices: [serial],
          proxy: proxies[serial],
        }).catch(() => null);
        if (res?.[serial]?.ok) okCount++;
        else failCount++;
      }
      onToast(`批量启用代理完成：成功 ${okCount} 台，失败 ${failCount} 台`, failCount ? "error" : "ok");
      await refreshProxyStatus();
    } finally {
      setBusyProxy(false);
    }
  };

  const handleBatchClearProxies = async () => {
    if (targetSerials.length === 0) {
      onToast("没有可用的目标设备", "error");
      return;
    }
    setBusyProxy(true);
    try {
      await apiCall({ action: "ClearProxy", devices: targetSerials });
      onToast(`已清除 ${targetSerials.length} 台设备的系统代理`, "ok");
      await refreshProxyStatus();
    } catch (e) {
      onToast(`批量清除代理失败: ${String(e)}`, "error");
    } finally {
      setBusyProxy(false);
    }
  };

  const handleBatchTestProxies = async () => {
    const ready = targetSerials.filter((s) => proxies[s]?.host.trim() && proxies[s]?.port > 0);
    if (ready.length === 0) {
      onToast("当前目标设备没有可测试的代理", "error");
      return;
    }
    setBusyProxy(true);
    try {
      await Promise.all(ready.map((s) => testOneProxy(s)));
      onToast(`已完成 ${ready.length} 台设备代理测速`, "ok");
    } finally {
      setBusyProxy(false);
    }
  };

  const handleBatchConnectWifi = async () => {
    if (!ssid.trim()) {
      onToast("请填写 Wi-Fi 名称 (SSID)", "error");
      return;
    }
    if (security !== "open" && security !== "owe" && !wifiPwd) {
      onToast("加密 Wi-Fi 请填写密码", "error");
      return;
    }
    if (targetSerials.length === 0) {
      onToast("请先连接或勾选至少一台在线设备", "error");
      return;
    }
    setBusyWifi(true);
    setWifiLog(`[${new Date().toLocaleTimeString()}] 正在向 ${targetSerials.length} 台设备下发连接 Wi-Fi「${ssid.trim()}」...`);
    try {
      const res = await apiCall<
        Record<
          string,
          {
            ok: boolean;
            data?: {
              method?: string;
              output: string;
              tcpipAddress?: string | null;
              status: { enabled: boolean; ssid: string; ip: string };
            };
            error?: string;
          }
        >
      >({
        action: "ConnectWifi",
        devices: targetSerials,
        ssid: ssid.trim(),
        password: wifiPwd,
        security,
        hidden,
        enableTcpip,
      });

      let okCount = 0;
      const nextRows = { ...wifiRows };
      for (const [serial, item] of Object.entries(res)) {
        if (item.ok && item.data) {
          okCount++;
          const st = item.data.status;
          const methodTag = item.data.method === "adbjoinwifi" ? "Android 7–10 桥接" : "系统原生";
          nextRows[serial] = {
            enabled: st.enabled,
            ssid: st.ssid || ssid.trim(),
            ip: st.ip,
            ok: true,
            note: item.data.tcpipAddress
              ? `已连 Wi-Fi 并开启无线 ADB (${item.data.tcpipAddress})`
              : st.ip
              ? `已获取 IP ${st.ip} (${methodTag})`
              : `已下发连接指令（${methodTag}，等待获取 IP）`,
          };
        } else {
          nextRows[serial] = {
            ok: false,
            note: item.error || "连接失败",
          };
        }
      }
      setWifiRows(nextRows);
      setWifiLog(`[${new Date().toLocaleTimeString()}] 完成 (${okCount}/${targetSerials.length}):\n${JSON.stringify(res, null, 2)}`);
      onToast(`批量连接 Wi-Fi 完成：${okCount}/${targetSerials.length} 台已下发`, "ok");
    } catch (e) {
      setWifiLog(`连接失败: ${String(e)}`);
      onToast(`批量连接 Wi-Fi 失败: ${String(e)}`, "error");
    } finally {
      setBusyWifi(false);
    }
  };

  const handleSetWifiPower = async (enabled: boolean) => {
    if (targetSerials.length === 0) {
      onToast("没有可用的目标设备", "error");
      return;
    }
    setBusyWifi(true);
    try {
      await apiCall({ action: "SetWifiEnabled", devices: targetSerials, enabled });
      onToast(`已${enabled ? "开启" : "关闭"} ${targetSerials.length} 台设备的 Wi-Fi`, "ok");
      await refreshWifiStatus();
    } catch (e) {
      onToast(`操作失败: ${String(e)}`, "error");
    } finally {
      setBusyWifi(false);
    }
  };

  const handleSaveWifiPreset = () => {
    if (!ssid.trim()) {
      onToast("请先输入 Wi-Fi 名称再保存", "error");
      return;
    }
    const existing = wifiPresets.find((p) => p.ssid === ssid.trim());
    const preset: WifiPreset = {
      id: existing?.id || `wifi-${Date.now()}`,
      ssid: ssid.trim(),
      password: wifiPwd,
      security,
      hidden,
    };
    const next = existing
      ? wifiPresets.map((p) => (p.id === existing.id ? preset : p))
      : [...wifiPresets, preset];
    onSaveWifiPresets(next);
    onToast(`已保存常用 Wi-Fi「${preset.ssid}」`, "ok");
  };

  return (
    <div className="workspace">
      <div className="toolbar">
        <div className="nav-tabs">
          <button
            className={`nav-tab ${subTab === "proxy" ? "active" : ""}`}
            onClick={() => setSubTab("proxy")}
          >
            🛡️ 单机独立代理 & 代理池
          </button>
          <button
            className={`nav-tab ${subTab === "wifi" ? "active" : ""}`}
            onClick={() => setSubTab("wifi")}
          >
            📶 批量连接 Wi-Fi
          </button>
        </div>
        <span className="pill ok">
          作用目标：{selectedSerials.size > 0 ? `已勾选 ${targetSerials.length} 台` : `全部在线 ${targetSerials.length} 台`}
        </span>
        <div style={{ flex: 1 }} />
        {subTab === "proxy" ? (
          <>
            <button className="btn btn-sm btn-primary" disabled={busyProxy} onClick={handleBatchApplyProxies}>
              ▶ 批量启用已配代理
            </button>
            <button className="btn btn-sm" disabled={busyProxy} onClick={handleBatchTestProxies}>
              ⚡ 批量测出口 IP
            </button>
            <button className="btn btn-sm btn-danger" disabled={busyProxy} onClick={handleBatchClearProxies}>
              ■ 批量清除代理
            </button>
            <button className="btn btn-sm" disabled={busyProxy} onClick={refreshProxyStatus}>
              ↻ 刷新状态
            </button>
          </>
        ) : (
          <>
            <button className="btn btn-sm btn-ok" disabled={busyWifi} onClick={() => handleSetWifiPower(true)}>
              开启 Wi-Fi
            </button>
            <button className="btn btn-sm btn-danger" disabled={busyWifi} onClick={() => handleSetWifiPower(false)}>
              关闭 Wi-Fi
            </button>
            <button className="btn btn-sm" disabled={busyWifi} onClick={refreshWifiStatus}>
              🔍 查询当前 Wi-Fi 与 IP
            </button>
          </>
        )}
      </div>

      <div className="page-scroll">
        {subTab === "proxy" ? (
          <div className="col" style={{ gap: 14 }}>
            {/* Proxy Pool Batch Assign */}
            <div className="panel-card">
              <h3>
                <span>📦 代理池批量导入 & 一机一 IP 自动分配</span>
                <span style={{ fontSize: 11.5, color: "var(--text-dim)", fontWeight: 400 }}>
                  内置电脑桥接转发（adb reverse），免装手机 App 原生支持 SOCKS5 与带账号密码代理
                </span>
              </h3>
              <textarea
                className="textarea mono"
                style={{ minHeight: 82 }}
                placeholder={
                  "每行一条代理，支持以下任意格式：\nsocks5://user:pass@1.2.3.4:1080\nhttp://user:pass@5.6.7.8:8080\n9.10.11.12:1080:user:pass\n13.14.15.16:8080"
                }
                value={poolText}
                onChange={(e) => setPoolText(e.target.value)}
              />
              <div className="row" style={{ flexWrap: "wrap" }}>
                <span style={{ fontSize: 12, color: "var(--text-dim)" }}>无前缀时默认协议</span>
                <select
                  className="select"
                  style={{ width: 110 }}
                  value={poolScheme}
                  onChange={(e) => setPoolScheme(e.target.value as "socks5" | "http")}
                >
                  <option value="socks5">SOCKS5</option>
                  <option value="http">HTTP</option>
                </select>
                <span style={{ fontSize: 12, color: "var(--text-dim)" }}>默认转发模式</span>
                <select
                  className="select"
                  style={{ width: 220 }}
                  value={poolMode}
                  onChange={(e) => setPoolMode(e.target.value as "bridge" | "direct")}
                >
                  <option value="bridge">电脑桥接（支持 SOCKS5 & 鉴权）</option>
                  <option value="direct">手机直连（仅无密码 HTTP）</option>
                </select>
                <button className="btn btn-sm btn-primary" onClick={handleAssignPool}>
                  ⚡ 按顺序分配给目标设备（一机一 IP）
                </button>
              </div>
            </div>

            {/* Per-Device Proxy Table */}
            <div className="panel-card">
              <h3>
                <span>🖥️ 每台设备独立代理配置 ({devices.length} 台)</span>
                <span style={{ fontSize: 11.5, color: "var(--text-dim)", fontWeight: 400 }}>
                  修改自动保存，支持单台启停与独立测速
                </span>
              </h3>

              {devices.length === 0 ? (
                <div style={{ padding: 24, textAlign: "center", color: "var(--text-muted)" }}>
                  暂无已连接设备，连接手机或主板机后即可在此逐台配置独立代理。
                </div>
              ) : (
                <div className="table-wrap">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th style={{ width: 155 }}>设备</th>
                        <th style={{ width: 88 }}>协议</th>
                        <th style={{ width: 165 }}>代理 IP / 域名</th>
                        <th style={{ width: 78 }}>端口</th>
                        <th style={{ width: 110 }}>用户名</th>
                        <th style={{ width: 110 }}>密码</th>
                        <th style={{ width: 88 }}>模式</th>
                        <th>状态 / 出口 IP</th>
                        <th style={{ width: 168 }}>操作</th>
                      </tr>
                    </thead>
                    <tbody>
                      {devices.map((d, idx) => {
                        const cfg = proxies[d.serial] || EMPTY_PROXY;
                        const active = activeProxies[d.serial];
                        const sysProxy = systemProxies[d.serial];
                        const test = testResults[d.serial];
                        const online = d.state === "device";
                        const name = deviceDisplayName(d, aliases);
                        const forceBridge = cfg.scheme === "socks5" || !!cfg.username.trim();

                        return (
                          <tr key={d.serial}>
                            <td>
                              <div className="row" style={{ gap: 5 }}>
                                <span className={`dot ${online ? "ok" : "warn"}`} />
                                <strong style={{ fontSize: 12 }}>
                                  #{idx + 1} {name}
                                </strong>
                              </div>
                              <div className="mono" style={{ fontSize: 10.5, color: "var(--text-muted)" }}>
                                {d.serial}
                              </div>
                            </td>
                            <td>
                              <select
                                className="select"
                                style={{ padding: "4px 6px", fontSize: 12 }}
                                value={cfg.scheme}
                                onChange={(e) =>
                                  updateDeviceProxy(d.serial, {
                                    scheme: e.target.value as "socks5" | "http",
                                  })
                                }
                              >
                                <option value="socks5">SOCKS5</option>
                                <option value="http">HTTP</option>
                              </select>
                            </td>
                            <td>
                              <input
                                className="input mono"
                                style={{ padding: "4px 7px", fontSize: 12 }}
                                placeholder="例如 1.2.3.4"
                                value={cfg.host}
                                onChange={(e) => updateDeviceProxy(d.serial, { host: e.target.value })}
                              />
                            </td>
                            <td>
                              <input
                                type="number"
                                className="input mono"
                                style={{ padding: "4px 6px", fontSize: 12 }}
                                value={cfg.port || ""}
                                onChange={(e) =>
                                  updateDeviceProxy(d.serial, { port: Number(e.target.value) || 0 })
                                }
                              />
                            </td>
                            <td>
                              <input
                                className="input mono"
                                style={{ padding: "4px 6px", fontSize: 12 }}
                                placeholder="选填"
                                value={cfg.username}
                                onChange={(e) => updateDeviceProxy(d.serial, { username: e.target.value })}
                              />
                            </td>
                            <td>
                              <input
                                type="password"
                                className="input mono"
                                style={{ padding: "4px 6px", fontSize: 12 }}
                                placeholder="选填"
                                value={cfg.password}
                                onChange={(e) => updateDeviceProxy(d.serial, { password: e.target.value })}
                              />
                            </td>
                            <td>
                              <select
                                className="select"
                                style={{ padding: "4px 5px", fontSize: 12 }}
                                value={forceBridge ? "bridge" : cfg.mode}
                                disabled={forceBridge}
                                title={
                                  forceBridge
                                    ? "SOCKS5 或带账号密码的代理自动使用电脑桥接模式"
                                    : "选择电脑桥接或手机直连"
                                }
                                onChange={(e) =>
                                  updateDeviceProxy(d.serial, {
                                    mode: e.target.value as "bridge" | "direct",
                                  })
                                }
                              >
                                <option value="bridge">桥接</option>
                                <option value="direct">直连</option>
                              </select>
                            </td>
                            <td>
                              <div className="col" style={{ gap: 2, fontSize: 11 }}>
                                {active ? (
                                  <span style={{ color: "#86efac" }} className="mono">
                                    ● {active.effectiveMode === "bridge" ? "桥接中" : "直连中"} (
                                    {active.config.scheme}://{active.config.host}:{active.config.port})
                                  </span>
                                ) : sysProxy ? (
                                  <span style={{ color: "#fcd34d" }} className="mono">
                                    系统已设: {sysProxy}
                                  </span>
                                ) : (
                                  <span style={{ color: "var(--text-muted)" }}>未启用代理</span>
                                )}
                                {test && (
                                  <span
                                    className="mono"
                                    style={{ color: test.ok ? "#7dd3fc" : "#fca5a5" }}
                                  >
                                    {test.ok
                                      ? `出口 ${test.ip}${test.latencyMs ? ` · ${test.latencyMs}ms` : ""}`
                                      : `测速失败: ${test.error}`}
                                  </span>
                                )}
                              </div>
                            </td>
                            <td>
                              <div className="row" style={{ gap: 4 }}>
                                <button
                                  className="btn btn-xs btn-primary"
                                  disabled={busyProxy || !online}
                                  onClick={() => applyOneProxy(d.serial)}
                                >
                                  启用
                                </button>
                                <button
                                  className="btn btn-xs"
                                  disabled={busyProxy}
                                  onClick={() => testOneProxy(d.serial)}
                                >
                                  测IP
                                </button>
                                <button
                                  className="btn btn-xs btn-danger"
                                  disabled={busyProxy || !online}
                                  onClick={() => clearOneProxy(d.serial)}
                                >
                                  清除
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
        ) : (
          /* Batch Wi-Fi Tab */
          <div className="col" style={{ gap: 14 }}>
            <div className="cards-grid">
              <div className="panel-card">
                <h3>📶 一键批量连接 Wi-Fi</h3>
                <div style={{ fontSize: 12, color: "var(--text-dim)" }}>
                  全版本兼容 Android 7–15 主板机与真机：Android 10–15 优先使用原生 Wi-Fi 指令，Android 7–10（如 Note 8 等非 Root 主板机）自动通过
                  <code style={{ margin: "0 3px" }}>adb-join-wifi</code>
                  桥接连接（若设备未预装将自动安装），并自动回读每台设备的 SSID 与 WLAN IP。
                </div>

                {wifiPresets.length > 0 && (
                  <div className="group-chips">
                    {wifiPresets.map((p) => (
                      <span
                        key={p.id}
                        className={`chip ${ssid === p.ssid ? "active" : ""}`}
                        onClick={() => {
                          setSsid(p.ssid);
                          setWifiPwd(p.password);
                          setSecurity(p.security);
                          setHidden(!!p.hidden);
                        }}
                      >
                        📶 {p.ssid}
                        <span
                          title="删除此预设"
                          style={{ opacity: 0.6 }}
                          onClick={(e) => {
                            e.stopPropagation();
                            onSaveWifiPresets(wifiPresets.filter((x) => x.id !== p.id));
                          }}
                        >
                          ×
                        </span>
                      </span>
                    ))}
                  </div>
                )}

                <div className="row">
                  <label className="col" style={{ flex: 1 }}>
                    <span style={{ fontSize: 11.5, color: "var(--text-dim)" }}>Wi-Fi 名称 (SSID，区分大小写)</span>
                    <input
                      className="input"
                      placeholder="输入路由器 Wi-Fi 名称"
                      value={ssid}
                      onChange={(e) => setSsid(e.target.value)}
                    />
                  </label>
                  <label className="col" style={{ width: 150 }}>
                    <span style={{ fontSize: 11.5, color: "var(--text-dim)" }}>加密方式</span>
                    <select
                      className="select"
                      value={security}
                      onChange={(e) =>
                        setSecurity(e.target.value as "wpa2" | "wpa3" | "open" | "owe")
                      }
                    >
                      <option value="wpa2">WPA2（最常见）</option>
                      <option value="wpa3">WPA3</option>
                      <option value="open">开放无密码 (open)</option>
                      <option value="owe">增强开放 (owe)</option>
                    </select>
                  </label>
                </div>

                {security !== "open" && security !== "owe" && (
                  <label className="col">
                    <span style={{ fontSize: 11.5, color: "var(--text-dim)" }}>Wi-Fi 密码</span>
                    <input
                      type="text"
                      className="input mono"
                      placeholder="输入 Wi-Fi 密码"
                      value={wifiPwd}
                      onChange={(e) => setWifiPwd(e.target.value)}
                    />
                  </label>
                )}

                <div className="row" style={{ gap: 16, flexWrap: "wrap" }}>
                  <label className="row" style={{ fontSize: 12, color: "var(--text-dim)", cursor: "pointer" }}>
                    <input
                      type="checkbox"
                      checked={hidden}
                      onChange={(e) => setHidden(e.target.checked)}
                    />
                    隐藏网络 (-h)
                  </label>
                  <label className="row" style={{ fontSize: 12, color: "var(--text-dim)", cursor: "pointer" }}>
                    <input
                      type="checkbox"
                      checked={enableTcpip}
                      onChange={(e) => setEnableTcpip(e.target.checked)}
                    />
                    连上 Wi-Fi 后顺便自动开启无线 ADB (tcpip:5555)
                  </label>
                </div>

                <div className="row">
                  <button
                    className="btn btn-primary"
                    disabled={busyWifi || targetSerials.length === 0}
                    onClick={handleBatchConnectWifi}
                  >
                    {busyWifi ? "正在批量连接..." : `📶 批量连接 Wi-Fi (${targetSerials.length} 台)`}
                  </button>
                  <button className="btn btn-sm" onClick={handleSaveWifiPreset}>
                    保存为常用 Wi-Fi
                  </button>
                </div>
              </div>

              <div className="panel-card">
                <h3>📜 批量连接日志</h3>
                <pre className="log-box mono" style={{ flex: 1, minHeight: 190 }}>
                  {wifiLog || "点击「批量连接 Wi-Fi」或右上角「查询当前 Wi-Fi 与 IP」查看每台设备的连接详情..."}
                </pre>
              </div>
            </div>

            {/* Per-Device Wi-Fi Status Table */}
            <div className="panel-card">
              <h3>📋 设备 Wi-Fi 状态一览 ({devices.length} 台)</h3>
              {devices.length === 0 ? (
                <div style={{ padding: 20, textAlign: "center", color: "var(--text-muted)" }}>
                  暂无已连接设备
                </div>
              ) : (
                <div className="table-wrap">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>设备</th>
                        <th>序列号</th>
                        <th>Wi-Fi 开关</th>
                        <th>当前 SSID</th>
                        <th>WLAN IP</th>
                        <th>状态说明</th>
                      </tr>
                    </thead>
                    <tbody>
                      {devices.map((d, idx) => {
                        const row = wifiRows[d.serial];
                        const name = deviceDisplayName(d, aliases);
                        return (
                          <tr key={d.serial}>
                            <td>
                              <strong>
                                #{idx + 1} {name}
                              </strong>
                            </td>
                            <td className="mono" style={{ fontSize: 11.5, color: "var(--text-dim)" }}>
                              {d.serial}
                            </td>
                            <td>
                              {row ? (
                                <span style={{ color: row.enabled ? "#86efac" : "#fca5a5" }}>
                                  {row.enabled ? "已开启" : "已关闭"}
                                </span>
                              ) : (
                                <span style={{ color: "var(--text-muted)" }}>未查询</span>
                              )}
                            </td>
                            <td className="mono">{row?.ssid || "-"}</td>
                            <td className="mono" style={{ color: "#7dd3fc" }}>
                              {row?.ip || "-"}
                            </td>
                            <td style={{ fontSize: 12, color: row?.ok === false ? "#fca5a5" : "var(--text-dim)" }}>
                              {row?.note || "-"}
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
        )}
      </div>
    </div>
  );
};
