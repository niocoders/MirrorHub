//! Device discovery: polls `adb devices -l` and enriches entries with props.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::Emitter;

use crate::adb::{Adb, AdbDevice};
use crate::AppState;

#[derive(Clone, Debug, Serialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct DeviceProps {
    pub brand: String,
    pub model: String,
    pub android: String,
    pub sdk: u32,
    pub screen_w: u32,
    pub screen_h: u32,
    pub battery: i32,
}

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DeviceInfo {
    pub serial: String,
    pub state: String,
    pub transport: String,
    pub model: String,
    #[serde(flatten)]
    pub props: Option<DeviceProps>,
}

#[derive(Default)]
pub struct Registry {
    pub list: Mutex<Vec<DeviceInfo>>,
    props: Mutex<HashMap<String, (DeviceProps, Instant)>>,
    fetching: Mutex<HashSet<String>>,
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
        let (props, _) = p.get(serial)?;
        if props.screen_w > 0 {
            Some((props.screen_w, props.screen_h))
        } else {
            None
        }
    }

    fn build(&self, raw: &[AdbDevice]) -> Vec<DeviceInfo> {
        let props = self.props.lock().unwrap();
        raw.iter()
            .map(|d| DeviceInfo {
                serial: d.serial.clone(),
                state: d.state.clone(),
                transport: if is_wifi(&d.serial) { "wifi".into() } else { "usb".into() },
                model: d.model.clone(),
                props: props.get(&d.serial).map(|(p, _)| p.clone()),
            })
            .collect()
    }
}

pub fn is_wifi(serial: &str) -> bool {
    serial.contains(':') || serial.contains("._adb-tls-connect")
}

async fn fetch_props(adb: &Adb, serial: &str) -> Option<DeviceProps> {
    let out = adb
        .shell_timeout(
            serial,
            "getprop ro.product.brand; getprop ro.product.model; getprop ro.build.version.release; \
             getprop ro.build.version.sdk; wm size; dumpsys battery | grep level",
            Duration::from_secs(10),
        )
        .await
        .ok()?;
    let lines: Vec<&str> = out.lines().map(|l| l.trim()).collect();
    let mut p = DeviceProps {
        brand: lines.first().copied().unwrap_or("").to_string(),
        model: lines.get(1).copied().unwrap_or("").to_string(),
        android: lines.get(2).copied().unwrap_or("").to_string(),
        sdk: lines.get(3).and_then(|s| s.parse().ok()).unwrap_or(0),
        battery: -1,
        ..Default::default()
    };
    for l in lines.iter().skip(4) {
        if let Some((_, v)) = l.split_once("size:") {
            if let Some((w, h)) = v.trim().split_once('x') {
                p.screen_w = w.trim().parse().unwrap_or(0);
                p.screen_h = h.trim().parse().unwrap_or(0);
            }
        } else if let Some((_, v)) = l.split_once("level:") {
            p.battery = v.trim().parse().unwrap_or(-1);
        }
    }
    Some(p)
}

/// Background loop: refresh device list and emit `devices` when it changes.
pub async fn track(state: Arc<AppState>) {
    let _ = state.adb.start_server().await;
    let mut last: Vec<DeviceInfo> = Vec::new();
    let mut last_emit = Instant::now();
    let mut consecutive_errs: u32 = 0;
    loop {
        match state.adb.devices().await {
            Ok(raw) => {
                consecutive_errs = 0;
                // Removed devices -> stop their sessions.
                let now_serials: HashSet<&str> = raw
                    .iter()
                    .filter(|d| d.state == "device")
                    .map(|d| d.serial.as_str())
                    .collect();
                for (serial, _) in state.mirror.running() {
                    if !now_serials.contains(serial.as_str()) {
                        state.mirror.stop(&serial).await;
                    }
                }
                // Fetch props for new / stale devices.
                for d in raw.iter().filter(|d| d.state == "device") {
                    let stale = {
                        let p = state.registry.props.lock().unwrap();
                        p.get(&d.serial)
                            .map(|(_, t)| t.elapsed() > Duration::from_secs(120))
                            .unwrap_or(true)
                    };
                    if stale && state.registry.fetching.lock().unwrap().insert(d.serial.clone()) {
                        let st = state.clone();
                        let serial = d.serial.clone();
                        tokio::spawn(async move {
                            if let Some(p) = fetch_props(&st.adb, &serial).await {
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
                let list = state.registry.build(&raw);
                if list != last || last_emit.elapsed() > Duration::from_secs(10) {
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
