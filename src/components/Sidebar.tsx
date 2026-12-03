import React, { useMemo, useState } from "react";
import {
  deviceDisplayName,
  deviceKey,
  deviceMatchesGroup,
  GROUP_COLORS,
} from "../lib/deviceUtils";
import type {
  DeviceGroup,
  DeviceInfo,
  MirrorState,
  SortMode,
  StatusFilter,
} from "../types";

interface SidebarProps {
  allDevices: DeviceInfo[];
  visibleDevices: DeviceInfo[];
  mirrorStates: Record<string, MirrorState>;
  aliases: Record<string, string>;
  deviceIds: Record<string, string>;
  groups: DeviceGroup[];
  selectedSerials: Set<string>;
  focusedSerial: string | null;
  activeGroupId: string;
  searchQuery: string;
  transportFilter: "all" | "usb" | "wifi";
  statusFilter: StatusFilter;
  sortMode: SortMode;
  hasActiveFilter: boolean;
  onSelectGroup: (id: string) => void;
  onSearchChange: (q: string) => void;
  onTransportFilterChange: (t: "all" | "usb" | "wifi") => void;
  onStatusFilterChange: (s: StatusFilter) => void;
  onSortModeChange: (m: SortMode) => void;
  onResetFilters: () => void;
  onToggleSelect: (serial: string) => void;
  onSelectMany: (serials: string[]) => void;
  onFocusDevice: (serial: string) => void;
  onRenameDevice: (key: string, alias: string) => void;
  onCreateGroup: (name: string, keys: string[]) => void;
  onDeleteGroup: (id: string) => void;
  onAddSelectedToGroup: (groupId: string) => void;
  onRemoveFromActiveGroup: (key: string) => void;
  onOpenGroupModal: (groupId?: string | null) => void;
  onReorderDevices: (fromKey: string, toKey: string) => void;
  onMoveDevice: (key: string, action: "up" | "down" | "top") => void;
  onApplySortAsCustom: () => void;
  onEnableWifi: (serial: string) => void;
  onSwitchToUsb: (serial: string) => void;
  onOpenKeyModal: () => void;
}

export const Sidebar: React.FC<SidebarProps> = ({
  allDevices,
  visibleDevices,
  mirrorStates,
  aliases,
  deviceIds,
  groups,
  selectedSerials,
  focusedSerial,
  activeGroupId,
  searchQuery,
  transportFilter,
  statusFilter,
  sortMode,
  hasActiveFilter,
  onSelectGroup,
  onSearchChange,
  onTransportFilterChange,
  onStatusFilterChange,
  onSortModeChange,
  onResetFilters,
  onToggleSelect,
  onSelectMany,
  onFocusDevice,
  onRenameDevice,
  onCreateGroup,
  onDeleteGroup,
  onAddSelectedToGroup,
  onRemoveFromActiveGroup,
  onOpenGroupModal,
  onReorderDevices,
  onMoveDevice,
  onApplySortAsCustom,
  onEnableWifi,
  onSwitchToUsb,
  onOpenKeyModal,
}) => {
  const [newGroupName, setNewGroupName] = useState("");
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [aliasDraft, setAliasDraft] = useState("");
  const [dragKey, setDragKey] = useState<string | null>(null);
  const [dragOverKey, setDragOverKey] = useState<string | null>(null);

  const onlineVisible = useMemo(
    () => visibleDevices.filter((d) => d.state === "device").map((d) => d.serial),
    [visibleDevices]
  );

  const ungroupedCount = useMemo(
    () => allDevices.filter((d) => !groups.some((g) => deviceMatchesGroup(d, g))).length,
    [allDevices, groups]
  );

  const selectedVisibleCount = useMemo(
    () => visibleDevices.filter((d) => selectedSerials.has(d.serial)).length,
    [visibleDevices, selectedSerials]
  );

  const handleAddGroup = () => {
    const name = newGroupName.trim();
    if (!name) return;
    const keys = visibleDevices
      .filter((d) => selectedSerials.has(d.serial))
      .map((d) => deviceKey(d));
    onCreateGroup(name, keys);
    setNewGroupName("");
  };

  return (
    <aside className="sidebar">
      {/* Device Groups */}
      <div className="sidebar-section">
        <div className="sidebar-title">
          <span>设备分组 ({groups.length})</span>
          <button
            className="btn btn-xs"
            style={{ textTransform: "none", letterSpacing: 0 }}
            onClick={() => onOpenGroupModal(activeGroupId !== "all" && activeGroupId !== "ungrouped" ? activeGroupId : null)}
          >
            ⚙ 管理分组
          </button>
        </div>

        <div className="group-chips" style={{ marginBottom: 8 }}>
          <button
            className={`chip ${activeGroupId === "all" ? "active" : ""}`}
            onClick={() => onSelectGroup("all")}
          >
            全部 ({allDevices.length})
          </button>
          {groups.length > 0 && (
            <button
              className={`chip ${activeGroupId === "ungrouped" ? "active" : ""}`}
              onClick={() => onSelectGroup("ungrouped")}
              title="仅展示尚未加入任何分组的设备"
            >
              未分组 ({ungroupedCount})
            </button>
          )}
          {groups.map((g, gi) => {
            const matchedCount = allDevices.filter((d) => deviceMatchesGroup(d, g)).length;
            const dotColor = g.color || GROUP_COLORS[gi % GROUP_COLORS.length];
            return (
              <span
                key={g.id}
                className={`chip ${activeGroupId === g.id ? "active" : ""}`}
                onClick={() => onSelectGroup(g.id)}
                title={`点击只展示「${g.name}」的设备（在线/当前 ${matchedCount} 台，共配置 ${g.serials.length} 台）`}
              >
                <span className="group-color-dot" style={{ background: dotColor }} />
                <span>
                  {g.name} ({matchedCount})
                </span>
                <span
                  title="编辑此分组成员"
                  style={{ opacity: 0.65, fontSize: 10.5 }}
                  onClick={(e) => {
                    e.stopPropagation();
                    onOpenGroupModal(g.id);
                  }}
                >
                  ✎
                </span>
                <span
                  title="删除分组"
                  style={{ opacity: 0.6 }}
                  onClick={(e) => {
                    e.stopPropagation();
                    onDeleteGroup(g.id);
                  }}
                >
                  ×
                </span>
              </span>
            );
          })}
        </div>

        <div className="row" style={{ gap: 5 }}>
          <input
            className="input"
            placeholder="快速新建分组（带入已选）"
            value={newGroupName}
            onChange={(e) => setNewGroupName(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && handleAddGroup()}
          />
          <button className="btn btn-sm btn-primary" title="创建分组" onClick={handleAddGroup}>
            +
          </button>
        </div>

        {groups.length > 0 && selectedVisibleCount > 0 && (
          <div className="row" style={{ marginTop: 6, gap: 5 }}>
            <select
              className="select"
              style={{ padding: "3px 6px", fontSize: 11.5 }}
              value=""
              onChange={(e) => {
                if (e.target.value) onAddSelectedToGroup(e.target.value);
              }}
            >
              <option value="">+ 将已勾选 {selectedVisibleCount} 台加入分组...</option>
              {groups.map((g) => (
                <option key={g.id} value={g.id}>
                  加入「{g.name}」
                </option>
              ))}
            </select>
          </div>
        )}
      </div>

      {/* Filter, Sort & Selection (Globally filters all views!) */}
      <div className="sidebar-section">
        <div className="row" style={{ gap: 5, marginBottom: 6 }}>
          <input
            className="input"
            placeholder="筛选：备注 / 设备ID / 型号 / IP..."
            value={searchQuery}
            onChange={(e) => onSearchChange(e.target.value)}
          />
          {hasActiveFilter && (
            <button
              className="btn btn-xs btn-danger"
              title="清除所有分组与筛选条件，显示全部设备"
              onClick={onResetFilters}
            >
              重置
            </button>
          )}
        </div>

        <div className="row-between" style={{ marginBottom: 6 }}>
          <div className="row" style={{ gap: 3 }}>
            {(["all", "usb", "wifi"] as const).map((t) => (
              <button
                key={t}
                className={`btn btn-xs ${transportFilter === t ? "btn-primary" : ""}`}
                onClick={() => onTransportFilterChange(t)}
              >
                {t === "all" ? "全部" : t.toUpperCase()}
              </button>
            ))}
          </div>
          <select
            className="select"
            style={{ width: "auto", padding: "2px 5px", fontSize: 11 }}
            value={statusFilter}
            onChange={(e) => onStatusFilterChange(e.target.value as StatusFilter)}
            title="按在线或投屏状态筛选"
          >
            <option value="all">全部状态</option>
            <option value="online">仅在线</option>
            <option value="mirroring">仅投屏中</option>
            <option value="offline">离线/未授权</option>
          </select>
        </div>

        {/* Custom Sort Bar */}
        <div className="row" style={{ gap: 4, marginBottom: 6 }}>
          <select
            className="select"
            style={{ flex: 1, padding: "3px 6px", fontSize: 11.5 }}
            value={sortMode}
            onChange={(e) => onSortModeChange(e.target.value as SortMode)}
            title="切换排序方式（自定义顺序支持直接拖拽行或投屏卡片）"
          >
            <option value="custom">↕ 自定义顺序（支持拖拽）</option>
            <option value="name_asc">按备注/名称 升序 (1→10)</option>
            <option value="name_desc">按备注/名称 降序</option>
            <option value="transport_usb">按通道：USB 优先</option>
            <option value="transport_wifi">按通道：Wi-Fi 优先</option>
            <option value="battery_desc">按电量：高→低</option>
            <option value="mirror_first">按状态：投屏中优先</option>
          </select>
          {sortMode !== "custom" && (
            <button
              className="btn btn-xs"
              title="将当前展示顺序固化为自定义顺序"
              onClick={onApplySortAsCustom}
            >
              锁定
            </button>
          )}
        </div>

        <div className="row-between" style={{ marginBottom: 4 }}>
          <div className="row" style={{ gap: 4, flex: 1 }}>
            <button
              className="btn btn-xs"
              style={{ flex: 1 }}
              onClick={() => onSelectMany(onlineVisible)}
            >
              全选({onlineVisible.length})
            </button>
            <button
              className="btn btn-xs"
              style={{ flex: 1 }}
              onClick={() => {
                const inverted = onlineVisible.filter((s) => !selectedSerials.has(s));
                onSelectMany(inverted);
              }}
            >
              反选
            </button>
            <button className="btn btn-xs" style={{ flex: 1 }} onClick={() => onSelectMany([])}>
              清空
            </button>
          </div>
          <span style={{ fontSize: 11, color: "var(--text-dim)", whiteSpace: "nowrap" }}>
            已选 {selectedVisibleCount}
          </span>
        </div>
      </div>

      {/* Device List (Draggable for custom order!) */}
      <div className="device-list">
        {allDevices.some((d) => d.state === "unauthorized") && (
          <button
            className="btn btn-sm"
            style={{
              background: "var(--warn-bg)",
              borderColor: "rgba(245, 158, 11, 0.45)",
              color: "#fcd34d",
              whiteSpace: "normal",
              textAlign: "left",
              justifyContent: "flex-start",
              marginBottom: 4,
            }}
            onClick={onOpenKeyModal}
          >
            🔑 检测到 {allDevices.filter((d) => d.state === "unauthorized").length} 台未授权设备，点击导入主板机密钥
          </button>
        )}

        {visibleDevices.length === 0 ? (
          <div style={{ padding: 20, textAlign: "center", color: "var(--text-muted)", fontSize: 12 }}>
            {allDevices.length > 0 ? (
              <>
                当前分组 / 筛选条件下暂无设备
                <div style={{ marginTop: 8 }}>
                  <button className="btn btn-xs btn-primary" onClick={onResetFilters}>
                    显示全部 ({allDevices.length} 台)
                  </button>
                </div>
              </>
            ) : (
              <>
                暂无已连接设备
                <br />
                请通过 USB 连接并开启“USB 调试”，或在“批量运维”中扫描局域网 Wi-Fi 设备
              </>
            )}
          </div>
        ) : (
          visibleDevices.map((d, idx) => {
            const key = deviceKey(d);
            const selected = selectedSerials.has(d.serial);
            const focused = focusedSerial === d.serial;
            const ms = mirrorStates[d.serial];
            const online = d.state === "device";
            const displayName = deviceDisplayName(d, aliases);
            const customDid = deviceIds[key];
            const isEditing = editingKey === key;
            const isDropTarget = dragOverKey === key && dragKey !== key;
            const deviceGroups = groups.filter((g) => deviceMatchesGroup(d, g));

            return (
              <div
                key={key}
                draggable={!isEditing}
                onDragStart={(e) => {
                  setDragKey(key);
                  e.dataTransfer.effectAllowed = "move";
                  e.dataTransfer.setData("text/plain", key);
                }}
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
                onDragEnd={() => {
                  setDragKey(null);
                  setDragOverKey(null);
                }}
                className={`device-row ${selected ? "selected" : ""} ${
                  focused ? "focused" : ""
                } ${isDropTarget ? "drag-over" : ""} ${dragKey === key ? "dragging" : ""}`}
                onDoubleClick={() => online && onFocusDevice(d.serial)}
              >
                <div className="col" style={{ gap: 4, alignItems: "center", paddingTop: 2 }}>
                  <input
                    type="checkbox"
                    checked={selected}
                    disabled={!online}
                    onChange={() => onToggleSelect(d.serial)}
                    style={{ cursor: "pointer", margin: 0 }}
                  />
                  <span
                    className="drag-grip"
                    title="按住拖动可自定义设备顺序"
                  >
                    ⋮⋮
                  </span>
                </div>

                <div className="device-meta">
                  <div className="device-name-line">
                    <span
                      className={`dot ${
                        ms?.state === "running"
                          ? "accent"
                          : online
                          ? "ok"
                          : d.state === "unauthorized"
                          ? "warn"
                          : "err"
                      }`}
                    />
                    <span className="mono" style={{ color: "var(--text-muted)", fontSize: 11 }}>
                      #{idx + 1}
                    </span>
                    {isEditing ? (
                      <input
                        autoFocus
                        className="input"
                        style={{ padding: "2px 6px", fontSize: 12 }}
                        value={aliasDraft}
                        onChange={(e) => setAliasDraft(e.target.value)}
                        onBlur={() => {
                          onRenameDevice(key, aliasDraft.trim());
                          setEditingKey(null);
                        }}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            onRenameDevice(key, aliasDraft.trim());
                            setEditingKey(null);
                          } else if (e.key === "Escape") {
                            setEditingKey(null);
                          }
                        }}
                      />
                    ) : (
                      <span
                        className="device-name-text"
                        title={`${displayName} (${d.serial}) - 点击打开主控，拖拽可调整顺序`}
                        style={{ cursor: "pointer", flex: 1 }}
                        onClick={() => online && onFocusDevice(d.serial)}
                      >
                        {displayName}
                      </span>
                    )}
                    {deviceGroups.length > 0 && (
                      <span className="row" style={{ gap: 2 }}>
                        {deviceGroups.slice(0, 3).map((g) => (
                          <span
                            key={g.id}
                            className="group-color-dot"
                            title={`所属分组：${g.name}`}
                            style={{ background: g.color || GROUP_COLORS[0] }}
                          />
                        ))}
                      </span>
                    )}
                  </div>

                  <div className="device-sub">
                    <span className={`tag ${d.transport}`}>
                      {d.transport.toUpperCase()}
                      {d.dualConnected
                        ? d.transport === "wifi"
                          ? " · USB备援"
                          : " · Wi-Fi就绪"
                        : ""}
                    </span>
                    {customDid && (
                      <span className="tag mono" style={{ color: "#c4b5fd" }} title="自定义设备逻辑 ID">
                        {customDid}
                      </span>
                    )}
                    {ms?.state === "running" && (
                      <span className={`tag ${ms.profile === "main" ? "main" : ""}`}>
                        {ms.profile === "main" ? "主控HD" : "投屏中"}
                      </span>
                    )}
                    {!online && <span className="tag">{d.state}</span>}
                    {d.battery !== undefined && d.battery >= 0 && <span>{d.battery}%</span>}
                    {d.android && <span>A{d.android}</span>}
                  </div>

                  <div className="row" style={{ marginTop: 5, gap: 3, flexWrap: "wrap" }}>
                    <button
                      className="btn btn-xs"
                      onClick={() => {
                        setEditingKey(key);
                        setAliasDraft(aliases[key] || aliases[d.serial] || "");
                      }}
                    >
                      备注
                    </button>
                    {online && (
                      <button className="btn btn-xs" onClick={() => onFocusDevice(d.serial)}>
                        主控
                      </button>
                    )}
                    {online && d.transport === "usb" && (
                      <button
                        className="btn btn-xs"
                        title="一键切换为无线 Wi-Fi ADB（断网自动切回 USB）"
                        onClick={() => onEnableWifi(d.serial)}
                      >
                        转Wi-Fi
                      </button>
                    )}
                    {online && d.transport === "wifi" && d.usbSerial && (
                      <button
                        className="btn btn-xs"
                        title="切换回 USB 通道"
                        onClick={() => onSwitchToUsb(d.serial)}
                      >
                        切回USB
                      </button>
                    )}
                    {sortMode === "custom" && (
                      <>
                        <button
                          className="btn btn-xs"
                          title="上移一位"
                          disabled={idx === 0}
                          onClick={() => onMoveDevice(key, "up")}
                        >
                          ↑
                        </button>
                        <button
                          className="btn btn-xs"
                          title="下移一位"
                          disabled={idx === visibleDevices.length - 1}
                          onClick={() => onMoveDevice(key, "down")}
                        >
                          ↓
                        </button>
                      </>
                    )}
                    {activeGroupId !== "all" && activeGroupId !== "ungrouped" && (
                      <button
                        className="btn btn-xs btn-danger"
                        title="从当前分组移除此设备"
                        onClick={() => onRemoveFromActiveGroup(key)}
                      >
                        移出
                      </button>
                    )}
                  </div>
                </div>
              </div>
            );
          })
        )}
      </div>
    </aside>
  );
};
