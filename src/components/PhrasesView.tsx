import React, { useState } from "react";
import { apiCall, copyToHostClipboard, readHostClipboard } from "../lib/ipc";
import type { AppSettings, DeviceInfo, PhraseGroup } from "../types";

interface ClipboardLog {
  time: string;
  source: string;
  text: string;
}

interface PhrasesViewProps {
  devices: DeviceInfo[];
  selectedSerials: Set<string>;
  phraseGroups: PhraseGroup[];
  clipboardLogs: ClipboardLog[];
  settings: AppSettings;
  onSavePhrases: (groups: PhraseGroup[]) => void;
  onUpdateSettings: (patch: Partial<AppSettings>) => void;
  onToast: (msg: string, level?: "info" | "ok" | "error") => void;
}

export const PhrasesView: React.FC<PhrasesViewProps> = ({
  devices,
  selectedSerials,
  phraseGroups,
  clipboardLogs,
  settings,
  onSavePhrases,
  onUpdateSettings,
  onToast,
}) => {
  const [activeGroupId, setActiveGroupId] = useState<string>(phraseGroups[0]?.id || "");
  const [newGroupName, setNewGroupName] = useState("");
  const [title, setTitle] = useState("");
  const [content, setContent] = useState("");
  const [importText, setImportText] = useState("");
  const [showImport, setShowImport] = useState(false);

  const onlineSerials = devices.filter((d) => d.state === "device").map((d) => d.serial);
  const targets =
    selectedSerials.size > 0
      ? onlineSerials.filter((s) => selectedSerials.has(s))
      : onlineSerials;

  const activeGroup =
    phraseGroups.find((g) => g.id === activeGroupId) || phraseGroups[0] || null;

  const sendText = async (text: string, paste = true) => {
    if (targets.length === 0) {
      onToast("请先连接至少一台在线设备", "error");
      return;
    }
    try {
      await apiCall(
        paste
          ? { action: "Text", devices: targets, text }
          : { action: "SetClipboard", devices: targets, text, paste: false }
      );
      onToast(`${paste ? "已输入" : "已写入剪贴板"}到 ${targets.length} 台设备`, "ok");
    } catch (e) {
      onToast(`发送失败: ${String(e)}`, "error");
    }
  };

  const addGroup = () => {
    const name = newGroupName.trim();
    if (!name) return;
    const g: PhraseGroup = { id: `grp-${Date.now()}`, name, items: [] };
    onSavePhrases([...phraseGroups, g]);
    setActiveGroupId(g.id);
    setNewGroupName("");
  };

  const deleteGroup = (id: string) => {
    const next = phraseGroups.filter((g) => g.id !== id);
    onSavePhrases(next);
    if (activeGroupId === id) {
      setActiveGroupId(next[0]?.id || "");
    }
  };

  const addPhrase = () => {
    if (!activeGroup || !content.trim()) return;
    const item = {
      id: `p-${Date.now()}`,
      title: title.trim() || content.trim().slice(0, 14),
      content: content.trim(),
    };
    const next = phraseGroups.map((g) =>
      g.id === activeGroup.id ? { ...g, items: [...g.items, item] } : g
    );
    onSavePhrases(next);
    setTitle("");
    setContent("");
  };

  const deletePhrase = (groupId: string, itemId: string) => {
    const next = phraseGroups.map((g) =>
      g.id === groupId ? { ...g, items: g.items.filter((i) => i.id !== itemId) } : g
    );
    onSavePhrases(next);
  };

  const handleExport = async () => {
    await copyToHostClipboard(JSON.stringify(phraseGroups, null, 2));
    onToast("话术库 JSON 已复制到剪贴板", "ok");
  };

  const handleImport = () => {
    try {
      const parsed = JSON.parse(importText) as PhraseGroup[];
      if (!Array.isArray(parsed)) throw new Error("格式必须为数组");
      onSavePhrases(parsed);
      setActiveGroupId(parsed[0]?.id || "");
      setShowImport(false);
      setImportText("");
      onToast("话术库导入成功", "ok");
    } catch (e) {
      onToast(`导入失败: ${String(e)}`, "error");
    }
  };

  return (
    <div className="workspace">
      <div className="toolbar">
        <span className="pill ok">发送目标：{targets.length} 台设备</span>
        <label className="row" style={{ fontSize: 12, color: "var(--text-dim)", cursor: "pointer" }}>
          <input
            type="checkbox"
            checked={settings.autoClipboardSync}
            onChange={(e) => onUpdateSettings({ autoClipboardSync: e.target.checked })}
          />
          自动同步手机剪贴板到电脑
        </label>
        <div style={{ flex: 1 }} />
        <button
          className="btn btn-sm"
          onClick={async () => {
            const text = await readHostClipboard();
            if (!text) return onToast("电脑剪贴板为空", "error");
            await sendText(text, false);
          }}
        >
          📋 推送电脑剪贴板到手机
        </button>
        <button
          className="btn btn-sm btn-primary"
          onClick={async () => {
            const text = await readHostClipboard();
            if (!text) return onToast("电脑剪贴板为空", "error");
            await sendText(text, true);
          }}
        >
          ⚡ 电脑剪贴板一键粘贴输入
        </button>
        <button className="btn btn-sm" onClick={handleExport}>
          导出 JSON
        </button>
        <button className="btn btn-sm" onClick={() => setShowImport((v) => !v)}>
          导入 JSON
        </button>
      </div>

      <div className="page-scroll">
        {showImport && (
          <div className="panel-card" style={{ marginBottom: 14 }}>
            <h3>导入话术 JSON</h3>
            <textarea
              className="textarea mono"
              placeholder='[{"id":"g1","name":"话术组","items":[{"id":"1","title":"标题","content":"正文"}]}]'
              value={importText}
              onChange={(e) => setImportText(e.target.value)}
            />
            <div className="row">
              <button className="btn btn-sm btn-primary" onClick={handleImport}>
                确认覆盖导入
              </button>
              <button className="btn btn-sm" onClick={() => setShowImport(false)}>
                取消
              </button>
            </div>
          </div>
        )}

        <div className="cards-grid">
          {/* Phrase Library */}
          <div className="panel-card" style={{ gridColumn: "span 1" }}>
            <h3>💬 话术分组管理</h3>
            <div className="group-chips">
              {phraseGroups.map((g) => (
                <span
                  key={g.id}
                  className={`chip ${activeGroup?.id === g.id ? "active" : ""}`}
                  onClick={() => setActiveGroupId(g.id)}
                >
                  {g.name} ({g.items.length})
                  <span
                    style={{ opacity: 0.6 }}
                    onClick={(e) => {
                      e.stopPropagation();
                      deleteGroup(g.id);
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
                placeholder="新增话术分组名称"
                value={newGroupName}
                onChange={(e) => setNewGroupName(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && addGroup()}
              />
              <button className="btn btn-sm" onClick={addGroup}>
                添加分组
              </button>
            </div>

            {activeGroup && (
              <>
                <div style={{ borderTop: "1px solid var(--border)", paddingTop: 10 }} className="col">
                  <input
                    className="input"
                    placeholder="话术标题（可选）"
                    value={title}
                    onChange={(e) => setTitle(e.target.value)}
                  />
                  <textarea
                    className="textarea"
                    placeholder="输入话术正文（支持中文、换行、Emoji，发送时自动通过剪贴板通道注入）"
                    value={content}
                    onChange={(e) => setContent(e.target.value)}
                  />
                  <button className="btn btn-sm btn-primary" onClick={addPhrase}>
                    + 保存到「{activeGroup.name}」
                  </button>
                </div>

                <div className="col" style={{ marginTop: 6 }}>
                  {activeGroup.items.length === 0 ? (
                    <div style={{ color: "var(--text-muted)", fontSize: 12 }}>当前分组暂无话术</div>
                  ) : (
                    activeGroup.items.map((item) => (
                      <div key={item.id} className="step-row">
                        <div className="row-between">
                          <strong>{item.title}</strong>
                          <div className="row" style={{ gap: 4 }}>
                            <button
                              className="btn btn-xs btn-primary"
                              onClick={() => sendText(item.content, true)}
                            >
                              一键发送
                            </button>
                            <button
                              className="btn btn-xs"
                              onClick={() => sendText(item.content, false)}
                            >
                              仅写入剪贴板
                            </button>
                            <button
                              className="btn btn-xs btn-danger"
                              onClick={() => deletePhrase(activeGroup.id, item.id)}
                            >
                              删除
                            </button>
                          </div>
                        </div>
                        <div style={{ fontSize: 12, color: "var(--text-dim)", whiteSpace: "pre-wrap" }}>
                          {item.content}
                        </div>
                      </div>
                    ))
                  )}
                </div>
              </>
            )}
          </div>

          {/* Clipboard Sync Feed */}
          <div className="panel-card">
            <h3>📋 剪贴板同步记录（手机 → 电脑）</h3>
            <div style={{ fontSize: 12, color: "var(--text-dim)" }}>
              主控大窗运行时，手机端复制的内容会自动实时推送到此列表；开启上方开关后会同步写入电脑系统剪贴板。
            </div>
            <div className="col" style={{ maxHeight: 460, overflowY: "auto" }}>
              {clipboardLogs.length === 0 ? (
                <div style={{ padding: 20, textAlign: "center", color: "var(--text-muted)" }}>
                  暂无手机端复制记录
                </div>
              ) : (
                clipboardLogs.map((log, i) => (
                  <div key={i} className="step-row">
                    <div className="row-between" style={{ fontSize: 11.5, color: "var(--text-dim)" }}>
                      <span className="mono">{log.source}</span>
                      <span>{log.time}</span>
                    </div>
                    <div style={{ fontSize: 12.5, whiteSpace: "pre-wrap", wordBreak: "break-word" }}>
                      {log.text}
                    </div>
                    <div className="row" style={{ gap: 4 }}>
                      <button
                        className="btn btn-xs"
                        onClick={async () => {
                          await copyToHostClipboard(log.text);
                          onToast("已复制到电脑剪贴板", "ok");
                        }}
                      >
                        复制到电脑
                      </button>
                      <button
                        className="btn btn-xs btn-primary"
                        onClick={() => sendText(log.text, true)}
                      >
                        群发给已选手机
                      </button>
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
