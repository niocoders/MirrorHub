import React, { useState } from "react";
import { copyToHostClipboard } from "../lib/ipc";
import type { AppSettings, EnvInfo, WsInfo } from "../types";

interface ApiSettingsViewProps {
  wsInfo: WsInfo;
  envInfo: EnvInfo | null;
  settings: AppSettings;
  onUpdateSettings: (patch: Partial<AppSettings>) => void;
  onApplyAllQuality: () => void;
  onToast: (msg: string, level?: "info" | "ok" | "error") => void;
}

const SAMPLE_PAYLOADS = [
  { name: "获取设备列表", json: { id: 1, action: "List" } },
  { name: "来喜兼容 AllInfo", json: { id: 2, action: "AllInfo" } },
  { name: "群控点击屏幕中心", json: { id: 3, action: "Tap", devices: "all", x: 0.5, y: 0.5 } },
  {
    name: "群控向上滑屏",
    json: { id: 4, action: "Swipe", devices: "all", x1: 0.5, y1: 0.8, x2: 0.5, y2: 0.25, duration: 300 },
  },
  { name: "群发中文输入", json: { id: 5, action: "Text", devices: "all", text: "你好 MirrorHub!" } },
  { name: "批量执行 Shell", json: { id: 6, action: "Shell", devices: "all", command: "getprop ro.product.model" } },
];

export const ApiSettingsView: React.FC<ApiSettingsViewProps> = ({
  wsInfo,
  envInfo,
  settings,
  onUpdateSettings,
  onApplyAllQuality,
  onToast,
}) => {
  const [payload, setPayload] = useState(JSON.stringify(SAMPLE_PAYLOADS[0].json, null, 2));
  const [wsReply, setWsReply] = useState("点击「发送测试指令」通过本地 WebSocket 实时验证...");
  const [testing, setTesting] = useState(false);

  const sendWsTest = () => {
    setTesting(true);
    setWsReply("正在连接 " + wsInfo.apiUrl + " ...");
    try {
      const sock = new WebSocket(wsInfo.apiUrl);
      const timer = window.setTimeout(() => {
        sock.close();
        setWsReply("请求超时（请确认 MirrorHub 本地 WS 服务正常运行）");
        setTesting(false);
      }, 15000);
      sock.onopen = () => sock.send(payload);
      sock.onmessage = (ev) => {
        clearTimeout(timer);
        try {
          setWsReply(JSON.stringify(JSON.parse(String(ev.data)), null, 2));
        } catch {
          setWsReply(String(ev.data));
        }
        sock.close();
        setTesting(false);
      };
      sock.onerror = () => {
        clearTimeout(timer);
        setWsReply("WebSocket 连接失败");
        setTesting(false);
      };
    } catch (e) {
      setWsReply(`异常: ${String(e)}`);
      setTesting(false);
    }
  };

  const pythonSnippet = `import asyncio, json, websockets

async def main():
    async with websockets.connect("${wsInfo.apiUrl}") as ws:
        # 1. 获取所有设备（同时兼容来喜风格的 {"action": "AllInfo"}）
        await ws.send(json.dumps({"id": 1, "action": "List"}))
        print("设备列表:", await ws.recv())

        # 2. 对全部在线设备执行向上滑动（归一化 0~1 坐标，自动适配不同分辨率）
        await ws.send(json.dumps({
            "id": 2,
            "action": "Swipe",
            "devices": "all",
            "x1": 0.5, "y1": 0.8, "x2": 0.5, "y2": 0.2, "duration": 300
        }))
        print("滑动结果:", await ws.recv())

asyncio.run(main())`;

  return (
    <div className="workspace">
      <div className="page-scroll">
        <div className="cards-grid">
          {/* Local WS API Tester */}
          <div className="panel-card">
            <h3>
              <span>🔌 本地 WebSocket 自动化 API</span>
              <span className="pill ok mono">{wsInfo.apiUrl}</span>
            </h3>
            <div style={{ fontSize: 12, color: "var(--text-dim)" }}>
              默认监听 <code className="mono">22221</code> 端口（与来喜投屏一致），支持 Python / Node.js / Auto.js / Go 外部脚本实时控制多台设备，并兼容 <code className="mono">AllInfo</code>、<code className="mono">SendKeys</code>、<code className="mono">PointEvent</code>、<code className="mono">BasisOperate</code> 等常见来喜指令别名。
            </div>
            <div className="row" style={{ flexWrap: "wrap", gap: 5 }}>
              {SAMPLE_PAYLOADS.map((s) => (
                <button
                  key={s.name}
                  className="btn btn-xs"
                  onClick={() => setPayload(JSON.stringify(s.json, null, 2))}
                >
                  {s.name}
                </button>
              ))}
            </div>
            <textarea
              className="textarea mono"
              style={{ minHeight: 110 }}
              value={payload}
              onChange={(e) => setPayload(e.target.value)}
            />
            <div className="row">
              <button className="btn btn-sm btn-primary" disabled={testing} onClick={sendWsTest}>
                {testing ? "请求中..." : "发送测试指令"}
              </button>
              <button
                className="btn btn-sm"
                onClick={async () => {
                  await copyToHostClipboard(wsInfo.apiUrl);
                  onToast("已复制 WS 接口地址", "ok");
                }}
              >
                复制 WS 地址
              </button>
            </div>
            <pre className="log-box mono">{wsReply}</pre>
          </div>

          {/* SDK Example */}
          <div className="panel-card">
            <h3>
              <span>🐍 Python 调用示例</span>
              <button
                className="btn btn-xs"
                onClick={async () => {
                  await copyToHostClipboard(pythonSnippet);
                  onToast("已复制 Python 示例代码", "ok");
                }}
              >
                复制代码
              </button>
            </h3>
            <pre className="log-box mono" style={{ maxHeight: 360 }}>
              {pythonSnippet}
            </pre>
            <div style={{ fontSize: 12, color: "var(--text-dim)", lineHeight: 1.6 }}>
              支持全部 Action：<code>List / AllInfo</code>、<code>StartMirror / StopMirror</code>、
              <code>Tap / LongPress / Swipe / Touch / Scroll</code>、<code>Key / Home / Back / Recent</code>、
              <code>Text / SetClipboard</code>、<code>StartApp / StopApp / InstallApk / Uninstall</code>、
              <code>PushFile / Shell / Screenshot / Reboot / Tcpip / ScanLan / Sleep</code>。
            </div>
          </div>

          {/* Dual-stream Quality Settings */}
          <div className="panel-card">
            <h3>
              <span>🎞️ 双流画质策略（适配 30–80 台设备墙）</span>
              <button className="btn btn-xs btn-primary" onClick={onApplyAllQuality}>
                立即应用到全部投屏设备
              </button>
            </h3>
            <div style={{ fontSize: 12, color: "var(--text-dim)" }}>
              最大边长填 <code className="mono">0</code> 表示<strong>原画无缩放</strong>；修改完参数后点击右上角按钮即可热重载正在投屏的画面（也可在投屏墙工具栏直接切换预设档位）。
            </div>

            <div className="step-row">
              <strong>小窗预览流 (Thumb Profile)</strong>
              <div className="row">
                <label className="col" style={{ flex: 1 }}>
                  <span style={{ fontSize: 11, color: "var(--text-dim)" }}>最大边长 (0=原画)</span>
                  <input
                    type="number"
                    min={0}
                    className="input"
                    value={settings.thumbQuality.maxSize}
                    onChange={(e) => {
                      const v = Number(e.target.value);
                      onUpdateSettings({
                        thumbQuality: {
                          ...settings.thumbQuality,
                          maxSize: v <= 0 ? 0 : Math.max(240, v),
                        },
                      });
                    }}
                  />
                </label>
                <label className="col" style={{ flex: 1 }}>
                  <span style={{ fontSize: 11, color: "var(--text-dim)" }}>码率 (Kbps)</span>
                  <input
                    type="number"
                    className="input"
                    value={Math.round(settings.thumbQuality.bitRate / 1000)}
                    onChange={(e) =>
                      onUpdateSettings({
                        thumbQuality: {
                          ...settings.thumbQuality,
                          bitRate: Math.max(200, Number(e.target.value) || 2500) * 1000,
                        },
                      })
                    }
                  />
                </label>
                <label className="col" style={{ flex: 1 }}>
                  <span style={{ fontSize: 11, color: "var(--text-dim)" }}>最大帧率 (FPS)</span>
                  <input
                    type="number"
                    className="input"
                    value={settings.thumbQuality.maxFps}
                    onChange={(e) =>
                      onUpdateSettings({
                        thumbQuality: {
                          ...settings.thumbQuality,
                          maxFps: Math.max(5, Math.min(60, Number(e.target.value) || 25)),
                        },
                      })
                    }
                  />
                </label>
              </div>
            </div>

            <div className="step-row">
              <strong>大窗高清主控流 (Main Profile)</strong>
              <div className="row">
                <label className="col" style={{ flex: 1 }}>
                  <span style={{ fontSize: 11, color: "var(--text-dim)" }}>最大边长 (0=原画)</span>
                  <input
                    type="number"
                    min={0}
                    className="input"
                    value={settings.mainQuality.maxSize}
                    onChange={(e) => {
                      const v = Number(e.target.value);
                      onUpdateSettings({
                        mainQuality: {
                          ...settings.mainQuality,
                          maxSize: v <= 0 ? 0 : Math.max(480, v),
                        },
                      });
                    }}
                  />
                </label>
                <label className="col" style={{ flex: 1 }}>
                  <span style={{ fontSize: 11, color: "var(--text-dim)" }}>码率 (Kbps)</span>
                  <input
                    type="number"
                    className="input"
                    value={Math.round(settings.mainQuality.bitRate / 1000)}
                    onChange={(e) =>
                      onUpdateSettings({
                        mainQuality: {
                          ...settings.mainQuality,
                          bitRate: Math.max(1000, Number(e.target.value) || 10000) * 1000,
                        },
                      })
                    }
                  />
                </label>
                <label className="col" style={{ flex: 1 }}>
                  <span style={{ fontSize: 11, color: "var(--text-dim)" }}>最大帧率 (FPS)</span>
                  <input
                    type="number"
                    className="input"
                    value={settings.mainQuality.maxFps}
                    onChange={(e) =>
                      onUpdateSettings({
                        mainQuality: {
                          ...settings.mainQuality,
                          maxFps: Math.max(15, Math.min(120, Number(e.target.value) || 60)),
                        },
                      })
                    }
                  />
                </label>
              </div>
            </div>
          </div>

          {/* Runtime & Cross-platform Info */}
          <div className="panel-card">
            <h3>🖥️ 运行环境与跨平台适配状态</h3>
            <div className="log-box mono" style={{ maxHeight: 260 }}>
              {envInfo
                ? [
                    `平台 / 架构   : ${envInfo.platform} (${envInfo.arch})`,
                    `ADB 路径      : ${envInfo.adbPath} [${envInfo.adbExists ? "已就绪" : "未找到"}]`,
                    `scrcpy-server : ${envInfo.serverPath} [${envInfo.serverExists ? `v${envInfo.serverVersion} 已就绪` : "未找到"}]`,
                    `本地 WS 端口  : ${envInfo.wsPort}`,
                    `视频解码引擎  : WebCodecs VideoDecoder (GPU 硬件加速)`,
                    `跨平台打包    : Windows (已配置) · macOS/Linux (放入对应 adb 二进制即可打包)`,
                  ].join("\n")
                : "正在读取环境信息..."}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
