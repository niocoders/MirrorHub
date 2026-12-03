import React, { useCallback, useEffect, useState } from "react";
import {
  adbKeyBackup,
  adbKeyDeleteVendor,
  adbKeyExport,
  adbKeyImport,
  adbKeyOpenDir,
  adbKeyRestartAdb,
  adbKeyRestore,
  adbKeyStatus,
  pickDirectory,
  pickFiles,
} from "../lib/ipc";
import type { AdbKeyStatus } from "../types";

interface AdbKeyModalProps {
  open: boolean;
  unauthorizedCount: number;
  onClose: () => void;
  onToast: (msg: string, level?: "info" | "ok" | "error") => void;
}

export const AdbKeyModal: React.FC<AdbKeyModalProps> = ({
  open,
  unauthorizedCount,
  onClose,
  onToast,
}) => {
  const [status, setStatus] = useState<AdbKeyStatus | null>(null);
  const [mode, setMode] = useState<"replace" | "vendor">("replace");
  const [vendorName, setVendorName] = useState("");
  const [restartAdb, setRestartAdb] = useState(true);
  const [busy, setBusy] = useState(false);
  const [lastLog, setLastLog] = useState<string>("");

  const refresh = useCallback(async () => {
    try {
      const st = await adbKeyStatus();
      setStatus(st);
    } catch (e) {
      setLastLog(`读取密钥状态失败: ${String(e)}`);
    }
  }, []);

  useEffect(() => {
    if (open) {
      refresh();
    }
  }, [open, refresh]);

  if (!open) return null;

  const runImport = async (paths: string[]) => {
    if (paths.length === 0) return;
    setBusy(true);
    setLastLog("正在校验并导入主板机 ADB 密钥...");
    try {
      const res = await adbKeyImport({
        paths,
        mode,
        name: mode === "vendor" ? vendorName.trim() || undefined : undefined,
        restartAdb,
      });
      const lines = [
        `导入成功（${res.mode === "replace" ? "已覆盖电脑默认密钥" : "已加入多厂商共存库"}）`,
        `私钥位置：${res.importedKey}`,
        res.importedPub ? `公钥位置：${res.importedPub}` : "公钥：未附带 .pub，ADB 将自动使用私钥鉴权",
        res.backupPath ? `原密钥已自动备份到：${res.backupPath}` : "",
        res.restartedAdb ? "已自动重启 ADB 服务，主板机将在 2 秒内重新连接并自动授权。" : "请点击「重启 ADB 服务」使新密钥生效。",
      ].filter(Boolean);
      setLastLog(lines.join("\n"));
      setVendorName("");
      onToast("主板机密钥导入成功" + (res.restartedAdb ? "并已重启 ADB 生效" : ""), "ok");
      await refresh();
    } catch (e) {
      const msg = String(e);
      setLastLog(`导入失败：\n${msg}`);
      onToast(`导入失败: ${msg}`, "error");
    } finally {
      setBusy(false);
    }
  };

  const handlePickFiles = async () => {
    const files = await pickFiles("选择主板机密钥文件（adbkey，可同时多选 adbkey.pub）");
    if (files.length > 0) {
      await runImport(files);
    }
  };

  const handlePickFolder = async () => {
    const dir = await pickDirectory("选择包含 adbkey / adbkey.pub 的主板机密钥文件夹");
    if (dir) {
      await runImport([dir]);
    }
  };

  const handleRestore = async (path: string, label: string) => {
    setBusy(true);
    try {
      await adbKeyRestore(path, true);
      setLastLog(`已将「${label}」设为电脑默认 ADB 密钥（原密钥已自动备份）并重启了 ADB 服务。`);
      onToast(`已切换到密钥「${label}」`, "ok");
      await refresh();
    } catch (e) {
      onToast(`恢复失败: ${String(e)}`, "error");
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteVendor = async (name: string) => {
    setBusy(true);
    try {
      await adbKeyDeleteVendor(name, true);
      onToast(`已删除共存密钥「${name}」`, "ok");
      await refresh();
    } catch (e) {
      onToast(`删除失败: ${String(e)}`, "error");
    } finally {
      setBusy(false);
    }
  };

  const handleExport = async () => {
    const dir = await pickDirectory("选择导出当前电脑 ADB 密钥的目标文件夹");
    if (!dir) return;
    setBusy(true);
    try {
      const files = await adbKeyExport(dir);
      setLastLog(`已导出当前本机密钥：\n${files.join("\n")}`);
      onToast(`已导出 ${files.length} 个密钥文件`, "ok");
    } catch (e) {
      onToast(`导出失败: ${String(e)}`, "error");
    } finally {
      setBusy(false);
    }
  };

  const handleBackup = async () => {
    setBusy(true);
    try {
      const p = await adbKeyBackup("manual");
      if (p) {
        setLastLog(`已手动备份当前密钥到：\n${p}`);
        onToast("当前密钥已备份", "ok");
        await refresh();
      } else {
        onToast("当前电脑尚未生成 adbkey，无需备份", "info");
      }
    } catch (e) {
      onToast(`备份失败: ${String(e)}`, "error");
    } finally {
      setBusy(false);
    }
  };

  const handleRestartAdb = async () => {
    setBusy(true);
    try {
      await adbKeyRestartAdb();
      setLastLog("ADB 服务已重启（adb kill-server && adb start-server），正在重新扫描设备...");
      onToast("ADB 服务已重启", "ok");
    } catch (e) {
      onToast(`重启 ADB 失败: ${String(e)}`, "error");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-dialog" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <div className="row">
            <strong style={{ fontSize: 15 }}>🔑 主板机 ADB 密钥导入与管理</strong>
            {unauthorizedCount > 0 && (
              <span className="pill warn">当前有 {unauthorizedCount} 台未授权设备</span>
            )}
          </div>
          <button className="btn btn-xs" onClick={onClose}>
            关闭
          </button>
        </div>

        <div className="modal-body">
          {/* Import Section */}
          <div className="panel-card">
            <h3>📥 导入主板机密钥到本机电脑</h3>
            <div style={{ fontSize: 12, color: "var(--text-dim)", lineHeight: 1.6 }}>
              选择主板机厂商提供的 <code className="mono">adbkey</code>（及 <code className="mono">adbkey.pub</code>）文件或所在目录即可导入。若只选择 <code className="mono">adbkey</code>，程序会自动识别同目录下的 <code className="mono">adbkey.pub</code>。
            </div>

            <div className="col" style={{ gap: 6 }}>
              <label className="mode-option">
                <input
                  type="radio"
                  name="keyMode"
                  checked={mode === "replace"}
                  onChange={() => setMode("replace")}
                />
                <div>
                  <strong>覆盖电脑默认密钥（推荐，与来喜投屏一致）</strong>
                  <div style={{ fontSize: 11.5, color: "var(--text-dim)" }}>
                    写入 <code className="mono">{status?.androidDir || "~/.android"}</code>，覆盖前自动备份旧密钥；本机全部 ADB 软件通用生效。
                  </div>
                </div>
              </label>

              <label className="mode-option">
                <input
                  type="radio"
                  name="keyMode"
                  checked={mode === "vendor"}
                  onChange={() => setMode("vendor")}
                />
                <div>
                  <strong>添加到多厂商共存密钥库（ADB_VENDOR_KEYS）</strong>
                  <div style={{ fontSize: 11.5, color: "var(--text-dim)" }}>
                    不覆盖本机原密钥，适合一台电脑同时控制多个不同厂商/批次主板机。
                  </div>
                </div>
              </label>
            </div>

            {mode === "vendor" && (
              <input
                className="input"
                placeholder="为该批次主板机密钥命名（例如：20口机箱A、高通主板机）"
                value={vendorName}
                onChange={(e) => setVendorName(e.target.value)}
              />
            )}

            <div className="row" style={{ flexWrap: "wrap" }}>
              <button className="btn btn-primary" disabled={busy} onClick={handlePickFiles}>
                📄 选择密钥文件（adbkey / adbkey.pub）
              </button>
              <button className="btn btn-ok" disabled={busy} onClick={handlePickFolder}>
                📁 选择密钥所在文件夹
              </button>
              <label
                className="row"
                style={{ fontSize: 12, color: "var(--text-dim)", marginLeft: "auto", cursor: "pointer" }}
              >
                <input
                  type="checkbox"
                  checked={restartAdb}
                  onChange={(e) => setRestartAdb(e.target.checked)}
                />
                导入后自动重启 ADB 立即生效
              </label>
            </div>

            {lastLog && <pre className="log-box mono" style={{ maxHeight: 130 }}>{lastLog}</pre>}
          </div>

          {/* Current System Key Status */}
          <div className="panel-card">
            <h3>
              <span>🖥️ 当前电脑默认 ADB 密钥状态</span>
              <div className="row" style={{ gap: 5 }}>
                <button
                  className="btn btn-xs"
                  disabled={busy}
                  onClick={() => adbKeyOpenDir().catch((e) => onToast(String(e), "error"))}
                >
                  打开 .android 目录
                </button>
                <button className="btn btn-xs" disabled={busy} onClick={handleBackup}>
                  备份当前密钥
                </button>
                <button className="btn btn-xs" disabled={busy} onClick={handleExport}>
                  导出密钥
                </button>
                <button className="btn btn-xs btn-primary" disabled={busy} onClick={handleRestartAdb}>
                  ↻ 重启 ADB 服务
                </button>
              </div>
            </h3>

            {status ? (
              <div className="col" style={{ fontSize: 12 }}>
                <div className="row-between">
                  <span style={{ color: "var(--text-dim)" }}>密钥目录</span>
                  <span className="mono">{status.androidDir}</span>
                </div>
                <div className="row-between">
                  <span style={{ color: "var(--text-dim)" }}>私钥 adbkey</span>
                  {status.defaultKey.exists ? (
                    <span className="mono" style={{ color: "#86efac" }}>
                      已就绪 · {status.defaultKey.size} B · 指纹 {status.defaultKey.fingerprint} ·{" "}
                      {status.defaultKey.modified}
                    </span>
                  ) : (
                    <span style={{ color: "var(--warn)" }}>未存在（导入后自动写入）</span>
                  )}
                </div>
                <div className="row-between">
                  <span style={{ color: "var(--text-dim)" }}>公钥 adbkey.pub</span>
                  {status.defaultPub.exists ? (
                    <span className="mono" style={{ color: "#7dd3fc" }}>
                      已就绪 · {status.defaultPub.size} B
                      {status.defaultPub.comment ? ` · ${status.defaultPub.comment}` : ""}
                    </span>
                  ) : (
                    <span style={{ color: "var(--text-muted)" }}>未存在</span>
                  )}
                </div>
              </div>
            ) : (
              <div style={{ color: "var(--text-muted)" }}>正在读取本机 ADB 密钥状态...</div>
            )}
          </div>

          {/* Vendor Keys + Backups side by side */}
          <div className="cards-grid" style={{ gridTemplateColumns: "1fr 1fr" }}>
            <div className="panel-card">
              <h3>🗂️ 多厂商共存密钥库 ({status?.vendorKeys.length ?? 0})</h3>
              {!status || status.vendorKeys.length === 0 ? (
                <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
                  暂无额外厂商密钥。选择上方「多厂商共存」模式导入后，将自动通过 <code className="mono">ADB_VENDOR_KEYS</code> 生效。
                </div>
              ) : (
                <div className="col">
                  {status.vendorKeys.map((k) => (
                    <div key={k.name} className="step-row">
                      <div className="row-between">
                        <strong>{k.name}</strong>
                        <div className="row" style={{ gap: 4 }}>
                          <button
                            className="btn btn-xs btn-primary"
                            disabled={busy}
                            onClick={() => handleRestore(k.path, k.name)}
                          >
                            设为默认
                          </button>
                          <button
                            className="btn btn-xs btn-danger"
                            disabled={busy}
                            onClick={() => handleDeleteVendor(k.name)}
                          >
                            删除
                          </button>
                        </div>
                      </div>
                      <div className="mono" style={{ fontSize: 11, color: "var(--text-dim)" }}>
                        {k.size} B · {k.hasPub ? "含 .pub" : "仅私钥"} · {k.fingerprint}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="panel-card">
              <h3>🛡️ 自动历史备份 ({status?.backups.length ?? 0})</h3>
              {!status || status.backups.length === 0 ? (
                <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
                  每次覆盖导入本机默认密钥前，MirrorHub 都会自动把原有密钥备份到这里，随时可一键还原。
                </div>
              ) : (
                <div className="col" style={{ maxHeight: 220, overflowY: "auto" }}>
                  {status.backups.map((b) => (
                    <div key={b.name} className="step-row">
                      <div className="row-between">
                        <strong className="mono" style={{ fontSize: 11.5 }}>{b.name}</strong>
                        <button
                          className="btn btn-xs btn-ok"
                          disabled={busy}
                          onClick={() => handleRestore(b.path, b.name)}
                        >
                          还原此备份
                        </button>
                      </div>
                      <div className="mono" style={{ fontSize: 11, color: "var(--text-dim)" }}>
                        {b.size} B · 指纹 {b.fingerprint}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
