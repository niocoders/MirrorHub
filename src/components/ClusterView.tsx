import React, { useEffect, useState } from "react";
import { clusterSaveConfig, copyToHostClipboard } from "../lib/ipc";
import { deviceDisplayName, deviceKey } from "../lib/deviceUtils";
import type { ClusterConfig, ClusterInfo, DeviceInfo } from "../types";

interface ClusterViewProps {
  devices: DeviceInfo[];
  aliases: Record<string, string>;
  deviceIds: Record<string, string>;
  clusterInfo: ClusterInfo | null;
  onRefreshCluster: () => Promise<void>;
  onClusterInfoUpdated: (next: ClusterInfo) => void;
  onSaveDeviceIds: (next: Record<string, string>) => void;
  onToast: (msg: string, level?: "info" | "ok" | "error") => void;
}

export const ClusterView: React.FC<ClusterViewProps> = ({
  devices,
  aliases,
  deviceIds,
  clusterInfo,
  onRefreshCluster,
  onClusterInfoUpdated,
  onSaveDeviceIds,
  onToast,
}) => {
  const [draft, setDraft] = useState<ClusterConfig>(
    clusterInfo?.config || {
      clusterId: "cluster-01",
      clusterName: "本机集群节点",
      mode: "hub",
      remoteEnabled: false,
      listenPort: 22221,
      adminToken: "",
      hubUrl: "",
      hubToken: "",
    }
  );
  const [showToken, setShowToken] = useState(false);
  const [saving, setSaving] = useState(false);
  const [idPrefix, setIdPrefix] = useState("dev-");

  useEffect(() => {
    if (clusterInfo?.config) {
      setDraft(clusterInfo.config);
    }
  }, [clusterInfo?.config]);

  const handleSave = async () => {
    if (!draft.clusterId.trim()) {
      onToast("集群 ID (Cluster ID) 不能为空", "error");
      return;
    }
    setSaving(true);
    try {
      const updated = await clusterSaveConfig(draft);
      onClusterInfoUpdated(updated);
      onToast("集群与 B/S 远程配置已生效（无需重启软件）", "ok");
    } catch (e) {
      onToast(`保存配置失败: ${String(e)}`, "error");
    } finally {
      setSaving(false);
    }
  };

  const regenerateToken = () => {
    const bytes = new Uint8Array(8);
    crypto.getRandomValues(bytes);
    const hex = Array.from(bytes)
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    setDraft((prev) => ({ ...prev, adminToken: `mh_${hex}` }));
  };

  const copyText = async (label: string, value: string) => {
    await copyToHostClipboard(value);
    onToast(`已复制 ${label}`, "ok");
  };

  const handleAutoAssignDeviceIds = () => {
    if (devices.length === 0) {
      onToast("当前没有可编号的设备", "error");
      return;
    }
    const next = { ...deviceIds };
    devices.forEach((d, idx) => {
      next[deviceKey(d)] = `${idPrefix}${String(idx + 1).padStart(2, "0")}`;
    });
    onSaveDeviceIds(next);
    onToast(`已按当前顺序为 ${devices.length} 台设备分配逻辑 Device ID`, "ok");
  };

  const nodes = clusterInfo?.clusters || [];
  const totalClusterDevices = nodes.reduce((acc, n) => acc + n.deviceCount, 0);
  const totalClusterOnline = nodes.reduce((acc, n) => acc + n.onlineCount, 0);
  const adminUrlWithToken = clusterInfo
    ? `${clusterInfo.adminUrl}?token=${encodeURIComponent(clusterInfo.config.adminToken)}`
    : "";

  return (
    <div className="workspace">
      <div className="toolbar">
        <span className="pill ok">
          本机集群 ID：<b className="mono">{draft.clusterId}</b>
        </span>
        <span className="pill">
          在线节点 {nodes.filter((n) => n.online).length} 个 · 集群设备 {totalClusterOnline}/{totalClusterDevices} 台
        </span>
        {draft.mode === "agent" && clusterInfo?.agentStatus && (
          <span
            className={`pill ${clusterInfo.agentStatus.connected ? "ok" : "warn"}`}
          >
            {clusterInfo.agentStatus.connected
              ? `🛰️ 已接入主控中心 (${clusterInfo.agentStatus.connectedAt})`
              : `🛰️ ${clusterInfo.agentStatus.lastError || "未连接主控中心"}`}
          </span>
        )}
        <div style={{ flex: 1 }} />
        <button className="btn btn-sm" onClick={() => onRefreshCluster()}>
          ↻ 刷新节点状态
        </button>
        {clusterInfo && (
          <button
            className="btn btn-sm btn-primary"
            onClick={() => copyText("B/S 后台直登链接", adminUrlWithToken)}
          >
            🔗 复制 B/S 后台链接
          </button>
        )}
      </div>

      <div className="page-scroll col" style={{ gap: 14 }}>
        <div className="cards-grid">
          {/* Card 1: Node Identity & B/S Remote Control Server */}
          <div className="panel-card">
            <h3>☁️ 集群身份与 B/S 远程控制后台</h3>
            <div style={{ fontSize: 12, color: "var(--text-dim)", lineHeight: 1.6 }}>
              开启 <b>B/S 远程后台</b> 后，任意电脑/平板用浏览器即可打开 Web 控制端查看全部集群设备、<b>远程实时投屏操控</b>并运行 JS 集群脚本；多台电脑可分别设置不同 <code>clusterId</code> 接入同一主控中心。
            </div>

            <div className="row" style={{ gap: 10 }}>
              <label className="col" style={{ flex: 1 }}>
                <span style={{ fontSize: 11.5, color: "var(--text-dim)" }}>集群 ID (Cluster ID)</span>
                <input
                  className="input mono"
                  value={draft.clusterId}
                  onChange={(e) => setDraft({ ...draft, clusterId: e.target.value })}
                  placeholder="例如：cluster-01"
                />
              </label>
              <label className="col" style={{ flex: 1 }}>
                <span style={{ fontSize: 11.5, color: "var(--text-dim)" }}>节点展示名称</span>
                <input
                  className="input"
                  value={draft.clusterName}
                  onChange={(e) => setDraft({ ...draft, clusterName: e.target.value })}
                  placeholder="例如：1号机柜主机"
                />
              </label>
            </div>

            <div className="col" style={{ gap: 6 }}>
              <span style={{ fontSize: 11.5, color: "var(--text-dim)" }}>集群角色模式</span>
              <div className="row" style={{ gap: 8 }}>
                <label className="mode-option" style={{ flex: 1 }}>
                  <input
                    type="radio"
                    checked={draft.mode === "hub"}
                    onChange={() => setDraft({ ...draft, mode: "hub" })}
                  />
                  <div>
                    <div style={{ fontWeight: 600 }}>🏛️ 主控中心 (Hub + B/S 后台)</div>
                    <div style={{ fontSize: 11, color: "var(--text-dim)" }}>
                      提供浏览器 B/S 后台，并接受其他主机作为子节点接入
                    </div>
                  </div>
                </label>
                <label className="mode-option" style={{ flex: 1 }}>
                  <input
                    type="radio"
                    checked={draft.mode === "agent"}
                    onChange={() => setDraft({ ...draft, mode: "agent" })}
                  />
                  <div>
                    <div style={{ fontWeight: 600 }}>🛰️ 工作节点 (Agent)</div>
                    <div style={{ fontSize: 11, color: "var(--text-dim)" }}>
                      主动向远端主控中心或云服务器 Hub 注册，支持穿透内网远程投屏
                    </div>
                  </div>
                </label>
              </div>
            </div>

            {draft.mode === "hub" ? (
              <>
                <div className="row" style={{ gap: 10, alignItems: "flex-end" }}>
                  <label className="row" style={{ fontSize: 12.5, cursor: "pointer", paddingBottom: 6 }}>
                    <input
                      type="checkbox"
                      checked={draft.remoteEnabled}
                      onChange={(e) => setDraft({ ...draft, remoteEnabled: e.target.checked })}
                    />
                    允许局域网 / 远程 B/S 浏览器及其他集群节点访问 (监听 <code>0.0.0.0</code>)
                  </label>
                  <label className="col" style={{ width: 96 }}>
                    <span style={{ fontSize: 11.5, color: "var(--text-dim)" }}>端口</span>
                    <input
                      type="number"
                      className="input mono"
                      value={draft.listenPort}
                      onChange={(e) => setDraft({ ...draft, listenPort: Number(e.target.value) || 22221 })}
                    />
                  </label>
                </div>

                <label className="col">
                  <span style={{ fontSize: 11.5, color: "var(--text-dim)" }}>
                    远程访问鉴权 Token（登录 B/S 后台 & 子节点接入均需校验此密钥）
                  </span>
                  <div className="row">
                    <input
                      type={showToken ? "text" : "password"}
                      className="input mono"
                      value={draft.adminToken}
                      onChange={(e) => setDraft({ ...draft, adminToken: e.target.value })}
                    />
                    <button className="btn btn-sm" onClick={() => setShowToken((v) => !v)}>
                      {showToken ? "隐藏" : "显示"}
                    </button>
                    <button className="btn btn-sm" onClick={regenerateToken}>
                      重置
                    </button>
                    <button
                      className="btn btn-sm"
                      onClick={() => copyText("鉴权 Token", draft.adminToken)}
                    >
                      复制
                    </button>
                  </div>
                </label>
              </>
            ) : (
              <>
                <label className="col">
                  <span style={{ fontSize: 11.5, color: "var(--text-dim)" }}>
                    远端主控中心 WebSocket 地址（例如 <code>ws://192.168.1.10:22221/cluster/agent</code>）
                  </span>
                  <input
                    className="input mono"
                    value={draft.hubUrl}
                    onChange={(e) => setDraft({ ...draft, hubUrl: e.target.value })}
                    placeholder="ws://<主控IP>:<端口>/cluster/agent"
                  />
                </label>
                <label className="col">
                  <span style={{ fontSize: 11.5, color: "var(--text-dim)" }}>
                    主控中心鉴权 Token
                  </span>
                  <input
                    type="password"
                    className="input mono"
                    value={draft.hubToken}
                    onChange={(e) => setDraft({ ...draft, hubToken: e.target.value })}
                    placeholder="粘贴主控中心页面的 Admin Token"
                  />
                </label>
              </>
            )}

            <div className="row">
              <button className="btn btn-primary" disabled={saving} onClick={handleSave}>
                {saving ? "正在应用..." : "💾 保存并立即生效"}
              </button>
            </div>
          </div>

          {/* Card 2: Access URLs & Cloud Headless Hub Guide */}
          <div className="panel-card">
            <h3>🌐 B/S 远程访问入口 & 独立云端 Hub</h3>
            {clusterInfo && (
              <div className="col" style={{ gap: 8 }}>
                <div className="step-row">
                  <div className="row-between">
                    <span style={{ fontSize: 12, fontWeight: 600 }}>浏览器 B/S 后台地址</span>
                    <div className="row" style={{ gap: 4 }}>
                      <button
                        className="btn btn-xs"
                        onClick={() => copyText("B/S 后台地址", clusterInfo.adminUrl)}
                      >
                        复制地址
                      </button>
                      <button
                        className="btn btn-xs btn-primary"
                        onClick={() => copyText("免密直登链接", adminUrlWithToken)}
                      >
                        复制含 Token 链接
                      </button>
                    </div>
                  </div>
                  <div className="mono" style={{ fontSize: 12, color: "var(--accent)", wordBreak: "break-all" }}>
                    {clusterInfo.adminUrl}
                  </div>
                  <div style={{ fontSize: 11, color: "var(--text-dim)" }}>
                    {clusterInfo.config.remoteEnabled
                      ? `已监听 0.0.0.0:${clusterInfo.boundPort}，同局域网或配置公网转发后均可在浏览器远程投屏操控。`
                      : "当前仅监听 127.0.0.1（仅本机浏览器可访问）；勾选左侧「允许局域网/远程访问」并保存即可开放给其他电脑。"}
                  </div>
                </div>

                <div className="step-row">
                  <div className="row-between">
                    <span style={{ fontSize: 12, fontWeight: 600 }}>子节点 Agent 接入地址</span>
                    <button
                      className="btn btn-xs"
                      onClick={() => copyText("Agent 接入地址", clusterInfo.agentWsUrl)}
                    >
                      复制
                    </button>
                  </div>
                  <div className="mono" style={{ fontSize: 12, color: "#c4b5fd", wordBreak: "break-all" }}>
                    {clusterInfo.agentWsUrl}
                  </div>
                  <div style={{ fontSize: 11, color: "var(--text-dim)" }}>
                    其他装有 MirrorHub 的电脑切换为「工作节点 (Agent)」，填入此地址与上方 Token 即可汇聚到同一 B/S 后台统一投屏、脚本控制。
                  </div>
                </div>

                <div className="step-row">
                  <div className="row-between">
                    <span style={{ fontSize: 12, fontWeight: 600 }}>独立云端 VPS 无界面 Hub（仓库内置）</span>
                    <button
                      className="btn btn-xs"
                      onClick={() =>
                        copyText(
                          "云端 Hub 启动命令",
                          `MIRRORHUB_TOKEN=${draft.adminToken || "your-secret"} node server/hub.mjs --port 8080`
                        )
                      }
                    >
                      复制命令
                    </button>
                  </div>
                  <pre className="log-box mono" style={{ margin: 0, padding: 8, fontSize: 11 }}>
                    {`MIRRORHUB_TOKEN=${draft.adminToken || "your-secret"} node server/hub.mjs --port 8080`}
                  </pre>
                  <div style={{ fontSize: 11, color: "var(--text-dim)" }}>
                    零依赖纯 Node.js 18+ 运行，适合部署到公网云服务器作为总控 B/S 后台，多地机房 Windows 主机主动连接穿透 NAT。
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>

        {/* Card 3: Connected Cluster Nodes Table */}
        <div className="panel-card">
          <h3>🖥️ 已接入集群节点 ({nodes.length} 个)</h3>
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>集群 ID (Cluster ID)</th>
                  <th>节点名称</th>
                  <th>角色</th>
                  <th>状态</th>
                  <th>网络地址</th>
                  <th>设备（在线 / 总数）</th>
                  <th>活跃投屏</th>
                  <th>接入时间</th>
                </tr>
              </thead>
              <tbody>
                {nodes.map((n) => (
                  <tr key={n.clusterId}>
                    <td className="mono">
                      <strong>{n.clusterId}</strong>
                    </td>
                    <td>{n.clusterName}</td>
                    <td>
                      <span className="tag main">{n.isLocal ? "本机节点" : "远端 Agent"}</span>
                    </td>
                    <td>
                      <span className={`dot ${n.online ? "ok" : "err"}`} style={{ marginRight: 6 }} />
                      {n.online ? "在线" : "离线"}
                    </td>
                    <td className="mono" style={{ color: "var(--text-dim)" }}>
                      {n.remoteAddr}
                    </td>
                    <td>
                      <span style={{ color: "#86efac" }}>{n.onlineCount}</span> / {n.deviceCount}
                    </td>
                    <td>{n.mirroringCount}</td>
                    <td className="mono" style={{ fontSize: 11, color: "var(--text-dim)" }}>
                      {n.connectedAt}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        {/* Card 4: Per-Device Logical Device ID Management */}
        <div className="panel-card">
          <div className="row-between" style={{ flexWrap: "wrap" }}>
            <h3 style={{ margin: 0 }}>🆔 本机设备逻辑 ID (Device ID) 编排</h3>
            <div className="row" style={{ gap: 6 }}>
              <input
                className="input mono"
                style={{ width: 110, padding: "3px 7px", fontSize: 12 }}
                value={idPrefix}
                onChange={(e) => setIdPrefix(e.target.value)}
                placeholder="前缀如 dev-"
              />
              <button className="btn btn-sm" onClick={handleAutoAssignDeviceIds}>
                ✨ 按当前顺序批量生成 Device ID
              </button>
            </div>
          </div>
          <div style={{ fontSize: 12, color: "var(--text-dim)" }}>
            自定义稳定的 <code>deviceId</code> 后，无论是 B/S 远程后台、JS 脚本（<code>cluster.device("{draft.clusterId}", "dev-01")</code>）还是外部 REST/WS 接口，都可直接通过 <code>clusterId + deviceId</code> 精准操控，切换 USB/Wi-Fi 也不会失效。
          </div>

          {devices.length === 0 ? (
            <div style={{ padding: 20, textAlign: "center", color: "var(--text-muted)" }}>
              暂无已连接设备
            </div>
          ) : (
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>#</th>
                    <th>全局寻址 (Cluster / Device ID)</th>
                    <th>自定义 Device ID</th>
                    <th>设备备注 / 型号</th>
                    <th>硬件序列号</th>
                    <th>当前通道</th>
                  </tr>
                </thead>
                <tbody>
                  {devices.map((d, idx) => {
                    const hw = deviceKey(d);
                    const curId = deviceIds[hw] || hw;
                    return (
                      <tr key={hw}>
                        <td className="mono" style={{ color: "var(--text-muted)" }}>
                          #{idx + 1}
                        </td>
                        <td className="mono" style={{ fontSize: 11.5, color: "#c4b5fd" }}>
                          {draft.clusterId}/{curId}
                        </td>
                        <td style={{ width: 200 }}>
                          <input
                            className="input mono"
                            style={{ padding: "3px 7px", fontSize: 12 }}
                            value={deviceIds[hw] ?? ""}
                            placeholder={hw}
                            onChange={(e) => {
                              const next = { ...deviceIds };
                              const val = e.target.value.trim();
                              if (val) next[hw] = val;
                              else delete next[hw];
                              onSaveDeviceIds(next);
                            }}
                          />
                        </td>
                        <td>{deviceDisplayName(d, aliases)}</td>
                        <td className="mono" style={{ fontSize: 11, color: "var(--text-dim)" }}>
                          {hw}
                        </td>
                        <td>
                          <span className={`tag ${d.transport}`}>{d.transport.toUpperCase()}</span>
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
  );
};
