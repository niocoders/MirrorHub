# MirrorHub

> 面向 **30–80 台安卓真机 / 主板机** 的跨平台超低延迟投屏与群控桌面软件（**Windows / macOS / Linux**）。

基于 **Tauri v2（Rust + React/TypeScript）+ scrcpy v5.0.1 直连协议 + WebCodecs GPU 硬件解码** 构建，轻量低占用（安装包仅 ~10–15 MB 级），原生内置本地 WebSocket 自动化 API。

---

## 核心特性

- **📱 高清多设备宫格墙 & 双流自适应画质**
  - 2–10 列动态墙，支持工具栏一键实时切换画质（省流 480p / 清晰 720p / 高清 1080p / 超清原画）。
  - 点击任意设备自动在右侧高清主控大窗升级为 **1920p · 10Mbps · 60fps**，关闭大窗自动回落小窗流，平衡清晰度与 30–80 台并发性能。
- **⚡ 键鼠群控同步（跨分辨率归一化）**
  - 主控大窗或小窗的点击、滑动、滚轮、键盘按键与中文/Emoji 输入按 `0.0~1.0` 比例坐标实时广播至全部已勾选设备。
- **🔑 主板机 ADB 密钥管理 & USB/Wi-Fi 双通道防断线**
  - 支持导入厂商 `adbkey` / `adbkey.pub` 覆盖本机默认密钥（覆盖前自动备份、导入后自动重启 ADB），并支持 **多厂商共存密钥库 (`ADB_VENDOR_KEYS`)** 与一键还原。
  - **USB / Wi-Fi 智能去重**：同一台物理手机自动合并展示，支持 **一键批量转 Wi-Fi ADB** / 切回 USB；Wi-Fi 掉线自动无缝切回 USB，设备重新上线自动重连并恢复原画质投屏。
  - 内置 **ADB 死锁自动强杀自愈** 与 **启动自动检查 GitHub Releases 更新并一键下载安装**。
- **🌐 单机独立代理 & 批量连接 Wi-Fi**
  - 每台设备独立配置 `SOCKS5` / `HTTP`（含账号密码），内置 Rust 本地桥接 + `adb reverse` 隧道，**免装手机端代理 App** 原生支持 SOCKS5 与鉴权 HTTP；支持代理池多行导入「一机一 IP」分配与出口 IP 测速。
  - 支持 Android 10–15 批量连接 Wi-Fi（WPA2 / WPA3 / 开放 / 隐藏网络）、保存常用热点，并可连上后顺便自动开启无线 ADB (`tcpip:5555`)。
- **📍 交互地图模拟定位 + 范围生成地址 + 自定义 AI 接入**
  - 集成 Leaflet 真实街道地图（高德标准图 / 高德卫星图 / OpenStreetMap 自由切换），支持地点搜索、点击地图定中心并反查街道、地图拉框选矩形与 **保存常用区域**。
  - 支持离线算法范围随机生成，或接入你自己配置的 **OpenAI 兼容 AI 接口**（DeepSeek / 通义千问 / OpenAI / 硅基流动 / OpenRouter / 本地 Ollama 等）自动生成指定范围内的真实地标地址与经纬度。
  - 免装 App 原生注入（Android 11–15 `cmd location`）、后台心跳保活 ±2m 微抖动、国内 GCJ-02 → WGS-84 自动纠偏。
- **📦 批量运维 / 话术与剪贴板 / 定时任务 / 本地 WebSocket API**
  - 批量装 APK、推文件刷相册、批量 ADB Shell、局域网扫描、分组话术库、手机 ↔ 电脑剪贴板双向同步、可视化定时循环任务。
  - 本地 WebSocket 接口默认监听 `ws://127.0.0.1:22221/`，支持 Python / Node.js 等外部脚本控制（参见 [examples/laixi_compat_demo.py](examples/laixi_compat_demo.py)）。

---

## 下载安装版（Windows / macOS / Linux）

前往本仓库的 **Releases** 页面下载对应系统安装包（由 GitHub Actions 自动构建，已内置对应平台官方 `adb` 与 `scrcpy-server`）：

| 平台 | 安装包格式 |
| :--- | :--- |
| **Windows (x64)** | `*_x64-setup.exe`（中文安装向导）、`*.msi`、`MirrorHub-windows-x64-portable.zip`（免安装便携版） |
| **macOS (Apple Silicon / Intel)** | `*_aarch64.dmg`（M 系列）、`*_x64.dmg`（Intel） |
| **Linux (x64)** | `*.AppImage`、`*.deb` |

---

## 从源码本地构建

环境要求：Node.js 20+、Rust Stable、对应平台 Tauri v2 构建依赖。

```bash
# 1. 安装前端依赖
npm install

# 2. 自动下载当前平台官方 adb 与 scrcpy-server v5.0.1
npm run fetch:bin

# 3. 开发模式运行
npm run app:dev

# 4. 构建当前系统安装版
npm run app:build
```

## 开源与安全说明

- 本仓库仅包含源码与工作流配置，**不包含任何个人密钥、API Key、代理信息或设备数据**；运行时配置仅保存在本地系统应用数据目录（`store.json`）。
- 详细架构说明参见 [docs/RESEARCH_AND_ARCHITECTURE.md](docs/RESEARCH_AND_ARCHITECTURE.md)，第三方许可参见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

## License

Apache License 2.0 — 详见 [LICENSE](LICENSE)。
