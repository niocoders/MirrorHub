import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  apiCall,
  clusterGetInfo,
  copyToHostClipboard,
  getEnvInfo,
  getWsInfo,
  listenEvent,
  storeGetAll,
  storeSet,
  taskStatus,
  updaterCheck,
} from "./lib/ipc";
import {
  deviceDisplayName,
  deviceKey,
  deviceMatchesGroup,
  GROUP_COLORS,
  moveKeyInOrder,
  reorderKeys,
  sortDevices,
} from "./lib/deviceUtils";
import { AdbKeyModal } from "./components/AdbKeyModal";
import { ApiSettingsView } from "./components/ApiSettingsView";
import { BatchOpsView } from "./components/BatchOpsView";
import { ClusterView } from "./components/ClusterView";
import { GroupManagerModal } from "./components/GroupManagerModal";
import { LocationView } from "./components/LocationView";
import { NetworkProxyView } from "./components/NetworkProxyView";
import { PhrasesView } from "./components/PhrasesView";
import { DEFAULT_USER_SCRIPTS, ScriptsView } from "./components/ScriptsView";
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
  type ClusterInfo,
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
  type SortMode,
  type StatusFilter,
  type TaskLogEntry,
  type UpdateInfo,
  type UserScript,
  type WifiPreset,
  type WsInfo,
} from "./types";

type TabKey =
  | "wall"
  | "scripts"
  | "cluster"
  | "batch"
  | "network"
  | "location"
  | "phrases"
  | "tasks"
  | "api";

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

  // Global group & filter state (shared across Sidebar, WallView, Network, Location, Batch, Phrases, Scripts)
  const [activeGroupId, setActiveGroupId] = useState<string>("all");
  const [searchQuery, setSearchQuery] = useState<string>("");
  const [transportFilter, setTransportFilter] = useState<"all" | "usb" | "wifi">("all");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");

  // Persisted workspace data
  const [aliases, setAliases] = useState<Record<string, string>>({});
  const [deviceIds, setDeviceIds] = useState<Record<string, string>>({});
  const [groups, setGroups] = useState<DeviceGroup[]>([]);
  const [deviceOrder, setDeviceOrder] = useState<string[]>([]);
  const [scripts, setScripts] = useState<UserScript[]>(DEFAULT_USER_SCRIPTS);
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
  const [clusterInfo, setClusterInfo] = useState<ClusterInfo | null>(null);
  const [runningTaskIds, setRunningTaskIds] = useState<string[]>([]);
  const [taskLogs, setTaskLogs] = useState<TaskLogEntry[]>([]);
  const [clipboardLogs, setClipboardLogs] = useState<ClipboardLog[]>([]);

  const [keyModalOpen, setKeyModalOpen] = useState<boolean>(false);
  const [groupModalOpen, setGroupModalOpen] = useState<boolean>(false);
  const [groupModalInitialId, setGroupModalInitialId] = useState<string | null>(null);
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

  const refreshClusterInfo = useCallback(async () => {
    try {
      const info = await clusterGetInfo();
      setClusterInfo(info);
    } catch {
      // ignore in browser preview
    }
  }, []);

  // Load persisted store, initial WS/Env/Cluster info, and subscribe to backend Tauri events.
  useEffect(() => {
    let active = true;
    const unlisteners: (() => void)[] = [];

    (async () => {
      try {
        const [st, ws, env, tstat, clInfo] = await Promise.all([
          storeGetAll(),
          getWsInfo(),
          getEnvInfo(),
          taskStatus(),
          clusterGetInfo().catch(() => null),
        ]);
        if (!active) return;
        if (st.aliases) setAliases(st.aliases);
        if (st.deviceIds) setDeviceIds(st.deviceIds);
        if (st.groups) setGroups(st.groups);
        if (st.deviceOrder) setDeviceOrder(st.deviceOrder);
        if (st.scripts && st.scripts.length > 0) setScripts(st.scripts);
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
        if (clInfo) setClusterInfo(clInfo);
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
        await listenEvent("cluster-updated", () => {
          refreshClusterInfo();
        })
      );

      unlisteners.push(
        await listenEvent("cluster-agent-status", () => {
          refreshClusterInfo();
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
  }, [showToast, refreshClusterInfo]);

  // Periodically refresh cluster snapshot while viewing Cluster or Scripts tab
  useEffect(() => {
    if (tab !== "cluster" && tab !== "scripts") return;
    refreshClusterInfo();
    const id = window.setInterval(refreshClusterInfo, 4000);
    return () => window.clearInterval(id);
  }, [tab, refreshClusterInfo]);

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

  // Esc key closes modals or exits fullscreen/focused master pane
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (groupModalOpen) {
        setGroupModalOpen(false);
        return;
      }
      if (keyModalOpen) {
        setKeyModalOpen(false);
        return;
      }
      if (updateModalOpen) {
        setUpdateModalOpen(false);
        return;
      }
      if (settingsRef.current.masterSize === "fullscreen") {
        setSettings((prev) => {
          const next = { ...prev, masterSize: "normal" as const };
          storeSet("settings", next).catch(() => {});
          return next;
        });
        return;
      }
      if (focusedSerial) {
        setFocusedSerial(null);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [groupModalOpen, keyModalOpen, updateModalOpen, focusedSerial]);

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

  const handleRenameDevice = useCallback((key: string, alias: string) => {
    setAliases((prev) => {
      const next = { ...prev };
      if (alias) next[key] = alias;
      else delete next[key];
      storeSet("aliases", next).catch(() => {});
      return next;
    });
  }, []);

  const handleBatchRename = useCallback((updates: Record<string, string>) => {
    setAliases((prev) => {
      const next = { ...prev, ...updates };
      storeSet("aliases", next).catch(() => {});
      return next;
    });
  }, []);

  const handleSaveDeviceIds = useCallback((next: Record<string, string>) => {
    setDeviceIds(next);
    storeSet("deviceIds", next).catch(() => {});
  }, []);

  const handleSaveGroups = useCallback(
    (next: DeviceGroup[]) => {
      setGroups(next);
      storeSet("groups", next).catch(() => {});
      if (
        activeGroupId !== "all" &&
        activeGroupId !== "ungrouped" &&
        !next.some((g) => g.id === activeGroupId)
      ) {
        setActiveGroupId("all");
      }
    },
    [activeGroupId]
  );

  const handleCreateGroup = useCallback(
    (name: string, keys: string[]) => {
      const g: DeviceGroup = {
        id: `g-${Date.now()}`,
        name,
        color: GROUP_COLORS[groups.length % GROUP_COLORS.length],
        serials: Array.from(new Set(keys)),
      };
      const next = [...groups, g];
      setGroups(next);
      storeSet("groups", next).catch(() => {});
      setActiveGroupId(g.id);
      showToast(`已创建分组「${name}」（${g.serials.length} 台）并切换查看`, "ok");
    },
    [groups, showToast]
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

  const handleAddSelectedToGroup = useCallback(
    (groupId: string) => {
      const selectedKeys = devices
        .filter((d) => selectedSerials.has(d.serial))
        .map((d) => deviceKey(d));
      if (selectedKeys.length === 0) return;
      const target = groups.find((g) => g.id === groupId);
      if (!target) return;
      const merged = Array.from(new Set([...target.serials, ...selectedKeys]));
      const next = groups.map((g) => (g.id === groupId ? { ...g, serials: merged } : g));
      setGroups(next);
      storeSet("groups", next).catch(() => {});
      showToast(`已将 ${selectedKeys.length} 台设备加入「${target.name}」`, "ok");
    },
    [devices, selectedSerials, groups, showToast]
  );

  const handleRemoveFromActiveGroup = useCallback(
    (key: string) => {
      if (activeGroupId === "all" || activeGroupId === "ungrouped") return;
      const targetDev = devices.find((d) => deviceKey(d) === key);
      const dropKeys = new Set(
        [key, targetDev?.serial, targetDev?.usbSerial, targetDev?.wifiSerial].filter(
          (x): x is string => !!x
        )
      );
      const next = groups.map((g) =>
        g.id === activeGroupId
          ? { ...g, serials: g.serials.filter((s) => !dropKeys.has(s)) }
          : g
      );
      setGroups(next);
      storeSet("groups", next).catch(() => {});
      showToast("已将该设备移出当前分组", "info");
    },
    [activeGroupId, devices, groups, showToast]
  );

  // ---- Ordering & Global Filtering (drives ALL tabs!) ----
  const sortMode: SortMode = settings.sortMode || "custom";

  const activeGroupObj = useMemo(
    () =>
      activeGroupId !== "all" && activeGroupId !== "ungrouped"
        ? groups.find((g) => g.id === activeGroupId) || null
        : null,
    [groups, activeGroupId]
  );

  // Global sorted list of all devices (used by GroupManagerModal and as base order)
  const orderedAllDevices = useMemo(
    () => sortDevices(devices, deviceOrder, sortMode, aliases, mirrorStates),
    [devices, deviceOrder, sortMode, aliases, mirrorStates]
  );

  // Strictly filtered & ordered list shown on EVERY page (Wall / Batch / Network / Location / Phrases / Scripts)
  const visibleDevices = useMemo(() => {
    // 1. Group filter
    let subset = devices;
    if (activeGroupId === "ungrouped") {
      subset = devices.filter((d) => !groups.some((g) => deviceMatchesGroup(d, g)));
    } else if (activeGroupObj) {
      subset = devices.filter((d) => deviceMatchesGroup(d, activeGroupObj));
    }

    // 2. Transport, Status & Search filter
    const q = searchQuery.trim().toLowerCase();
    subset = subset.filter((d) => {
      if (transportFilter !== "all" && d.transport !== transportFilter) return false;
      const isOnline = d.state === "device";
      const isMirroring = mirrorStates[d.serial]?.state === "running";
      if (statusFilter === "online" && !isOnline) return false;
      if (statusFilter === "mirroring" && !isMirroring) return false;
      if (statusFilter === "offline" && isOnline) return false;
      if (!q) return true;
      const name = deviceDisplayName(d, aliases).toLowerCase();
      const did = (deviceIds[deviceKey(d)] || "").toLowerCase();
      return (
        name.includes(q) ||
        did.includes(q) ||
        d.serial.toLowerCase().includes(q) ||
        (d.hardwareSerial || "").toLowerCase().includes(q) ||
        d.model.toLowerCase().includes(q) ||
        (d.wlanIp || "").toLowerCase().includes(q)
      );
    });

    // 3. Apply ordering (inside a group, respect group's own member order first, then global deviceOrder!)
    const effectiveOrder = activeGroupObj
      ? [...activeGroupObj.serials, ...deviceOrder]
      : deviceOrder;
    return sortDevices(subset, effectiveOrder, sortMode, aliases, mirrorStates);
  }, [
    devices,
    groups,
    activeGroupId,
    activeGroupObj,
    searchQuery,
    transportFilter,
    statusFilter,
    mirrorStates,
    aliases,
    deviceIds,
    deviceOrder,
    sortMode,
  ]);

  // Intersect checked selection with currently visible devices so actions never hit hidden devices!
  const visibleSelectedSerials = useMemo(() => {
    const visibleSet = new Set(visibleDevices.map((d) => d.serial));
    const next = new Set<string>();
    for (const s of selectedSerials) {
      if (visibleSet.has(s)) next.add(s);
    }
    return next;
  }, [visibleDevices, selectedSerials]);

  // If user switches groups/filters and focused device is no longer in the visible set, close its focus cleanly
  useEffect(() => {
    if (!focusedSerial) return;
    if (!visibleDevices.some((d) => d.serial === focusedSerial)) {
      setFocusedSerial(null);
    }
  }, [visibleDevices, focusedSerial]);

  const hasActiveFilter =
    activeGroupId !== "all" ||
    searchQuery.trim().length > 0 ||
    transportFilter !== "all" ||
    statusFilter !== "all";

  const filterSummary = useMemo(() => {
    if (!hasActiveFilter) return null;
    const parts: string[] = [];
    if (activeGroupId === "ungrouped") parts.push("未分组");
    else if (activeGroupObj) parts.push(`分组「${activeGroupObj.name}」`);
    if (transportFilter !== "all") parts.push(`通道 ${transportFilter.toUpperCase()}`);
    if (statusFilter === "online") parts.push("仅在线");
    else if (statusFilter === "mirroring") parts.push("仅投屏中");
    else if (statusFilter === "offline") parts.push("离线/未授权");
    if (searchQuery.trim()) parts.push(`关键词「${searchQuery.trim()}」`);
    return parts.join(" · ");
  }, [hasActiveFilter, activeGroupId, activeGroupObj, transportFilter, statusFilter, searchQuery]);

  const handleResetFilters = useCallback(() => {
    setActiveGroupId("all");
    setSearchQuery("");
    setTransportFilter("all");
    setStatusFilter("all");
  }, []);

  // Custom drag-and-drop & up/down reorder handler (works both globally and inside active group!)
  const persistOrderForCurrentView = useCallback(
    (newVisibleKeys: string[]) => {
      if (sortMode !== "custom") {
        handleUpdateSettings({ sortMode: "custom" });
      }
      if (activeGroupObj) {
        // Reorder inside the active group, keeping any offline/filtered group members appended cleanly
        const visSet = new Set(newVisibleKeys);
        const remaining = activeGroupObj.serials.filter((s) => !visSet.has(s));
        const nextSerials = [...newVisibleKeys, ...remaining];
        const nextGroups = groups.map((g) =>
          g.id === activeGroupObj.id ? { ...g, serials: nextSerials } : g
        );
        setGroups(nextGroups);
        storeSet("groups", nextGroups).catch(() => {});
      } else {
        // Reorder globally while keeping hidden/offline keys in relative position
        const visSet = new Set(newVisibleKeys);
        const allKeys = orderedAllDevices.map((d) => deviceKey(d));
        const hiddenKeys = allKeys.filter((k) => !visSet.has(k));
        const offlineSaved = deviceOrder.filter(
          (k) => !visSet.has(k) && !hiddenKeys.includes(k)
        );
        const nextOrder = Array.from(new Set([...newVisibleKeys, ...hiddenKeys, ...offlineSaved]));
        setDeviceOrder(nextOrder);
        storeSet("deviceOrder", nextOrder).catch(() => {});
      }
    },
    [sortMode, handleUpdateSettings, activeGroupObj, groups, orderedAllDevices, deviceOrder]
  );

  const handleReorderDevices = useCallback(
    (fromKey: string, toKey: string) => {
      const currentKeys = visibleDevices.map((d) => deviceKey(d));
      const nextKeys = reorderKeys(currentKeys, fromKey, toKey);
      persistOrderForCurrentView(nextKeys);
    },
    [visibleDevices, persistOrderForCurrentView]
  );

  const handleMoveDevice = useCallback(
    (key: string, action: "up" | "down" | "top") => {
      const currentKeys = visibleDevices.map((d) => deviceKey(d));
      const nextKeys = moveKeyInOrder(currentKeys, key, action);
      persistOrderForCurrentView(nextKeys);
    },
    [visibleDevices, persistOrderForCurrentView]
  );

  const handleApplySortAsCustom = useCallback(() => {
    const currentKeys = visibleDevices.map((d) => deviceKey(d));
    persistOrderForCurrentView(currentKeys);
    showToast("已将当前排序锁定为自定义顺序", "ok");
  }, [visibleDevices, persistOrderForCurrentView, showToast]);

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

  const handleSaveScripts = useCallback((next: UserScript[]) => {
    setScripts(next);
    storeSet("scripts", next).catch(() => {});
  }, []);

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

  const onlineCount = devices.filter((d) => d.state === "device").length;
  const unauthorizedCount = devices.filter((d) => d.state === "unauthorized").length;
  const mirroringCount = Object.values(mirrorStates).filter((m) => m.state === "running").length;
  const sidebarCollapsed = !!settings.sidebarCollapsed;
  const remoteNodeCount = Math.max(0, (clusterInfo?.clusters.length || 1) - 1);

  return (
    <div className="app-shell">
      {/* Top Bar */}
      <header className="topbar">
        <div className="row" style={{ gap: 8 }}>
          <button
            className="btn btn-xs"
            title={sidebarCollapsed ? "展开左侧设备与分组栏" : "收起侧栏以获得更大投屏墙空间"}
            onClick={() => handleUpdateSettings({ sidebarCollapsed: !sidebarCollapsed })}
          >
            {sidebarCollapsed ? "☰" : "◧"}
          </button>
          <div className="brand">
            <div className="brand-mark">MH</div>
            <span>MirrorHub</span>
          </div>
        </div>

        <nav className="nav-tabs">
          {(
            [
              ["wall", "📱 投屏墙"],
              ["scripts", "📜 JS脚本"],
              ["cluster", remoteNodeCount > 0 ? `☁️ 集群(${remoteNodeCount + 1})` : "☁️ 集群后台"],
              ["batch", "⚡ 批量运维"],
              ["network", "🌐 网络代理"],
              ["location", "📍 模拟定位"],
              ["phrases", "💬 话术"],
              ["tasks", "🕒 任务"],
              ["api", "⚙️ 设置"],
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
            {updateInfo?.hasUpdate ? `⬆️ v${updateInfo.latestVersion}` : "⬆️ 更新"}
          </button>
          <button
            className={`btn btn-sm ${unauthorizedCount > 0 ? "btn-primary" : ""}`}
            title="导入主板机 ADB 密钥（adbkey / adbkey.pub）或管理多厂商共存密钥"
            onClick={() => setKeyModalOpen(true)}
          >
            🔑 密钥{unauthorizedCount > 0 ? ` (${unauthorizedCount})` : ""}
          </button>
          {syncControl && (
            <span className="pill sync">⚡ 同步 ({visibleSelectedSerials.size})</span>
          )}
          <span className={`pill ${onlineCount > 0 ? "ok" : ""}`}>
            <span className={`dot ${onlineCount > 0 ? "ok" : ""}`} />
            在线 {onlineCount} · 投屏 {mirroringCount}
          </span>
        </div>
      </header>

      {/* Main Split */}
      <div className="body-split">
        {!sidebarCollapsed && (
          <Sidebar
            allDevices={orderedAllDevices}
            visibleDevices={visibleDevices}
            mirrorStates={mirrorStates}
            aliases={aliases}
            deviceIds={deviceIds}
            groups={groups}
            selectedSerials={visibleSelectedSerials}
            focusedSerial={focusedSerial}
            activeGroupId={activeGroupId}
            searchQuery={searchQuery}
            transportFilter={transportFilter}
            statusFilter={statusFilter}
            sortMode={sortMode}
            hasActiveFilter={hasActiveFilter}
            onSelectGroup={setActiveGroupId}
            onSearchChange={setSearchQuery}
            onTransportFilterChange={setTransportFilter}
            onStatusFilterChange={setStatusFilter}
            onSortModeChange={(m) => handleUpdateSettings({ sortMode: m })}
            onResetFilters={handleResetFilters}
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
            onAddSelectedToGroup={handleAddSelectedToGroup}
            onRemoveFromActiveGroup={handleRemoveFromActiveGroup}
            onOpenGroupModal={(gid) => {
              setGroupModalInitialId(gid ?? null);
              setGroupModalOpen(true);
            }}
            onReorderDevices={handleReorderDevices}
            onMoveDevice={handleMoveDevice}
            onApplySortAsCustom={handleApplySortAsCustom}
            onEnableWifi={handleEnableWifi}
            onSwitchToUsb={(s) => handleSwitchToUsb([s])}
            onOpenKeyModal={() => setKeyModalOpen(true)}
          />
        )}

        <div className="workspace">
          {/* Global filter context bar for secondary device pages */}
          {filterSummary &&
            tab !== "wall" &&
            tab !== "scripts" &&
            tab !== "api" &&
            tab !== "tasks" && (
              <div className="filter-banner">
                <div className="row" style={{ gap: 8 }}>
                  <span>🔍 当前页面仅展示与操作：{filterSummary}</span>
                  <span className="tag">
                    {visibleDevices.length} / {devices.length} 台
                  </span>
                </div>
                <button className="btn btn-xs btn-primary" onClick={handleResetFilters}>
                  显示全部 ({devices.length})
                </button>
              </div>
            )}

          {tab === "wall" && (
            <WallView
              devices={visibleDevices}
              totalDeviceCount={devices.length}
              filterSummary={filterSummary}
              mirrorStates={mirrorStates}
              aliases={aliases}
              deviceIds={deviceIds}
              groups={groups}
              selectedSerials={visibleSelectedSerials}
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
              onReorderDevices={handleReorderDevices}
              onResetFilters={handleResetFilters}
              onOpenGroupModal={() => {
                setGroupModalInitialId(activeGroupObj?.id ?? null);
                setGroupModalOpen(true);
              }}
              onToast={showToast}
            />
          )}

          {tab === "scripts" && (
            <ScriptsView
              devices={visibleDevices}
              totalDeviceCount={devices.length}
              filterSummary={filterSummary}
              aliases={aliases}
              deviceIds={deviceIds}
              groups={groups}
              selectedSerials={visibleSelectedSerials}
              clusterInfo={clusterInfo}
              scripts={scripts}
              onSaveScripts={handleSaveScripts}
              onResetFilters={handleResetFilters}
              onToast={showToast}
            />
          )}

          {tab === "cluster" && (
            <ClusterView
              devices={visibleDevices}
              aliases={aliases}
              deviceIds={deviceIds}
              clusterInfo={clusterInfo}
              onRefreshCluster={refreshClusterInfo}
              onClusterInfoUpdated={setClusterInfo}
              onSaveDeviceIds={handleSaveDeviceIds}
              onToast={showToast}
            />
          )}

          {tab === "batch" && (
            <BatchOpsView
              devices={visibleDevices}
              selectedSerials={visibleSelectedSerials}
              onToast={showToast}
            />
          )}

          {tab === "network" && (
            <NetworkProxyView
              devices={visibleDevices}
              aliases={aliases}
              selectedSerials={visibleSelectedSerials}
              proxies={proxies}
              wifiPresets={wifiPresets}
              onSaveProxies={handleSaveProxies}
              onSaveWifiPresets={handleSaveWifiPresets}
              onToast={showToast}
            />
          )}

          {tab === "location" && (
            <LocationView
              devices={visibleDevices}
              aliases={aliases}
              selectedSerials={visibleSelectedSerials}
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
              devices={visibleDevices}
              selectedSerials={visibleSelectedSerials}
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
              selectedSerials={visibleSelectedSerials}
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
      </div>

      <GroupManagerModal
        open={groupModalOpen}
        initialGroupId={groupModalInitialId}
        devices={orderedAllDevices}
        aliases={aliases}
        groups={groups}
        selectedSerials={visibleSelectedSerials}
        onSaveGroups={handleSaveGroups}
        onSelectGroup={setActiveGroupId}
        onBatchRename={handleBatchRename}
        onClose={() => setGroupModalOpen(false)}
        onToast={showToast}
      />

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
