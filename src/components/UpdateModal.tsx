import React, { useEffect, useState } from "react";
import { listenEvent, updaterCheck, updaterInstall } from "../lib/ipc";
import type { UpdateInfo, UpdateProgress } from "../types";

interface UpdateModalProps {
  open: boolean;
  info: UpdateInfo | null;
  autoCheckUpdate: boolean;
  onInfoChange: (info: UpdateInfo | null) => void;
  onToggleAutoCheck: (v: boolean) => void;
  onClose: () => void;
  onToast: (msg: string, level?: "info" | "ok" | "error") => void;
}

export const UpdateModal: React.FC<UpdateModalProps> = ({
  open,
  info,
  autoCheckUpdate,
  onInfoChange,
  onToggleAutoCheck,
  onClose,
  onToast,
}) => {
  const [checking, setChecking] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [progress, setProgress] = useState<UpdateProgress | null>(null);
  const [errMsg, setErrMsg] = useState("");

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    listenEvent<UpdateProgress>("update-progress", (p) => {
      setProgress(p);
    }).then((fn) => {
      unlisten = fn;
    });
    return () => unlisten?.();
  }, []);

  if (!open) return null;

  const handleCheck = async () => {
    setChecking(true);
    setErrMsg("");
    try {
      const res = await updaterCheck();
      onInfoChange(res);
      if (res.hasUpdate) {
        onToast(`发现新版本 v${res.latestVersion}`, "ok");
      } else {
        onToast(`当前已是最新版本 v${res.currentVersion}`, "ok");
      }
    } catch (e) {
      const msg = String(e);
      setErrMsg(msg);
      onToast(`检查更新失败: ${msg}`, "error");
    } finally {
      setChecking(false);
    }
  };

  const handleInstall = async () => {
    if (!info?.assetUrl || !info?.assetName) {
      onToast("未找到适配当前系统的安装包，请前往 GitHub Releases 手动下载", "error");
      return;
    }
    setInstalling(true);
    setErrMsg("");
    setProgress({
      phase: "downloading",
      downloaded: 0,
      total: info.assetSize,
      percent: 0,
      message: `正在准备下载 ${info.assetName}...`,
    });
    try {
      const savedPath = await updaterInstall({
        assetUrl: info.assetUrl,
        assetName: info.assetName,
        assetSize: info.assetSize,
      });
      onToast(`安装包已就绪并正在启动安装：${savedPath}`, "ok");
    } catch (e) {
      const msg = String(e);
      setErrMsg(msg);
      onToast(`下载安装更新失败: ${msg}`, "error");
      setInstalling(false);
    }
  };

  const sizeMb = info?.assetSize ? (info.assetSize / 1048576).toFixed(1) : null;

  return (
    <div className="modal-backdrop" onClick={() => !installing && onClose()}>
      <div
        className="modal-dialog"
        style={{ width: "min(560px, 94vw)" }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <strong style={{ fontSize: 15 }}>⬆️ 检查更新与自动安装</strong>
          <button className="btn btn-xs" disabled={installing} onClick={onClose}>
            关闭
          </button>
        </div>

        <div className="modal-body">
          <div className="panel-card">
            <div className="row-between">
              <div>
                <div style={{ fontSize: 13.5, fontWeight: 700 }}>
                  {info
                    ? info.hasUpdate
                      ? `🎉 发现新版本 v${info.latestVersion}`
                      : `✅ 当前已是最新版本 v${info.currentVersion}`
                    : "点击「立即检查」从 GitHub Releases 获取最新版本"}
                </div>
                {info && (
                  <div className="mono" style={{ fontSize: 11.5, color: "var(--text-dim)", marginTop: 3 }}>
                    当前版本：v{info.currentVersion} · 最新版本：v{info.latestVersion}
                  </div>
                )}
              </div>
              <button
                className="btn btn-sm"
                disabled={checking || installing}
                onClick={handleCheck}
              >
                {checking ? "检查中..." : "↻ 重新检查"}
              </button>
            </div>

            {info?.notes && (
              <pre className="log-box" style={{ maxHeight: 190, fontFamily: "inherit" }}>
                {info.notes}
              </pre>
            )}

            {info?.assetName && (
              <div style={{ fontSize: 12, color: "var(--text-dim)" }}>
                匹配当前系统安装包：<code className="mono">{info.assetName}</code>
                {sizeMb ? ` (${sizeMb} MB)` : ""}
              </div>
            )}

            {progress && (
              <div className="col" style={{ gap: 5 }}>
                <div className="row-between" style={{ fontSize: 12 }}>
                  <span>{progress.message}</span>
                  <span className="mono">{progress.percent}%</span>
                </div>
                <div
                  style={{
                    width: "100%",
                    height: 8,
                    borderRadius: 4,
                    background: "var(--bg-input)",
                    overflow: "hidden",
                    border: "1px solid var(--border)",
                  }}
                >
                  <div
                    style={{
                      width: `${Math.max(3, progress.percent)}%`,
                      height: "100%",
                      background: "linear-gradient(90deg, #0ea5e9, #22c55e)",
                      transition: "width 0.2s ease",
                    }}
                  />
                </div>
              </div>
            )}

            {errMsg && (
              <div style={{ fontSize: 12, color: "#fca5a5" }}>错误：{errMsg}</div>
            )}

            <div className="row-between" style={{ marginTop: 4 }}>
              <label
                className="row"
                style={{ fontSize: 12, color: "var(--text-dim)", cursor: "pointer" }}
              >
                <input
                  type="checkbox"
                  checked={autoCheckUpdate}
                  onChange={(e) => onToggleAutoCheck(e.target.checked)}
                />
                软件启动时自动检查更新
              </label>

              <div className="row">
                {info?.hasUpdate && info.assetUrl && (
                  <button
                    className="btn btn-primary"
                    disabled={installing}
                    onClick={handleInstall}
                  >
                    {installing ? "正在下载安装..." : "⬇️ 立即下载并安装更新"}
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
