import React, { useMemo, useState } from "react";
import type { DeviceGroup, DeviceInfo, MirrorState } from "../types";

interface SidebarProps {
  devices: DeviceInfo[];
  mirrorStates: Record<string, MirrorState>;
  aliases: Record<string, string>;
  groups: DeviceGroup[];
  selectedSerials: Set<string>;
  focusedSerial: string | null;
  activeGroupId: string;
  onSelectGroup: (id: string) => void;
  onToggleSelect: (serial: string) => void;
  onSelectMany: (serials: string[]) => void;
  onFocusDevice: (serial: string) => void;
  onRenameDevice: (serial: string, alias: string) => void;
  onCreateGroup: (name: string, serials: string[]) => void;
  onDeleteGroup: (id: string) => void;
  onAssignToGroup: (groupId: string, serials: string[]) => void;
  onEnableWifi: (serial: string) => void;
  onSwitchToUsb: (serial: string) => void;
  onOpenKeyModal: () => void;
}

export const Sidebar: React.FC<SidebarProps> = ({
  devices,
  mirrorStates,
  aliases,
  groups,
  selectedSerials,
  focusedSerial,
  activeGroupId,
  onSelectGroup,
  onToggleSelect,
  onSelectMany,
  onFocusDevice,
  onRenameDevice,
  onCreateGroup,
  onDeleteGroup,
  onAssignToGroup,
  onEnableWifi,
  onSwitchToUsb,
  onOpenKeyModal,
}) => {
  const [search, setSearch] = useState("");
  const [transportFilter, setTransportFilter] = useState<"all" | "usb" | "wifi">("all");
  const [newGroupName, setNewGroupName] = useState("");
  const [editingSerial, setEditingSerial] = useState<string | null>(null);
  const [aliasDraft, setAliasDraft] = useState("");

  const filteredDevices = useMemo(() => {
    const grp = groups.find((g) => g.id === activeGroupId);
    const q = search.trim().toLowerCase();
    return devices.filter((d) => {
      if (grp && !grp.serials.includes(d.serial)) return false;
      if (transportFilter !== "all" && d.transport !== transportFilter) return false;
      if (!q) return true;
      const alias = (aliases[d.serial] || "").toLowerCase();
      return (
        d.serial.toLowerCase().includes(q) ||
        d.model.toLowerCase().includes(q) ||
        alias.includes(q)
      );
    });
  }, [devices, groups, activeGroupId, transportFilter, search, aliases]);

  const onlineFiltered = filteredDevices.filter((d) => d.state === "device").map((d) => d.serial);

  const handleAddGroup = () => {
    const name = newGroupName.trim();
    if (!name) return;
    onCreateGroup(name, Array.from(selectedSerials));
    setNewGroupName("");
  };

  return (
    <aside className="sidebar">
      {/* Device Groups */}
      <div className="sidebar-section">
        <div className="sidebar-title">
          <span>设备分组</span>
          <span>{groups.length} 组</span>
        </div>
        <div className="group-chips" style={{ marginBottom: 8 }}>
          <button
            className={`chip ${activeGroupId === "all" ? "active" : ""}`}
            onClick={() => onSelectGroup("all")}
          >
            全部 ({devices.length})
          </button>
          {groups.map((g) => (
            <span
              key={g.id}
              className={`chip ${activeGroupId === g.id ? "active" : ""}`}
              onClick={() => onSelectGroup(g.id)}
            >
              {g.name} ({g.serials.length})
              <span
                title="删除分组"
                style={{ opacity: 0.6, marginLeft: 2 }}
                onClick={(e) => {
                  e.stopPropagation();
                  onDeleteGroup(g.id);
                }}
              >
                ×
              </span>
            </span>
          ))}
        </div>
        <div className="row">
          <input
            className="input"
            placeholder="新建分组（默认含已选设备）"
            value={newGroupName}
            onChange={(e) => setNewGroupName(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && handleAddGroup()}
          />
          <button className="btn btn-sm" onClick={handleAddGroup}>
            +
          </button>
        </div>
        {activeGroupId !== "all" && selectedSerials.size > 0 && (
          <button
            className="btn btn-xs"
            style={{ marginTop: 6, width: "100%" }}
            onClick={() => onAssignToGroup(activeGroupId, Array.from(selectedSerials))}
          >
            将当前勾选的 {selectedSerials.size} 台设备保存到此分组
          </button>
        )}
      </div>

      {/* Filter & Selection */}
      <div className="sidebar-section">
        <input
          className="input"
          placeholder="搜索设备编号 / 备注 / 型号..."
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          style={{ marginBottom: 7 }}
        />
        <div className="row-between" style={{ marginBottom: 6 }}>
          <div className="row" style={{ gap: 4 }}>
            {(["all", "usb", "wifi"] as const).map((t) => (
              <button
                key={t}
                className={`btn btn-xs ${transportFilter === t ? "btn-primary" : ""}`}
                onClick={() => setTransportFilter(t)}
              >
                {t === "all" ? "全部" : t.toUpperCase()}
              </button>
            ))}
          </div>
          <span style={{ fontSize: 11.5, color: "var(--text-dim)" }}>
            已选 {selectedSerials.size}
          </span>
        </div>
        <div className="row" style={{ gap: 4 }}>
          <button
            className="btn btn-xs"
            style={{ flex: 1 }}
            onClick={() => onSelectMany(onlineFiltered)}
          >
            全选在线
          </button>
          <button
            className="btn btn-xs"
            style={{ flex: 1 }}
            onClick={() => {
              const inverted = onlineFiltered.filter((s) => !selectedSerials.has(s));
              onSelectMany(inverted);
            }}
          >
            反选
          </button>
          <button className="btn btn-xs" style={{ flex: 1 }} onClick={() => onSelectMany([])}>
            清空
          </button>
        </div>
      </div>

      {/* Device List */}
      <div className="device-list">
        {devices.some((d) => d.state === "unauthorized") && (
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
            🔑 检测到 {devices.filter((d) => d.state === "unauthorized").length} 台未授权设备，点击导入主板机密钥
          </button>
        )}
        {filteredDevices.length === 0 ? (
          <div style={{ padding: 20, textAlign: "center", color: "var(--text-muted)", fontSize: 12 }}>
            暂无匹配设备<br />请通过 USB 连接并开启“USB 调试”，或在“批量运维”中扫描局域网 Wi-Fi 设备
          </div>
        ) : (
          filteredDevices.map((d, idx) => {
            const selected = selectedSerials.has(d.serial);
            const focused = focusedSerial === d.serial;
            const ms = mirrorStates[d.serial];
            const online = d.state === "device";
            const aliasKey = d.hardwareSerial || d.serial;
            const displayName = aliases[aliasKey] || aliases[d.serial] || d.model || d.serial;
            const isEditing = editingSerial === d.serial;

            return (
              <div
                key={d.hardwareSerial || d.serial}
                className={`device-row ${selected ? "selected" : ""} ${focused ? "focused" : ""}`}
                onDoubleClick={() => online && onFocusDevice(d.serial)}
              >
                <input
                  type="checkbox"
                  checked={selected}
                  disabled={!online}
                  onChange={() => onToggleSelect(d.serial)}
                  style={{ marginTop: 3, cursor: "pointer" }}
                />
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
                          onRenameDevice(aliasKey, aliasDraft.trim());
                          setEditingSerial(null);
                        }}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            onRenameDevice(aliasKey, aliasDraft.trim());
                            setEditingSerial(null);
                          } else if (e.key === "Escape") {
                            setEditingSerial(null);
                          }
                        }}
                      />
                    ) : (
                      <span
                        className="device-name-text"
                        title={`${displayName} (${d.serial}) - 点击主控，双击放大`}
                        style={{ cursor: "pointer" }}
                        onClick={() => online && onFocusDevice(d.serial)}
                      >
                        {displayName}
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
                    {ms?.state === "running" && (
                      <span className={`tag ${ms.profile === "main" ? "main" : ""}`}>
                        {ms.profile === "main" ? "主控HD" : "投屏中"}
                      </span>
                    )}
                    {!online && <span className="tag">{d.state}</span>}
                    {d.battery !== undefined && d.battery >= 0 && <span>{d.battery}%</span>}
                    {d.android && <span>A{d.android}</span>}
                  </div>
                  <div className="row" style={{ marginTop: 5, gap: 4 }}>
                    <button
                      className="btn btn-xs"
                      onClick={() => {
                        setEditingSerial(d.serial);
                        setAliasDraft(aliases[aliasKey] || aliases[d.serial] || "");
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
