import React, { useState } from "react";
import { apiCall, readHostClipboard } from "../lib/ipc";
import {
  deviceDisplayName,
  deviceKey,
  deviceMatchesGroup,
  GROUP_COLORS,
} from "../lib/deviceUtils";
import {
  MAIN_QUALITY_PRESETS,
  THUMB_QUALITY_PRESETS,
  type AppSettings,
  type DeviceGroup,
  type DeviceInfo,
  type MirrorProfile,
  type MirrorState,
  type PhraseGroup,
  type QualityPreset,
  type SortMode,
} from "../types";
import { DeviceScreen } from "./DeviceScreen";

interface WallViewProps {
  devices: DeviceInfo[];
  totalDeviceCount: number;
  filterSummary: string | null;
  mirrorStates: Record<string, MirrorState>;
  aliases: Record<string, string>;
  deviceIds: Record<string, string>;
  groups: DeviceGroup[];
  selectedSerials: Set<string>;
  focusedSerial: string | null;
  syncControl: boolean;
  streamBaseUrl: string;
  settings: AppSettings;
  phraseGroups: PhraseGroup[];
  onToggleSync: () => void;
  onToggleSelect: (serial: string) => void;
  onFocusDevice: (serial: string | null) => void;
  onStartMirror: (serials: string[], profile: MirrorProfile) => void;
  onStopMirror: (serials: string[]) => void;
  onSwitchToWifi: (serials: string[]) => void;
  onSwitchToUsb: (serials: string[]) => void;
  onApplyQuality: (profile: MirrorProfile, quality: QualityPreset) => void;
  onUpdateSettings: (patch: Partial<AppSettings>) => void;
  onReorderDevices: (fromKey: string, toKey: string) => void;
  onResetFilters: () => void;
  onOpenGroupModal: () => void;
  onToast: (msg: string, level?: "info" | "ok" | "error") => void;
}

export const WallView: React.FC<WallViewProps> = ({
  devices,
  totalDeviceCount,
  filterSummary,
  mirrorStates,
  aliases,
  deviceIds,
  groups,
  selectedSerials,
  focusedSerial,
  syncControl,
  streamBaseUrl,
  settings,
  phraseGroups,
  onToggleSync,
  onToggleSelect,
  onFocusDevice,
  onStartMirror,
  onStopMirror,
  onSwitchToWifi,
  onSwitchToUsb,
  onApplyQuality,
  onUpdateSettings,
  onReorderDevices,
  onResetFilters,
  onOpenGroupModal,
  onToast,
}) => {
  const [quickText, setQuickText] = useState("");
  const [showPhraseDrawer, setShowPhraseDrawer] = useState(false);
  const [dragKey, setDragKey] = useState<string | null>(null);
  const [dragOverKey, setDragOverKey] = useState<string | null>(null);

  const onlineDevices = devices.filter((d) => d.state === "device");
  const selectedOnline = onlineDevices
    .map((d) => d.serial)
    .filter((s) => selectedSerials.has(s));

  const actionTargets =
    selectedOnline.length > 0
      ? selectedOnline
      : focusedSerial
      ? [focusedSerial]
      : onlineDevices.map((d) => d.serial);

  const focusedDevice = devices.find((d) => d.serial === focusedSerial) || null;
  const masterTargets =
    syncControl && selectedOnline.length > 0
      ? Array.from(new Set([...(focusedSerial ? [focusedSerial] : []), ...selectedOnline]))
      : focusedSerial
      ? [focusedSerial]
      : [];

  const masterSize = settings.masterSize || (settings.masterWide ? "wide" : "normal");
  const sortMode: SortMode = settings.sortMode || "custom";

  const runQuickAction = async (action: string, extra: Record<string, unknown> = {}) => {
    if (actionTargets.length === 0) {
      onToast("请先连接或勾选至少一台在线设备", "error");
      return;
    }
    try {
      await apiCall({ action, devices: actionTargets, ...extra });
      if (action === "Screenshot") {
        onToast(`已完成 ${actionTargets.length} 台设备截图，已保存到系统图片/MirrorHub 目录`, "ok");
      }
    } catch (e) {
      onToast(`操作失败: ${String(e)}`, "error");
    }
  };

  const handleSendText = async (text: string) => {
    const t = text.trim();
    if (!t) return;
    const targets = masterTargets.length > 0 ? masterTargets : actionTargets;
    if (targets.length === 0) {
      onToast("没有可用的目标设备", "error");
      return;
    }
    try {
      await apiCall({ action: "Text", devices: targets, text: t });
      onToast(`已发送文本到 ${targets.length} 台设备`, "ok");
    } catch (e) {
      onToast(`发送文本失败: ${String(e)}`, "error");
    }
  };

  const handlePasteFromPc = async () => {
    const clip = await readHostClipboard();
    if (!clip) {
      onToast("电脑剪贴板为空", "error");
      return;
    }
    await handleSendText(clip);
  };

  const renderMasterPanel = (isFullscreen: boolean) => {
    if (!focusedDevice) return null;
    const focusName = deviceDisplayName(focusedDevice, aliases);
    const focusDid = deviceIds[deviceKey(focusedDevice)];

    const panel = (
      <section
        className={`master-pane ${isFullscreen ? "fullscreen-dialog" : ""}`}
        style={
          isFullscreen
            ? undefined
            : { width: masterSize === "wide" ? 640 : 460 }
        }
        onClick={(e) => e.stopPropagation()}
      >
        <div className="master-header">
          <div style={{ minWidth: 0 }}>
            <div style={{ fontWeight: 700, fontSize: 13.5, display: "flex", alignItems: "center", gap: 6 }}>
              <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                {focusName}
              </span>
              <span className="tag main">高清主控</span>
              {focusDid && <span className="tag mono">{focusDid}</span>}
            </div>
            <div className="mono" style={{ fontSize: 11, color: "var(--text-dim)" }}>
              {focusedDevice.serial}
              {syncControl && masterTargets.length > 1
                ? ` · 同步广播至 ${masterTargets.length} 台设备`
                : ""}
            </div>
          </div>
          <div className="row" style={{ gap: 5 }}>
            <select
              className="select"
              title="切换主控大窗画质（立即生效）"
              style={{ width: "auto", padding: "3px 6px", fontSize: 11.5 }}
              value={
                MAIN_QUALITY_PRESETS.find(
                  (p) =>
                    p.quality.maxSize === settings.mainQuality.maxSize &&
                    p.quality.bitRate === settings.mainQuality.bitRate
                )?.id ?? "custom"
              }
              onChange={(e) => {
                const found = MAIN_QUALITY_PRESETS.find((p) => p.id === e.target.value);
                if (found) onApplyQuality("main", found.quality);
              }}
            >
              {MAIN_QUALITY_PRESETS.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.label}
                </option>
              ))}
              <option value="custom" disabled>
                自定义
              </option>
            </select>
            <button
              className="btn btn-xs"
              title="切换标准 / 加宽宽度"
              onClick={() =>
                onUpdateSettings({
                  masterSize: masterSize === "wide" ? "normal" : "wide",
                  masterWide: masterSize !== "wide",
                })
              }
            >
              {masterSize === "wide" ? "标准" : "加宽"}
            </button>
            <button
              className={`btn btn-xs ${isFullscreen ? "btn-primary" : ""}`}
              title="全屏浮层放大 / 还原侧边大窗"
              onClick={() =>
                onUpdateSettings({
                  masterSize: isFullscreen ? "normal" : "fullscreen",
                })
              }
            >
              {isFullscreen ? "还原" : "⛶ 全屏"}
            </button>
            <button className="btn btn-xs" title="关闭主控大窗 (Esc)" onClick={() => onFocusDevice(null)}>
              关闭
            </button>
          </div>
        </div>

        <div className="master-stage">
          <div className="master-canvas-wrap">
            <DeviceScreen
              serial={focusedDevice.serial}
              streamBaseUrl={streamBaseUrl}
              active={
                mirrorStates[focusedDevice.serial]?.state === "running" ||
                mirrorStates[focusedDevice.serial]?.state === "starting"
              }
              targetDevices={masterTargets}
              interactive={true}
              isMaster={true}
              statusMessage={mirrorStates[focusedDevice.serial]?.message}
              onStartMirror={() => onStartMirror([focusedDevice.serial], "main")}
            />
          </div>
        </div>

        <div className="master-controls">
          <div className="nav-key-bar">
            <button className="btn btn-xs" onClick={() => apiCall({ action: "Back", devices: masterTargets })}>
              返回
            </button>
            <button className="btn btn-xs" onClick={() => apiCall({ action: "Home", devices: masterTargets })}>
              主页
            </button>
            <button className="btn btn-xs" onClick={() => apiCall({ action: "Recent", devices: masterTargets })}>
              多任务
            </button>
            <button className="btn btn-xs" onClick={() => apiCall({ action: "VolumeUp", devices: masterTargets })}>
              音量+
            </button>
            <button className="btn btn-xs" onClick={() => apiCall({ action: "VolumeDown", devices: masterTargets })}>
              音量-
            </button>
            <button className="btn btn-xs" onClick={() => apiCall({ action: "Power", devices: masterTargets })}>
              电源
            </button>
          </div>
          <div className="row">
            <input
              className="input"
              placeholder="输入中文/Emoji 回车一键发送到手机（支持群控同步）"
              value={quickText}
              onChange={(e) => setQuickText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  handleSendText(quickText);
                  setQuickText("");
                }
              }}
            />
            <button
              className="btn btn-sm btn-primary"
              onClick={() => {
                handleSendText(quickText);
                setQuickText("");
              }}
            >
              发送
            </button>
            <button className="btn btn-sm" title="粘贴电脑剪贴板内容到手机" onClick={handlePasteFromPc}>
              粘贴
            </button>
          </div>
        </div>
      </section>
    );

    if (isFullscreen) {
      return (
        <div
          className="modal-backdrop"
          onClick={() => onUpdateSettings({ masterSize: "normal" })}
        >
          {panel}
        </div>
      );
    }
    return panel;
  };

  return (
    <div className="workspace">
      {/* Top Action Toolbar */}
      <div className="toolbar">
        <button
          className="btn btn-primary btn-sm"
          disabled={onlineDevices.length === 0}
          onClick={() =>
            onStartMirror(
              selectedOnline.length > 0 ? selectedOnline : onlineDevices.map((d) => d.serial),
              "thumb"
            )
          }
        >
          ▶ {selectedOnline.length > 0 ? `投屏所选 (${selectedOnline.length})` : `投屏当前 (${onlineDevices.length})`}
        </button>
        <button
          className="btn btn-sm"
          disabled={onlineDevices.length === 0}
          onClick={() =>
            onStopMirror(
              selectedOnline.length > 0 ? selectedOnline : onlineDevices.map((d) => d.serial)
            )
          }
        >
          ■ 停止投屏
        </button>

        <button
          className="btn btn-sm btn-ok"
          disabled={onlineDevices.filter((d) => d.transport === "usb").length === 0}
          title="将当前勾选（或视图内全部在线）USB 设备一键转为 Wi-Fi ADB；若 Wi-Fi 断开将自动切回 USB"
          onClick={() => {
            const usbTargets = (selectedOnline.length > 0 ? selectedOnline : onlineDevices.map((d) => d.serial))
              .filter((s) => onlineDevices.find((d) => d.serial === s)?.transport === "usb");
            if (usbTargets.length > 0) onSwitchToWifi(usbTargets);
          }}
        >
          📶 一键转 Wi-Fi
        </button>

        {onlineDevices.some((d) => d.transport === "wifi" && d.usbSerial) && (
          <button
            className="btn btn-sm"
            title="将已插线的 Wi-Fi 设备切回 USB 通道"
            onClick={() => {
              const wifiTargets = (selectedOnline.length > 0 ? selectedOnline : onlineDevices.map((d) => d.serial))
                .filter((s) => {
                  const dev = onlineDevices.find((d) => d.serial === s);
                  return dev?.transport === "wifi" && !!dev.usbSerial;
                });
              if (wifiTargets.length > 0) onSwitchToUsb(wifiTargets);
            }}
          >
            🔌 切回 USB
          </button>
        )}

        <div className="toolbar-sep" />

        <button
          className={`btn btn-sm ${syncControl ? "btn-sync-on" : ""}`}
          onClick={onToggleSync}
          title="开启后，在主控大窗或小窗的点击、滑动、键盘、话术输入将按比例坐标实时同步到全部已勾选设备"
        >
          ⚡ 群控同步：{syncControl ? `已开启 (${masterTargets.length}台)` : "已关闭"}
        </button>

        <label className="row" style={{ fontSize: 12, color: "var(--text-dim)", cursor: "pointer" }}>
          <input
            type="checkbox"
            checked={settings.directWallControl}
            onChange={(e) => onUpdateSettings({ directWallControl: e.target.checked })}
          />
          小窗直控
        </label>

        <label
          className="row"
          style={{ fontSize: 12, color: "var(--text-dim)", cursor: "pointer" }}
          title="开启后：设备重启或重新上线自动重连并恢复投屏，Wi-Fi 断开自动切回 USB"
        >
          <input
            type="checkbox"
            checked={settings.autoReconnect !== false}
            onChange={(e) => onUpdateSettings({ autoReconnect: e.target.checked })}
          />
          🔄 自动重连
        </label>

        <div className="toolbar-sep" />

        {/* Batch Hardware Keys */}
        <button className="btn btn-xs" onClick={() => runQuickAction("Home")}>⌂ 主页</button>
        <button className="btn btn-xs" onClick={() => runQuickAction("Back")}>◁ 返回</button>
        <button className="btn btn-xs" onClick={() => runQuickAction("Recent")}>▢ 多任务</button>
        <button className="btn btn-xs" onClick={() => runQuickAction("ScreenOn")}>☀ 亮屏</button>
        <button className="btn btn-xs" onClick={() => runQuickAction("ScreenOff")}>☾ 息屏</button>
        <button className="btn btn-xs" onClick={() => runQuickAction("Rotate")}>↻ 旋转</button>
        <button className="btn btn-xs" onClick={() => runQuickAction("Screenshot", { save: true })}>
          📷 截图
        </button>

        <div style={{ flex: 1 }} />

        {/* Wall Tile Quality Preset */}
        <div className="row" style={{ gap: 5, fontSize: 12, color: "var(--text-dim)" }}>
          <span>画质</span>
          <select
            className="select"
            style={{ width: "auto", padding: "3px 7px", fontSize: 12 }}
            value={
              THUMB_QUALITY_PRESETS.find(
                (p) =>
                  p.quality.maxSize === settings.thumbQuality.maxSize &&
                  p.quality.bitRate === settings.thumbQuality.bitRate
              )?.id ?? "custom"
            }
            onChange={(e) => {
              const found = THUMB_QUALITY_PRESETS.find((p) => p.id === e.target.value);
              if (found) onApplyQuality("thumb", found.quality);
            }}
          >
            {THUMB_QUALITY_PRESETS.map((p) => (
              <option key={p.id} value={p.id}>
                {p.label}
              </option>
            ))}
            <option value="custom" disabled>
              自定义 ({settings.thumbQuality.maxSize === 0 ? "原画" : `${settings.thumbQuality.maxSize}p`})
            </option>
          </select>
        </div>

        {/* Wall Columns */}
        <div className="row" style={{ gap: 6, fontSize: 12, color: "var(--text-dim)" }}>
          <span>列数 {settings.wallColumns}</span>
          <input
            type="range"
            min={1}
            max={10}
            value={settings.wallColumns}
            onChange={(e) => onUpdateSettings({ wallColumns: Number(e.target.value) })}
            style={{ width: 72 }}
          />
        </div>

        <button
          className={`btn btn-sm ${showPhraseDrawer ? "btn-primary" : ""}`}
          onClick={() => setShowPhraseDrawer((v) => !v)}
        >
          💬 话术
        </button>
      </div>

      {/* Active Group / Filter Context Bar */}
      {filterSummary && (
        <div className="filter-banner">
          <div className="row" style={{ gap: 8 }}>
            <span>🔍 当前仅展示：{filterSummary}</span>
            <span className="tag">
              {devices.length} / {totalDeviceCount} 台
            </span>
            {sortMode === "custom" && (
              <span style={{ fontSize: 11.5, color: "var(--text-dim)" }}>
                · 可直接拖动卡片顶部 <code>⋮⋮</code> 自定义顺序，双击小屏放大主控
              </span>
            )}
          </div>
          <div className="row" style={{ gap: 6 }}>
            <button className="btn btn-xs" onClick={onOpenGroupModal}>
              ⚙ 编辑分组
            </button>
            <button className="btn btn-xs btn-primary" onClick={onResetFilters}>
              显示全部 ({totalDeviceCount})
            </button>
          </div>
        </div>
      )}

      {/* Main Split: Grid Wall + Master Stage + Optional Phrase Drawer */}
      <div className="wall-layout">
        <div className="wall-grid-wrap">
          {devices.length === 0 ? (
            totalDeviceCount > 0 ? (
              <div className="empty-state">
                <h2>当前分组 / 筛选条件下暂无匹配设备</h2>
                <div style={{ maxWidth: 460, lineHeight: 1.7 }}>
                  当前共有 <b>{totalDeviceCount}</b> 台已连接设备，但均不符合左侧所选分组或筛选关键词。
                </div>
                <div className="row" style={{ marginTop: 6 }}>
                  <button className="btn btn-primary" onClick={onResetFilters}>
                    查看全部设备 ({totalDeviceCount} 台)
                  </button>
                  <button className="btn" onClick={onOpenGroupModal}>
                    ⚙ 管理分组与成员
                  </button>
                </div>
              </div>
            ) : (
              <div className="empty-state">
                <h2>尚未检测到安卓设备</h2>
                <div style={{ maxWidth: 460, lineHeight: 1.7 }}>
                  1. 用 USB 数据线连接安卓手机并在开发者选项中开启 <b>USB 调试</b>（部分机型需同时开启“USB 调试（安全设置）”以允许模拟点击）。
                  <br />
                  2. 或前往顶部 <b>批量运维 → 无线连接 / 局域网扫描</b> 连接 Wi-Fi ADB 设备。
                  <br />
                  3. 支持 30–80 台设备小窗低码率预览 + <b>双击小屏直接放大高清 60fps 主控</b>。
                </div>
              </div>
            )
          ) : (
            <div
              className="wall-grid"
              style={{ gridTemplateColumns: `repeat(${settings.wallColumns}, minmax(130px, 1fr))` }}
            >
              {devices.map((d, idx) => {
                const key = deviceKey(d);
                const ms = mirrorStates[d.serial];
                const running = ms?.state === "running";
                const starting = ms?.state === "starting";
                const selected = selectedSerials.has(d.serial);
                const focused = focusedSerial === d.serial;
                const synced = syncControl && selected;
                const name = deviceDisplayName(d, aliases);
                const customDid = deviceIds[key];
                const devGroups = groups.filter((g) => deviceMatchesGroup(d, g));
                const tileTargets =
                  syncControl && selected && selectedOnline.length > 0
                    ? selectedOnline
                    : [d.serial];
                const isDropTarget = dragOverKey === key && dragKey !== key;

                return (
                  <div
                    key={key}
                    className={`tile-card ${selected ? "selected" : ""} ${
                      synced ? "synced" : ""
                    } ${focused ? "focused" : ""} ${isDropTarget ? "drag-over" : ""} ${
                      dragKey === key ? "dragging" : ""
                    }`}
                    onDragOver={(e) => {
                      e.preventDefault();
                      e.dataTransfer.dropEffect = "move";
                      if (dragOverKey !== key) setDragOverKey(key);
                    }}
                    onDragLeave={() => {
                      if (dragOverKey === key) setDragOverKey(null);
                    }}
                    onDrop={(e) => {
                      e.preventDefault();
                      const from = dragKey || e.dataTransfer.getData("text/plain");
                      if (from && from !== key) {
                        onReorderDevices(from, key);
                      }
                      setDragKey(null);
                      setDragOverKey(null);
                    }}
                  >
                    <div
                      className="tile-head"
                      draggable
                      onDragStart={(e) => {
                        setDragKey(key);
                        e.dataTransfer.effectAllowed = "move";
                        e.dataTransfer.setData("text/plain", key);
                      }}
                      onDragEnd={() => {
                        setDragKey(null);
                        setDragOverKey(null);
                      }}
                      onDoubleClick={() => d.state === "device" && onFocusDevice(d.serial)}
                      title="按住顶部拖动可自定义网格顺序；双击放大主控"
                    >
                      <div className="tile-title">
                        <span className="drag-grip" style={{ fontSize: 11 }}>
                          ⋮⋮
                        </span>
                        <input
                          type="checkbox"
                          checked={selected}
                          disabled={d.state !== "device"}
                          onClick={(e) => e.stopPropagation()}
                          onChange={() => onToggleSelect(d.serial)}
                        />
                        <span className="mono" style={{ color: "var(--text-muted)", fontSize: 11 }}>
                          #{idx + 1}
                        </span>
                        <span className={`tag ${d.transport}`} style={{ flexShrink: 0 }}>
                          {d.transport === "wifi" ? "Wi-Fi" : "USB"}
                        </span>
                        {devGroups.slice(0, 2).map((g) => (
                          <span
                            key={g.id}
                            className="group-color-dot"
                            title={`分组：${g.name}`}
                            style={{ background: g.color || GROUP_COLORS[0] }}
                          />
                        ))}
                        <span
                          style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                          title={`${name}${customDid ? ` [${customDid}]` : ""} (${d.serial})`}
                        >
                          {name}
                        </span>
                      </div>
                      <button
                        className="btn btn-xs"
                        title="在右侧高清大窗打开主控（也可直接双击小屏）"
                        disabled={d.state !== "device"}
                        onClick={(e) => {
                          e.stopPropagation();
                          onFocusDevice(d.serial);
                        }}
                      >
                        放大
                      </button>
                    </div>

                    <div className="tile-screen-box">
                      <DeviceScreen
                        serial={d.serial}
                        streamBaseUrl={streamBaseUrl}
                        active={running || starting}
                        targetDevices={tileTargets}
                        interactive={settings.directWallControl}
                        statusMessage={ms?.message}
                        onClickNonInteractive={() => d.state === "device" && onToggleSelect(d.serial)}
                        onDoubleClickExpand={() => d.state === "device" && onFocusDevice(d.serial)}
                        onStartMirror={
                          d.state === "device"
                            ? () => onStartMirror([d.serial], "thumb")
                            : undefined
                        }
                      />
                    </div>

                    <div className="tile-foot">
                      <div className="row" style={{ gap: 3 }}>
                        <button
                          className="btn btn-xs"
                          title="返回"
                          onClick={() => apiCall({ action: "Back", devices: [d.serial] }).catch(() => {})}
                        >
                          ◁
                        </button>
                        <button
                          className="btn btn-xs"
                          title="主页"
                          onClick={() => apiCall({ action: "Home", devices: [d.serial] }).catch(() => {})}
                        >
                          ⌂
                        </button>
                        <button
                          className="btn btn-xs"
                          title="多任务"
                          onClick={() => apiCall({ action: "Recent", devices: [d.serial] }).catch(() => {})}
                        >
                          ▢
                        </button>
                      </div>
                      <div className="row" style={{ gap: 4 }}>
                        {d.battery !== undefined && d.battery >= 0 && (
                          <span className="mono" style={{ fontSize: 10.5, color: "var(--text-muted)" }}>
                            {d.battery}%
                          </span>
                        )}
                        {running ? (
                          <button
                            className="btn btn-xs btn-danger"
                            onClick={() => onStopMirror([d.serial])}
                          >
                            停止
                          </button>
                        ) : (
                          <button
                            className="btn btn-xs btn-ok"
                            disabled={d.state !== "device"}
                            onClick={() => onStartMirror([d.serial], "thumb")}
                          >
                            投屏
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Master High-Definition Control Panel (Side docked OR Fullscreen overlay) */}
        {focusedDevice && renderMasterPanel(masterSize === "fullscreen")}

        {/* Slide-out Quick Phrase Drawer */}
        {showPhraseDrawer && (
          <aside className="phrase-drawer">
            <div className="master-header">
              <strong>快捷话术发送</strong>
              <button className="btn btn-xs" onClick={() => setShowPhraseDrawer(false)}>
                收起
              </button>
            </div>
            <div style={{ padding: "6px 10px", fontSize: 11.5, color: "var(--text-dim)", borderBottom: "1px solid var(--border)" }}>
              点击话术即刻发送到当前目标设备（{masterTargets.length > 0 ? masterTargets.length : actionTargets.length} 台）
            </div>
            <div className="device-list">
              {phraseGroups.map((g) => (
                <div key={g.id} style={{ marginBottom: 8 }}>
                  <div className="sidebar-title" style={{ marginBottom: 5 }}>
                    {g.name}
                  </div>
                  <div className="col">
                    {g.items.map((item) => (
                      <button
                        key={item.id}
                        className="btn"
                        style={{
                          justifyContent: "flex-start",
                          textAlign: "left",
                          whiteSpace: "normal",
                          flexDirection: "column",
                          alignItems: "flex-start",
                          gap: 3,
                        }}
                        onClick={() => handleSendText(item.content)}
                      >
                        <span style={{ fontWeight: 600, fontSize: 12 }}>{item.title}</span>
                        <span style={{ fontSize: 11.5, color: "var(--text-dim)" }}>
                          {item.content}
                        </span>
                      </button>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          </aside>
        )}
      </div>
    </div>
  );
};
