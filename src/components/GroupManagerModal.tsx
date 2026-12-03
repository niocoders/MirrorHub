import React, { useEffect, useMemo, useState } from "react";
import {
  deviceDisplayName,
  deviceKey,
  deviceMatchesGroup,
  GROUP_COLORS,
  moveKeyInOrder,
} from "../lib/deviceUtils";
import type { DeviceGroup, DeviceInfo } from "../types";

interface GroupManagerModalProps {
  open: boolean;
  initialGroupId?: string | null;
  devices: DeviceInfo[];
  aliases: Record<string, string>;
  groups: DeviceGroup[];
  selectedSerials: Set<string>;
  onSaveGroups: (next: DeviceGroup[]) => void;
  onSelectGroup: (groupId: string) => void;
  onBatchRename: (updates: Record<string, string>) => void;
  onClose: () => void;
  onToast: (msg: string, level?: "info" | "ok" | "error") => void;
}

export const GroupManagerModal: React.FC<GroupManagerModalProps> = ({
  open,
  initialGroupId,
  devices,
  aliases,
  groups,
  selectedSerials,
  onSaveGroups,
  onSelectGroup,
  onBatchRename,
  onClose,
  onToast,
}) => {
  const [mode, setMode] = useState<"groups" | "rename">("groups");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [nameDraft, setNameDraft] = useState("");
  const [colorDraft, setColorDraft] = useState(GROUP_COLORS[0]);
  const [memberKeys, setMemberKeys] = useState<string[]>([]);
  const [deviceSearch, setDeviceSearch] = useState("");
  const [onlyUncheckedOrUngrouped, setOnlyUngrouped] = useState(false);

  // Batch auto-numbering state
  const [renamePrefix, setRenamePrefix] = useState("机位-");
  const [renameSuffix, setRenameSuffix] = useState("");
  const [renameStart, setRenameStart] = useState(1);
  const [renamePad, setRenamePad] = useState(2);
  const [renameScope, setRenameScope] = useState<"all" | "selected">("all");

  useEffect(() => {
    if (!open) return;
    setMode("groups");
    setDeviceSearch("");
    setOnlyUngrouped(false);
    const target =
      (initialGroupId && groups.find((g) => g.id === initialGroupId)) || groups[0] || null;
    if (target) {
      loadGroupIntoDraft(target);
    } else {
      startCreateNewGroup();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, initialGroupId]);

  const loadGroupIntoDraft = (g: DeviceGroup) => {
    setEditingId(g.id);
    setNameDraft(g.name);
    setColorDraft(g.color || GROUP_COLORS[0]);
    // Normalize known device IDs to stable hardware keys while preserving order & offline members
    const normalized: string[] = [];
    const seen = new Set<string>();
    for (const raw of g.serials) {
      const matched = devices.find(
        (d) =>
          deviceKey(d) === raw ||
          d.serial === raw ||
          d.usbSerial === raw ||
          d.wifiSerial === raw
      );
      const k = matched ? deviceKey(matched) : raw;
      if (!seen.has(k)) {
        seen.add(k);
        normalized.push(k);
      }
    }
    setMemberKeys(normalized);
  };

  const startCreateNewGroup = () => {
    setEditingId("__new__");
    setNameDraft(`分组 ${groups.length + 1}`);
    setColorDraft(GROUP_COLORS[groups.length % GROUP_COLORS.length]);
    const preselected = devices
      .filter((d) => selectedSerials.has(d.serial))
      .map((d) => deviceKey(d));
    setMemberKeys(Array.from(new Set(preselected)));
  };

  const ungroupedKeySet = useMemo(() => {
    const otherGroups = groups.filter((g) => g.id !== editingId);
    const set = new Set<string>();
    for (const d of devices) {
      if (!otherGroups.some((g) => deviceMatchesGroup(d, g))) {
        set.add(deviceKey(d));
      }
    }
    return set;
  }, [devices, groups, editingId]);

  const memberSet = useMemo(() => new Set(memberKeys), [memberKeys]);

  const filteredDevices = useMemo(() => {
    const q = deviceSearch.trim().toLowerCase();
    const list = devices.filter((d) => {
      const k = deviceKey(d);
      if (onlyUncheckedOrUngrouped && !ungroupedKeySet.has(k) && !memberSet.has(k)) {
        return false;
      }
      if (!q) return true;
      const name = deviceDisplayName(d, aliases).toLowerCase();
      return (
        name.includes(q) ||
        d.serial.toLowerCase().includes(q) ||
        (d.hardwareSerial || "").toLowerCase().includes(q) ||
        d.model.toLowerCase().includes(q) ||
        (d.wlanIp || "").toLowerCase().includes(q)
      );
    });
    // Put current group members first (in exact member order), then remaining devices
    const memberOrder = new Map(memberKeys.map((k, i) => [k, i]));
    return [...list].sort((a, b) => {
      const ia = memberOrder.has(deviceKey(a)) ? memberOrder.get(deviceKey(a))! : 1_000_000;
      const ib = memberOrder.has(deviceKey(b)) ? memberOrder.get(deviceKey(b))! : 1_000_000;
      return ia - ib;
    });
  }, [devices, aliases, deviceSearch, onlyUncheckedOrUngrouped, ungroupedKeySet, memberKeys, memberSet]);

  const renameTargets = useMemo(() => {
    if (renameScope === "selected" && selectedSerials.size > 0) {
      return devices.filter((d) => selectedSerials.has(d.serial));
    }
    return devices;
  }, [devices, renameScope, selectedSerials]);

  if (!open) return null;

  const toggleMember = (key: string) => {
    setMemberKeys((prev) =>
      prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key]
    );
  };

  const handleSaveCurrentGroup = (switchAfter = false) => {
    const name = nameDraft.trim();
    if (!name) {
      onToast("请填写分组名称", "error");
      return;
    }
    const cleanMembers = Array.from(new Set(memberKeys));
    if (editingId === "__new__" || !editingId) {
      const created: DeviceGroup = {
        id: `g-${Date.now()}`,
        name,
        color: colorDraft,
        serials: cleanMembers,
      };
      onSaveGroups([...groups, created]);
      setEditingId(created.id);
      onToast(`已创建分组「${name}」（${cleanMembers.length} 台）`, "ok");
      if (switchAfter) {
        onSelectGroup(created.id);
        onClose();
      }
    } else {
      const next = groups.map((g) =>
        g.id === editingId ? { ...g, name, color: colorDraft, serials: cleanMembers } : g
      );
      onSaveGroups(next);
      onToast(`已保存分组「${name}」（${cleanMembers.length} 台）`, "ok");
      if (switchAfter) {
        onSelectGroup(editingId);
        onClose();
      }
    }
  };

  const handleDeleteGroup = (id: string) => {
    const g = groups.find((x) => x.id === id);
    const next = groups.filter((x) => x.id !== id);
    onSaveGroups(next);
    if (editingId === id) {
      if (next[0]) loadGroupIntoDraft(next[0]);
      else startCreateNewGroup();
    }
    if (g) onToast(`已删除分组「${g.name}」`, "info");
  };

  const handleMoveGroup = (idx: number, dir: -1 | 1) => {
    const target = idx + dir;
    if (target < 0 || target >= groups.length) return;
    const copy = [...groups];
    const [item] = copy.splice(idx, 1);
    copy.splice(target, 0, item);
    onSaveGroups(copy);
  };

  const handleApplyBatchRename = () => {
    if (renameTargets.length === 0) {
      onToast("没有可编号的设备", "error");
      return;
    }
    const updates: Record<string, string> = {};
    renameTargets.forEach((d, idx) => {
      const num = String(renameStart + idx).padStart(renamePad, "0");
      updates[deviceKey(d)] = `${renamePrefix}${num}${renameSuffix}`;
    });
    onBatchRename(updates);
    onToast(`已按当前顺序为 ${renameTargets.length} 台设备写入编号备注`, "ok");
    onClose();
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal-dialog"
        style={{ width: "min(920px, 95vw)" }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <div className="row" style={{ gap: 10 }}>
            <strong style={{ fontSize: 15 }}>🗂️ 分组管理 & 批量编号</strong>
            <div className="nav-tabs" style={{ padding: 2 }}>
              <button
                className={`nav-tab ${mode === "groups" ? "active" : ""}`}
                style={{ padding: "4px 10px", fontSize: 12 }}
                onClick={() => setMode("groups")}
              >
                分组与成员 ({groups.length})
              </button>
              <button
                className={`nav-tab ${mode === "rename" ? "active" : ""}`}
                style={{ padding: "4px 10px", fontSize: 12 }}
                onClick={() => setMode("rename")}
              >
                🏷️ 按序批量编号
              </button>
            </div>
          </div>
          <button className="btn btn-sm" onClick={onClose}>
            关闭
          </button>
        </div>

        {mode === "groups" ? (
          <div className="modal-body" style={{ padding: 0 }}>
            <div style={{ display: "grid", gridTemplateColumns: "250px 1fr", minHeight: 460, maxHeight: "72vh" }}>
              {/* Left: Group List */}
              <div
                style={{
                  borderRight: "1px solid var(--border)",
                  padding: 12,
                  display: "flex",
                  flexDirection: "column",
                  gap: 8,
                  overflowY: "auto",
                  background: "var(--bg-panel)",
                }}
              >
                <button className="btn btn-primary btn-sm" onClick={startCreateNewGroup}>
                  + 新建分组
                </button>

                {groups.length === 0 ? (
                  <div style={{ padding: "18px 8px", textAlign: "center", color: "var(--text-muted)", fontSize: 12 }}>
                    还没有分组，在右侧填写名称并勾选设备即可创建。
                  </div>
                ) : (
                  <div className="col" style={{ gap: 5 }}>
                    {groups.map((g, idx) => {
                      const onlineInGroup = devices.filter(
                        (d) => d.state === "device" && deviceMatchesGroup(d, g)
                      ).length;
                      const active = editingId === g.id;
                      return (
                        <div
                          key={g.id}
                          className={`device-row ${active ? "selected" : ""}`}
                          style={{ cursor: "pointer", padding: "7px 8px", alignItems: "center" }}
                          onClick={() => loadGroupIntoDraft(g)}
                        >
                          <span
                            className="group-color-dot"
                            style={{ background: g.color || GROUP_COLORS[0] }}
                          />
                          <div style={{ flex: 1, minWidth: 0 }}>
                            <div
                              style={{
                                fontWeight: 600,
                                fontSize: 12.5,
                                overflow: "hidden",
                                textOverflow: "ellipsis",
                                whiteSpace: "nowrap",
                              }}
                            >
                              {g.name}
                            </div>
                            <div style={{ fontSize: 11, color: "var(--text-dim)" }}>
                              在线 {onlineInGroup} / 共 {g.serials.length} 台
                            </div>
                          </div>
                          <div className="row" style={{ gap: 2 }} onClick={(e) => e.stopPropagation()}>
                            <button
                              className="btn btn-xs"
                              title="上移分组"
                              disabled={idx === 0}
                              onClick={() => handleMoveGroup(idx, -1)}
                            >
                              ↑
                            </button>
                            <button
                              className="btn btn-xs"
                              title="下移分组"
                              disabled={idx === groups.length - 1}
                              onClick={() => handleMoveGroup(idx, 1)}
                            >
                              ↓
                            </button>
                            <button
                              className="btn btn-xs btn-danger"
                              title="删除分组"
                              onClick={() => handleDeleteGroup(g.id)}
                            >
                              ×
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Right: Group Editor */}
              <div
                style={{
                  padding: 14,
                  display: "flex",
                  flexDirection: "column",
                  gap: 10,
                  overflow: "hidden",
                }}
              >
                <div className="row" style={{ gap: 10, flexWrap: "wrap" }}>
                  <label className="col" style={{ flex: 1, minWidth: 180 }}>
                    <span style={{ fontSize: 11.5, color: "var(--text-dim)" }}>
                      {editingId === "__new__" ? "新建分组名称" : "分组名称"}
                    </span>
                    <input
                      className="input"
                      placeholder="例如：运营A组 / 测试机 / 1号货架"
                      value={nameDraft}
                      onChange={(e) => setNameDraft(e.target.value)}
                      onKeyDown={(e) => e.key === "Enter" && handleSaveCurrentGroup(false)}
                    />
                  </label>
                  <div className="col">
                    <span style={{ fontSize: 11.5, color: "var(--text-dim)" }}>标签颜色</span>
                    <div className="row" style={{ gap: 6, height: 31 }}>
                      {GROUP_COLORS.map((c) => (
                        <button
                          key={c}
                          type="button"
                          title={c}
                          onClick={() => setColorDraft(c)}
                          style={{
                            width: 20,
                            height: 20,
                            borderRadius: "50%",
                            background: c,
                            border: colorDraft === c ? "2px solid #fff" : "2px solid transparent",
                            boxShadow: colorDraft === c ? `0 0 0 2px ${c}` : "none",
                            cursor: "pointer",
                            padding: 0,
                          }}
                        />
                      ))}
                    </div>
                  </div>
                </div>

                {/* Member toolbar */}
                <div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
                  <input
                    className="input"
                    style={{ flex: 1, minWidth: 160 }}
                    placeholder="搜索设备备注 / 型号 / 序列号 / IP..."
                    value={deviceSearch}
                    onChange={(e) => setDeviceSearch(e.target.value)}
                  />
                  <label
                    className="row"
                    style={{ fontSize: 12, color: "var(--text-dim)", cursor: "pointer" }}
                  >
                    <input
                      type="checkbox"
                      checked={onlyUncheckedOrUngrouped}
                      onChange={(e) => setOnlyUngrouped(e.target.checked)}
                    />
                    仅看未分组
                  </label>
                  <button
                    className="btn btn-xs"
                    disabled={selectedSerials.size === 0}
                    onClick={() => {
                      const keys = devices
                        .filter((d) => selectedSerials.has(d.serial))
                        .map((d) => deviceKey(d));
                      setMemberKeys((prev) => Array.from(new Set([...prev, ...keys])));
                    }}
                  >
                    + 导入当前勾选 ({selectedSerials.size})
                  </button>
                  <button
                    className="btn btn-xs"
                    onClick={() =>
                      setMemberKeys(
                        Array.from(new Set([...memberKeys, ...filteredDevices.map((d) => deviceKey(d))]))
                      )
                    }
                  >
                    全选列表
                  </button>
                  <button className="btn btn-xs" onClick={() => setMemberKeys([])}>
                    清空
                  </button>
                </div>

                <div style={{ fontSize: 11.5, color: "var(--text-dim)" }}>
                  已选成员 <b>{memberKeys.length}</b> 台（已勾选的成员排在前方，可用 ↑ / ↓ 调整组内自定义顺序；切换 USB/Wi-Fi 不会丢失分组）
                </div>

                {/* Checklist with ordering */}
                <div
                  style={{
                    flex: 1,
                    minHeight: 180,
                    overflowY: "auto",
                    border: "1px solid var(--border)",
                    borderRadius: "var(--radius-sm)",
                    padding: 6,
                    background: "var(--bg-input)",
                    display: "flex",
                    flexDirection: "column",
                    gap: 4,
                  }}
                >
                  {filteredDevices.length === 0 ? (
                    <div style={{ padding: 24, textAlign: "center", color: "var(--text-muted)", fontSize: 12 }}>
                      没有匹配的在线/已发现设备
                    </div>
                  ) : (
                    filteredDevices.map((d) => {
                      const k = deviceKey(d);
                      const checked = memberSet.has(k);
                      const orderIdx = checked ? memberKeys.indexOf(k) : -1;
                      const name = deviceDisplayName(d, aliases);
                      return (
                        <div
                          key={k}
                          className={`device-row ${checked ? "selected" : ""}`}
                          style={{ padding: "6px 8px", alignItems: "center", cursor: "pointer" }}
                          onClick={() => toggleMember(k)}
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => {}}
                            style={{ cursor: "pointer" }}
                          />
                          <span className="mono" style={{ fontSize: 11, color: "var(--text-muted)", minWidth: 26 }}>
                            {checked ? `#${orderIdx + 1}` : "--"}
                          </span>
                          <span className={`tag ${d.transport}`}>{d.transport.toUpperCase()}</span>
                          <span style={{ fontWeight: 600, fontSize: 12.5 }}>{name}</span>
                          <span className="mono" style={{ fontSize: 11, color: "var(--text-dim)", flex: 1 }}>
                            {d.serial}
                          </span>
                          {checked && (
                            <div className="row" style={{ gap: 2 }} onClick={(e) => e.stopPropagation()}>
                              <button
                                className="btn btn-xs"
                                title="组内置顶"
                                disabled={orderIdx === 0}
                                onClick={() => setMemberKeys((prev) => moveKeyInOrder(prev, k, "top"))}
                              >
                                ⤒
                              </button>
                              <button
                                className="btn btn-xs"
                                title="组内上移"
                                disabled={orderIdx === 0}
                                onClick={() => setMemberKeys((prev) => moveKeyInOrder(prev, k, "up"))}
                              >
                                ↑
                              </button>
                              <button
                                className="btn btn-xs"
                                title="组内下移"
                                disabled={orderIdx === memberKeys.length - 1}
                                onClick={() => setMemberKeys((prev) => moveKeyInOrder(prev, k, "down"))}
                              >
                                ↓
                              </button>
                            </div>
                          )}
                        </div>
                      );
                    })
                  )}
                </div>

                <div className="row-between" style={{ paddingTop: 4 }}>
                  <span style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                    提示：点击左侧任意分组后，投屏墙 / 代理 / 定位 / 批量运维都会仅展示该分组设备。
                  </span>
                  <div className="row" style={{ gap: 8 }}>
                    <button className="btn btn-sm" onClick={() => handleSaveCurrentGroup(false)}>
                      💾 仅保存
                    </button>
                    <button className="btn btn-primary btn-sm" onClick={() => handleSaveCurrentGroup(true)}>
                      ✓ 保存并查看此分组
                    </button>
                  </div>
                </div>
              </div>
            </div>
          </div>
        ) : (
          /* Batch Auto-Numbering Tab */
          <div className="modal-body">
            <div style={{ fontSize: 12.5, color: "var(--text-dim)", lineHeight: 1.6 }}>
              适合主板机同型号批量区分：严格按照你当前的<b>自定义顺序</b>，一键为设备批量生成「机位-01、机位-02…」备注名称（按硬件序列号绑定，切换 USB / Wi-Fi 备注不丢失）。
            </div>

            <div className="row" style={{ gap: 10, flexWrap: "wrap" }}>
              <label className="col" style={{ flex: 1, minWidth: 140 }}>
                <span style={{ fontSize: 11.5, color: "var(--text-dim)" }}>前缀</span>
                <input
                  className="input"
                  value={renamePrefix}
                  onChange={(e) => setRenamePrefix(e.target.value)}
                  placeholder="例如：机位- 或 A组-"
                />
              </label>
              <label className="col" style={{ width: 90 }}>
                <span style={{ fontSize: 11.5, color: "var(--text-dim)" }}>起始编号</span>
                <input
                  type="number"
                  className="input"
                  min={0}
                  value={renameStart}
                  onChange={(e) => setRenameStart(Number(e.target.value) || 0)}
                />
              </label>
              <label className="col" style={{ width: 90 }}>
                <span style={{ fontSize: 11.5, color: "var(--text-dim)" }}>补零位数</span>
                <select
                  className="select"
                  value={renamePad}
                  onChange={(e) => setRenamePad(Number(e.target.value))}
                >
                  <option value={1}>不补零 (1)</option>
                  <option value={2}>2 位 (01)</option>
                  <option value={3}>3 位 (001)</option>
                </select>
              </label>
              <label className="col" style={{ flex: 1, minWidth: 120 }}>
                <span style={{ fontSize: 11.5, color: "var(--text-dim)" }}>后缀（可选）</span>
                <input
                  className="input"
                  value={renameSuffix}
                  onChange={(e) => setRenameSuffix(e.target.value)}
                  placeholder="例如：号机"
                />
              </label>
            </div>

            <div className="row" style={{ gap: 14 }}>
              <label className="row" style={{ fontSize: 12, cursor: "pointer" }}>
                <input
                  type="radio"
                  checked={renameScope === "all"}
                  onChange={() => setRenameScope("all")}
                />
                当前视图全部设备 ({devices.length} 台)
              </label>
              <label className="row" style={{ fontSize: 12, cursor: "pointer" }}>
                <input
                  type="radio"
                  disabled={selectedSerials.size === 0}
                  checked={renameScope === "selected"}
                  onChange={() => setRenameScope("selected")}
                />
                仅已勾选设备 ({selectedSerials.size} 台)
              </label>
            </div>

            <div
              className="log-box mono"
              style={{ maxHeight: 210, fontSize: 11.5 }}
            >
              {renameTargets.length === 0
                ? "当前没有设备"
                : renameTargets
                    .slice(0, 30)
                    .map((d, idx) => {
                      const num = String(renameStart + idx).padStart(renamePad, "0");
                      return `#${idx + 1}  ${deviceDisplayName(d, aliases)} (${d.serial})  →  ${renamePrefix}${num}${renameSuffix}`;
                    })
                    .join("\n") +
                  (renameTargets.length > 30 ? `\n... 共 ${renameTargets.length} 台` : "")}
            </div>

            <div className="row-between">
              <span style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                预览无误后点击应用即可批量写入备注。
              </span>
              <button className="btn btn-primary btn-sm" onClick={handleApplyBatchRename}>
                ✓ 立即应用编号 ({renameTargets.length} 台)
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
