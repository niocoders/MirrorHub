import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { readText, writeText } from "@tauri-apps/plugin-clipboard-manager";
import type {
  AdbKeyImportResult,
  AdbKeyStatus,
  AiConfig,
  ClusterConfig,
  ClusterInfo,
  EnvInfo,
  GeneratedAddress,
  GeoSearchItem,
  StoreData,
  TaskLogEntry,
  UpdateInfo,
  WsInfo,
} from "../types";

export function isTauriEnv(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export async function apiCall<T = unknown>(req: Record<string, unknown>): Promise<T> {
  if (!isTauriEnv()) {
    throw new Error("当前不在 Tauri 桌面容器内，无法调用本地 ADB/投屏能力");
  }
  return invoke<T>("api_call", { req });
}

export async function storeGetAll(): Promise<StoreData> {
  if (!isTauriEnv()) return {};
  return invoke<StoreData>("store_get_all");
}

export async function storeSet(key: string, value: unknown): Promise<void> {
  if (!isTauriEnv()) return;
  await invoke("store_set", { key, value });
}

export async function getWsInfo(): Promise<WsInfo> {
  if (!isTauriEnv()) {
    return {
      port: 22221,
      apiUrl: "ws://127.0.0.1:22221/",
      streamBaseUrl: "ws://127.0.0.1:22221/stream",
    };
  }
  return invoke<WsInfo>("ws_info");
}

export async function getEnvInfo(): Promise<EnvInfo> {
  if (!isTauriEnv()) {
    return {
      platform: "web-preview",
      arch: "unknown",
      adbPath: "N/A",
      adbExists: false,
      serverPath: "N/A",
      serverExists: false,
      serverVersion: "5.0.1",
      wsPort: 22221,
    };
  }
  return invoke<EnvInfo>("env_info");
}

export async function taskRunNow(id: string): Promise<boolean> {
  if (!isTauriEnv()) return false;
  return invoke<boolean>("task_run_now", { id });
}

export async function taskStop(id: string): Promise<boolean> {
  if (!isTauriEnv()) return false;
  return invoke<boolean>("task_stop", { id });
}

export async function taskStatus(): Promise<{ running: string[]; logs: TaskLogEntry[] }> {
  if (!isTauriEnv()) return { running: [], logs: [] };
  return invoke("task_status");
}

export async function listenEvent<T>(
  event: string,
  cb: (payload: T) => void
): Promise<UnlistenFn> {
  if (!isTauriEnv()) return () => {};
  return listen<T>(event, (e) => cb(e.payload));
}

export async function pickFile(
  title: string,
  filters?: { name: string; extensions: string[] }[]
): Promise<string | null> {
  if (!isTauriEnv()) return null;
  const selected = await openDialog({
    title,
    multiple: false,
    directory: false,
    filters,
  });
  return typeof selected === "string" ? selected : null;
}

export async function pickFiles(title: string): Promise<string[]> {
  if (!isTauriEnv()) return [];
  const selected = await openDialog({
    title,
    multiple: true,
    directory: false,
  });
  if (Array.isArray(selected)) return selected;
  if (typeof selected === "string") return [selected];
  return [];
}

export async function pickDirectory(title: string): Promise<string | null> {
  if (!isTauriEnv()) return null;
  const selected = await openDialog({
    title,
    multiple: false,
    directory: true,
  });
  return typeof selected === "string" ? selected : null;
}

export async function adbKeyStatus(): Promise<AdbKeyStatus> {
  return invoke<AdbKeyStatus>("adbkey_status");
}

export async function adbKeyImport(params: {
  paths: string[];
  mode: "replace" | "vendor";
  name?: string;
  restartAdb: boolean;
}): Promise<AdbKeyImportResult> {
  return invoke<AdbKeyImportResult>("adbkey_import", {
    paths: params.paths,
    mode: params.mode,
    name: params.name || null,
    restartAdb: params.restartAdb,
  });
}

export async function adbKeyRestore(sourcePath: string, restartAdb = true): Promise<AdbKeyImportResult> {
  return invoke<AdbKeyImportResult>("adbkey_restore", { sourcePath, restartAdb });
}

export async function adbKeyDeleteVendor(name: string, restartAdb = true): Promise<void> {
  await invoke("adbkey_delete_vendor", { name, restartAdb });
}

export async function adbKeyBackup(label?: string): Promise<string | null> {
  return invoke<string | null>("adbkey_backup", { label: label || null });
}

export async function adbKeyExport(targetDir: string): Promise<string[]> {
  return invoke<string[]>("adbkey_export", { targetDir });
}

export async function adbKeyRestartAdb(): Promise<void> {
  await invoke("adbkey_restart_adb");
}

export async function adbKeyOpenDir(): Promise<string> {
  return invoke<string>("adbkey_open_dir");
}

export async function aiTestConnection(config: AiConfig): Promise<string> {
  return invoke<string>("ai_test", { config });
}

export async function aiGenerateAddresses(req: {
  config: AiConfig;
  regionName: string;
  shape: "circle" | "bbox";
  centerLat: number;
  centerLng: number;
  radiusKm: number;
  minLat?: number;
  maxLat?: number;
  minLng?: number;
  maxLng?: number;
  count: number;
  coordSystem: "gcj02" | "wgs84";
}): Promise<GeneratedAddress[]> {
  return invoke<GeneratedAddress[]>("ai_generate_addresses", { req });
}

export async function geoSearch(
  query: string,
  coordSystem: "gcj02" | "wgs84"
): Promise<GeoSearchItem[]> {
  return invoke<GeoSearchItem[]>("geo_search", { query, coordSystem });
}

export async function geoReverse(
  lat: number,
  lng: number,
  coordSystem: "gcj02" | "wgs84"
): Promise<string> {
  return invoke<string>("geo_reverse", { lat, lng, coordSystem });
}

export async function updaterCheck(): Promise<UpdateInfo> {
  return invoke<UpdateInfo>("updater_check");
}

export async function updaterInstall(params: {
  assetUrl: string;
  assetName: string;
  assetSize: number;
}): Promise<string> {
  return invoke<string>("updater_install", {
    assetUrl: params.assetUrl,
    assetName: params.assetName,
    assetSize: params.assetSize,
  });
}

export async function clusterGetInfo(): Promise<ClusterInfo> {
  return invoke<ClusterInfo>("cluster_get_info");
}

export async function clusterSaveConfig(config: ClusterConfig): Promise<ClusterInfo> {
  return invoke<ClusterInfo>("cluster_save_config", { config });
}

export async function clusterDispatch<T = unknown>(req: Record<string, unknown>): Promise<T> {
  return invoke<T>("cluster_dispatch", { req });
}

export async function copyToHostClipboard(text: string): Promise<void> {
  try {
    if (isTauriEnv()) {
      await writeText(text);
      return;
    }
  } catch {
    // fallback below
  }
  await navigator.clipboard?.writeText(text);
}

export async function readHostClipboard(): Promise<string> {
  try {
    if (isTauriEnv()) {
      return (await readText()) ?? "";
    }
  } catch {
    // fallback below
  }
  return (await navigator.clipboard?.readText()) ?? "";
}
