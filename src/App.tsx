import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  apiCall,
  copyToHostClipboard,
  getEnvInfo,
  getWsInfo,
  listenEvent,
  storeGetAll,
  storeSet,
  taskStatus,
  updaterCheck,
} from "./lib/ipc";
import { AdbKeyModal } from "./components/AdbKeyModal";
import { ApiSettingsView } from "./components/ApiSettingsView";
import { BatchOpsView } from "./components/BatchOpsView";
import { LocationView } from "./components/LocationView";
import { NetworkProxyView } from "./components/NetworkProxyView";
import { PhrasesView } from "./components/PhrasesView";
import { Sidebar } from "./components/Sidebar";
import { TasksView } from "./components/TasksView";
import { UpdateModal } from "./components/UpdateModal";
import { WallView } from "./components/WallView";
import {
  DEFAULT_AI_CONFIG,
  DEFAULT_PHRASE_GROUPS,
  DEFAULT_SETTINGS,
  type AiConfig,
  type AppSettings,
  type DeviceGroup,
  type DeviceInfo,
  type DeviceLocationConfig,
  type EnvInfo,
  type MirrorProfile,
  type MirrorState,
  type PhraseGroup,
  type ProxyConfig,
  type QualityPreset,
  type SavedRegion,
  type ScheduledTask,
  type TaskLogEntry,
  type UpdateInfo,
  type WifiPreset,
  type WsInfo,
} from "./types";

type TabKey = "wall" | "batch" | "network" | "location" | "phrases" | "tasks" | "api";

interface ClipboardLog {
  time: string;
  source: string;
  text: string;
}

export const App: React.FC = () => {
  const [tab, setTab] = useState<TabKey>("wall");
  const [devices, setDevices] = useState<DeviceInfo[]>([]);
  const [mirrorStates, setMirrorStates] = useState<Record<string, MirrorState>>({});
  const [selectedSerials, setSelectedSerials] = useState<Set<string>>(new Set());
  const [focusedSerial, setFocusedSerial] = useState<string | null>(null);
  const [syncControl, setSyncControl] = useState<boolean>(false);
  const [activeGroupId, setActiveGroupId] = useState<string>("all");

  const [aliases, setAliases] = useState<Record<string, string>>({});
  const [groups, setGroups] = useState<DeviceGroup[]>([]);
  const [phraseGroups, setPhraseGroups] = useState<PhraseGroup[]>(DEFAULT_PHRASE_GROUPS);
  const [tasks, setTasks] = useState<ScheduledTask[]>([]);
  const [proxies, setProxies] = useState<Record<string, ProxyConfig>>({});
  const [wifiPresets, setWifiPresets] = useState<WifiPreset[]>([]);
  const [locations, setLocations] = useState<Record<string, DeviceLocationConfig>>({});
  const [savedRegions, setSavedRegions] = useState<SavedRegion[]>([]);
  const [aiConfig, setAiConfig] = useState<AiConfig>(DEFAULT_AI_CONFIG);
  const [settings, setSettings] = useState<AppSettings>(DEFAULT_SETTINGS);

  const [wsInfo, setWsInfo] = useState<WsInfo>({
    port: 22221,
    apiUrl: "ws://127.0.0.1:22221/",
    streamBaseUrl: "ws://127.0.0.1:22221/stream",
  });
  const [envInfo, setEnvInfo] = useState<EnvInfo | null>(null);
  const [runningTaskIds, setRunningTaskIds] = useState<string[]>([]);
  const [taskLogs, setTaskLogs] = useState<TaskLogEntry[]>([]);
  const [clipboardLogs, setClipboardLogs] = useState<ClipboardLog[]>([]);
  const [keyModalOpen, setKeyModalOpen] = useState<boolean>(false);
  const [updateModalOpen, setUpdateModalOpen] = useState<boolean>(false);
  const [updateInfo, setUpdateInfo] = useState<UpdateInfo | null>(null);
  const [toast, setToast] = useState<{ msg: string; level: "info" | "ok" | "error" } | null>(null);

  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const mirrorStatesRef = useRef(mirrorStates);
  mirrorStatesRef.current = mirrorStates;

  const showToast = useCallback((msg: string, level: "info" | "ok" | "error" = "info") => {
    setToast({ msg, level });
    window.setTimeout(() => {
      setToast((cur) => (cur?.msg === msg ? null : cur));
    }, 3200);
  }, []);

  // Load persisted store, initial WS/Env info, and subscribe to backend Tauri events.
  useEffect(() => {
    let active = true;
    const unlisteners: (() => void)[] = [];

    (async () => {
      try {
        const [st, ws, env, tstat] = await Promise.all([
          storeGetAll(),
          getWsInfo(),
          getEnvInfo(),
          taskStatus(),
        ]);
        if (!active) return;
        if (st.aliases) setAliases(st.aliases);
        if (st.groups) setGroups(st.groups);
        if (st.phrases && st.phrases.length > 0) setPhraseGroups(st.phrases);
        if (st.tasks) setTasks(st.tasks);
        if (st.proxies) setProxies(st.proxies);
        if (st.wifiPresets) setWifiPresets(st.wifiPresets);
        if (st.locations) setLocations(st.locations);
        if (st.savedRegions) setSavedRegions(st.savedRegions);
        if (st.aiConfig) setAiConfig({ ...DEFAULT_AI_CONFIG, ...st.aiConfig });
        if (st.settings) {
          const isLegacyDefault =
            (!st.settings.qualityVersion || st.settings.qualityVersion < 2) &&
            st.settings.thumbQuality?.maxSize === 400 &&
            st.settings.thumbQuality?.bitRate === 800_000;
          const merged: AppSettings = {
            ...DEFAULT_SETTINGS,
            ...st.settings,
            thumbQuality: isLegacyDefault
              ? DEFAULT_SETTINGS.thumbQuality
              : { ...DEFAULT_SETTINGS.thumbQuality, ...st.settings.thumbQuality },
            mainQuality: isLegacyDefault
              ? DEFAULT_SETTINGS.mainQuality
              : { ...DEFAULT_SETTINGS.mainQuality, ...st.settings.mainQuality },
            qualityVersion: 2,
          };
          setSettings(merged);
          if (isLegacyDefault) {
            storeSet("settings", merged).catch(() => {});
          }
        }
        setWsInfo(ws);
        setEnvInfo(env);
        setRunningTaskIds(tstat.running);
        setTaskLogs(tstat.logs);

        const initial = await apiCall<{ devices: DeviceInfo[]; mirroring: Record<string, MirrorProfile> }>({
          action: "List",
        }).catch(() => null);
        if (active && initial) {
          setDevices(initial.devices);
          const ms: Record<string, MirrorState> = {};
          for (const [serial, profile] of Object.entries(initial.mirroring)) {
            ms[serial] = { serial, state: "running", profile, width: 0, height: 0 };
          }
          setMirrorStates(ms);
        }
      } catch {
        // web preview fallback
      }

      unlisteners.push(
        await listenEvent<DeviceInfo[]>("devices", (list) => {
          setDevices((prevDevices) => {
            // Migrate focusedSerial & selectedSerials seamlessly if a physical device switched USB <-> Wi-Fi
            const oldBySerial = new Map(prevDevices.map((d) => [d.serial, d]));
            const newByHw = new Map(list.map((d) => [d.hardwareSerial || d.serial, d]));
            const onlineSet = new Set(list.filter((d) => d.state === "device").map((d) => d.serial));

            setSelectedSerials((prevSel) => {
              const next = new Set<string>();
              for (const s of prevSel) {
                if (onlineSet.has(s)) {
                  next.add(s);
                } else {
                  const oldDev = oldBySerial.get(s);
                  const migrated = oldDev && newByHw.get(oldDev.hardwareSerial || oldDev.serial);
                  if (migrated && migrated.state === "device") {
                    next.add(migrated.serial);
                  }
                }
              }
              return next;
            });

            setFocusedSerial((prevFocus) => {
              if (!prevFocus) return null;
              if (onlineSet.has(prevFocus)) return prevFocus;
              const oldDev = oldBySerial.get(prevFocus);
              const migrated = oldDev && newByHw.get(oldDev.hardwareSerial || oldDev.serial);
              if (migrated && migrated.state === "device") return migrated.serial;
              return prevFocus;
            });

            return list;
          });
        })
      );

      unlisteners.push(
        await listenEvent<{
          hardwareSerial: string;
          fromSerial: string;
          toSerial: string;
          reason: string;
        }>("device-failover", (ev) => {
          showToast(`${ev.reason} (${ev.fromSerial} → ${ev.toSerial})`, "info");
          setFocusedSerial((cur) => (cur === ev.fromSerial ? ev.toSerial : cur));
          setSelectedSerials((prev) => {
            if (!prev.has(ev.fromSerial)) return prev;
            const next = new Set(prev);
            next.delete(ev.fromSerial);
            next.add(ev.toSerial);
            return next;
          });
        })
      );

      unlisteners.push(
        await listenEvent<MirrorState>("mirror-state", (ev) => {
          setMirrorStates((prev) => ({ ...prev, [ev.serial]: ev }));
        })
      );

      unlisteners.push(
        await listenEvent<WsInfo>("ws-ready", (info) => {
          setWsInfo(info);
        })
      );

      unlisteners.push(
        await listenEvent<{ serial: string; text: string }>("device-clipboard", ({ serial, text }) => {
          setClipboardLogs((prev) => [
            { time: new Date().toLocaleTimeString(), source: serial, text },
            ...prev.slice(0, 49),
          ]);
          if (settingsRef.current.autoClipboardSync) {
            copyToHostClipboard(text).catch(() => {});
          }
        })
      );

      unlisteners.push(
        await listenEvent<TaskLogEntry>("task-log", (entry) => {
          setTaskLogs((prev) => [entry, ...prev.slice(0, 199)]);
        })
      );

      unlisteners.push(
        await listenEvent<string[]>("tasks-running", (ids) => {
          setRunningTaskIds(ids);
        })
      );

      unlisteners.push(
        await listenEvent<ScheduledTask[]>("tasks-updated", (updated) => {
          setTasks(updated);
        })
      );
    })();

    return () => {
      active = false;
      unlisteners.forEach((u) => u());
    };
  }, [showToast]);

  // Automatic update check on startup
  useEffect(() => {
    const timer = window.setTimeout(async () => {
      if (settingsRef.current.autoCheckUpdate === false) return;
      try {
        const info = await updaterCheck();
        setUpdateInfo(info);
        if (info.hasUpdate) {
          setUpdateModalOpen(true);
          showToast(`发现新版本 v${info.latestVersion}，点击可一键更新`, "ok");
        }
      } catch {
        // silent on offline startup
      }
    }, 2500);
    return () => clearTimeout(timer);
  }, [showToast]);

  const startMirror = useCallback(
    async (serials: string[], profile: MirrorProfile, overrideQuality?: QualityPreset) => {
      if (serials.length === 0) return;
      const q =
        overrideQuality ??
        (profile === "main" ? settingsRef.current.mainQuality : settingsRef.current.thumbQuality);
      try {
        await apiCall({
          action: "StartMirror",
          devices: serials,
          profile,
          maxSize: q.maxSize,
          bitRate: q.bitRate,
          maxFps: q.maxFps,
        });
      } catch (e) {
        showToast(`启动投屏失败: ${String(e)}`, "error");
      }
    },
    [showToast]
  );

  /** Update a quality profile and immediately hot-reload active streams using it. */
  const handleApplyQuality = useCallback(
    async (profile: MirrorProfile, quality: QualityPreset) => {
      setSettings((prev) => {
        const next: AppSettings = {
          ...prev,
          qualityVersion: 2,
          ...(profile === "main" ? { mainQuality: quality } : { thumbQuality: quality }),
        };
        settingsRef.current = next;
        storeSet("settings", next).catch(() => {});
        return next;
      });
      const affected = Object.values(mirrorStatesRef.current)
        .filter((m) => m.state === "running" && (m.profile || "thumb") === profile)
        .map((m) => m.serial);
      if (affected.length > 0) {
        showToast(
          `正在将 ${affected.length} 台${profile === "main" ? "主控大窗" : "小窗"}切换为 ${
            quality.maxSize === 0 ? "原画" : `${quality.maxSize}p`
          } · ${(quality.bitRate / 1_000_000).toFixed(1)}Mbps...`,
          "info"
        );
        await startMirror(affected, profile, quality);
      } else {
        showToast("画质已更新，下次开启投屏生效", "ok");
      }
    },
    [showToast, startMirror]
  );

  const handleApplyAllRunningQuality = useCallback(async () => {
    const thumbList = Object.values(mirrorStatesRef.current)
      .filter((m) => m.state === "running" && (m.profile || "thumb") === "thumb")
      .map((m) => m.serial);
    const mainList = Object.values(mirrorStatesRef.current)
      .filter((m) => m.state === "running" && m.profile === "main")
      .map((m) => m.serial);
    if (thumbList.length === 0 && mainList.length === 0) {
      showToast("当前没有正在投屏的设备，配置已保存", "info");
      return;
    }
    showToast(`正在按新画质重载 ${thumbList.length + mainList.length} 台设备...`, "info");
    if (thumbList.length > 0) await startMirror(thumbList, "thumb");
    if (mainList.length > 0) await startMirror(mainList, "main");
    showToast("新画质已应用到全部投屏设备", "ok");
  }, [showToast, startMirror]);

  const stopMirror = useCallback(
    async (serials: string[]) => {
      if (serials.length === 0) return;
      try {
        await apiCall({ action: "StopMirror", devices: serials });
      } catch (e) {
        showToast(`停止投屏失败: ${String(e)}`, "error");
      }
    },
    [showToast]
  );

  /**
   * Dual-stream quality orchestration (key for 30-80 device walls):
   * Focusing a device upgrades it to Main (HD 60fps); unfocusing downgrades
   * the previous focused device back to Thumb (low bitrate preview) if still running.
   */
  const handleFocusDevice = useCallback(
    (nextSerial: string | null) => {
      const prevSerial = focusedSerial;
      if (prevSerial === nextSerial) return;
      setFocusedSerial(nextSerial);

      if (prevSerial && mirrorStatesRef.current[prevSerial]?.state === "running") {
        startMirror([prevSerial], "thumb");
      }
      if (nextSerial) {
        setTab("wall");
        startMirror([nextSerial], "main");
      }
    },
    [focusedSerial, startMirror]
  );

  const handleUpdateSettings = useCallback((patch: Partial<AppSettings>) => {
    setSettings((prev) => {
      const next = { ...prev, ...patch };
      storeSet("settings", next).catch(() => {});
      return next;
    });
  }, []);

  const handleRenameDevice = useCallback((serial: string, alias: string) => {
    setAliases((prev) => {
      const next = { ...prev };
      if (alias) next[serial] = alias;
      else delete next[serial];
      storeSet("aliases", next).catch(() => {});
      return next;
    });
  }, []);

  const handleCreateGroup = useCallback(
    (name: string, serials: string[]) => {
      const g: DeviceGroup = { id: `g-${Date.now()}`, name, serials };
      setGroups((prev) => {
        const next = [...prev, g];
        storeSet("groups", next).catch(() => {});
        return next;
      });
      showToast(`已创建分组「${name}」`, "ok");
    },
    [showToast]
  );

  const handleDeleteGroup = useCallback(
    (id: string) => {
      setGroups((prev) => {
        const next = prev.filter((g) => g.id !== id);
        storeSet("groups", next).catch(() => {});
        return next;
      });
      if (activeGroupId === id) setActiveGroupId("all");
    },
    [activeGroupId]
  );

  const handleAssignToGroup = useCallback(
    (groupId: string, serials: string[]) => {
      setGroups((prev) => {
        const next = prev.map((g) => (g.id === groupId ? { ...g, serials } : g));
        storeSet("groups", next).catch(() => {});
        return next;
      });
      showToast(`已更新分组设备 (${serials.length} 台)`, "ok");
    },
    [showToast]
  );

  const handleSwitchToWifi = useCallback(
    async (serials: string[]) => {
      if (serials.length === 0) return;
      showToast(`正在将 ${serials.length} 台设备切换为 Wi-Fi ADB...`, "info");
      try {
        const res = await apiCall<Record<string, { ok: boolean; data?: { address?: string }; error?: string }>>({
          action: "SwitchToWifi",
          devices: serials,
          port: 5555,
        });
        const entries = Object.values(res || {});
        const okCount = entries.filter((r) => r.ok).length;
        const failErr = entries.find((r) => !r.ok)?.error;
        if (okCount === serials.length) {
          showToast(`已成功切换 ${okCount} 台设备为 Wi-Fi ADB（断网将自动切回 USB）`, "ok");
        } else if (okCount > 0) {
          showToast(`部分切换成功（${okCount}/${serials.length}），失败原因：${failErr || "未连 Wi-Fi"}`, "info");
        } else {
          showToast(`转 Wi-Fi 失败：${failErr || "请先确认手机已连接同局域网 Wi-Fi"}`, "error");
        }
      } catch (e) {
        showToast(`转 Wi-Fi 失败: ${String(e)}`, "error");
      }
    },
    [showToast]
  );

  const handleSwitchToUsb = useCallback(
    async (serials: string[]) => {
      if (serials.length === 0) return;
      try {
        await apiCall({ action: "SwitchToUsb", devices: serials, disconnectWifi: false });
        showToast(`已将 ${serials.length} 台设备切回 USB 通道`, "ok");
      } catch (e) {
        showToast(`切回 USB 失败: ${String(e)}`, "error");
      }
    },
    [showToast]
  );

  const handleEnableWifi = useCallback(
    (serial: string) => handleSwitchToWifi([serial]),
    [handleSwitchToWifi]
  );

  const handleSavePhrases = useCallback((next: PhraseGroup[]) => {
    setPhraseGroups(next);
    storeSet("phrases", next).catch(() => {});
  }, []);

  const handleSaveTasks = useCallback((next: ScheduledTask[]) => {
    setTasks(next);
    storeSet("tasks", next).catch(() => {});
  }, []);

  const handleSaveProxies = useCallback((next: Record<string, ProxyConfig>) => {
    setProxies(next);
    storeSet("proxies", next).catch(() => {});
  }, []);

  const handleSaveWifiPresets = useCallback((next: WifiPreset[]) => {
    setWifiPresets(next);
    storeSet("wifiPresets", next).catch(() => {});
  }, []);

  const handleSaveLocations = useCallback((next: Record<string, DeviceLocationConfig>) => {
    setLocations(next);
    storeSet("locations", next).catch(() => {});
  }, []);

  const handleSaveRegions = useCallback((next: SavedRegion[]) => {
    setSavedRegions(next);
    storeSet("savedRegions", next).catch(() => {});
  }, []);

  const handleSaveAiConfig = useCallback((next: AiConfig) => {
    setAiConfig(next);
    storeSet("aiConfig", next).catch(() => {});
  }, []);

  const visibleWallDevices = useMemo(() => {
    if (activeGroupId === "all") return devices;
    const grp = groups.find((g) => g.id === activeGroupId);
    if (!grp) return devices;
    return devices.filter((d) => grp.serials.includes(d.serial));
  }, [devices, groups, activeGroupId]);

  const onlineCount = devices.filter((d) => d.state === "device").length;
  const unauthorizedCount = devices.filter((d) => d.state === "unauthorized").length;
  const mirroringCount = Object.values(mirrorStates).filter((m) => m.state === "running").length;

  return (
    <div className="app-shell">
      {/* Top Bar */}
      <header className="topbar">
        <div className="brand">
          <div className="brand-mark">MH</div>
          <span>MirrorHub 投屏群控</span>
        </div>

        <nav className="nav-tabs">
          {(
            [
              ["wall", "📱 投屏墙"],
              ["batch", "⚡ 批量运维"],
              ["network", "🌐 网络与代理"],
              ["location", "📍 模拟定位"],
              ["phrases", "💬 话术"],
              ["tasks", "🕒 任务"],
              ["api", "🔌 设置"],
            ] as [TabKey, string][]
          ).map(([key, label]) => (
            <button
              key={key}
              className={`nav-tab ${tab === key ? "active" : ""}`}
              onClick={() => setTab(key)}
            >
              {label}
            </button>
          ))}
        </nav>

        <div className="topbar-right">
          <button
            className={`btn btn-sm ${updateInfo?.hasUpdate ? "btn-ok" : ""}`}
            title="检查 GitHub 最新版本并一键下载安装"
            onClick={() => setUpdateModalOpen(true)}
          >
            {updateInfo?.hasUpdate ? `⬆️ 新版 v${updateInfo.latestVersion}` : "⬆️ 更新"}
          </button>
          <button
            className={`btn btn-sm ${unauthorizedCount > 0 ? "btn-primary" : ""}`}
            title="导入主板机 ADB 密钥（adbkey / adbkey.pub）或管理多厂商共存密钥"
            onClick={() => setKeyModalOpen(true)}
          >
            🔑 密钥{unauthorizedCount > 0 ? ` (${unauthorizedCount})` : ""}
          </button>
          {syncControl && (
            <span className="pill sync">⚡ 群控同步中 ({selectedSerials.size}台)</span>
          )}
          <span className={`pill ${onlineCount > 0 ? "ok" : ""}`}>
            <span className={`dot ${onlineCount > 0 ? "ok" : ""}`} />
            在线 {onlineCount} · 投屏 {mirroringCount}
          </span>
          <span className="pill mono" title="本地自动化 WebSocket 接口地址">
            WS :{wsInfo.port}
          </span>
        </div>
      </header>

      {/* Main Split */}
      <div className="body-split">
        <Sidebar
          devices={devices}
          mirrorStates={mirrorStates}
          aliases={aliases}
          groups={groups}
          selectedSerials={selectedSerials}
          focusedSerial={focusedSerial}
          activeGroupId={activeGroupId}
          onSelectGroup={setActiveGroupId}
          onToggleSelect={(serial) => {
            setSelectedSerials((prev) => {
              const next = new Set(prev);
              if (next.has(serial)) next.delete(serial);
              else next.add(serial);
              return next;
            });
          }}
          onSelectMany={(serials) => setSelectedSerials(new Set(serials))}
          onFocusDevice={handleFocusDevice}
          onRenameDevice={handleRenameDevice}
          onCreateGroup={handleCreateGroup}
          onDeleteGroup={handleDeleteGroup}
          onAssignToGroup={handleAssignToGroup}
          onEnableWifi={handleEnableWifi}
          onSwitchToUsb={(s) => handleSwitchToUsb([s])}
          onOpenKeyModal={() => setKeyModalOpen(true)}
        />

        {tab === "wall" && (
          <WallView
            devices={visibleWallDevices}
            mirrorStates={mirrorStates}
            aliases={aliases}
            selectedSerials={selectedSerials}
            focusedSerial={focusedSerial}
            syncControl={syncControl}
            streamBaseUrl={wsInfo.streamBaseUrl}
            settings={settings}
            phraseGroups={phraseGroups}
            onToggleSync={() => setSyncControl((v) => !v)}
            onToggleSelect={(serial) => {
              setSelectedSerials((prev) => {
                const next = new Set(prev);
                if (next.has(serial)) next.delete(serial);
                else next.add(serial);
                return next;
              });
            }}
            onFocusDevice={handleFocusDevice}
            onStartMirror={startMirror}
            onStopMirror={stopMirror}
            onSwitchToWifi={handleSwitchToWifi}
            onSwitchToUsb={handleSwitchToUsb}
            onApplyQuality={handleApplyQuality}
            onUpdateSettings={handleUpdateSettings}
            onToast={showToast}
          />
        )}

        {tab === "batch" && (
          <BatchOpsView
            devices={devices}
            selectedSerials={selectedSerials}
            onToast={showToast}
          />
        )}

        {tab === "network" && (
          <NetworkProxyView
            devices={devices}
            aliases={aliases}
            selectedSerials={selectedSerials}
            proxies={proxies}
            wifiPresets={wifiPresets}
            onSaveProxies={handleSaveProxies}
            onSaveWifiPresets={handleSaveWifiPresets}
            onToast={showToast}
          />
        )}

        {tab === "location" && (
          <LocationView
            devices={devices}
            aliases={aliases}
            selectedSerials={selectedSerials}
            locations={locations}
            savedRegions={savedRegions}
            aiConfig={aiConfig}
            onSaveLocations={handleSaveLocations}
            onSaveRegions={handleSaveRegions}
            onSaveAiConfig={handleSaveAiConfig}
            onToast={showToast}
          />
        )}

        {tab === "phrases" && (
          <PhrasesView
            devices={devices}
            selectedSerials={selectedSerials}
            phraseGroups={phraseGroups}
            clipboardLogs={clipboardLogs}
            settings={settings}
            onSavePhrases={handleSavePhrases}
            onUpdateSettings={handleUpdateSettings}
            onToast={showToast}
          />
        )}

        {tab === "tasks" && (
          <TasksView
            tasks={tasks}
            groups={groups}
            selectedSerials={selectedSerials}
            runningTaskIds={runningTaskIds}
            taskLogs={taskLogs}
            onSaveTasks={handleSaveTasks}
            onToast={showToast}
          />
        )}

        {tab === "api" && (
          <ApiSettingsView
            wsInfo={wsInfo}
            envInfo={envInfo}
            settings={settings}
            onUpdateSettings={handleUpdateSettings}
            onApplyAllQuality={handleApplyAllRunningQuality}
            onToast={showToast}
          />
        )}
      </div>

      <AdbKeyModal
        open={keyModalOpen}
        unauthorizedCount={unauthorizedCount}
        onClose={() => setKeyModalOpen(false)}
        onToast={showToast}
      />

      <UpdateModal
        open={updateModalOpen}
        info={updateInfo}
        autoCheckUpdate={settings.autoCheckUpdate !== false}
        onInfoChange={setUpdateInfo}
        onToggleAutoCheck={(v) => handleUpdateSettings({ autoCheckUpdate: v })}
        onClose={() => setUpdateModalOpen(false)}
        onToast={showToast}
      />

      {toast && <div className={`toast ${toast.level}`}>{toast.msg}</div>}
    </div>
  );
};
