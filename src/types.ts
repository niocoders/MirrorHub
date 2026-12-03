export interface DeviceInfo {
  serial: string;
  hardwareSerial?: string;
  state: string;
  transport: "usb" | "wifi" | string;
  usbSerial?: string | null;
  wifiSerial?: string | null;
  dualConnected?: boolean;
  wlanIp?: string;
  model: string;
  brand?: string;
  android?: string;
  sdk?: number;
  screenW?: number;
  screenH?: number;
  battery?: number;
}

export type MirrorProfile = "thumb" | "main";

export interface MirrorState {
  serial: string;
  state: "idle" | "starting" | "running" | "ended" | "error";
  profile?: MirrorProfile;
  message?: string;
  width: number;
  height: number;
}

export interface QualityPreset {
  maxSize: number;
  bitRate: number;
  maxFps: number;
}

export interface DeviceGroup {
  id: string;
  name: string;
  serials: string[];
  color?: string;
}

export type SortMode =
  | "custom"
  | "name_asc"
  | "name_desc"
  | "transport_usb"
  | "transport_wifi"
  | "battery_desc"
  | "mirror_first";

export type StatusFilter = "all" | "online" | "mirroring" | "offline";

export interface PhraseItem {
  id: string;
  title: string;
  content: string;
  hotkey?: string;
}

export interface PhraseGroup {
  id: string;
  name: string;
  items: PhraseItem[];
}

export interface TaskStep {
  action: string;
  [key: string]: unknown;
}

export interface ScheduledTask {
  id: string;
  name: string;
  enabled: boolean;
  mode: "manual" | "interval" | "daily";
  intervalSec: number;
  timeOfDay: string;
  devices: string | string[];
  steps: TaskStep[];
  lastRunAt?: string | null;
  lastStatus?: string | null;
}

export interface TaskLogEntry {
  time: string;
  taskId: string;
  taskName: string;
  level: "info" | "ok" | "error";
  message: string;
}

export interface AppSettings {
  wsPort: number;
  thumbQuality: QualityPreset;
  mainQuality: QualityPreset;
  wallColumns: number;
  autoClipboardSync: boolean;
  directWallControl: boolean;
  autoReconnect?: boolean;
  autoCheckUpdate?: boolean;
  masterWide?: boolean;
  masterSize?: "normal" | "wide" | "fullscreen";
  sortMode?: SortMode;
  sidebarCollapsed?: boolean;
  qualityVersion?: number;
}

export interface UpdateInfo {
  hasUpdate: boolean;
  currentVersion: string;
  latestVersion: string;
  releaseName: string;
  notes: string;
  releaseUrl: string;
  publishedAt: string;
  assetName?: string | null;
  assetUrl?: string | null;
  assetSize: number;
}

export interface UpdateProgress {
  phase: "downloading" | "installing";
  downloaded: number;
  total: number;
  percent: number;
  message: string;
}

export interface WsInfo {
  port: number;
  apiUrl: string;
  streamBaseUrl: string;
}

export interface EnvInfo {
  platform: string;
  arch: string;
  adbPath: string;
  adbExists: boolean;
  serverPath: string;
  serverExists: boolean;
  serverVersion: string;
  wsPort: number;
}

export interface KeyFileInfo {
  exists: boolean;
  path: string;
  size: number;
  modified?: string | null;
  fingerprint?: string | null;
  comment?: string | null;
}

export interface SavedKeyEntry {
  name: string;
  path: string;
  hasPub: boolean;
  size: number;
  modified?: string | null;
  fingerprint?: string | null;
}

export interface AdbKeyStatus {
  androidDir: string;
  defaultKey: KeyFileInfo;
  defaultPub: KeyFileInfo;
  vendorDir: string;
  vendorKeys: SavedKeyEntry[];
  backupDir: string;
  backups: SavedKeyEntry[];
}

export interface AdbKeyImportResult {
  mode: string;
  importedKey: string;
  importedPub?: string | null;
  backupPath?: string | null;
  restartedAdb: boolean;
}

export interface ProxyConfig {
  scheme: "socks5" | "http";
  host: string;
  port: number;
  username: string;
  password: string;
  mode: "bridge" | "direct";
}

export interface WifiPreset {
  id: string;
  ssid: string;
  password: string;
  security: "wpa2" | "wpa3" | "open" | "owe";
  hidden?: boolean;
}

export interface DeviceLocationConfig {
  lat: number;
  lng: number;
  address: string;
}

export interface AiConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  extraPrompt: string;
}

export interface GeneratedAddress {
  name: string;
  address: string;
  lat: number;
  lng: number;
  distanceKm: number;
}

export interface GeoSearchItem {
  name: string;
  displayName: string;
  lat: number;
  lng: number;
  bbox?: [number, number, number, number] | null;
  source: string;
}

export type MapTileSource = "amap" | "amap_sat" | "osm";

export interface SavedRegion {
  id: string;
  name: string;
  shape: "circle" | "bbox";
  centerLat: number;
  centerLng: number;
  radiusKm: number;
  minLat?: number;
  maxLat?: number;
  minLng?: number;
  maxLng?: number;
  coordSystem: "gcj02" | "wgs84";
  tileSource?: MapTileSource;
  createdAt: string;
}

export interface ClusterConfig {
  clusterId: string;
  clusterName: string;
  mode: "hub" | "agent";
  remoteEnabled: boolean;
  listenPort: number;
  adminToken: string;
  hubUrl: string;
  hubToken: string;
}

export interface ClusterDeviceInfo {
  clusterId: string;
  clusterName: string;
  deviceId: string;
  serial: string;
  hardwareSerial: string;
  name: string;
  model: string;
  brand: string;
  android: string;
  sdk: number;
  transport: string;
  state: string;
  battery: number;
  wlanIp: string;
  dualConnected: boolean;
  mirroring?: string | null;
  groups: string[];
}

export interface ClusterNodeSnapshot {
  clusterId: string;
  clusterName: string;
  isLocal: boolean;
  online: boolean;
  remoteAddr: string;
  connectedAt: string;
  deviceCount: number;
  onlineCount: number;
  mirroringCount: number;
  devices: ClusterDeviceInfo[];
}

export interface AgentLinkStatus {
  active: boolean;
  connected: boolean;
  hubUrl: string;
  lastError: string;
  connectedAt: string;
}

export interface ClusterInfo {
  config: ClusterConfig;
  lanIp: string;
  boundPort: number;
  adminUrl: string;
  localAdminUrl: string;
  agentWsUrl: string;
  agentStatus: AgentLinkStatus;
  clusters: ClusterNodeSnapshot[];
}

export interface UserScript {
  id: string;
  name: string;
  description?: string;
  code: string;
  updatedAt?: string;
}

export interface StoreData {
  aliases?: Record<string, string>;
  deviceIds?: Record<string, string>;
  groups?: DeviceGroup[];
  deviceOrder?: string[];
  scripts?: UserScript[];
  clusterConfig?: ClusterConfig;
  phrases?: PhraseGroup[];
  tasks?: ScheduledTask[];
  settings?: Partial<AppSettings>;
  proxies?: Record<string, ProxyConfig>;
  wifiPresets?: WifiPreset[];
  locations?: Record<string, DeviceLocationConfig>;
  aiConfig?: AiConfig;
  savedRegions?: SavedRegion[];
}

export const DEFAULT_AI_CONFIG: AiConfig = {
  baseUrl: "https://api.deepseek.com/v1",
  apiKey: "",
  model: "deepseek-chat",
  extraPrompt: "优先生成商业写字楼、住宅小区、商场、地铁口等真实分散地点",
};

export interface NamedQualityPreset {
  id: string;
  label: string;
  quality: QualityPreset;
}

export const THUMB_QUALITY_PRESETS: NamedQualityPreset[] = [
  { id: "eco", label: "省流 480p (50-80台)", quality: { maxSize: 480, bitRate: 1_000_000, maxFps: 15 } },
  { id: "clear", label: "清晰 720p (推荐)", quality: { maxSize: 720, bitRate: 2_500_000, maxFps: 25 } },
  { id: "hd", label: "高清 1080p", quality: { maxSize: 1080, bitRate: 5_000_000, maxFps: 30 } },
  { id: "raw", label: "超清原画", quality: { maxSize: 0, bitRate: 8_000_000, maxFps: 30 } },
];

export const MAIN_QUALITY_PRESETS: NamedQualityPreset[] = [
  { id: "bal", label: "高清 1280p · 6M", quality: { maxSize: 1280, bitRate: 6_000_000, maxFps: 60 } },
  { id: "fhd", label: "超清 1920p · 10M (推荐)", quality: { maxSize: 1920, bitRate: 10_000_000, maxFps: 60 } },
  { id: "orig", label: "原画无缩放 · 16M", quality: { maxSize: 0, bitRate: 16_000_000, maxFps: 60 } },
];

export const DEFAULT_SETTINGS: AppSettings = {
  wsPort: 22221,
  thumbQuality: { maxSize: 720, bitRate: 2_500_000, maxFps: 25 },
  mainQuality: { maxSize: 1920, bitRate: 10_000_000, maxFps: 60 },
  wallColumns: 5,
  autoClipboardSync: true,
  directWallControl: false,
  autoReconnect: true,
  autoCheckUpdate: true,
  masterWide: false,
  qualityVersion: 2,
};

export const DEFAULT_PHRASE_GROUPS: PhraseGroup[] = [
  {
    id: "grp-welcome",
    name: "常用快捷语",
    items: [
      { id: "p-1", title: "问候语", content: "您好，请问有什么可以帮您？" },
      { id: "p-2", title: "发货说明", content: "亲，下单后 24 小时内安排发出，请注意查收物流信息。" },
      { id: "p-3", title: "感谢关注", content: "感谢关注和支持，欢迎随时咨询！" },
    ],
  },
];
