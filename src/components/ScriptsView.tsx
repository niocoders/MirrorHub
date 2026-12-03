import React, { useMemo, useRef, useState } from "react";
import { clusterDispatch } from "../lib/ipc";
import { deviceDisplayName, deviceKey } from "../lib/deviceUtils";
import type {
  ClusterDeviceInfo,
  ClusterInfo,
  DeviceGroup,
  DeviceInfo,
  UserScript,
} from "../types";

export const DEFAULT_USER_SCRIPTS: UserScript[] = [
  {
    id: "tpl-basic-swipe",
    name: "批量养号 / 随机滑动模板",
    description: "对当前视图/已选设备并发亮屏、随机滑动并输出设备信息",
    code: `// 内置变量与方法：
// - devices: 当前目标设备句柄数组（每台含 id/deviceId/clusterId/serial/name）
// - eachDevice(async (dev) => { ... }, { concurrency })
// - cluster.list() / cluster.devices(clusterId) / cluster.device(clusterId, deviceId)
// - sleep(ms) / rand(min, max) / randFloat(min, max) / log(...)

log("开始运行，目标设备数:", devices.length);

await eachDevice(async (dev) => {
  dev.log("亮屏并准备滑动");
  await dev.wake();
  await sleep(rand(400, 900));

  const x = randFloat(0.44, 0.56);
  await dev.swipe(x, 0.78, x, 0.24, rand(260, 420));
  await sleep(rand(1200, 2600));

  const model = await dev.shell("getprop ro.product.model");
  dev.log("完成滑动，设备型号:", String(model).trim());
});

log("本轮执行完成！");`,
  },
  {
    id: "tpl-cluster-id",
    name: "跨集群 ClusterID + DeviceID 精准控制",
    description: "遍历所有在线集群节点，演示如何按 clusterId 与 deviceId 精准点控任意机器",
    code: `// 1. 查看全部已接入集群节点与每台设备的 clusterId / deviceId
const nodes = cluster.list();
log("当前在线集群节点数:", nodes.length);

for (const node of nodes) {
  log(\`[集群 \${node.clusterId}] \${node.clusterName} — 在线 \${node.onlineCount}/\${node.deviceCount} 台\`);
  for (const d of node.devices.slice(0, 8)) {
    log(\`   • deviceId=\${d.deviceId}  名称=\${d.name}  通道=\${d.transport}  状态=\${d.state}\`);
  }
}

// 2. 按 集群ID + 设备ID 精准控制单台机器（可替换为你的实际 clusterId 和 deviceId）
if (devices.length > 0) {
  const first = devices[0];
  const target = cluster.device(first.clusterId, first.deviceId);
  target.log("命中精准目标，执行唤醒并返回桌面");
  await target.wake();
  await target.home();
}`,
  },
  {
    id: "tpl-app-text",
    name: "批量启动应用 + 输入文字 + 截图",
    description: "打开指定 App、等待加载、输入中文文本并自动保存截图",
    code: `const PACKAGE_NAME = "com.android.settings";
const INPUT_TEXT = "MirrorHub JS 自动化测试";

await eachDevice(async (dev) => {
  dev.log("启动应用:", PACKAGE_NAME);
  await dev.startApp(PACKAGE_NAME);
  await sleep(1500);

  // 点击顶部或搜索区域（按 0.0~1.0 比例坐标，自动适配任意屏幕分辨率）
  await dev.tap(0.5, 0.22);
  await sleep(600);
  await dev.text(INPUT_TEXT);
  await sleep(500);

  const file = await dev.screenshot(true);
  dev.log("已保存截图:", file);
});`,
  },
  {
    id: "tpl-inspect-fleet",
    name: "集群设备巡检（电量 / 系统 / Wi-Fi IP）",
    description: "高速并发采集所有目标机器的系统版本、电量与 WLAN IP",
    code: `await eachDevice(async (dev) => {
  const ip = await dev.shell("ip -f inet addr show wlan0 2>/dev/null | grep inet | head -n 1");
  const ver = await dev.shell("getprop ro.build.version.release");
  const sdk = await dev.shell("getprop ro.build.version.sdk");
  dev.log(\`Android \${String(ver).trim()} (SDK \${String(sdk).trim()}) | \${String(ip).trim() || "无 WLAN IP"}\`);
}, { concurrency: 16 });`,
  },
];

interface ScriptsViewProps {
  devices: DeviceInfo[];
  totalDeviceCount: number;
  filterSummary: string | null;
  aliases: Record<string, string>;
  deviceIds: Record<string, string>;
  groups: DeviceGroup[];
  selectedSerials: Set<string>;
  clusterInfo: ClusterInfo | null;
  scripts: UserScript[];
  onSaveScripts: (next: UserScript[]) => void;
  onResetFilters: () => void;
  onToast: (msg: string, level?: "info" | "ok" | "error") => void;
}

const API_SNIPPETS: { label: string; code: string }[] = [
  { label: "eachDevice", code: "\nawait eachDevice(async (dev) => {\n  \n});\n" },
  { label: "cluster.device", code: 'const d = cluster.device("cluster-01", "dev-01");\nawait d.tap(0.5, 0.5);\n' },
  { label: "dev.tap", code: "await dev.tap(0.5, 0.5);\n" },
  { label: "dev.swipe", code: "await dev.swipe(0.5, 0.78, 0.5, 0.25, 320);\n" },
  { label: "dev.text", code: 'await dev.text("你好 MirrorHub");\n' },
  { label: "dev.startApp", code: 'await dev.startApp("com.android.settings");\n' },
  { label: "dev.shell", code: 'const out = await dev.shell("getprop ro.product.model");\ndev.log(out);\n' },
  { label: "sleep(rand)", code: "await sleep(rand(800, 2000));\n" },
  { label: "dev.setLocation", code: 'await dev.setLocation(39.9088, 116.4608, "北京·朝阳");\n' },
];

export const ScriptsView: React.FC<ScriptsViewProps> = ({
  devices,
  totalDeviceCount,
  filterSummary,
  aliases,
  deviceIds,
  groups,
  selectedSerials,
  clusterInfo,
  scripts,
  onSaveScripts,
  onResetFilters,
  onToast,
}) => {
  const effectiveScripts = scripts.length > 0 ? scripts : DEFAULT_USER_SCRIPTS;
  const [activeId, setActiveId] = useState<string>(effectiveScripts[0]?.id || "");
  const activeScript =
    effectiveScripts.find((s) => s.id === activeId) || effectiveScripts[0] || null;

  const [targetScope, setTargetScope] = useState<string>("view"); // "view" | "all_clusters" | `cluster:${id}`
  const [loops, setLoops] = useState<number>(1);
  const [concurrency, setConcurrency] = useState<number>(8);
  const [running, setRunning] = useState<boolean>(false);
  const [logs, setLogs] = useState<string[]>([]);
  const abortRef = useRef<AbortController | null>(null);
  const editorRef = useRef<HTMLTextAreaElement | null>(null);

  const localClusterId = clusterInfo?.config.clusterId || "local";
  const localClusterName = clusterInfo?.config.clusterName || "本机节点";

  // Build unified cluster target devices list
  const allClusterDevices = useMemo<ClusterDeviceInfo[]>(() => {
    const out: ClusterDeviceInfo[] = [];
    const seen = new Set<string>();
    if (clusterInfo?.clusters) {
      for (const node of clusterInfo.clusters) {
        if (node.isLocal) continue;
        for (const d of node.devices) {
          const k = `${d.clusterId}::${d.deviceId}`;
          if (!seen.has(k)) {
            seen.add(k);
            out.push(d);
          }
        }
      }
    }
    // Always use live ordered/filtered local devices for the local node
    const localEnriched: ClusterDeviceInfo[] = devices.map((d) => {
      const hw = deviceKey(d);
      return {
        clusterId: localClusterId,
        clusterName: localClusterName,
        deviceId: deviceIds[hw] || deviceIds[d.serial] || hw,
        serial: d.serial,
        hardwareSerial: hw,
        name: deviceDisplayName(d, aliases),
        model: d.model,
        brand: d.brand || "",
        android: d.android || "",
        sdk: d.sdk || 0,
        transport: d.transport,
        state: d.state,
        battery: d.battery ?? -1,
        wlanIp: d.wlanIp || "",
        dualConnected: !!d.dualConnected,
        mirroring: null,
        groups: [],
      };
    });
    return [...localEnriched, ...out];
  }, [clusterInfo, devices, localClusterId, localClusterName, deviceIds, aliases]);

  const targetDevices = useMemo<ClusterDeviceInfo[]>(() => {
    if (targetScope === "all_clusters") {
      return allClusterDevices.filter((d) => d.state === "device");
    }
    if (targetScope.startsWith("cluster:")) {
      const cid = targetScope.slice(8);
      return allClusterDevices.filter((d) => d.clusterId === cid && d.state === "device");
    }
    // Default "view": respect sidebar group + filter + checkbox selection on local visible devices
    const localOnline = allClusterDevices.filter(
      (d) => d.clusterId === localClusterId && d.state === "device"
    );
    const selected = localOnline.filter((d) => selectedSerials.has(d.serial));
    return selected.length > 0 ? selected : localOnline;
  }, [targetScope, allClusterDevices, localClusterId, selectedSerials]);

  const updateActive = (patch: Partial<UserScript>) => {
    if (!activeScript) return;
    const base = scripts.length > 0 ? scripts : DEFAULT_USER_SCRIPTS;
    const next = base.map((s) =>
      s.id === activeScript.id
        ? { ...s, ...patch, updatedAt: new Date().toLocaleTimeString() }
        : s
    );
    onSaveScripts(next);
  };

  const createScript = () => {
    const base = scripts.length > 0 ? scripts : DEFAULT_USER_SCRIPTS;
    const s: UserScript = {
      id: `js-${Date.now()}`,
      name: `自定义脚本 ${base.length + 1}`,
      description: "",
      code: `// 目标设备数组: devices (${targetDevices.length} 台)\nawait eachDevice(async (dev) => {\n  dev.log("开始执行", dev.clusterId, dev.deviceId);\n  await dev.wake();\n  await sleep(500);\n});\n`,
    };
    onSaveScripts([...base, s]);
    setActiveId(s.id);
  };

  const deleteScript = (id: string) => {
    const base = scripts.length > 0 ? scripts : DEFAULT_USER_SCRIPTS;
    const next = base.filter((s) => s.id !== id);
    onSaveScripts(next);
    if (activeId === id) setActiveId(next[0]?.id || "");
  };

  const insertSnippet = (snippet: string) => {
    if (!activeScript) return;
    const el = editorRef.current;
    if (!el) {
      updateActive({ code: activeScript.code + snippet });
      return;
    }
    const start = el.selectionStart;
    const end = el.selectionEnd;
    const nextCode =
      activeScript.code.slice(0, start) + snippet + activeScript.code.slice(end);
    updateActive({ code: nextCode });
    window.requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(start + snippet.length, start + snippet.length);
    });
  };

  const appendLog = (...args: unknown[]) => {
    const line = `[${new Date().toLocaleTimeString()}] ${args
      .map((a) => (typeof a === "object" ? JSON.stringify(a) : String(a)))
      .join(" ")}`;
    setLogs((prev) => [...prev.slice(-399), line]);
  };

  const makeDeviceHandle = (d: ClusterDeviceInfo, signal: AbortSignal) => {
    const ensureNotAborted = () => {
      if (signal.aborted) throw new Error("脚本已手动停止");
    };
    const call = async (action: string, extra: Record<string, unknown> = {}) => {
      ensureNotAborted();
      const data = await clusterDispatch<Record<string, { ok: boolean; data?: unknown; error?: string }>>({
        clusterId: d.clusterId,
        deviceId: d.deviceId,
        action,
        ...extra,
      });
      if (data && typeof data === "object" && !Array.isArray(data)) {
        const first = Object.values(data)[0];
        if (first && typeof first === "object" && "ok" in first) {
          if (!first.ok) throw new Error(first.error || `${action} 失败`);
          return first.data;
        }
      }
      return data;
    };

    return {
      id: d.deviceId,
      deviceId: d.deviceId,
      clusterId: d.clusterId,
      serial: d.serial,
      hardwareSerial: d.hardwareSerial,
      name: d.name,
      model: d.model,
      transport: d.transport,
      log: (...args: unknown[]) => appendLog(`[${d.clusterId}/${d.deviceId}]`, ...args),
      api: call,
      tap: (x: number, y: number) => call("Tap", { x, y }),
      longPress: (x: number, y: number, duration = 600) => call("LongPress", { x, y, duration }),
      swipe: (x1: number, y1: number, x2: number, y2: number, duration = 300) =>
        call("Swipe", { x1, y1, x2, y2, duration }),
      scroll: (x: number, y: number, dx = 0, dy = -1.5) => call("Scroll", { x, y, dx, dy }),
      key: (code: string | number) => call("Key", { code }),
      home: () => call("Home"),
      back: () => call("Back"),
      recent: () => call("Recent"),
      power: () => call("Power"),
      wake: () => call("Wake"),
      screenOn: () => call("ScreenOn"),
      screenOff: () => call("ScreenOff"),
      rotate: () => call("Rotate"),
      text: (text: string) => call("Text", { text }),
      setClipboard: (text: string, paste = false) => call("SetClipboard", { text, paste }),
      startApp: (pkg: string) => call("StartApp", { package: pkg }),
      stopApp: (pkg: string) => call("StopApp", { package: pkg }),
      shell: (command: string, timeout = 30) => call("Shell", { command, timeout }),
      screenshot: (save = false) => call("Screenshot", { save }),
      installApk: (path: string) => call("InstallApk", { path }),
      pushFile: (path: string, remote = "/sdcard/Download/") => call("PushFile", { path, remote }),
      setProxy: (proxy: Record<string, unknown>) => call("SetProxy", { proxy }),
      clearProxy: () => call("ClearProxy"),
      connectWifi: (ssid: string, password = "", security = "wpa2") =>
        call("ConnectWifi", { ssid, password, security }),
      wifiStatus: () => call("WifiStatus"),
      setLocation: (lat: number, lng: number, address = "") =>
        call("SetLocation", { lat, lng, address }),
      clearLocation: () => call("ClearLocation"),
      switchToWifi: () => call("SwitchToWifi"),
      switchToUsb: () => call("SwitchToUsb"),
    };
  };

  const handleRun = async () => {
    if (!activeScript) return;
    if (running) return;
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    const signal = ctrl.signal;
    setRunning(true);
    setLogs([]);
    appendLog(
      `▶ 启动脚本「${activeScript.name}」| 集群 ${localClusterId} | 目标 ${targetDevices.length} 台 | 循环 ${loops} 轮`
    );

    const sleep = (ms: number) =>
      new Promise<void>((resolve, reject) => {
        if (signal.aborted) return reject(new Error("脚本已停止"));
        const t = window.setTimeout(resolve, ms);
        signal.addEventListener(
          "abort",
          () => {
            window.clearTimeout(t);
            reject(new Error("脚本已停止"));
          },
          { once: true }
        );
      });
    const rand = (min: number, max: number) => Math.floor(min + Math.random() * (max - min + 1));
    const randFloat = (min: number, max: number) => min + Math.random() * (max - min);

    const devHandles = targetDevices.map((d) => makeDeviceHandle(d, signal));
    const eachDevice = async (
      fn: (dev: ReturnType<typeof makeDeviceHandle>) => Promise<void>,
      opts?: { concurrency?: number }
    ) => {
      const limit = Math.max(1, Math.min(30, opts?.concurrency || concurrency));
      let idx = 0;
      const workers = Array.from({ length: Math.min(limit, devHandles.length) }, async () => {
        while (idx < devHandles.length) {
          if (signal.aborted) throw new Error("脚本已停止");
          const cur = devHandles[idx++];
          await fn(cur);
        }
      });
      await Promise.all(workers);
    };

    const clusterApi = {
      id: localClusterId,
      name: localClusterName,
      list: () => clusterInfo?.clusters || [],
      devices: (cid?: string) =>
        allClusterDevices
          .filter((d) => (!cid || d.clusterId === cid) && d.state === "device")
          .map((d) => makeDeviceHandle(d, signal)),
      device: (cid: string, did: string) => {
        const found = allClusterDevices.find(
          (d) =>
            d.clusterId === cid &&
            (d.deviceId === did || d.serial === did || d.hardwareSerial === did)
        );
        if (!found) throw new Error(`未找到设备 ${cid}/${did}`);
        return makeDeviceHandle(found, signal);
      },
      group: (nameOrId: string) => {
        const g = groups.find((x) => x.id === nameOrId || x.name === nameOrId);
        if (!g) return [];
        const set = new Set(g.serials);
        return allClusterDevices
          .filter(
            (d) =>
              d.state === "device" &&
              (set.has(d.hardwareSerial) || set.has(d.serial) || set.has(d.deviceId))
          )
          .map((d) => makeDeviceHandle(d, signal));
      },
      dispatch: (cid: string, req: Record<string, unknown>) =>
        clusterDispatch({ clusterId: cid, ...req }),
    };

    try {
      const AsyncFn = Object.getPrototypeOf(async function () {}).constructor as new (
        ...args: string[]
      ) => (...vals: unknown[]) => Promise<void>;
      const fn = new AsyncFn(
        "devices",
        "eachDevice",
        "cluster",
        "sleep",
        "rand",
        "randFloat",
        "log",
        activeScript.code
      );
      for (let i = 1; i <= loops; i++) {
        if (signal.aborted) break;
        if (loops > 1) appendLog(`=== 第 ${i} / ${loops} 轮 ===`);
        await fn(devHandles, eachDevice, clusterApi, sleep, rand, randFloat, appendLog);
      }
      appendLog("✓ 脚本全部执行完成");
      onToast(`脚本「${activeScript.name}」执行完成`, "ok");
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      appendLog(`✗ ${msg}`);
      onToast(`脚本结束：${msg}`, signal.aborted ? "info" : "error");
    } finally {
      setRunning(false);
      abortRef.current = null;
    }
  };

  return (
    <div className="workspace">
      <div className="toolbar">
        <button
          className="btn btn-primary btn-sm"
          disabled={running || !activeScript}
          onClick={handleRun}
        >
          {running ? "⏳ 脚本运行中..." : `▶ 运行脚本 (${targetDevices.length} 台)`}
        </button>
        <button
          className="btn btn-sm btn-danger"
          disabled={!running}
          onClick={() => abortRef.current?.abort()}
        >
          ⏹ 停止
        </button>

        <div className="toolbar-sep" />

        <div className="row" style={{ gap: 5, fontSize: 12, color: "var(--text-dim)" }}>
          <span>目标</span>
          <select
            className="select"
            style={{ width: "auto", padding: "3px 7px", fontSize: 12 }}
            value={targetScope}
            onChange={(e) => setTargetScope(e.target.value)}
          >
            <option value="view">当前视图/已勾选 ({devices.filter((d) => d.state === "device").length}台)</option>
            <option value="all_clusters">全部集群在线 ({allClusterDevices.filter((d) => d.state === "device").length}台)</option>
            {(clusterInfo?.clusters || []).map((c) => (
              <option key={c.clusterId} value={`cluster:${c.clusterId}`}>
                集群 [{c.clusterId}] {c.clusterName} ({c.onlineCount}台)
              </option>
            ))}
          </select>
        </div>

        <div className="row" style={{ gap: 5, fontSize: 12, color: "var(--text-dim)" }}>
          <span>循环</span>
          <input
            type="number"
            min={1}
            max={9999}
            className="input"
            style={{ width: 62, padding: "3px 6px", fontSize: 12 }}
            value={loops}
            onChange={(e) => setLoops(Math.max(1, Number(e.target.value) || 1))}
          />
        </div>

        <div className="row" style={{ gap: 5, fontSize: 12, color: "var(--text-dim)" }}>
          <span>并发</span>
          <input
            type="number"
            min={1}
            max={30}
            className="input"
            style={{ width: 54, padding: "3px 6px", fontSize: 12 }}
            value={concurrency}
            onChange={(e) => setConcurrency(Math.max(1, Math.min(30, Number(e.target.value) || 8)))}
          />
        </div>

        <div style={{ flex: 1 }} />

        {filterSummary && (
          <div className="row" style={{ gap: 6 }}>
            <span className="pill" style={{ color: "var(--accent)", borderColor: "var(--accent)" }}>
              {filterSummary} ({devices.length}/{totalDeviceCount})
            </span>
            <button className="btn btn-xs" onClick={onResetFilters}>
              查看全部
            </button>
          </div>
        )}
      </div>

      <div
        className="page-scroll"
        style={{ display: "grid", gridTemplateColumns: "230px 1.35fr 0.95fr", gap: 12, height: "100%" }}
      >
        {/* Left: Script List */}
        <div className="panel-card" style={{ minHeight: 0, overflow: "hidden" }}>
          <div className="row-between">
            <h3 style={{ margin: 0 }}>📜 脚本库</h3>
            <button className="btn btn-xs btn-primary" onClick={createScript}>
              + 新建
            </button>
          </div>
          <div className="col" style={{ flex: 1, overflowY: "auto", gap: 5 }}>
            {effectiveScripts.map((s) => (
              <div
                key={s.id}
                className={`device-row ${activeScript?.id === s.id ? "selected" : ""}`}
                style={{ cursor: "pointer", padding: "7px 8px", alignItems: "center" }}
                onClick={() => setActiveId(s.id)}
              >
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontWeight: 600, fontSize: 12.5, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {s.name}
                  </div>
                  {s.description && (
                    <div style={{ fontSize: 11, color: "var(--text-dim)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {s.description}
                    </div>
                  )}
                </div>
                <button
                  className="btn btn-xs btn-danger"
                  title="删除脚本"
                  onClick={(e) => {
                    e.stopPropagation();
                    deleteScript(s.id);
                  }}
                >
                  ×
                </button>
              </div>
            ))}
          </div>
          <div style={{ fontSize: 11, color: "var(--text-muted)", lineHeight: 1.55 }}>
            本机集群 ID：<code className="mono">{localClusterId}</code>
            <br />
            支持 <code>cluster.device(clusterId, deviceId)</code> 跨节点精准操控。
          </div>
        </div>

        {/* Center: Editor */}
        <div className="panel-card" style={{ minHeight: 0, overflow: "hidden" }}>
          {activeScript ? (
            <>
              <div className="row" style={{ gap: 8 }}>
                <input
                  className="input"
                  style={{ fontWeight: 600 }}
                  value={activeScript.name}
                  onChange={(e) => updateActive({ name: e.target.value })}
                  placeholder="脚本名称"
                />
                <input
                  className="input"
                  value={activeScript.description || ""}
                  onChange={(e) => updateActive({ description: e.target.value })}
                  placeholder="一句话备注用途..."
                />
              </div>
              <div className="group-chips">
                {API_SNIPPETS.map((sn) => (
                  <button
                    key={sn.label}
                    className="btn btn-xs mono"
                    title="点击插入代码片段"
                    onClick={() => insertSnippet(sn.code)}
                  >
                    + {sn.label}
                  </button>
                ))}
              </div>
              <textarea
                ref={editorRef}
                className="textarea mono"
                spellCheck={false}
                style={{
                  flex: 1,
                  minHeight: 340,
                  resize: "none",
                  lineHeight: 1.55,
                  fontSize: 12.5,
                  tabSize: 2,
                }}
                value={activeScript.code}
                onChange={(e) => updateActive({ code: e.target.value })}
              />
            </>
          ) : (
            <div className="empty-state">点击左侧「+ 新建」创建你的第一个 JS 自动化脚本</div>
          )}
        </div>

        {/* Right: Live Console + SDK Reference */}
        <div className="col" style={{ gap: 12, minHeight: 0 }}>
          <div className="panel-card" style={{ flex: 1, minHeight: 0 }}>
            <div className="row-between">
              <h3 style={{ margin: 0 }}>📟 实时控制台</h3>
              <button className="btn btn-xs" onClick={() => setLogs([])}>
                清空
              </button>
            </div>
            <pre className="log-box mono" style={{ flex: 1, maxHeight: "none", minHeight: 200 }}>
              {logs.length > 0
                ? logs.join("\n")
                : "点击顶部「运行脚本」查看每台设备的实时日志输出..."}
            </pre>
          </div>
          <div className="panel-card" style={{ maxHeight: 220, overflowY: "auto" }}>
            <h3 style={{ margin: 0, fontSize: 13 }}>📘 JS SDK 速查</h3>
            <div className="mono" style={{ fontSize: 11, color: "var(--text-dim)", lineHeight: 1.65 }}>
              <b>触控按键：</b>dev.tap(x,y) · dev.longPress(x,y,ms) · dev.swipe(x1,y1,x2,y2,ms) · dev.scroll(x,y,dx,dy) · dev.home() · dev.back() · dev.recent() · dev.wake()
              <br />
              <b>文本应用：</b>dev.text(s) · dev.setClipboard(s,paste) · dev.startApp(pkg) · dev.stopApp(pkg) · dev.shell(cmd) · dev.screenshot(save)
              <br />
              <b>网络定位：</b>dev.setProxy(cfg) · dev.connectWifi(ssid,pwd) · dev.setLocation(lat,lng,addr) · dev.switchToWifi()
              <br />
              <b>集群寻址：</b>cluster.list() · cluster.devices(cid) · cluster.device(cid, did) · cluster.group(name)
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
