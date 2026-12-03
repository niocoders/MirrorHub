<div align="center">

# MirrorHub

**面向 30–80 台安卓真机 / 主板机的跨平台多设备投屏、群控、JS 脚本自动化与 B/S 集群远程控制平台**

[![Release](https://img.shields.io/github/v/release/niocoders/MirrorHub?style=flat-square&color=0ea5e9)](https://github.com/niocoders/MirrorHub/releases/latest)
[![CI](https://img.shields.io/github/actions/workflow/status/niocoders/MirrorHub/ci.yml?style=flat-square&label=CI)](https://github.com/niocoders/MirrorHub/actions)
[![License](https://img.shields.io/badge/License-Apache--2.0-22c55e?style=flat-square)](LICENSE)
[![Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux%20%7C%20Web%20B%2FS-a855f7?style=flat-square)](#下载安装版)

基于 **Tauri v2（Rust + React 19 / TypeScript）+ scrcpy v5.0.1 直连协议 + WebCodecs GPU 硬件解码 + Axum B/S 集群隧道** 构建。  
轻量低占用（安装包 ~10–15 MB 级），既可单机开箱即用，也可多机组建 **ClusterID + DeviceID 分布式集群**，通过浏览器随时随地远程投屏操控与运行 JS 脚本。

</div>

---

## 目录

- [核心特性](#核心特性)
- [系统架构（C/S 桌面端 + B/S 集群后台）](#系统架构)
- [下载安装版](#下载安装版)
- [快速上手指南](#快速上手指南)
- [分组、筛选与自定义排序](#分组筛选与自定义排序)
- [JS 脚本控制引擎（SDK 文档）](#js-脚本控制引擎)
- [B/S 集群远程控制后台与云端部署](#bs-集群远程控制后台与云端部署)
- [网络代理、Android 7–15 批量 Wi-Fi 与 AI 模拟定位](#网络代理批量-wi-fi-与模拟定位)
- [本地 WebSocket / HTTP 自动化接口](#本地-websocket--http-自动化接口)
- [从源码本地构建](#从源码本地构建)
- [常见问题 FAQ](#常见问题-faq)
- [开源与安全说明](#开源与安全说明)

---

## 核心特性

| 模块 | 能力亮点 |
| :--- | :--- |
| **📱 高清投屏墙 & 双击放大** | 1–10 列自适应网格；**双击任意小屏**即刻放大至高清 60fps 主控大窗（支持标准 / 加宽 / 全屏浮层三档），关闭大窗自动回落小窗低码率流；支持 4 档小窗画质与 3 档主控画质实时热切换。 |
| **🗂️ 分组隔离 & 自定义排序** | 支持**自由拖拽**侧边栏行或投屏墙卡片自定义设备顺序（持久化保存，切换 USB/Wi-Fi 顺序不丢）；完整分组管理（彩色标签、成员勾选、组内排序、未分组筛选、一键批量编号备注）；**选中分组或搜索筛选后，投屏墙 / 代理 / 定位 / 批量运维 / JS 脚本全部同步隔离展示与操作**。 |
| **⚡ 跨分辨率键鼠群控同步** | 点击、长按、滑动、滚轮、键盘、中文/Emoji 文本按 `0.0~1.0` 比例坐标毫秒级同步至全部勾选设备，兼容不同分辨率混控。 |
| **📜 内置 JS 脚本自动化引擎** | 桌面端与 B/S Web 后台均内置异步 JS 编辑器与实时控制台；提供 `eachDevice`、`cluster.device(clusterId, deviceId)`、`dev.tap/swipe/text/startApp/shell/setProxy/setLocation` 全套 API，支持循环、并发度控制与随时紧急停止。 |
| **☁️ 集群化 + B/S 远程控制后台** | 每台主机拥有独立 **`clusterId`**，每台设备拥有稳定 **`deviceId`**；内置 **B/S Web 后台 (`/admin`)**，支持浏览器直接**远程 WebCodecs 60fps 投屏 + 鼠标触控 + 跨集群 JS 脚本**；多台电脑可作为 Agent 主动接入主控 Hub 或零依赖云端 `server/hub.mjs`（穿透 NAT）。 |
| **🔌 USB/Wi-Fi 去重 & 自动自愈** | 按硬件序列号自动合并 USB 与 Wi-Fi 重复设备；支持一键批量转 Wi-Fi ADB、Wi-Fi 断线自动无缝切回 USB、设备重启上线自动重连恢复投屏、ADB 死锁自动强杀自愈。 |
| **🔑 主板机 ADB 密钥管理** | 一键导入厂商 `adbkey` / `adbkey.pub`（自动备份原密钥并重启 ADB），支持多厂商密钥共存池（`ADB_VENDOR_KEYS`）与一键还原。 |
| **🌐 单机独立代理 & 全版本 Wi-Fi** | 每台机器独立 `SOCKS5 / HTTP`（含账号密码），通过 Rust 本地桥接 + `adb reverse` **免装手机端代理 App**，支持代理池「一机一 IP」导入与出口测速；批量连 Wi-Fi **全兼容 Android 7–15**（Android 10–15 原生指令，Android 7–10 非 Root 自动通过 `adb-join-wifi` 桥接）。 |
| **📍 交互地图 + AI 模拟定位** | 内置 Leaflet 真实地图（高德标准/卫星/OSM 切换）、地点搜索、拉框选区、保存常用区域；支持离线算法或接入自定义 **OpenAI 兼容 AI**（DeepSeek / 通义千问 / OpenAI / 硅基流动 / OpenRouter / 本地 Ollama）生成范围内真实地标；自动 GCJ-02 → WGS-84 纠偏与后台心跳微抖动。 |
| **⬆️ 内置自动更新** | 启动自动检查 GitHub Releases 最新版本，显示更新日志并支持一键下载对应系统安装包自动安装。 |

---

## 系统架构

```text
                           ┌───────────────────────────────────────────┐
                           │   任意浏览器 B/S 远程管理后台 (/admin)      │
                           │  WebCodecs 60fps 远程投屏 · 操控 · JS脚本   │
                           └─────────────────────┬─────────────────────┘
                                                 │ HTTP/REST + Binary H.264 WS (Token 鉴权)
                                                 ▼
                 ┌──────────────────────────────────────────────────────────────┐
                 │  MirrorHub 主控中心 (桌面端 Hub 模式 或 云端 node server/hub.mjs) │
                 │  - 统一聚合所有集群节点 (clusterId) 与设备 (deviceId)           │
                 │  - 跨节点 RPC 路由 & 原始 H.264 二进制视频帧零转码隧道转发       │
                 └───────────────┬──────────────────────────────┬───────────────┘
                                 │ 本地直控                      │ 出站 WS 隧道 (/cluster/agent, NAT 穿透)
                                 ▼                              ▼
               ┌───────────────────────────┐   ┌───────────────────────────────┐
               │ 节点 A (clusterId: node-1) │   │ 节点 B (clusterId: node-2)     │
               │ Rust + scrcpy v5.0.1 直连 │   │ Rust + scrcpy v5.0.1 直连      │
               │ USB / Wi-Fi 20~80 台安卓机 │   │ USB / Wi-Fi 20~80 台安卓机      │
               └───────────────────────────┘   └───────────────────────────────┘
```

---

## 下载安装版

前往 GitHub [**Releases 页面**](https://github.com/niocoders/MirrorHub/releases/latest) 下载对应系统安装版（由 GitHub Actions 自动构建，已内置官方 `adb` 与 `scrcpy-server v5.0.1`）：

| 操作系统 | 推荐安装包 | 说明 |
| :--- | :--- | :--- |
| **Windows (x64)** | `MirrorHub_*_x64-setup.exe` | 中文安装向导（推荐），支持应用内一键自动更新 |
| **Windows (x64)** | `MirrorHub_*_x64_en-US.msi` / `MirrorHub-windows-x64-portable.zip` | 企业 MSI 安装包 / 解压即用免安装便携版 |
| **macOS (Apple Silicon)** | `MirrorHub_*_aarch64.dmg` | M1 / M2 / M3 / M4 芯片原生支持 |
| **macOS (Intel)** | `MirrorHub_*_x64.dmg` | Intel Mac 原生支持 |
| **Linux (x64)** | `MirrorHub_*_amd64.AppImage` / `*.deb` | 通用 AppImage / Debian & Ubuntu 安装包 |

> **提示**：已安装 `v0.2.0` 及以上版本的用户，打开软件后点击顶部 **「⬆️ 更新」** 即可自动检测并一键升级到最新版本。

---

## 快速上手指南

1. **连接安卓设备**：
   - 真机：打开「开发者选项 → USB 调试」（小米/OPPO/vivo 等机型建议同时开启「USB 调试（安全设置）」以允许模拟触控与输入）。
   - 主板机（如显示 `unauthorized`）：点击顶部 **「🔑 密钥」**，选择厂商提供的 `adbkey` / `adbkey.pub` 导入，软件会自动备份原密钥并重启 ADB。
2. **开启多设备投屏**：
   - 点击工具栏 **「▶ 投屏当前」** 开启宫格墙预览；
   - **双击任意小屏幕**（或点击卡片右上角「放大」）即可在右侧或全屏浮层打开 **1920p · 60fps 高清主控大窗**；
   - 点击 **「⚡ 群控同步」** 后，大窗触控、滑动、键盘、文字输入将实时同步至全部已勾选设备。
3. **一键转无线 Wi-Fi ADB**：
   - 先在 **「🌐 网络代理 → 批量连接 Wi-Fi」** 为设备连上同局域网热点，再点击工具栏 **「📶 一键转 Wi-Fi」**；
   - 软件会自动合并去重 USB 与 Wi-Fi 通道，Wi-Fi 异常断开时自动无缝切回 USB，设备重启上线后自动重连并恢复投屏。

---

## 分组、筛选与自定义排序

- **自定义顺序**：
  - 在左侧设备列表或右侧投屏墙中，按住 **`⋮⋮`** 拖拽即可任意调整设备展示顺序（也可使用行内 `↑` / `↓` 按钮）；
  - 支持在下拉框按「备注自然排序（`1号机` → `2号机` → `10号机`）」「通道」「电量」「投屏状态」排序，并可一键 **「锁定」** 为自定义顺序；
  - 所有顺序均绑定硬件序列号持久化保存，重启软件或切换 USB/Wi-Fi 不会打乱。
- **制作与管理分组**：
  - 点击左侧 **「⚙ 管理分组」** 可新建、重命名、设置彩色标签、勾选成员、调整组内专属顺序，并内置 **「🏷️ 按序批量编号」**（一键把同型号主板机批量备注为 `机位-01`、`机位-02`…）；
  - 也支持在左侧快速新建分组或直接勾选设备批量「加入分组」。
- **全局页面联动隔离**：
  - 选择任意分组（或「未分组」），或者输入关键词 / 切换 USB/Wi-Fi / 切换在线状态筛选后，**投屏墙、批量运维、网络与代理、模拟定位、话术、JS 脚本全部页面都会严格仅展示并作用于当前筛选出的机器**，顶部会显示清晰的筛选状态栏并可一键恢复显示全部。

---

## JS 脚本控制引擎

点击顶部 **「📜 JS脚本」**（或在 B/S Web 后台切换到 **「📜 JS 脚本控制」**）即可编写并并发执行 JavaScript 自动化脚本，内置多种可直接运行的模板。

### 常用脚本示例

```javascript
// 1. 对当前视图 / 已选设备并发执行（自动遵循并发度与紧急停止信号）
log("本机集群:", cluster.id, "目标设备:", devices.length);

await eachDevice(async (dev) => {
  await dev.wake();
  await dev.startApp("com.android.settings");
  await sleep(rand(800, 1500));

  // 按 0.0~1.0 比例坐标操作，跨分辨率通用
  await dev.swipe(0.5, 0.78, 0.5, 0.25, 320);
  await dev.tap(0.5, 0.32);
  await dev.text("MirrorHub JS 自动化");

  const model = await dev.shell("getprop ro.product.model");
  dev.log("执行完成，设备型号:", String(model).trim());
}, { concurrency: 10 });

// 2. 按 集群 ID (clusterId) + 设备 ID (deviceId) 跨节点精准操控单台机器
const phone = cluster.device("cluster-01", "dev-01");
await phone.home();
await phone.screenshot(true);
```

### 内置 SDK 速查

| 分类 | API |
| :--- | :--- |
| **集群与编排** | `devices`、`eachDevice(fn, { concurrency })`、`cluster.list()`、`cluster.devices(clusterId?)`、`cluster.device(clusterId, deviceId)`、`cluster.group(nameOrId)`、`cluster.dispatch(clusterId, req)` |
| **工具函数** | `sleep(ms)`（支持一键立即中断）、`rand(min, max)`、`randFloat(min, max)`、`log(...args)`、`dev.log(...args)` |
| **触控与按键** | `dev.tap(x, y)`、`dev.longPress(x, y, ms)`、`dev.swipe(x1, y1, x2, y2, ms)`、`dev.scroll(x, y, dx, dy)`、`dev.key(code)`、`dev.home()`、`dev.back()`、`dev.recent()`、`dev.wake()`、`dev.screenOn()`、`dev.screenOff()`、`dev.power()`、`dev.rotate()` |
| **文本与应用** | `dev.text(str)`、`dev.setClipboard(str, paste?)`、`dev.startApp(pkg)`、`dev.stopApp(pkg)`、`dev.shell(cmd, timeout?)`、`dev.screenshot(save?)`、`dev.installApk(path)`、`dev.pushFile(local, remote)` |
| **网络与定位** | `dev.setProxy(cfg)`、`dev.clearProxy()`、`dev.connectWifi(ssid, pwd, sec?)`、`dev.wifiStatus()`、`dev.setLocation(lat, lng, addr?)`、`dev.clearLocation()`、`dev.switchToWifi()`、`dev.switchToUsb()` |

---

## B/S 集群远程控制后台与云端部署

### 方式一：直接使用桌面端内置 B/S 后台（零额外安装）

1. 在主控电脑的 MirrorHub 中进入 **「☁️ 集群后台」**：
   - 设置本机 **`clusterId`**（如 `cluster-01`）与节点名称；
   - 勾选 **「允许局域网 / 远程 B/S 浏览器及其他集群节点访问 (`0.0.0.0`)」** 并点击 **「保存并立即生效」**（无需重启）；
   - 复制生成的 **B/S 后台地址**（如 `http://<局域网IP>:22221/admin`）与 **管理鉴权 Token**。
2. 在其他任意电脑/平板浏览器打开该地址并输入 Token，即可：
   - 实时查看所有集群节点与设备列表（按 `clusterId` / `deviceId` 寻址）；
   - **直接在浏览器开启远程投屏并双击放大操控**（HTTPS / localhost 下为 WebCodecs 60fps 硬件解码；纯局域网 HTTP 下自动降级为实时画面模式仍可直接操控）；
   - 在浏览器内编写、执行跨集群 JS 脚本与远程批量运维。

### 方式二：多台电脑组网（Hub + Agent 集群）

1. 在 1 号电脑保持 **「主控中心 (Hub)」** 模式并开启远程访问；
2. 在 2 号、3 号…电脑的 MirrorHub 中进入 **「☁️ 集群后台」**：
   - 设置各自唯一的 **`clusterId`**（如 `cluster-02`、`cluster-03`）；
   - 角色切换为 **「🛰️ 工作节点 (Agent)」**，填入 1 号电脑的 Agent 接入地址（`ws://<主控IP>:22221/cluster/agent`）与 Token 并保存；
   - 所有工作节点的设备将自动汇聚到 1 号主控后台，且**远程投屏视频流自动通过二进制隧道转发到浏览器**。

### 方式三：独立云端 Linux VPS 无界面 Hub（穿透多地机房 NAT）

本仓库内置了零依赖的纯 Node.js（18+）云端总控中心 [`server/hub.mjs`](server/hub.mjs)：

```bash
# 在任意公网服务器（无需安装依赖、无需桌面环境）一键启动
MIRRORHUB_TOKEN=your-strong-secret node server/hub.mjs --port 8080 --host 0.0.0.0
```

- 建议配合 Nginx / Caddy 配置 HTTPS 域名反代，即可在公网浏览器享受 **60fps WebCodecs 远程投屏** 与 TLS 加密通信；
- 各地办公室的 Windows / macOS / Linux MirrorHub 客户端以 `Agent` 模式主动外连 `ws://<云端地址>:8080/cluster/agent`，无需公网 IP 或路由器端口映射。

---

## 网络代理、批量 Wi-Fi 与模拟定位

- **单机独立代理**：支持 `socks5://user:pass@ip:port`、`http://ip:port`、`ip:port:user:pass` 等常见代理池格式多行批量导入分配；通过 Rust 本地桥接 + `adb reverse` 免装 App 支持 SOCKS5 与账密鉴权。
- **批量连接 Wi-Fi（全版本 Android 7–15 兼容）**：
  - **Android 10–15**：优先使用系统原生 `cmd wifi connect-network`；
  - **Android 7–10（含非 Root 主板机）**：自动使用 `dumpsys wifi` + `svc wifi` + `com.steinwurf.adbjoinwifi` 桥接，彻底规避 `Uid 2000 does not have access to wifi commands` 权限异常（设备未预装时软件将自动下载安装官方开源 APK）。
- **地图选点 + AI 模拟定位**：
  - 支持高德标准图 / 高德卫星图 / OpenStreetMap 自由切换，支持地名搜索、点选圆形范围、拉框矩形范围与保存常用区域；
  - 支持配置你自己的 **OpenAI 兼容 API**（DeepSeek / 通义千问 / OpenAI / 硅基流动 / OpenRouter / 本地 Ollama 等）按选定区域自动生成真实分散地标与经纬度，内置国内 GCJ-02 → WGS-84 纠偏与 ±2m 后台心跳保活。

---

## 本地 WebSocket / HTTP 自动化接口

MirrorHub 默认在 `127.0.0.1:22221`（开启远程访问后为 `0.0.0.0:22221`）提供统一接口：

- **WebSocket API**：`ws://127.0.0.1:22221/`（兼容 MirrorHub 原生 JSON 与常见来喜风格指令，外部非本机访问需携带 `?token=<ADMIN_TOKEN>`）。
- **HTTP 集群调度 API**：`POST /api/dispatch`（Header: `Authorization: Bearer <ADMIN_TOKEN>`），支持指定 `clusterId`、`deviceId` 或 `clusterId: "*"` 广播。
- **集群拓扑查询**：`GET /api/clusters`
- **二进制 H.264 视频流**：`ws://<host>:22221/api/stream/{clusterId}/{deviceId}?token=<ADMIN_TOKEN>&profile=thumb|main`
- Python 外部脚本示例参见 [examples/laixi_compat_demo.py](examples/laixi_compat_demo.py)。

---

## 从源码本地构建

### 环境要求

- **Node.js** 20+
- **Rust** Stable Toolchain
- **Tauri v2 系统依赖**：Windows 需要 Edge WebView2 与 MSVC/LLVM-MinGW；macOS 需要 Xcode CLT；Linux 需要 `libwebkit2gtk-4.1-dev`、`libappindicator3-dev`、`librsvg2-dev`、`patchelf`。

### 构建命令

```bash
# 1. 安装前端依赖
npm install

# 2. 自动下载当前平台官方 adb 与 scrcpy-server v5.0.1
npm run fetch:bin

# 3. 运行 Rust 单元测试
cargo test --manifest-path src-tauri/Cargo.toml

# 4. 开发模式运行
npm run app:dev

# 5. 构建当前系统安装包
npm run app:build
```

### 项目结构

```text
mirrorhub/
├── src/                        # React 19 + TypeScript 前端桌面 UI
│   ├── components/             # WallView / Sidebar / ScriptsView / ClusterView / GroupManagerModal / ...
│   └── lib/                    # ipc.ts / videoDecoder.ts (WebCodecs) / deviceUtils.ts / keyMap.ts
├── src-tauri/
│   ├── src/                    # Rust 后端 (adb / mirror / devices / cluster / ws / api / proxy / location / ai / updater)
│   └── web-admin/index.html    # 零依赖内置 B/S 远程控制 Web 后台 SPA
├── server/
│   └── hub.mjs                 # 零依赖独立云端 Node.js 集群主控中心 Hub
├── scripts/                    # 自动拉取二进制 & Windows 构建脚本
├── examples/                   # 外部 Python WebSocket 自动化示例
└── .github/workflows/          # CI 自动化测试 & 4 平台安装包自动发布流水线
```

---

## 常见问题 FAQ

<details>
<summary><b>1. 主板机一直显示 unauthorized 无法控制怎么办？</b></summary>

主板机通常内置了厂商预授权的 ADB 公钥。点击软件顶部 **「🔑 密钥」**，导入厂商提供的 `adbkey` / `adbkey.pub`（支持覆盖默认密钥或加入多厂商共存池），导入后软件会自动重启 ADB 服务即可立即恢复在线。
</details>

<details>
<summary><b>2. 为什么通过局域网 <code>http://192.168.x.x:22221/admin</code> 打开 B/S 后台提示“兼容实时画面模式”？</b></summary>

浏览器安全策略规定 `WebCodecs (VideoDecoder)` 仅在安全上下文（`https://` 或 `http://localhost`）中可用。MirrorHub 已自动提供兼容实时画面兜底（画面与鼠标触控立即可用）；若希望在局域网或公网浏览器解锁 **60fps 硬件解码投屏**，可任选其一：
1. 用 Nginx / Caddy / Cloudflare Tunnel 套一层 HTTPS 访问；
2. 在 Chrome 地址栏打开 `chrome://flags/#unsafely-treat-insecure-origin-as-secure`，填入 `http://<主机IP>:22221` 并重启浏览器。
</details>

<details>
<summary><b>3. 30–80 台设备同时投屏推荐什么配置？</b></summary>

在投屏墙工具栏将「小窗画质」设为 **省流 480p (50–80 台)**，主控大窗保持 **超清 1920p · 60fps**；平时多机低码率总览，需要精细操作某台设备时直接**双击小屏**即可自动切换至高清主控大窗，关闭后自动回落小窗流，大幅节省 CPU/GPU 与 USB 带宽。
</details>

---

## 开源与安全说明

- 本仓库仅包含源码与构建工作流，**不包含任何个人密钥、API Key、代理配置或真实设备信息**；所有运行时配置与密钥均仅存储在本地系统应用数据目录（`store.json`）。
- 远程 B/S 后台默认仅监听本机 `127.0.0.1`，开启远程访问时强制启用随机高强度 **Bearer Token** 鉴权。
- 详细架构设计参见 [docs/RESEARCH_AND_ARCHITECTURE.md](docs/RESEARCH_AND_ARCHITECTURE.md)，第三方组件许可参见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

## License

Apache License 2.0 — 详见 [LICENSE](LICENSE)。
