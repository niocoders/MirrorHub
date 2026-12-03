# 来喜投屏技术调研与 MirrorHub 跨平台架构设计

## 一、 来喜投屏（Laixi）核心技术调研

来喜投屏是一款面向安卓批量设备管理、多账号运营及自动化测试的桌面投屏群控软件。其核心架构属于 **PC 控制端（Client）+ Android 轻量注入端（Server）** 的 C/S 模式，底层与开源项目 **scrcpy** 深度同源，并在此基础上构建了商业化多设备扩展层：

### 1. 视频采集与超低延迟投屏链路（30–70ms）
1. **零侵入设备端**：通过 `ADB` 动态推送轻量服务端（如 `scrcpy-server`）至手机 `/data/local/tmp/` 目录，使用 Android 系统内置的 `app_process` 直接拉起运行，无需安装常规 APK，无前台界面干扰。
2. **硬编码推流**：手机端直接通过 `SurfaceControl` 捕获显示缓冲并交给 `MediaCodec` 进行 **H.264 / H.265 硬件编码**，极低手机 CPU 占用。
3. **ADB Socket 隧道**：USB 模式下走本地环回端口转发（`adb reverse` 或 `adb forward`），Wi-Fi 模式通过 `adb tcpip 5555` 切换为局域网 TCP 通道。
4. **多机同屏核心优化（双流策略）**：单台电脑同时渲染 30–80 甚至上百台手机时，不可能全部维持 1080p@60fps。核心诀窍是**缩略墙低分辨率低帧率预览（如 360–400px、15–20fps、0.6–0.8Mbps）+ 点击放大主控时切换高清高帧率流**。

### 2. 反向控制与群控同步原理
- PC 端捕获鼠标按下/移动/抬起、滚轮、键盘按键及剪贴板文本，通过独立的控制 Socket 以二进制协议下发至设备端 `InputManager` 直接注入系统触摸/按键事件。
- **跨分辨率群控同步**：主控窗操作时将屏幕点位归一化为 `(0.0 ~ 1.0, 0.0 ~ 1.0)` 比例坐标，下发前由每台设备各自的当前视频宽高动态换算为精确像素坐标，解决不同尺寸/比例手机同时群控的坐标偏移问题。
- **中文与 Emoji 输入**：Android 原生 `adb shell input text` 仅支持 ASCII，且速度慢；通过控制通道的 `SET_CLIPBOARD (paste=true)` 指令可直接写入 UTF-8 文本并触发粘贴，毫秒级支持任意中文、多行话术与 Emoji。

### 3. 来喜商业化扩展能力
- **多设备分组与备注**：支持设备编号、备注、分组勾选、USB/Wi-Fi 筛选。
- **批量运维工具**：批量装 APK、传文件并刷新相册媒体库、批量执行 ADB Shell、批量重启/息屏/亮屏、局域网扫描。
- **话术库与剪贴板同步**：分组话术管理、导入导出、PC ↔ 手机剪贴板互通。
- **本地 WebSocket 自动化 API**：来喜默认在 `ws://127.0.0.1:22221/` 暴露 JSON 接口，供外部 Python / Node.js / Auto.js 脚本进行自动化控制。
- **任务调度与远程扩展**：支持定时/循环脚本任务；商业版还包含基于 UDP/中继服务器的跨网远程控制能力。

---

## 二、 MirrorHub 系统架构设计

MirrorHub 采用 **Tauri v2 (Rust + React/TS) + WebCodecs GPU 硬解** 架构，兼顾 **轻量化（安装包小）、高并发（30–80 台设备低内存稳定运行）与原生三端跨平台能力**。

```text
+-----------------------------------------------------------------------+
|  Frontend (React 19 + TypeScript + WebCodecs VideoDecoder)            |
|  - 多设备宫格墙 (DeviceScreen x N, GPU 硬件解码 + 丢帧防积压)           |
|  - 高清主控大窗 (自动切换 Main/Thumb 双流 + 比例坐标群控广播)           |
|  - 批量运维 / 话术库 / 可视化定时任务 / 本地 WS API 调试台              |
+-----------------------+---------------------------+-------------------+
                        | Tauri IPC (invoke/event)  | Binary WS (/stream/:serial)
                        v                           v
+-----------------------------------------------------------------------+
|  Rust Core Backend (Tokio Async Runtime + Axum)                       |
|  - adb.rs       : 跨平台 ADB 封装 (Windows 隐藏黑窗 / 统一超时控制)     |
|  - devices.rs   : 1.5s 设备热插拔监控 + 属性采集 (型号/电量/分辨率)     |
|  - mirror.rs    : scrcpy v5.0.1 协议直连 + Hub 广播缓存 (无缝切画质)    |
|  - control.rs   : scrcpy 二进制控制指令序列化 (Touch/Key/Clipboard...)  |
|  - api.rs       : 统一指令分发器 (并发信号量限流 + 投屏/ADB 双通道回退) |
|  - ws.rs        : 本地 WS 服务 (22221 端口: 自动化 API + 视频二进制流)  |
|  - scheduler.rs : 后台定时/循环任务调度引擎 + 实时日志                  |
|  - store.rs     : 原子化本地 JSON 持久化 (分组/备注/话术/任务/设置)     |
+-----------------------+-----------------------------------------------+
                        | ADB Forward + scrcpy-server v5.0.1
                        v
+-----------------------------------------------------------------------+
|  Android Devices (USB / Wi-Fi ADB, 30–80 台并发)                      |
|  /data/local/tmp/mirrorhub-server.jar (MediaCodec H.264 + InputMgr)   |
+-----------------------------------------------------------------------+
```

### 面向 30–80 台设备的关键性能优化
1. **Hub 持久订阅与无缝双流切换**：每台设备维护持久的 `Hub`（缓存最新 Codec、Session 分辨率头与 Annex-B SPS/PPS 配置包）。当设备从 `Thumb` 升级到 `Main` 时无需断开前端 WebSocket，前端收到新 Session 包后自动重置解码器并出图。
2. **订阅者滞后自动跳帧**：在 `ws.rs` 中若某台设备前端渲染滞后触发 `RecvError::Lagged`，自动丢弃旧的 P 帧并向设备请求关键帧（`TYPE_RESET_VIDEO`），避免延迟累积。
3. **WebCodecs 队列背压与显存安全**：`VideoStreamPlayer` 监控 `decoder.decodeQueueSize > 2` 时主动等待下一个关键帧；每帧渲染后在 `finally` 中立即执行 `frame.close()` 释放 GPU 纹理，防止长时间多路投屏显存泄漏。
4. **并发信号量保护**：批量安装 APK、推文件、启动投屏均通过 Tokio `Semaphore` 控制并发上限（如同时启动 6 路投屏或安装 6 个 APK），防止 USB 集线器瞬时电流/带宽拥塞导致掉线。

---

## 三、 本地 WebSocket API 协议说明

默认地址：`ws://127.0.0.1:22221/`（兼容来喜默认端口，可在配置中调整）

### 请求格式
```json
{
  "id": 1,
  "action": "Tap",
  "devices": "all",
  "x": 0.5,
  "y": 0.5
}
```
- `devices` 支持：`"all"`（全部在线）、`"group:<分组ID>"`、逗号分隔字符串 `"ser1,ser2"` 或数组 `["ser1", "ser2"]`。
- 同时兼容来喜常见字段与动作别名：`comm` 嵌套对象、`deviceIds`、`AllInfo`、`SendKeys`、`PointEvent`、`BasisOperate`、`CurrentAppInfo`。

### 支持的主要 Action
| 分类 | Action | 主要参数 |
| :--- | :--- | :--- |
| 设备查询 | `List` / `AllInfo` | 无 |
| 投屏控制 | `StartMirror` / `StopMirror` | `devices`, `profile` (`thumb`/`main`), `maxSize`, `bitRate`, `maxFps` |
| 触控手势 | `Touch` / `Tap` / `LongPress` / `Swipe` / `Scroll` | `devices`, `x`/`y` (0~1 比例或 `unit:"px"`), `duration` |
| 按键输入 | `Key` / `Home` / `Back` / `Recent` / `Power` / `VolumeUp` / `VolumeDown` | `devices`, `code` |
| 文本剪贴板 | `Text` / `SendKeys` / `SetClipboard` | `devices`, `text`, `paste` |
| 屏幕电源 | `ScreenOn` / `ScreenOff` / `Rotate` / `Wake` | `devices` |
| 批量运维 | `InstallApk` / `Uninstall` / `PushFile` / `StartApp` / `StopApp` / `Shell` / `Screenshot` / `Reboot` | `devices`, `path` / `package` / `command` / `save` |
| 无线网络 | `Connect` / `Disconnect` / `Tcpip` / `ScanLan` | `address` / `prefix` / `port` |

---

## 四、 跨平台适配路线图（Windows → macOS / Linux）

1. **Windows（当前已优先完成）**
   - `adb.rs` 已使用 `CREATE_NO_WINDOW` 消除后台调用 `adb.exe` 时的命令行闪窗。
   - `src-tauri/resources/windows/` 已内置 `adb.exe`、`AdbWinApi.dll`、`AdbWinUsbApi.dll` 与 `scrcpy-server` (v5.0.1)。
   - `tauri.windows.conf.json` 已配置 WebView2 引导安装与资源打包映射。
2. **macOS（零代码改动）**
   - 下载 Android Platform-Tools macOS 版 `adb` 放入 `src-tauri/resources/macos/adb`。
   - `tauri.macos.conf.json` 已配置就绪，在 macOS 上执行 `npm run app:build` 即可产出通用 `.app` / `.dmg`。
3. **Linux（零代码改动）**
   - 下载 Android Platform-Tools Linux 版 `adb` 放入 `src-tauri/resources/linux/adb`。
   - 配置好 udev 安卓 USB 权限规则后，在 Linux 上执行 `npm run app:build` 即可产出 `.AppImage` / `.deb`。
   - 注意：Linux WebKitGTK 环境如系统版本较旧未启用 WebCodecs，可在后期补充 WASM/WebGL 解码回退层（前端只需替换 `src/lib/videoDecoder.ts` 中的解码后端，其余模块完全不动）。
