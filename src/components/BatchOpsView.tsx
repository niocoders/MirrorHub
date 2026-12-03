import React, { useState } from "react";
import { apiCall, pickFile } from "../lib/ipc";
import type { DeviceInfo } from "../types";

interface BatchOpsViewProps {
  devices: DeviceInfo[];
  selectedSerials: Set<string>;
  onToast: (msg: string, level?: "info" | "ok" | "error") => void;
}

export const BatchOpsView: React.FC<BatchOpsViewProps> = ({
  devices,
  selectedSerials,
  onToast,
}) => {
  const [apkPath, setApkPath] = useState("");
  const [filePath, setFilePath] = useState("");
  const [remoteDir, setRemoteDir] = useState("/sdcard/Download/");
  const [pkgName, setPkgName] = useState("");
  const [shellCmd, setShellCmd] = useState("getprop ro.product.model");
  const [wifiAddr, setWifiAddr] = useState("192.168.1.100:5555");
  const [lanPrefix, setLanPrefix] = useState("");
  const [busy, setBusy] = useState(false);
  const [output, setOutput] = useState<string>("执行结果将显示在此处...");

  const onlineSerials = devices.filter((d) => d.state === "device").map((d) => d.serial);
  const targets =
    selectedSerials.size > 0
      ? onlineSerials.filter((s) => selectedSerials.has(s))
      : onlineSerials;

  const exec = async (label: string, req: Record<string, unknown>, needDevices = true) => {
    if (needDevices && targets.length === 0) {
      onToast("请先连接至少一台在线设备", "error");
      return;
    }
    setBusy(true);
    setOutput(`[${new Date().toLocaleTimeString()}] 正在执行「${label}」...`);
    try {
      const res = await apiCall(needDevices ? { ...req, devices: targets } : req);
      setOutput(
        `[${new Date().toLocaleTimeString()}] ${label} 完成:\n${JSON.stringify(res, null, 2)}`
      );
      onToast(`${label} 已完成`, "ok");
    } catch (e) {
      setOutput(`[${new Date().toLocaleTimeString()}] ${label} 失败:\n${String(e)}`);
      onToast(`${label} 失败`, "error");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="workspace">
      <div className="toolbar">
        <span className="pill ok">
          当前作用目标：{selectedSerials.size > 0 ? `已勾选 ${targets.length} 台` : `全部在线 ${targets.length} 台`}
        </span>
        <div style={{ flex: 1 }} />
        <button
          className="btn btn-sm"
          disabled={busy}
          onClick={() => exec("批量截图", { action: "Screenshot", save: true })}
        >
          📷 批量截图并保存
        </button>
        <button
          className="btn btn-sm"
          disabled={busy}
          onClick={() => exec("批量亮屏", { action: "ScreenOn" })}
        >
          ☀ 批量亮屏
        </button>
        <button
          className="btn btn-sm"
          disabled={busy}
          onClick={() => exec("批量息屏", { action: "ScreenOff" })}
        >
          ☾ 批量息屏
        </button>
        <button
          className="btn btn-sm btn-danger"
          disabled={busy}
          onClick={() => exec("批量重启", { action: "Reboot" })}
        >
          ↻ 批量重启
        </button>
      </div>

      <div className="page-scroll">
        <div className="cards-grid">
          {/* APK Install */}
          <div className="panel-card">
            <h3>📦 批量安装 APK</h3>
            <div className="row">
              <input
                className="input"
                placeholder="本地 .apk 文件绝对路径"
                value={apkPath}
                onChange={(e) => setApkPath(e.target.value)}
              />
              <button
                className="btn btn-sm"
                onClick={async () => {
                  const p = await pickFile("选择 APK 安装包", [{ name: "Android APK", extensions: ["apk"] }]);
                  if (p) setApkPath(p);
                }}
              >
                浏览
              </button>
            </div>
            <button
              className="btn btn-primary btn-sm"
              disabled={busy || !apkPath.trim()}
              onClick={() => exec("批量安装 APK", { action: "InstallApk", path: apkPath.trim() })}
            >
              一键批量安装（覆盖 / 降级兼容）
            </button>
          </div>

          {/* File Push */}
          <div className="panel-card">
            <h3>📁 批量推送文件（图片 / 视频 / 资料）</h3>
            <div className="row">
              <input
                className="input"
                placeholder="本地文件路径"
                value={filePath}
                onChange={(e) => setFilePath(e.target.value)}
              />
              <button
                className="btn btn-sm"
                onClick={async () => {
                  const p = await pickFile("选择要推送的文件");
                  if (p) setFilePath(p);
                }}
              >
                浏览
              </button>
            </div>
            <div className="row">
              <span style={{ fontSize: 12, color: "var(--text-dim)", whiteSpace: "nowrap" }}>手机路径</span>
              <input
                className="input mono"
                value={remoteDir}
                onChange={(e) => setRemoteDir(e.target.value)}
              />
            </div>
            <button
              className="btn btn-primary btn-sm"
              disabled={busy || !filePath.trim()}
              onClick={() =>
                exec("批量推送文件", {
                  action: "PushFile",
                  path: filePath.trim(),
                  remote: remoteDir.trim() || "/sdcard/Download/",
                })
              }
            >
              推送并刷新相册媒体库
            </button>
          </div>

          {/* App Lifecycle */}
          <div className="panel-card">
            <h3>🚀 批量应用管理</h3>
            <input
              className="input mono"
              placeholder="输入包名，如 com.ss.android.ugc.aweme / com.zhiliaoapp.musically"
              value={pkgName}
              onChange={(e) => setPkgName(e.target.value)}
            />
            <div className="row">
              <button
                className="btn btn-sm btn-ok"
                style={{ flex: 1 }}
                disabled={busy || !pkgName.trim()}
                onClick={() => exec("批量启动应用", { action: "StartApp", package: pkgName.trim() })}
              >
                批量启动
              </button>
              <button
                className="btn btn-sm"
                style={{ flex: 1 }}
                disabled={busy || !pkgName.trim()}
                onClick={() => exec("批量强行停止", { action: "StopApp", package: pkgName.trim() })}
              >
                强行停止
              </button>
              <button
                className="btn btn-sm btn-danger"
                style={{ flex: 1 }}
                disabled={busy || !pkgName.trim()}
                onClick={() => exec("批量卸载应用", { action: "Uninstall", package: pkgName.trim() })}
              >
                批量卸载
              </button>
            </div>
          </div>

          {/* Wireless Wi-Fi ADB */}
          <div className="panel-card">
            <h3>📶 Wi-Fi 无线连接与局域网扫描</h3>
            <div className="row">
              <input
                className="input mono"
                placeholder="192.168.1.100:5555"
                value={wifiAddr}
                onChange={(e) => setWifiAddr(e.target.value)}
              />
              <button
                className="btn btn-sm btn-primary"
                disabled={busy || !wifiAddr.trim()}
                onClick={() => exec("连接无线设备", { action: "Connect", address: wifiAddr.trim() }, false)}
              >
                连接
              </button>
            </div>
            <div className="row">
              <input
                className="input mono"
                placeholder="网段前缀（留空自动识别，如 192.168.1）"
                value={lanPrefix}
                onChange={(e) => setLanPrefix(e.target.value)}
              />
              <button
                className="btn btn-sm"
                disabled={busy}
                onClick={() =>
                  exec(
                    "扫描局域网 5555 端口",
                    {
                      action: "ScanLan",
                      ...(lanPrefix.trim() ? { prefix: lanPrefix.trim() } : {}),
                    },
                    false
                  )
                }
              >
                扫描局域网
              </button>
            </div>
            <button
              className="btn btn-sm"
              disabled={busy}
              onClick={() => exec("USB 设备一键转 Wi-Fi ADB", { action: "Tcpip", port: 5555 })}
            >
              将当前所选 USB 设备一键开启无线连接 (tcpip:5555)
            </button>
          </div>

          {/* Batch ADB Shell */}
          <div className="panel-card" style={{ gridColumn: "1 / -1" }}>
            <h3>💻 批量 ADB Shell 终端</h3>
            <div className="row">
              <input
                className="input mono"
                placeholder="输入 Android shell 命令，例如 pm list packages -3"
                value={shellCmd}
                onChange={(e) => setShellCmd(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && shellCmd.trim()) {
                    exec("批量执行 Shell", { action: "Shell", command: shellCmd.trim() });
                  }
                }}
              />
              <button
                className="btn btn-primary btn-sm"
                disabled={busy || !shellCmd.trim()}
                onClick={() => exec("批量执行 Shell", { action: "Shell", command: shellCmd.trim() })}
              >
                执行命令
              </button>
            </div>
            <div className="row" style={{ flexWrap: "wrap", gap: 6 }}>
              {[
                ["查看第三方应用", "pm list packages -3"],
                ["查看当前前台页面", "dumpsys window | grep -E 'mCurrentFocus|mFocusedApp'"],
                ["查看 WLAN IP", "ip -f inet addr show wlan0"],
                ["查看电量与温度", "dumpsys battery | grep -E 'level|temperature'"],
                ["清除剪贴板/输入法列表", "ime list -s"],
              ].map(([label, cmd]) => (
                <button
                  key={label}
                  className="btn btn-xs"
                  onClick={() => setShellCmd(cmd)}
                >
                  {label}
                </button>
              ))}
            </div>
            <pre className="log-box mono">{output}</pre>
          </div>
        </div>
      </div>
    </div>
  );
};
