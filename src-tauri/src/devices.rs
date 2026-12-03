//! Device discovery with USB/Wi-Fi deduplication, Wi-Fi -> USB auto-failover,
//! and automatic reconnection + mirroring resume when devices come back online.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::json;
use tauri::Emitter;

use crate::adb::{Adb, AdbDevice};
use crate::mirror::{Profile, Quality};
use crate::AppState;

#[derive(Clone, Debug, Serialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct DeviceProps {
    pub hardware_serial: String,
    pub brand: String,
    pub model: String,
    pub android: String,
    pub sdk: u32,
    pub screen_w: u32,
    pub screen_h: u32,
    pub battery: i32,
    pub wlan_ip: String,
}

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DeviceInfo {
    /// Active ADB transport serial used for mirroring & commands.
    pub serial: String,
    /// Stable hardware serial (`ro.serialno`) shared across USB & Wi-Fi.
    pub hardware_serial: String,
    pub state: String,
    /// Active transport: "usb" | "wifi"
    pub transport: String,
    pub usb_serial: Option<String>,
    pub wifi_serial: Option<String>,
    pub dual_connected: bool,
    pub model: String,
    #[serde(flatten)]
    pub props: Option<DeviceProps>,
}

#[derive(Clone, Debug)]
pub struct DesiredMirror {
    pub profile: Profile,
    pub quality: Quality,
}

#[derive(Default)]
pub struct Registry {
    pub list: Mutex<Vec<DeviceInfo>>,
    props: Mutex<HashMap<String, (DeviceProps, Instant)>>,
    fetching: Mutex<HashSet<String>>,
    /// Per hardware_serial preferred transport: "wifi" | "usb"
    preferred: Mutex<HashMap<String, String>>,
    /// Known Wi-Fi ADB endpoints (`ip:port`) mapped by hardware_serial (or address itself)
    known_wifi: Mutex<HashMap<String, String>>,
    /// Devices that should automatically resume mirroring when they reconnect or failover.
    desired_mirror: Mutex<HashMap<String, DesiredMirror>>,
    /// Map active/former transport serial -> hardware_serial for quick lookup.
    serial_to_hw: Mutex<HashMap<String, String>>,
    /// Last reconnect attempt timestamp per Wi-Fi endpoint (rate limiting).
    last_reconnect_try: Mutex<HashMap<String, Instant>>,
    /// Last resume-mirror attempt timestamp per hardware_serial (rate limiting).
    last_resume_try: Mutex<HashMap<String, Instant>>,
}

impl Registry {
    pub fn snapshot(&self) -> Vec<DeviceInfo> {
        self.list.lock().unwrap().clone()
    }

    pub fn online_serials(&self) -> Vec<String> {
        self.list
            .lock()
            .unwrap()
            .iter()
            .filter(|d| d.state == "device")
            .map(|d| d.serial.clone())
            .collect()
    }

    pub fn screen_size(&self, serial: &str) -> Option<(u32, u32)> {
        let p = self.props.lock().unwrap();
        if let Some((props, _)) = p.get(serial) {
            if props.screen_w > 0 {
                return Some((props.screen_w, props.screen_h));
            }
        }
        // Also check via hardware_serial in case serial switched USB <-> Wi-Fi
        let hw = self.hw_for_serial(serial);
        for d in self.list.lock().unwrap().iter() {
            if d.hardware_serial == hw {
                if let Some(pr) = &d.props {
                    if pr.screen_w > 0 {
                        return Some((pr.screen_w, pr.screen_h));
                    }
                }
            }
        }
        None
    }

    pub fn hw_for_serial(&self, serial: &str) -> String {
        if let Some(hw) = self.serial_to_hw.lock().unwrap().get(serial) {
            return hw.clone();
        }
        if let Some((p, _)) = self.props.lock().unwrap().get(serial) {
            if !p.hardware_serial.is_empty() {
                return p.hardware_serial.clone();
            }
        }
        serial.to_string()
    }

    pub fn device_by_serial(&self, serial: &str) -> Option<DeviceInfo> {
        let list = self.list.lock().unwrap();
        list.iter()
            .find(|d| {
                d.serial == serial
                    || d.hardware_serial == serial
                    || d.usb_serial.as_deref() == Some(serial)
                    || d.wifi_serial.as_deref() == Some(serial)
            })
            .cloned()
    }

    pub fn set_preferred(&self, hw: &str, mode: &str) {
        self.preferred
            .lock()
            .unwrap()
            .insert(hw.to_string(), mode.to_string());
    }

    pub fn preferred(&self, hw: &str) -> Option<String> {
        self.preferred.lock().unwrap().get(hw).cloned()
    }

    pub fn remember_wifi(&self, hw_or_addr: &str, addr: &str) {
        self.known_wifi
            .lock()
            .unwrap()
            .insert(hw_or_addr.to_string(), addr.to_string());
    }

    pub fn forget_wifi(&self, addr: &str) {
        let mut map = self.known_wifi.lock().unwrap();
        map.retain(|k, v| k != addr && v != addr);
    }

    pub fn seed_known_wifi(&self, addrs: Vec<String>) {
        let mut map = self.known_wifi.lock().unwrap();
        for a in addrs {
            if is_wifi(&a) {
                map.entry(a.clone()).or_insert(a);
            }
        }
    }

    pub fn known_wifi_list(&self) -> Vec<(String, String)> {
        self.known_wifi
            .lock()
            .unwrap()
            .iter()
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect()
    }

    pub fn mark_desired_mirror(&self, serial: &str, profile: Profile, quality: Quality) {
        let hw = self.hw_for_serial(serial);
        self.desired_mirror
            .lock()
            .unwrap()
            .insert(hw, DesiredMirror { profile, quality });
    }

    pub fn clear_desired_mirror(&self, serial: &str) {
        let hw = self.hw_for_serial(serial);
        self.desired_mirror.lock().unwrap().remove(&hw);
    }

    pub fn desired_mirror_for(&self, hw: &str) -> Option<DesiredMirror> {
        self.desired_mirror.lock().unwrap().get(hw).cloned()
    }

    /// Deduplicate raw ADB transports by physical hardware serial (`ro.serialno`).
    pub fn build(&self, raw: &[AdbDevice]) -> Vec<DeviceInfo> {
        let props_map = self.props.lock().unwrap();
        let pref_map = self.preferred.lock().unwrap();
        let mut s2hw = self.serial_to_hw.lock().unwrap();

        // Group transports belonging to the same physical device while preserving order.
        let mut order: Vec<String> = Vec::new();
        let mut groups: HashMap<String, Vec<&AdbDevice>> = HashMap::new();

        for d in raw {
            let hw = props_map
                .get(&d.serial)
                .map(|(p, _)| p.hardware_serial.as_str())
                .filter(|s| !s.is_empty())
                .or_else(|| s2hw.get(&d.serial).map(|s| s.as_str()))
                .unwrap_or(&d.serial)
                .to_string();

            if !hw.is_empty() {
                s2hw.insert(d.serial.clone(), hw.clone());
            }
            if !groups.contains_key(&hw) {
                order.push(hw.clone());
            }
            groups.entry(hw).or_default().push(d);
        }

        let mut out = Vec::with_capacity(order.len());
        for hw in order {
            let entries = &groups[&hw];
            let usb_entry = entries
                .iter()
                .copied()
                .find(|d| !is_wifi(&d.serial) && d.state == "device")
                .or_else(|| entries.iter().copied().find(|d| !is_wifi(&d.serial)));
            let wifi_entry = entries
                .iter()
                .copied()
                .find(|d| is_wifi(&d.serial) && d.state == "device")
                .or_else(|| entries.iter().copied().find(|d| is_wifi(&d.serial)));

            let usb_online = usb_entry.map(|d| d.state == "device").unwrap_or(false);
            let wifi_online = wifi_entry.map(|d| d.state == "device").unwrap_or(false);

            let pref = pref_map.get(&hw).map(|s| s.as_str());
            let chosen = match (usb_entry, wifi_entry) {
                (Some(u), Some(w)) => {
                    if wifi_online && usb_online {
                        if pref == Some("wifi") {
                            w
                        } else {
                            u
                        }
                    } else if wifi_online {
                        w
                    } else if usb_online {
                        u
                    } else {
                        u
                    }
                }
                (Some(u), None) => u,
                (None, Some(w)) => w,
                (None, None) => entries[0],
            };

            let best_props = props_map
                .get(&chosen.serial)
                .or_else(|| usb_entry.and_then(|u| props_map.get(&u.serial)))
                .or_else(|| wifi_entry.and_then(|w| props_map.get(&w.serial)))
                .map(|(p, _)| p.clone());

            let model = if !chosen.model.is_empty() {
                chosen.model.clone()
            } else {
                best_props
                    .as_ref()
                    .map(|p| p.model.clone())
                    .unwrap_or_default()
            };

            out.push(DeviceInfo {
                serial: chosen.serial.clone(),
                hardware_serial: hw,
                state: chosen.state.clone(),
                transport: if is_wifi(&chosen.serial) {
                    "wifi".into()
                } else {
                    "usb".into()
                },
                usb_serial: usb_entry.filter(|d| d.state == "device").map(|d| d.serial.clone()),
                wifi_serial: wifi_entry.filter(|d| d.state == "device").map(|d| d.serial.clone()),
                dual_connected: usb_online && wifi_online,
                model,
                props: best_props,
            });
        }
        out
    }
}

pub fn is_wifi(serial: &str) -> bool {
    serial.contains(':') || serial.contains("._adb-tls-connect")
}

async fn fetch_props(adb: &Adb, serial: &str) -> Option<DeviceProps> {
    let out = adb
        .shell_timeout(
            serial,
            "getprop ro.serialno; getprop ro.product.brand; getprop ro.product.model; \
             getprop ro.build.version.release; getprop ro.build.version.sdk; \
             wm size; dumpsys battery | grep level; \
             ip -f inet addr show wlan0 2>/dev/null | grep inet",
            Duration::from_secs(10),
        )
        .await
        .ok()?;
    let lines: Vec<&str> = out.lines().map(|l| l.trim()).collect();
    let mut hw = lines.first().copied().unwrap_or("").to_string();
    if hw.is_empty() && !is_wifi(serial) {
        hw = serial.to_string();
    }
    let mut p = DeviceProps {
        hardware_serial: hw,
        brand: lines.get(1).copied().unwrap_or("").to_string(),
        model: lines.get(2).copied().unwrap_or("").to_string(),
        android: lines.get(3).copied().unwrap_or("").to_string(),
        sdk: lines.get(4).and_then(|s| s.parse().ok()).unwrap_or(0),
        battery: -1,
        ..Default::default()
    };
    for l in lines.iter().skip(5) {
        if let Some((_, v)) = l.split_once("size:") {
            if let Some((w, h)) = v.trim().split_once('x') {
                p.screen_w = w.trim().parse().unwrap_or(0);
                p.screen_h = h.trim().parse().unwrap_or(0);
            }
        } else if let Some((_, v)) = l.split_once("level:") {
            p.battery = v.trim().parse().unwrap_or(-1);
        } else if l.contains("inet ") {
            if let Some(ip) = l
                .split_whitespace()
                .skip_while(|w| *w != "inet")
                .nth(1)
                .and_then(|cidr| cidr.split('/').next())
            {
                p.wlan_ip = ip.to_string();
            }
        }
    }
    Some(p)
}

fn auto_reconnect_enabled(state: &AppState) -> bool {
    state
        .store
        .get("settings")
        .get("autoReconnect")
        .and_then(|v| v.as_bool())
        .unwrap_or(true)
}

/// Background loop:
///   1. Polls `adb devices -l` (with deadlock auto-heal on repeated timeouts).
///   2. Deduplicates USB + Wi-Fi transports of the same physical phone.
///   3. Fails over automatically from Wi-Fi -> USB when Wi-Fi drops while USB is online.
///   4. Reconnects known Wi-Fi ADB endpoints and auto-resumes mirroring on reconnect.
pub async fn track(state: Arc<AppState>) {
    // Load persisted known Wi-Fi endpoints
    if let Some(arr) = state.store.get("knownWifi").as_array() {
        let addrs: Vec<String> = arr
            .iter()
            .filter_map(|v| v.as_str().map(String::from))
            .collect();
        state.registry.seed_known_wifi(addrs);
    }

    let _ = state.adb.start_server().await;
    let mut last: Vec<DeviceInfo> = Vec::new();
    let mut last_emit = Instant::now();
    let mut consecutive_errs: u32 = 0;

    loop {
        match state.adb.devices().await {
            Ok(raw) => {
                consecutive_errs = 0;
                let auto_reconn = auto_reconnect_enabled(&state);

                // Remember any currently online Wi-Fi transports & clean dead offline Wi-Fi ghosts
                let online_raw: HashSet<&str> = raw
                    .iter()
                    .filter(|d| d.state == "device")
                    .map(|d| d.serial.as_str())
                    .collect();

                for d in &raw {
                    if is_wifi(&d.serial) && d.state == "device" {
                        let hw = state.registry.hw_for_serial(&d.serial);
                        state.registry.remember_wifi(&hw, &d.serial);
                    }
                }

                // Fetch props for new / stale devices.
                for d in raw.iter().filter(|d| d.state == "device") {
                    let stale = {
                        let p = state.registry.props.lock().unwrap();
                        p.get(&d.serial)
                            .map(|(_, t)| t.elapsed() > Duration::from_secs(90))
                            .unwrap_or(true)
                    };
                    if stale && state.registry.fetching.lock().unwrap().insert(d.serial.clone()) {
                        let st = state.clone();
                        let serial = d.serial.clone();
                        tokio::spawn(async move {
                            if let Some(p) = fetch_props(&st.adb, &serial).await {
                                if !p.hardware_serial.is_empty() {
                                    st.registry
                                        .serial_to_hw
                                        .lock()
                                        .unwrap()
                                        .insert(serial.clone(), p.hardware_serial.clone());
                                    if is_wifi(&serial) {
                                        st.registry.remember_wifi(&p.hardware_serial, &serial);
                                    }
                                }
                                st.registry
                                    .props
                                    .lock()
                                    .unwrap()
                                    .insert(serial.clone(), (p, Instant::now()));
                            }
                            st.registry.fetching.lock().unwrap().remove(&serial);
                        });
                    }
                }

                // Detect Wi-Fi drop -> auto-failover to USB when preferred == "wifi"
                let mut prev_by_hw: HashMap<String, DeviceInfo> = HashMap::new();
                for old in &last {
                    prev_by_hw.insert(old.hardware_serial.clone(), old.clone());
                }

                let list = state.registry.build(&raw);

                for dev in &list {
                    let was_wifi = prev_by_hw
                        .get(&dev.hardware_serial)
                        .map(|o| o.transport == "wifi")
                        .unwrap_or(false);
                    let pref_wifi = state.registry.preferred(&dev.hardware_serial).as_deref() == Some("wifi");

                    // Wi-Fi dropped while USB is online -> auto-failover!
                    if (was_wifi || pref_wifi)
                        && dev.transport == "usb"
                        && dev.state == "device"
                        && dev.wifi_serial.is_none()
                    {
                        let old_wifi = prev_by_hw
                            .get(&dev.hardware_serial)
                            .and_then(|o| o.wifi_serial.clone())
                            .or_else(|| {
                                state
                                    .registry
                                    .known_wifi
                                    .lock()
                                    .unwrap()
                                    .get(&dev.hardware_serial)
                                    .cloned()
                            });
                        state.registry.set_preferred(&dev.hardware_serial, "usb");
                        if let Some(bad_wifi) = old_wifi {
                            let adb_c = state.adb.clone();
                            let bad2 = bad_wifi.clone();
                            tokio::spawn(async move {
                                let _ = adb_c
                                    .run_timeout::<&str>(None, &["disconnect", bad2.as_str()], Duration::from_secs(4))
                                    .await;
                            });
                            let _ = state.app.emit(
                                "device-failover",
                                json!({
                                    "hardwareSerial": dev.hardware_serial,
                                    "fromSerial": bad_wifi,
                                    "toSerial": dev.serial,
                                    "reason": "Wi-Fi ADB 断开，已自动切回 USB"
                                }),
                            );
                        }
                    }
                }

                // Stop sessions whose transport serial disappeared from online_raw
                for (serial, _) in state.mirror.running() {
                    if !online_raw.contains(serial.as_str()) {
                        state.mirror.stop(&serial).await;
                    }
                }

                // Auto-resume mirroring when a previously-mirroring device comes back online or fails over
                if auto_reconn {
                    for dev in list.iter().filter(|d| d.state == "device") {
                        if state.mirror.session(&dev.serial).is_some() {
                            continue;
                        }
                        let Some(desired) = state.registry.desired_mirror_for(&dev.hardware_serial) else {
                            continue;
                        };
                        let can_try = {
                            let mut tries = state.registry.last_resume_try.lock().unwrap();
                            match tries.get(&dev.hardware_serial) {
                                Some(t) if t.elapsed() < Duration::from_secs(5) => false,
                                _ => {
                                    tries.insert(dev.hardware_serial.clone(), Instant::now());
                                    true
                                }
                            }
                        };
                        if can_try {
                            let st = state.clone();
                            let serial = dev.serial.clone();
                            let hw = dev.hardware_serial.clone();
                            tokio::spawn(async move {
                                log::info!("Auto-resuming mirror for {hw} on {serial}");
                                let _ = st.mirror.start(&serial, desired.profile, desired.quality).await;
                            });
                        }
                    }

                    // Auto-reconnect known Wi-Fi endpoints that are offline or missing (when not fallen back to USB)
                    let active_hw_on_usb: HashSet<&str> = list
                        .iter()
                        .filter(|d| d.state == "device" && d.transport == "usb")
                        .map(|d| d.hardware_serial.as_str())
                        .collect();

                    for (hw, addr) in state.registry.known_wifi_list() {
                        if online_raw.contains(addr.as_str()) {
                            continue;
                        }
                        // If this device fell back to USB (preferred == "usb"), don't force Wi-Fi back unexpectedly
                        if active_hw_on_usb.contains(hw.as_str())
                            && state.registry.preferred(&hw).as_deref() != Some("wifi")
                        {
                            continue;
                        }
                        let can_try = {
                            let mut tries = state.registry.last_reconnect_try.lock().unwrap();
                            match tries.get(&addr) {
                                Some(t) if t.elapsed() < Duration::from_secs(10) => false,
                                _ => {
                                    tries.insert(addr.clone(), Instant::now());
                                    true
                                }
                            }
                        };
                        if can_try {
                            let adb_c = state.adb.clone();
                            let addr_c = addr.clone();
                            let offline_ghost = raw
                                .iter()
                                .any(|d| d.serial == addr_c && d.state != "device");
                            tokio::spawn(async move {
                                if offline_ghost {
                                    let _ = adb_c
                                        .run_timeout::<&str>(
                                            None,
                                            &["disconnect", addr_c.as_str()],
                                            Duration::from_secs(3),
                                        )
                                        .await;
                                }
                                let _ = adb_c
                                    .run_timeout::<&str>(
                                        None,
                                        &["connect", addr_c.as_str()],
                                        Duration::from_secs(4),
                                    )
                                    .await;
                            });
                        }
                    }
                }

                if list != last || last_emit.elapsed() > Duration::from_secs(8) {
                    *state.registry.list.lock().unwrap() = list.clone();
                    let _ = state.app.emit("devices", &list);
                    last = list;
                    last_emit = Instant::now();
                }
            }
            Err(e) => {
                consecutive_errs += 1;
                log::warn!("adb devices failed ({consecutive_errs}): {e:#}");
                if consecutive_errs >= 2 {
                    log::warn!("ADB daemon appears hung, force-restarting adb server");
                    let _ = state.adb.restart_server().await;
                    consecutive_errs = 0;
                } else {
                    let _ = state.adb.start_server().await;
                }
            }
        }
        tokio::time::sleep(Duration::from_millis(1500)).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dedup_usb_and_wifi_same_hardware() {
        let reg = Registry::default();
        reg.props.lock().unwrap().insert(
            "USB123".into(),
            (
                DeviceProps {
                    hardware_serial: "HW001".into(),
                    model: "SM-N950U1".into(),
                    wlan_ip: "192.168.1.50".into(),
                    ..Default::default()
                },
                Instant::now(),
            ),
        );
        reg.props.lock().unwrap().insert(
            "192.168.1.50:5555".into(),
            (
                DeviceProps {
                    hardware_serial: "HW001".into(),
                    model: "SM-N950U1".into(),
                    wlan_ip: "192.168.1.50".into(),
                    ..Default::default()
                },
                Instant::now(),
            ),
        );

        let raw = vec![
            AdbDevice {
                serial: "USB123".into(),
                state: "device".into(),
                model: "SM-N950U1".into(),
                product: "p".into(),
                transport_id: "1".into(),
            },
            AdbDevice {
                serial: "192.168.1.50:5555".into(),
                state: "device".into(),
                model: "SM-N950U1".into(),
                product: "p".into(),
                transport_id: "2".into(),
            },
        ];

        // Default prefers USB while keeping dualConnected=true
        let list = reg.build(&raw);
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].serial, "USB123");
        assert!(list[0].dual_connected);
        assert_eq!(list[0].wifi_serial.as_deref(), Some("192.168.1.50:5555"));

        // After switching preference to wifi, single entry becomes Wi-Fi with USB backup
        reg.set_preferred("HW001", "wifi");
        let list2 = reg.build(&raw);
        assert_eq!(list2.len(), 1);
        assert_eq!(list2[0].serial, "192.168.1.50:5555");
        assert_eq!(list2[0].transport, "wifi");
        assert_eq!(list2[0].usb_serial.as_deref(), Some("USB123"));
    }
}
