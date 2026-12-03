//! Unified command dispatcher.
//!
//! The very same JSON protocol is used by:
//!   * the UI (Tauri `api` command),
//!   * external scripts through the local WebSocket API (ws://127.0.0.1:22221/),
//!   * scheduled tasks (each step is one request).
//!
//! Request:  {"action": "Tap", "devices": "all" | "s1,s2" | ["s1"] | "group:<id>", ...}
//! Response: arbitrary JSON (per-device results are keyed by serial).

use std::future::Future;
use std::net::{Ipv4Addr, SocketAddr, UdpSocket};
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use anyhow::{anyhow, bail, Context, Result};
use base64::Engine;
use serde_json::{json, Map, Value};
use tauri::Manager;
use tokio::process::Command;
use tokio::sync::{Mutex, Semaphore};

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

const ADB_JOIN_WIFI_PKG: &str = "com.steinwurf.adbjoinwifi";
const ADB_JOIN_WIFI_APK_URL: &str =
    "https://github.com/steinwurf/adb-join-wifi/releases/download/1.0.1/adb-join-wifi.apk";

use crate::adb::sh_quote;
use crate::control::{self, ACTION_DOWN, ACTION_MOVE, ACTION_UP, POINTER_ID_FINGER};
use crate::devices::DeviceInfo;
use crate::location::MockLocationConfig;
use crate::mirror::{self, Profile, Quality};
use crate::proxy::{self, ProxyConfig};
use crate::AppState;

type St = Arc<AppState>;

fn s<'a>(req: &'a Value, key: &str) -> Option<&'a str> {
    req.get(key).and_then(|v| v.as_str())
}

fn f(req: &Value, key: &str) -> Option<f64> {
    req.get(key).and_then(|v| v.as_f64().or_else(|| v.as_str().and_then(|s| s.parse().ok())))
}

fn req_f(req: &Value, key: &str) -> Result<f64> {
    f(req, key).ok_or_else(|| anyhow!("缺少参数 {key}"))
}

fn req_s<'a>(req: &'a Value, key: &str) -> Result<&'a str> {
    s(req, key).ok_or_else(|| anyhow!("缺少参数 {key}"))
}

/// Resolve the `devices` field into a list of serials.
pub fn resolve_devices(state: &St, req: &Value) -> Result<Vec<String>> {
    let v = req
        .get("devices")
        .or_else(|| req.get("device"))
        .or_else(|| req.get("deviceIds"))
        .ok_or_else(|| anyhow!("缺少参数 devices"))?;
    let list: Vec<String> = match v {
        Value::String(x) if x.eq_ignore_ascii_case("all") => state.registry.online_serials(),
        Value::String(x) if x.starts_with("group:") => {
            let gid = &x[6..];
            let groups = state.store.get("groups");
            let members: Vec<String> = groups
                .as_array()
                .and_then(|a| a.iter().find(|g| g.get("id").and_then(|i| i.as_str()) == Some(gid)))
                .and_then(|g| g.get("serials"))
                .and_then(|s| s.as_array())
                .map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect())
                .unwrap_or_default();
            resolve_group_members(&state.registry.snapshot(), &members)
        }
        Value::String(x) => x
            .split(',')
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect(),
        Value::Array(a) => a.iter().filter_map(|x| x.as_str().map(String::from)).collect(),
        _ => bail!("devices 参数格式错误"),
    };
    let mut seen = std::collections::HashSet::new();
    Ok(list.into_iter().filter(|s| seen.insert(s.clone())).collect())
}

/// Resolve saved group member IDs (which may be `hardware_serial`, `usb_serial`, `wifi_serial`,
/// or active `serial`) into currently online active transport serials, preserving group order.
fn resolve_group_members(snapshot: &[DeviceInfo], members: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for m in members {
        if let Some(dev) = snapshot.iter().find(|d| {
            d.state == "device"
                && (d.hardware_serial == *m
                    || d.serial == *m
                    || d.usb_serial.as_deref() == Some(m.as_str())
                    || d.wifi_serial.as_deref() == Some(m.as_str()))
        }) {
            if seen.insert(dev.serial.clone()) {
                out.push(dev.serial.clone());
            }
        }
    }
    out
}

/// Run `f` for every device (bounded concurrency) and collect results by serial.
async fn for_each<F, Fut>(devices: Vec<String>, limit: usize, f: F) -> Value
where
    F: Fn(String) -> Fut,
    Fut: Future<Output = Result<Value>>,
{
    let sem = Arc::new(Semaphore::new(limit.max(1)));
    let futs = devices.into_iter().map(|d| {
        let sem = sem.clone();
        let fut = f(d.clone());
        async move {
            let _permit = sem.acquire().await;
            (d, fut.await)
        }
    });
    let results = futures_util::future::join_all(futs).await;
    let mut map = Map::new();
    for (d, r) in results {
        map.insert(
            d,
            match r {
                Ok(v) => json!({ "ok": true, "data": v }),
                Err(e) => json!({ "ok": false, "error": format!("{e:#}") }),
            },
        );
    }
    Value::Object(map)
}

/// Ratio (0..1) -> video coordinates of the running session.
fn to_video(st: &St, serial: &str, x: f64, y: f64) -> Option<(i32, i32, u16, u16)> {
    let (w, h) = st.mirror.video_size(serial)?;
    let px = (x.clamp(0.0, 1.0) * w as f64).min(w as f64 - 1.0) as i32;
    let py = (y.clamp(0.0, 1.0) * h as f64).min(h as f64 - 1.0) as i32;
    Some((px, py, w as u16, h as u16))
}

/// Ratio (0..1) -> physical screen pixels (adb fallback).
fn to_screen(st: &St, serial: &str, x: f64, y: f64) -> Result<(i64, i64)> {
    let (w, h) = st
        .registry
        .screen_size(serial)
        .ok_or_else(|| anyhow!("未知屏幕分辨率，请先开启投屏"))?;
    Ok(((x.clamp(0.0, 1.0) * w as f64) as i64, (y.clamp(0.0, 1.0) * h as f64) as i64))
}

/// Normalize coordinates: accepts ratios (default) or pixels when `unit == "px"`.
fn coords(st: &St, serial: &str, req: &Value, kx: &str, ky: &str) -> Result<(f64, f64)> {
    let x = req_f(req, kx)?;
    let y = req_f(req, ky)?;
    if s(req, "unit") == Some("px") {
        let (w, h) = st
            .registry
            .screen_size(serial)
            .ok_or_else(|| anyhow!("未知屏幕分辨率"))?;
        return Ok((x / w as f64, y / h as f64));
    }
    Ok((x, y))
}

fn touch(st: &St, serial: &str, action: u8, pointer: u64, x: f64, y: f64) -> bool {
    match to_video(st, serial, x, y) {
        Some((px, py, w, h)) => {
            let pressure = if action == ACTION_UP { 0.0 } else { 1.0 };
            st.mirror
                .send(serial, control::touch(action, pointer, px, py, w, h, pressure))
        }
        None => false,
    }
}

fn key_alias(name: &str) -> Option<i32> {
    Some(match name {
        "home" => 3,
        "back" => 4,
        "recent" | "appswitch" => 187,
        "power" => 26,
        "volumeup" => 24,
        "volumedown" => 25,
        "mute" => 164,
        "menu" => 82,
        "enter" => 66,
        "delete" | "backspace" => 67,
        "wakeup" => 224,
        "sleep" => 223,
        _ => return None,
    })
}

async fn send_key(st: &St, serial: &str, code: i32, act: &str) -> Result<Value> {
    let sent = match act {
        "down" => st.mirror.send(serial, control::keycode(ACTION_DOWN, code, 0, 0)),
        "up" => st.mirror.send(serial, control::keycode(ACTION_UP, code, 0, 0)),
        _ => {
            st.mirror.send(serial, control::keycode(ACTION_DOWN, code, 0, 0))
                && st.mirror.send(serial, control::keycode(ACTION_UP, code, 0, 0))
        }
    };
    if !sent {
        if act == "up" {
            return Ok(json!("skipped"));
        }
        st.adb.shell(serial, &format!("input keyevent {code}")).await?;
        return Ok(json!("adb"));
    }
    Ok(json!("ok"))
}

fn local_prefix() -> Option<String> {
    let sock = UdpSocket::bind("0.0.0.0:0").ok()?;
    sock.connect("8.8.8.8:80").ok()?;
    match sock.local_addr().ok()?.ip() {
        std::net::IpAddr::V4(ip) => {
            let o = ip.octets();
            Some(format!("{}.{}.{}", o[0], o[1], o[2]))
        }
        _ => None,
    }
}

fn persist_known_wifi(st: &St) {
    let mut addrs: Vec<String> = st
        .registry
        .known_wifi_list()
        .into_iter()
        .map(|(_, a)| a)
        .collect();
    addrs.sort();
    addrs.dedup();
    let _ = st.store.set("knownWifi", json!(addrs));
}

/// Parse combined `dumpsys wifi` + `settings get global wifi_on` + `ip addr show wlan0` output.
/// Works across Android 7–15 without requiring root (`Uid 2000` shell has read access to `dumpsys wifi`).
fn parse_wifi_status_output(out: &str) -> (bool, String, String, String) {
    let (wifi_part, after_wifi) = out.split_once("---WIFI_ON---").unwrap_or((out, ""));
    let (wifi_on_part, ip_part) = if let Some((w, i)) = after_wifi.split_once("---IP---") {
        (w, i)
    } else if let Some((_, i)) = out.split_once("---IP---") {
        ("", i)
    } else {
        (after_wifi, "")
    };

    let ip = ip_part
        .split_whitespace()
        .skip_while(|w| *w != "inet")
        .nth(1)
        .and_then(|cidr| cidr.split('/').next())
        .unwrap_or("")
        .to_string();

    let wifi_lower = wifi_part.to_ascii_lowercase();
    let enabled = if wifi_lower.contains("wi-fi is disabled") || wifi_lower.contains("wifi is disabled") {
        !ip.is_empty()
    } else if wifi_lower.contains("wi-fi is enabled") || wifi_lower.contains("wifi is enabled") {
        true
    } else {
        matches!(wifi_on_part.trim(), "1" | "2") || !ip.is_empty()
    };

    let mut ssid = String::new();
    for line in wifi_part.lines() {
        let trimmed = line.trim();
        let line_lower = trimmed.to_ascii_lowercase();
        // Skip explicitly disconnected/scanning WifiInfo lines so stale SSIDs are not reported.
        if line_lower.contains("supplicant state: disconnected")
            || line_lower.contains("supplicant state: inactive")
            || line_lower.contains("supplicant state: scanning")
            || line_lower.contains("supplicant state: interface_disabled")
        {
            continue;
        }
        if let Some(idx) = trimmed.find("SSID:") {
            let rest = &trimmed[idx + 5..];
            let val = rest
                .split(',')
                .next()
                .unwrap_or("")
                .trim()
                .trim_matches('"')
                .trim();
            if !val.is_empty()
                && !val.eq_ignore_ascii_case("<unknown ssid>")
                && !val.eq_ignore_ascii_case("null")
                && val != "0x"
            {
                ssid = val.to_string();
                break;
            }
        }
        if let Some(idx) = trimmed.find("Wifi is connected to ") {
            let val = trimmed[idx + 21..].trim().trim_matches('"').trim();
            if !val.is_empty() && !val.eq_ignore_ascii_case("<unknown ssid>") {
                ssid = val.to_string();
                break;
            }
        }
    }

    let raw = wifi_part.trim().to_string();
    (enabled, ssid, ip, raw)
}

fn is_wifi_permission_error(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    lower.contains("securityexception")
        || lower.contains("security exception")
        || lower.contains("does not have access")
        || lower.contains("permission denied")
        || lower.contains("unknown command")
        || lower.contains("can't find service")
}

fn build_adb_join_wifi_cmd(ssid: &str, security: &str, password: &str) -> String {
    let mut cmd = format!(
        "am start -n {ADB_JOIN_WIFI_PKG}/.MainActivity -e ssid {}",
        sh_quote(ssid)
    );
    match security {
        "open" | "owe" => {}
        "wep" => {
            cmd.push_str(" -e password_type WEP -e password ");
            cmd.push_str(&sh_quote(password));
        }
        _ => {
            cmd.push_str(" -e password_type WPA -e password ");
            cmd.push_str(&sh_quote(password));
        }
    }
    cmd
}

async fn ensure_adb_join_wifi_apk(st: &St) -> Result<PathBuf> {
    static DL_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    let lock = DL_LOCK.get_or_init(|| Mutex::new(()));

    let cache_dir = st
        .app
        .path()
        .app_data_dir()
        .unwrap_or_else(|_| std::env::temp_dir())
        .join("cache");
    let apk_path = cache_dir.join("adb-join-wifi.apk");

    if apk_path.metadata().map(|m| m.len() > 10_000).unwrap_or(false) {
        return Ok(apk_path);
    }

    let _guard = lock.lock().await;
    if apk_path.metadata().map(|m| m.len() > 10_000).unwrap_or(false) {
        return Ok(apk_path);
    }

    std::fs::create_dir_all(&cache_dir).context("创建缓存目录失败")?;
    let part_path = cache_dir.join("adb-join-wifi.apk.part");
    let curl_bin = if cfg!(windows) { "curl.exe" } else { "curl" };
    let mut cmd = Command::new(curl_bin);
    cmd.args([
        "-fsSL",
        "--max-time",
        "45",
        "-A",
        "MirrorHub/1.0",
        "-o",
        part_path.to_string_lossy().as_ref(),
        ADB_JOIN_WIFI_APK_URL,
    ])
    .stdin(Stdio::null())
    .stdout(Stdio::piped())
    .stderr(Stdio::piped())
    .kill_on_drop(true);
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);

    let out = tokio::time::timeout(Duration::from_secs(50), cmd.output())
        .await
        .map_err(|_| anyhow!("下载 adb-join-wifi.apk 超时"))?
        .with_context(|| format!("无法调用 {curl_bin}"))?;

    if !out.status.success() {
        let _ = std::fs::remove_file(&part_path);
        bail!(
            "下载 adb-join-wifi.apk 失败: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        );
    }

    let bytes = std::fs::read(&part_path).context("读取下载的 APK 失败")?;
    if bytes.len() < 10_000 || &bytes[..2] != b"PK" {
        let _ = std::fs::remove_file(&part_path);
        bail!("下载的 adb-join-wifi.apk 文件无效");
    }

    let _ = std::fs::remove_file(&apk_path);
    std::fs::rename(&part_path, &apk_path).context("保存 adb-join-wifi.apk 失败")?;
    Ok(apk_path)
}

async fn connect_wifi_device(
    st: &St,
    serial: &str,
    ssid: &str,
    security: &str,
    password: &str,
    hidden: bool,
) -> Result<(String, String)> {
    // Turn on Wi-Fi using universal `svc wifi enable` (works on Android 6–15 without root).
    let _ = st
        .adb
        .shell_timeout(
            serial,
            "svc wifi enable >/dev/null 2>&1 || cmd wifi set-wifi-enabled enabled >/dev/null 2>&1",
            Duration::from_secs(10),
        )
        .await;

    // Probe Android SDK level & pre-installed adb-join-wifi helper in a single shell call.
    let probe = st
        .adb
        .shell_timeout(
            serial,
            &format!(
                "echo SDK=$(getprop ro.build.version.sdk); echo PKG=$(pm path {ADB_JOIN_WIFI_PKG} 2>/dev/null)"
            ),
            Duration::from_secs(10),
        )
        .await
        .unwrap_or_default();

    let mut sdk: u32 = 0;
    let mut has_join_app = false;
    for line in probe.lines() {
        let line = line.trim();
        if let Some(v) = line.strip_prefix("SDK=") {
            sdk = v.trim().parse().unwrap_or(0);
        } else if let Some(v) = line.strip_prefix("PKG=") {
            if v.trim().starts_with("package:") {
                has_join_app = true;
            }
        }
    }

    // Path A: Android 10+ (SDK >= 29) — try native `cmd wifi connect-network` first.
    // On Android 9 and below (SDK <= 28), `cmd wifi` always throws `SecurityException: Uid 2000`.
    if sdk >= 29 || sdk == 0 {
        let mut native_cmd = format!(
            "cmd wifi connect-network {} {}",
            sh_quote(ssid),
            sh_quote(security)
        );
        if security != "open" && security != "owe" {
            native_cmd.push(' ');
            native_cmd.push_str(&sh_quote(password));
        }
        if hidden {
            native_cmd.push_str(" -h");
        }

        match st
            .adb
            .shell_timeout(serial, &native_cmd, Duration::from_secs(20))
            .await
        {
            Ok(out) => {
                let trimmed = out.trim();
                if !is_wifi_permission_error(trimmed) {
                    return Ok(("cmd_wifi".to_string(), trimmed.to_string()));
                }
            }
            Err(e) => {
                let msg = format!("{e:#}");
                // If Android 11+ returned a genuine non-permission error and no helper exists, surface it.
                if sdk >= 30 && !is_wifi_permission_error(&msg) && !has_join_app {
                    return Err(e);
                }
            }
        }
    }

    // Path B: Android 7–10 (or ROMs blocking `cmd wifi` for shell UID 2000) — use `com.steinwurf.adbjoinwifi`.
    if !has_join_app {
        let apk_path = ensure_adb_join_wifi_apk(st).await.map_err(|e| {
            anyhow!(
                "该设备为 Android SDK {sdk}，系统限制非 Root 使用 cmd wifi；自动下载 Wi-Fi 辅助组件失败: {e:#}"
            )
        })?;
        let apk_str = apk_path.to_string_lossy().to_string();
        let install_out = st
            .adb
            .run_timeout(Some(serial), &["install", "-r", apk_str.as_str()], Duration::from_secs(60))
            .await
            .map_err(|e| {
                anyhow!("自动安装 Wi-Fi 辅助组件 ({ADB_JOIN_WIFI_PKG}) 失败: {e:#}")
            })?;
        if !install_out.contains("Success") {
            bail!(
                "自动安装 Wi-Fi 辅助组件 ({ADB_JOIN_WIFI_PKG}) 失败: {}",
                install_out.trim()
            );
        }
    }

    let join_cmd = build_adb_join_wifi_cmd(ssid, security, password);
    let out = st
        .adb
        .shell_timeout(serial, &join_cmd, Duration::from_secs(20))
        .await?;
    let trimmed = out.trim().to_string();
    if trimmed.contains("Error:") || is_wifi_permission_error(&trimmed) {
        bail!("通过 {ADB_JOIN_WIFI_PKG} 连接 Wi-Fi 失败: {trimmed}");
    }
    Ok(("adbjoinwifi".to_string(), trimmed))
}

async fn query_wifi_info(st: &St, serial: &str) -> Value {
    let out = st
        .adb
        .shell_timeout(
            serial,
            "dumpsys wifi 2>/dev/null | grep -E 'Wi-Fi is|Wifi is|mWifiInfo' | head -n 8; \
             echo '---WIFI_ON---'; \
             settings get global wifi_on 2>/dev/null; \
             echo '---IP---'; \
             ip -f inet addr show wlan0 2>/dev/null | grep inet",
            Duration::from_secs(12),
        )
        .await
        .unwrap_or_default();

    let (enabled, ssid, ip, raw) = parse_wifi_status_output(&out);

    json!({
        "enabled": enabled,
        "ssid": ssid,
        "ip": ip,
        "raw": raw
    })
}

pub async fn dispatch(st: &St, req: Value) -> Result<Value> {
    let action = s(&req, "action")
        .ok_or_else(|| anyhow!("缺少 action"))?
        .to_ascii_lowercase();

    match action.as_str() {
        // ---------------------------------------------------------------- info
        "list" | "devices" => {
            let running: Map<String, Value> = st
                .mirror
                .running()
                .into_iter()
                .map(|(k, p)| (k, json!(p)))
                .collect();
            Ok(json!({ "devices": st.registry.snapshot(), "mirroring": running }))
        }
        "ping" => Ok(json!("pong")),

        // ------------------------------------------------------------- mirror
        "startmirror" => {
            let devices = resolve_devices(st, &req)?;
            let profile = match s(&req, "profile") {
                Some("main") => Profile::Main,
                _ => Profile::Thumb,
            };
            let d = Quality::default_for(profile);
            let q = Quality {
                max_size: f(&req, "maxSize").map(|v| v as u32).unwrap_or(d.max_size),
                bit_rate: f(&req, "bitRate").map(|v| v as u32).unwrap_or(d.bit_rate),
                max_fps: f(&req, "maxFps").map(|v| v as u32).unwrap_or(d.max_fps),
            };
            Ok(for_each(devices, 6, |serial| {
                let st = st.clone();
                let q = q.clone();
                async move {
                    st.registry.mark_desired_mirror(&serial, profile, q.clone());
                    st.mirror.start(&serial, profile, q).await?;
                    Ok(json!("running"))
                }
            })
            .await)
        }
        "stopmirror" => {
            let devices = resolve_devices(st, &req)?;
            for d in &devices {
                st.registry.clear_desired_mirror(d);
                st.mirror.stop(d).await;
            }
            Ok(json!({ "stopped": devices.len() }))
        }
        "resetvideo" => {
            let devices = resolve_devices(st, &req)?;
            for d in &devices {
                st.mirror.send(d, mirror::reset_video_msg());
            }
            Ok(json!("ok"))
        }

        // ------------------------------------------------------------ control
        "touch" => {
            let devices = resolve_devices(st, &req)?;
            let act = match s(&req, "act").unwrap_or("down") {
                "down" => ACTION_DOWN,
                "up" => ACTION_UP,
                _ => ACTION_MOVE,
            };
            let x = req_f(&req, "x")?;
            let y = req_f(&req, "y")?;
            let pointer = f(&req, "pointer").map(|p| p as u64).unwrap_or(POINTER_ID_FINGER);
            let sent = devices.iter().filter(|d| touch(st, d, act, pointer, x, y)).count();
            Ok(json!({ "sent": sent }))
        }
        "tap" | "click" => {
            let devices = resolve_devices(st, &req)?;
            Ok(for_each(devices, 32, |serial| {
                let st = st.clone();
                let req = req.clone();
                async move {
                    let (x, y) = coords(&st, &serial, &req, "x", "y")?;
                    if touch(&st, &serial, ACTION_DOWN, POINTER_ID_FINGER, x, y) {
                        tokio::time::sleep(Duration::from_millis(40)).await;
                        touch(&st, &serial, ACTION_UP, POINTER_ID_FINGER, x, y);
                        Ok(json!("ok"))
                    } else {
                        let (px, py) = to_screen(&st, &serial, x, y)?;
                        st.adb.shell(&serial, &format!("input tap {px} {py}")).await?;
                        Ok(json!("adb"))
                    }
                }
            })
            .await)
        }
        "longpress" => {
            let devices = resolve_devices(st, &req)?;
            let ms = f(&req, "duration").unwrap_or(800.0) as u64;
            Ok(for_each(devices, 32, |serial| {
                let st = st.clone();
                let req = req.clone();
                async move {
                    let (x, y) = coords(&st, &serial, &req, "x", "y")?;
                    if touch(&st, &serial, ACTION_DOWN, POINTER_ID_FINGER, x, y) {
                        tokio::time::sleep(Duration::from_millis(ms)).await;
                        touch(&st, &serial, ACTION_UP, POINTER_ID_FINGER, x, y);
                        Ok(json!("ok"))
                    } else {
                        let (px, py) = to_screen(&st, &serial, x, y)?;
                        st.adb
                            .shell(&serial, &format!("input swipe {px} {py} {px} {py} {ms}"))
                            .await?;
                        Ok(json!("adb"))
                    }
                }
            })
            .await)
        }
        "swipe" => {
            let devices = resolve_devices(st, &req)?;
            let ms = f(&req, "duration").unwrap_or(300.0).max(16.0) as u64;
            Ok(for_each(devices, 32, |serial| {
                let st = st.clone();
                let req = req.clone();
                async move {
                    let (x1, y1) = coords(&st, &serial, &req, "x1", "y1")?;
                    let (x2, y2) = coords(&st, &serial, &req, "x2", "y2")?;
                    if touch(&st, &serial, ACTION_DOWN, POINTER_ID_FINGER, x1, y1) {
                        let steps = (ms / 16).max(2);
                        for i in 1..=steps {
                            tokio::time::sleep(Duration::from_millis(16)).await;
                            let t = i as f64 / steps as f64;
                            touch(&st, &serial, ACTION_MOVE, POINTER_ID_FINGER, x1 + (x2 - x1) * t, y1 + (y2 - y1) * t);
                        }
                        touch(&st, &serial, ACTION_UP, POINTER_ID_FINGER, x2, y2);
                        Ok(json!("ok"))
                    } else {
                        let (a, b) = to_screen(&st, &serial, x1, y1)?;
                        let (c, d) = to_screen(&st, &serial, x2, y2)?;
                        st.adb
                            .shell(&serial, &format!("input swipe {a} {b} {c} {d} {ms}"))
                            .await?;
                        Ok(json!("adb"))
                    }
                }
            })
            .await)
        }
        "scroll" => {
            let devices = resolve_devices(st, &req)?;
            let x = req_f(&req, "x")?;
            let y = req_f(&req, "y")?;
            let dx = f(&req, "dx").unwrap_or(0.0) as f32;
            let dy = f(&req, "dy").unwrap_or(0.0) as f32;
            let mut sent = 0;
            for d in &devices {
                if let Some((px, py, w, h)) = to_video(st, d, x, y) {
                    if st.mirror.send(d, control::scroll(px, py, w, h, dx, dy)) {
                        sent += 1;
                    }
                }
            }
            Ok(json!({ "sent": sent }))
        }
        "key" | "keyevent" => {
            let devices = resolve_devices(st, &req)?;
            let code = match req.get("code") {
                Some(Value::String(n)) => key_alias(&n.to_ascii_lowercase())
                    .or_else(|| n.parse().ok())
                    .ok_or_else(|| anyhow!("未知按键 {n}"))?,
                Some(v) => v.as_i64().ok_or_else(|| anyhow!("code 格式错误"))? as i32,
                None => bail!("缺少参数 code"),
            };
            let act = s(&req, "act").unwrap_or("press").to_string();
            Ok(for_each(devices, 32, |serial| {
                let st = st.clone();
                let act = act.clone();
                async move { send_key(&st, &serial, code, &act).await }
            })
            .await)
        }
        "home" | "back" | "recent" | "power" | "volumeup" | "volumedown" | "menu" => {
            let devices = resolve_devices(st, &req)?;
            let code = key_alias(&action).unwrap();
            Ok(for_each(devices, 32, |serial| {
                let st = st.clone();
                async move { send_key(&st, &serial, code, "press").await }
            })
            .await)
        }
        "text" | "inputtext" => {
            let devices = resolve_devices(st, &req)?;
            let text = req_s(&req, "text")?.to_string();
            let inject = s(&req, "mode") == Some("inject");
            Ok(for_each(devices, 32, |serial| {
                let st = st.clone();
                let text = text.clone();
                async move {
                    let msg = if inject {
                        control::text(&text)
                    } else {
                        control::set_clipboard(st.mirror.next_clipboard_seq(), &text, true)
                    };
                    if st.mirror.send(&serial, msg) {
                        return Ok(json!("ok"));
                    }
                    if !text.is_ascii() {
                        bail!("设备未投屏，非 ASCII 文本需要投屏会话");
                    }
                    let esc = text.replace(' ', "%s");
                    st.adb.shell(&serial, &format!("input text {}", sh_quote(&esc))).await?;
                    Ok(json!("adb"))
                }
            })
            .await)
        }
        "setclipboard" => {
            let devices = resolve_devices(st, &req)?;
            let text = req_s(&req, "text")?;
            let paste = req.get("paste").and_then(|v| v.as_bool()).unwrap_or(false);
            let mut sent = 0;
            for d in &devices {
                if st.mirror.send(d, control::set_clipboard(st.mirror.next_clipboard_seq(), text, paste)) {
                    sent += 1;
                }
            }
            Ok(json!({ "sent": sent }))
        }
        "screenpower" | "screenon" | "screenoff" => {
            let devices = resolve_devices(st, &req)?;
            let on = match action.as_str() {
                "screenon" => true,
                "screenoff" => false,
                _ => req.get("on").and_then(|v| v.as_bool()).unwrap_or(true),
            };
            Ok(for_each(devices, 32, |serial| {
                let st = st.clone();
                async move {
                    if st.mirror.send(&serial, control::set_display_power(on)) {
                        Ok(json!("ok"))
                    } else {
                        let code = if on { 224 } else { 223 };
                        st.adb.shell(&serial, &format!("input keyevent {code}")).await?;
                        Ok(json!("adb"))
                    }
                }
            })
            .await)
        }
        "wake" => {
            let devices = resolve_devices(st, &req)?;
            for d in &devices {
                st.mirror.send(d, control::back_or_screen_on(ACTION_DOWN));
                st.mirror.send(d, control::back_or_screen_on(ACTION_UP));
            }
            Ok(json!("ok"))
        }
        "rotate" | "notifications" | "settingspanel" | "collapse" => {
            let devices = resolve_devices(st, &req)?;
            let t = match action.as_str() {
                "rotate" => control::TYPE_ROTATE_DEVICE,
                "notifications" => control::TYPE_EXPAND_NOTIFICATION_PANEL,
                "settingspanel" => control::TYPE_EXPAND_SETTINGS_PANEL,
                _ => control::TYPE_COLLAPSE_PANELS,
            };
            let sent = devices.iter().filter(|d| st.mirror.send(d, control::simple(t))).count();
            Ok(json!({ "sent": sent }))
        }
        "startapp" => {
            let devices = resolve_devices(st, &req)?;
            let pkg = req_s(&req, "package")?.to_string();
            Ok(for_each(devices, 16, |serial| {
                let st = st.clone();
                let pkg = pkg.clone();
                async move {
                    if st.mirror.send(&serial, control::start_app(&pkg)) {
                        return Ok(json!("ok"));
                    }
                    st.adb
                        .shell(
                            &serial,
                            &format!("monkey -p {} -c android.intent.category.LAUNCHER 1", sh_quote(&pkg)),
                        )
                        .await?;
                    Ok(json!("adb"))
                }
            })
            .await)
        }
        "stopapp" => {
            let devices = resolve_devices(st, &req)?;
            let pkg = req_s(&req, "package")?.to_string();
            Ok(for_each(devices, 16, |serial| {
                let st = st.clone();
                let pkg = pkg.clone();
                async move {
                    st.adb.shell(&serial, &format!("am force-stop {}", sh_quote(&pkg))).await?;
                    Ok(json!("ok"))
                }
            })
            .await)
        }

        // ---------------------------------------------------------- batch ops
        "shell" | "adb" => {
            let devices = resolve_devices(st, &req)?;
            let cmd = req_s(&req, "command")?.to_string();
            let timeout = Duration::from_secs(f(&req, "timeout").unwrap_or(60.0) as u64);
            Ok(for_each(devices, 16, |serial| {
                let st = st.clone();
                let cmd = cmd.clone();
                async move { Ok(json!(st.adb.shell_timeout(&serial, &cmd, timeout).await?)) }
            })
            .await)
        }
        "installapk" => {
            let devices = resolve_devices(st, &req)?;
            let path = req_s(&req, "path")?.to_string();
            if !std::path::Path::new(&path).exists() {
                bail!("文件不存在: {path}");
            }
            Ok(for_each(devices, 6, |serial| {
                let st = st.clone();
                let path = path.clone();
                async move {
                    let out = st
                        .adb
                        .run_timeout(Some(&serial), &["install", "-r", "-d", path.as_str()], Duration::from_secs(600))
                        .await?;
                    if out.contains("Success") {
                        Ok(json!("Success"))
                    } else {
                        Err(anyhow!(out.trim().to_string()))
                    }
                }
            })
            .await)
        }
        "uninstall" => {
            let devices = resolve_devices(st, &req)?;
            let pkg = req_s(&req, "package")?.to_string();
            Ok(for_each(devices, 8, |serial| {
                let st = st.clone();
                let pkg = pkg.clone();
                async move { Ok(json!(st.adb.run(Some(&serial), &["uninstall", pkg.as_str()]).await?.trim())) }
            })
            .await)
        }
        "pushfile" => {
            let devices = resolve_devices(st, &req)?;
            let path = req_s(&req, "path")?.to_string();
            let remote = s(&req, "remote").unwrap_or("/sdcard/Download/").to_string();
            let name = std::path::Path::new(&path)
                .file_name()
                .map(|n| n.to_string_lossy().to_string())
                .unwrap_or_default();
            Ok(for_each(devices, 6, |serial| {
                let st = st.clone();
                let path = path.clone();
                let remote = remote.clone();
                let name = name.clone();
                async move {
                    st.adb
                        .run_timeout(Some(&serial), &["push", path.as_str(), remote.as_str()], Duration::from_secs(600))
                        .await?;
                    let target = if remote.ends_with('/') { format!("{remote}{name}") } else { remote };
                    let _ = st
                        .adb
                        .shell(
                            &serial,
                            &format!(
                                "am broadcast -a android.intent.action.MEDIA_SCANNER_SCAN_FILE -d {}",
                                sh_quote(&format!("file://{target}"))
                            ),
                        )
                        .await;
                    Ok(json!(target))
                }
            })
            .await)
        }
        "reboot" => {
            let devices = resolve_devices(st, &req)?;
            Ok(for_each(devices, 16, |serial| {
                let st = st.clone();
                async move {
                    st.adb.run(Some(&serial), &["reboot"]).await?;
                    Ok(json!("ok"))
                }
            })
            .await)
        }
        "screenshot" => {
            let devices = resolve_devices(st, &req)?;
            let save = req.get("save").and_then(|v| v.as_bool()).unwrap_or(false);
            let dir = st
                .app
                .path()
                .picture_dir()
                .unwrap_or_else(|_| std::env::temp_dir())
                .join("MirrorHub");
            Ok(for_each(devices, 8, |serial| {
                let st = st.clone();
                let dir = dir.clone();
                async move {
                    let png = st.adb.exec_out_bytes(&serial, "screencap -p").await?;
                    if png.len() < 8 || &png[1..4] != b"PNG" {
                        bail!("截图失败");
                    }
                    if save {
                        std::fs::create_dir_all(&dir)?;
                        let safe: String = serial
                            .chars()
                            .map(|c| if c.is_ascii_alphanumeric() { c } else { '_' })
                            .collect();
                        let file = dir.join(format!("{}_{}.png", safe, chrono::Local::now().format("%Y%m%d_%H%M%S")));
                        std::fs::write(&file, &png)?;
                        Ok(json!(file.to_string_lossy()))
                    } else {
                        Ok(json!(base64::engine::general_purpose::STANDARD.encode(&png)))
                    }
                }
            })
            .await)
        }

        // ------------------------------------------------------------ network
        "connect" => {
            let mut addr = req_s(&req, "address")?.trim().to_string();
            if !addr.contains(':') {
                addr.push_str(":5555");
            }
            let out = st
                .adb
                .run_timeout::<&str>(None, &["connect", addr.as_str()], Duration::from_secs(10))
                .await?;
            if out.contains("connected") {
                st.registry.remember_wifi(&addr, &addr);
                persist_known_wifi(st);
                Ok(json!(out.trim()))
            } else {
                Err(anyhow!(out.trim().to_string()))
            }
        }
        "disconnect" => {
            let addrs: Vec<String> = match s(&req, "address") {
                Some(a) => vec![a.to_string()],
                None => resolve_devices(st, &req)?,
            };
            for a in &addrs {
                st.registry.forget_wifi(a);
                let _ = st.adb.run::<&str>(None, &["disconnect", a.as_str()]).await;
            }
            persist_known_wifi(st);
            Ok(json!({ "disconnected": addrs }))
        }
        "tcpip" | "switchtowifi" => {
            let devices = resolve_devices(st, &req)?;
            let port = f(&req, "port").unwrap_or(5555.0) as u16;
            let res = for_each(devices, 8, |serial| {
                let st = st.clone();
                async move {
                    let dev = st.registry.device_by_serial(&serial);
                    let hw = dev
                        .as_ref()
                        .map(|d| d.hardware_serial.clone())
                        .unwrap_or_else(|| st.registry.hw_for_serial(&serial));
                    let usb_ser = dev
                        .as_ref()
                        .and_then(|d| d.usb_serial.clone())
                        .unwrap_or_else(|| serial.clone());

                    // Remember if the device is currently mirroring so we can seamlessly migrate.
                    let desired = st.registry.desired_mirror_for(&hw);

                    // Fast path: Wi-Fi ADB transport already connected for this physical device!
                    if let Some(existing_wifi) = dev.as_ref().and_then(|d| d.wifi_serial.clone()) {
                        st.registry.set_preferred(&hw, "wifi");
                        st.registry.remember_wifi(&hw, &existing_wifi);
                        if st.mirror.session(&usb_ser).is_some() {
                            st.mirror.stop(&usb_ser).await;
                        }
                        if let Some(dm) = desired {
                            let _ = st.mirror.start(&existing_wifi, dm.profile, dm.quality).await;
                        }
                        return Ok(json!({ "address": existing_wifi, "result": "switched" }));
                    }

                    let out = st.adb.shell(&usb_ser, "ip -f inet addr show wlan0").await?;
                    let ip = out
                        .split_whitespace()
                        .skip_while(|w| *w != "inet")
                        .nth(1)
                        .and_then(|cidr| cidr.split('/').next())
                        .map(String::from)
                        .ok_or_else(|| anyhow!("未获取到 WLAN IP，请先为手机连接 Wi-Fi（已保持 USB 连接）"))?;

                    st.adb.run(Some(&usb_ser), &["tcpip", &port.to_string()]).await?;
                    let addr = format!("{ip}:{port}");

                    // Retry adb connect up to 3 times while device adbd restarts in tcpip mode
                    let mut last_out = String::new();
                    let mut connected = false;
                    for attempt in 0..3 {
                        tokio::time::sleep(Duration::from_millis(if attempt == 0 { 1600 } else { 1000 })).await;
                        if let Ok(o) = st
                            .adb
                            .run_timeout::<&str>(None, &["connect", addr.as_str()], Duration::from_secs(6))
                            .await
                        {
                            last_out = o.trim().to_string();
                            if last_out.contains("connected") {
                                connected = true;
                                break;
                            }
                        }
                    }

                    if !connected {
                        // Failover immediately: keep USB preference intact!
                        st.registry.set_preferred(&hw, "usb");
                        let _ = st
                            .adb
                            .run_timeout::<&str>(None, &["disconnect", addr.as_str()], Duration::from_secs(3))
                            .await;
                        bail!("Wi-Fi ADB 连接 {addr} 失败（{last_out}），已自动保持 USB 连接");
                    }

                    st.registry.set_preferred(&hw, "wifi");
                    st.registry.remember_wifi(&hw, &addr);
                    if st.mirror.session(&usb_ser).is_some() {
                        st.mirror.stop(&usb_ser).await;
                    }
                    if let Some(dm) = desired {
                        let _ = st.mirror.start(&addr, dm.profile, dm.quality).await;
                    }
                    Ok(json!({ "address": addr, "result": last_out }))
                }
            })
            .await;
            persist_known_wifi(st);
            Ok(res)
        }
        "switchtousb" => {
            let devices = resolve_devices(st, &req)?;
            let disconnect_wifi = req
                .get("disconnectWifi")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let res = for_each(devices, 12, |serial| {
                let st = st.clone();
                async move {
                    let dev = st
                        .registry
                        .device_by_serial(&serial)
                        .ok_or_else(|| anyhow!("未找到设备 {serial}"))?;
                    let usb = dev
                        .usb_serial
                        .clone()
                        .ok_or_else(|| anyhow!("该设备当前未插 USB 线，无法切回 USB"))?;
                    let desired = st.registry.desired_mirror_for(&dev.hardware_serial);
                    st.registry.set_preferred(&dev.hardware_serial, "usb");
                    if let Some(w) = &dev.wifi_serial {
                        if st.mirror.session(w).is_some() {
                            st.mirror.stop(w).await;
                        }
                        if disconnect_wifi {
                            st.registry.forget_wifi(w);
                            let _ = st
                                .adb
                                .run_timeout::<&str>(None, &["disconnect", w.as_str()], Duration::from_secs(4))
                                .await;
                        }
                    }
                    if let Some(dm) = desired {
                        let _ = st.mirror.start(&usb, dm.profile, dm.quality).await;
                    }
                    Ok(json!({ "serial": usb, "transport": "usb" }))
                }
            })
            .await;
            persist_known_wifi(st);
            Ok(res)
        }
        "scanlan" => {
            let prefix = s(&req, "prefix")
                .map(|p| p.trim_end_matches('.').to_string())
                .or_else(local_prefix)
                .ok_or_else(|| anyhow!("无法识别本机网段，请手动填写，如 192.168.1"))?;
            let port = f(&req, "port").unwrap_or(5555.0) as u16;
            let timeout = Duration::from_millis(f(&req, "timeout").unwrap_or(400.0) as u64);
            let base: Vec<u8> = prefix.split('.').filter_map(|p| p.parse().ok()).collect();
            if base.len() != 3 {
                bail!("网段格式错误: {prefix}");
            }
            let sem = Arc::new(Semaphore::new(64));
            let futs = (1..=254u8).map(|i| {
                let sem = sem.clone();
                let ip = Ipv4Addr::new(base[0], base[1], base[2], i);
                async move {
                    let _p = sem.acquire().await;
                    let addr = SocketAddr::from((ip, port));
                    match tokio::time::timeout(timeout, tokio::net::TcpStream::connect(addr)).await {
                        Ok(Ok(_)) => Some(addr.to_string()),
                        _ => None,
                    }
                }
            });
            let open: Vec<String> = futures_util::future::join_all(futs).await.into_iter().flatten().collect();
            let mut connected = Vec::new();
            for a in &open {
                if let Ok(out) = st
                    .adb
                    .run_timeout::<&str>(None, &["connect", a.as_str()], Duration::from_secs(8))
                    .await
                {
                    if out.contains("connected") {
                        connected.push(a.clone());
                    }
                }
            }
            Ok(json!({ "prefix": prefix, "open": open, "connected": connected }))
        }

        // ------------------------------------------------------------- proxy
        "setproxy" => {
            let devices = resolve_devices(st, &req)?;
            let cfg: ProxyConfig = serde_json::from_value(
                req.get("proxy")
                    .cloned()
                    .unwrap_or_else(|| {
                        json!({
                            "scheme": s(&req, "scheme").unwrap_or("socks5"),
                            "host": s(&req, "host").unwrap_or(""),
                            "port": f(&req, "port").unwrap_or(0.0) as u16,
                            "username": s(&req, "username").unwrap_or(""),
                            "password": s(&req, "password").unwrap_or(""),
                            "mode": s(&req, "mode").unwrap_or("bridge"),
                        })
                    }),
            )?;
            Ok(for_each(devices, 16, |serial| {
                let st = st.clone();
                let cfg = cfg.clone();
                async move {
                    let info = st.proxy.apply(&st.adb, &serial, &cfg).await?;
                    Ok(json!(info))
                }
            })
            .await)
        }
        "clearproxy" => {
            let devices = resolve_devices(st, &req)?;
            Ok(for_each(devices, 16, |serial| {
                let st = st.clone();
                async move {
                    st.proxy.clear(&st.adb, &serial).await?;
                    Ok(json!("cleared"))
                }
            })
            .await)
        }
        "proxystatus" => {
            let devices = resolve_devices(st, &req).unwrap_or_else(|_| st.registry.online_serials());
            let active = st.proxy.list_active();
            let system = for_each(devices, 16, |serial| {
                let st = st.clone();
                async move {
                    let cur = st
                        .adb
                        .shell_timeout(&serial, "settings get global http_proxy", Duration::from_secs(8))
                        .await
                        .unwrap_or_default();
                    let v = cur.trim();
                    let normalized = if v.is_empty() || v == "null" || v == ":0" { "" } else { v };
                    Ok(json!(normalized))
                }
            })
            .await;
            Ok(json!({ "active": active, "system": system }))
        }
        "testproxy" => {
            let cfg: ProxyConfig = serde_json::from_value(
                req.get("proxy")
                    .cloned()
                    .unwrap_or_else(|| {
                        json!({
                            "scheme": s(&req, "scheme").unwrap_or("socks5"),
                            "host": s(&req, "host").unwrap_or(""),
                            "port": f(&req, "port").unwrap_or(0.0) as u16,
                            "username": s(&req, "username").unwrap_or(""),
                            "password": s(&req, "password").unwrap_or(""),
                            "mode": s(&req, "mode").unwrap_or("bridge"),
                        })
                    }),
            )?;
            let (ip, latency_ms) = proxy::test_proxy(&cfg).await?;
            Ok(json!({ "ip": ip, "latencyMs": latency_ms, "proxy": cfg.summary() }))
        }

        // -------------------------------------------------------------- wifi
        "setwifienabled" => {
            let devices = resolve_devices(st, &req)?;
            let enabled = req.get("enabled").and_then(|v| v.as_bool()).unwrap_or(true);
            let cmd = if enabled {
                "svc wifi enable 2>/dev/null || cmd wifi set-wifi-enabled enabled"
            } else {
                "svc wifi disable 2>/dev/null || cmd wifi set-wifi-enabled disabled"
            };
            Ok(for_each(devices, 16, |serial| {
                let st = st.clone();
                async move {
                    let out = st.adb.shell_timeout(&serial, cmd, Duration::from_secs(15)).await?;
                    Ok(json!(out.trim()))
                }
            })
            .await)
        }
        "connectwifi" => {
            let devices = resolve_devices(st, &req)?;
            let ssid = req_s(&req, "ssid")?.trim().to_string();
            if ssid.is_empty() {
                bail!("Wi-Fi 名称 (SSID) 不能为空");
            }
            let security = s(&req, "security").unwrap_or("wpa2").to_ascii_lowercase();
            let password = s(&req, "password").unwrap_or("").to_string();
            let hidden = req.get("hidden").and_then(|v| v.as_bool()).unwrap_or(false);
            let enable_tcpip = req.get("enableTcpip").and_then(|v| v.as_bool()).unwrap_or(false);

            if security != "open" && security != "owe" && password.is_empty() {
                bail!("加密 Wi-Fi 必须填写密码（若为无密码网络请选择 open）");
            }

            let res = for_each(devices, 12, |serial| {
                let st = st.clone();
                let ssid = ssid.clone();
                let security = security.clone();
                let password = password.clone();
                async move {
                    let (method, out) =
                        connect_wifi_device(&st, &serial, &ssid, &security, &password, hidden).await?;

                    // Poll briefly for association & DHCP (exits immediately once SSID + IP are ready).
                    let mut info = json!({ "enabled": true, "ssid": "", "ip": "", "raw": "" });
                    for delay_ms in [2500u64, 2000, 2000] {
                        tokio::time::sleep(Duration::from_millis(delay_ms)).await;
                        info = query_wifi_info(&st, &serial).await;
                        let cur_ssid = info.get("ssid").and_then(|v| v.as_str()).unwrap_or("");
                        let cur_ip = info.get("ip").and_then(|v| v.as_str()).unwrap_or("");
                        if cur_ssid == ssid && !cur_ip.is_empty() {
                            break;
                        }
                    }

                    let mut tcpip_addr: Option<String> = None;
                    if enable_tcpip {
                        if let Some(ip) = info.get("ip").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                            let _ = st.adb.run(Some(&serial), &["tcpip", "5555"]).await;
                            let addr = format!("{ip}:5555");
                            let mut connected = false;
                            for attempt in 0..3 {
                                tokio::time::sleep(Duration::from_millis(if attempt == 0 { 1500 } else { 1000 })).await;
                                if let Ok(o) = st
                                    .adb
                                    .run_timeout::<&str>(None, &["connect", addr.as_str()], Duration::from_secs(6))
                                    .await
                                {
                                    if o.contains("connected") {
                                        connected = true;
                                        break;
                                    }
                                }
                            }
                            if connected {
                                let hw = st.registry.hw_for_serial(&serial);
                                st.registry.remember_wifi(&hw, &addr);
                                tcpip_addr = Some(addr);
                            }
                        }
                    }
                    Ok(json!({
                        "requestedSsid": ssid,
                        "method": method,
                        "output": out,
                        "status": info,
                        "tcpipAddress": tcpip_addr
                    }))
                }
            })
            .await;
            if enable_tcpip {
                persist_known_wifi(st);
            }
            Ok(res)
        }
        "wifistatus" => {
            let devices = resolve_devices(st, &req).unwrap_or_else(|_| st.registry.online_serials());
            Ok(for_each(devices, 16, |serial| {
                let st = st.clone();
                async move { Ok(query_wifi_info(&st, &serial).await) }
            })
            .await)
        }

        // ---------------------------------------------------------- location
        "setlocation" => {
            let devices = resolve_devices(st, &req)?;
            let cfg: MockLocationConfig = serde_json::from_value(
                req.get("location").cloned().unwrap_or_else(|| {
                    json!({
                        "lat": f(&req, "lat").unwrap_or(0.0),
                        "lng": f(&req, "lng").or_else(|| f(&req, "lon")).unwrap_or(0.0),
                        "address": s(&req, "address").unwrap_or(""),
                        "accuracy": f(&req, "accuracy").unwrap_or(5.0),
                        "convertGcj02": req.get("convertGcj02").and_then(|v| v.as_bool()).unwrap_or(true),
                        "jitter": req.get("jitter").and_then(|v| v.as_bool()).unwrap_or(true),
                        "engine": s(&req, "engine").unwrap_or("cmd"),
                        "broadcastAction": s(&req, "broadcastAction").unwrap_or(""),
                        "helperPackage": s(&req, "helperPackage").unwrap_or("")
                    })
                }),
            )?;
            Ok(for_each(devices, 16, |serial| {
                let st = st.clone();
                let cfg = cfg.clone();
                async move {
                    let info = st.location.apply(&st.adb, &serial, &cfg).await?;
                    Ok(json!(info))
                }
            })
            .await)
        }
        "clearlocation" => {
            let devices = resolve_devices(st, &req)?;
            Ok(for_each(devices, 16, |serial| {
                let st = st.clone();
                async move {
                    st.location.clear(&st.adb, &serial).await?;
                    Ok(json!("cleared"))
                }
            })
            .await)
        }
        "locationstatus" => Ok(json!({ "active": st.location.list_active() })),

        // -------------------------------------------------------------- misc
        "sleep" | "wait" => {
            let ms = f(&req, "ms").or_else(|| f(&req, "duration")).unwrap_or(1000.0) as u64;
            tokio::time::sleep(Duration::from_millis(ms.min(3_600_000))).await;
            Ok(json!("ok"))
        }
        other => bail!("未知 action: {other}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_android9_dumpsys_wifi() {
        let sample = "\
Wi-Fi is enabled
mWifiInfo: [SSID: Office_5G, BSSID: 00:11:22:33:44:55, MAC: 02:00:00:00:00:00, Supplicant state: COMPLETED, RSSI: -52]
---WIFI_ON---
1
---IP---
    inet 192.168.10.42/24 brd 192.168.10.255 scope global wlan0
";
        let (enabled, ssid, ip, _) = parse_wifi_status_output(sample);
        assert!(enabled);
        assert_eq!(ssid, "Office_5G");
        assert_eq!(ip, "192.168.10.42");
    }

    #[test]
    fn parse_android13_quoted_and_disconnected_wifi() {
        let sample = "\
Wi-Fi is enabled
mWifiInfo SSID: \"Lab_WiFi\", BSSID: aa:bb:cc:dd:ee:ff, Supplicant state: COMPLETED
---WIFI_ON---
1
---IP---
    inet 10.0.0.88/24 scope global wlan0
";
        let (enabled, ssid, ip, _) = parse_wifi_status_output(sample);
        assert!(enabled);
        assert_eq!(ssid, "Lab_WiFi");
        assert_eq!(ip, "10.0.0.88");

        let disabled = "\
Wi-Fi is disabled
mWifiInfo: [SSID: <unknown ssid>, Supplicant state: DISCONNECTED]
---WIFI_ON---
0
---IP---
";
        let (en2, ssid2, ip2, _) = parse_wifi_status_output(disabled);
        assert!(!en2);
        assert!(ssid2.is_empty());
        assert!(ip2.is_empty());
    }

    #[test]
    fn build_adb_join_wifi_variants() {
        let wpa = build_adb_join_wifi_cmd("My Net 5G", "wpa2", "p@ss'123");
        assert!(wpa.contains("com.steinwurf.adbjoinwifi/.MainActivity"));
        assert!(wpa.contains("-e ssid 'My Net 5G'"));
        assert!(wpa.contains("-e password_type WPA -e password 'p@ss'\\''123'"));

        let open = build_adb_join_wifi_cmd("Guest", "open", "");
        assert!(!open.contains("password_type"));
        assert!(open.ends_with("-e ssid 'Guest'"));
    }

    #[test]
    fn detect_uid2000_wifi_security_exception() {
        let err = "Security exception: Uid 2000 does not have access to wifi commands";
        assert!(is_wifi_permission_error(err));
        assert!(!is_wifi_permission_error("Connection succeeded"));
    }

    #[test]
    fn resolve_group_by_hardware_and_legacy_serial() {
        let snapshot = vec![
            DeviceInfo {
                serial: "192.168.10.21:5555".into(),
                hardware_serial: "HW_PHONE_A".into(),
                state: "device".into(),
                transport: "wifi".into(),
                usb_serial: Some("HW_PHONE_A".into()),
                wifi_serial: Some("192.168.10.21:5555".into()),
                dual_connected: true,
                model: "Pixel".into(),
                props: None,
            },
            DeviceInfo {
                serial: "HW_PHONE_B".into(),
                hardware_serial: "HW_PHONE_B".into(),
                state: "device".into(),
                transport: "usb".into(),
                usb_serial: Some("HW_PHONE_B".into()),
                wifi_serial: None,
                dual_connected: false,
                model: "Pixel".into(),
                props: None,
            },
        ];
        // Group saved with USB hardware serial still resolves to active Wi-Fi transport serial in order.
        let members = vec!["HW_PHONE_B".into(), "HW_PHONE_A".into()];
        let resolved = resolve_group_members(&snapshot, &members);
        assert_eq!(resolved, vec!["HW_PHONE_B", "192.168.10.21:5555"]);
    }
}
