//! Android GPS mock location manager (zero-APK `cmd location` + keep-alive heartbeat).
//!
//! Features:
//!   - Grants `android:mock_location` to `com.android.shell` and registers test
//!     providers (`gps` + `network`) on Android 11–15 without installing any APK.
//!   - Optional GCJ-02 (Gaode/Tencent) -> WGS-84 coordinate conversion for Mainland China.
//!   - Background heartbeat refreshes the mock fix every 3 seconds (with optional
//!     ±2m natural GPS micro-jitter) so apps never treat the location as stale.
//!   - Optional broadcast fallback for older Android 8–10 ROMs running a mock APK.

use std::collections::HashMap;
use std::f64::consts::PI;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use tokio::task::JoinHandle;

use crate::adb::{sh_quote, Adb};

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MockLocationConfig {
    pub lat: f64,
    pub lng: f64,
    #[serde(default)]
    pub address: String,
    #[serde(default = "default_accuracy")]
    pub accuracy: f32,
    /// If true, treat input lat/lng as GCJ-02 (Gaode/Tencent) and convert to WGS-84 before injection.
    #[serde(default = "default_true")]
    pub convert_gcj02: bool,
    /// Add ~1-3m subtle drift on each heartbeat to mimic real GPS noise.
    #[serde(default = "default_true")]
    pub jitter: bool,
    /// "cmd" (Android 11-15 native, default) | "broadcast" (custom helper APK)
    #[serde(default = "default_engine")]
    pub engine: String,
    /// Used only when engine == "broadcast"
    #[serde(default)]
    pub broadcast_action: String,
    #[serde(default)]
    pub helper_package: String,
}

fn default_accuracy() -> f32 {
    5.0
}
fn default_true() -> bool {
    true
}
fn default_engine() -> String {
    "cmd".into()
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ActiveLocationInfo {
    pub serial: String,
    pub lat: f64,
    pub lng: f64,
    pub injected_lat: f64,
    pub injected_lng: f64,
    pub address: String,
    pub engine: String,
    pub jitter: bool,
}

struct RunningMock {
    info: ActiveLocationInfo,
    task: Option<JoinHandle<()>>,
}

impl Drop for RunningMock {
    fn drop(&mut self) {
        if let Some(t) = self.task.take() {
            t.abort();
        }
    }
}

#[derive(Default)]
pub struct LocationManager {
    active: Mutex<HashMap<String, RunningMock>>,
}

impl LocationManager {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    pub fn list_active(&self) -> HashMap<String, ActiveLocationInfo> {
        self.active
            .lock()
            .unwrap()
            .iter()
            .map(|(k, v)| (k.clone(), v.info.clone()))
            .collect()
    }

    pub async fn apply(&self, adb: &Adb, serial: &str, cfg: &MockLocationConfig) -> Result<ActiveLocationInfo> {
        if !cfg.lat.is_finite() || !cfg.lng.is_finite() || cfg.lat.abs() > 90.0 || cfg.lng.abs() > 180.0 {
            bail!("经纬度超出有效范围: ({}, {})", cfg.lat, cfg.lng);
        }

        // Stop previous heartbeat for this device
        self.stop_local(serial);

        let (inj_lat, inj_lng) = if cfg.convert_gcj02 {
            gcj02_to_wgs84(cfg.lat, cfg.lng)
        } else {
            (cfg.lat, cfg.lng)
        };

        let engine = if cfg.engine.eq_ignore_ascii_case("broadcast") {
            "broadcast"
        } else {
            "cmd"
        };

        if engine == "broadcast" {
            let pkg = cfg.helper_package.trim();
            if !pkg.is_empty() {
                let _ = adb
                    .shell(serial, &format!("appops set {} android:mock_location allow", sh_quote(pkg)))
                    .await;
            }
            let action = if cfg.broadcast_action.trim().is_empty() {
                "com.mirrorhub.SET_LOCATION"
            } else {
                cfg.broadcast_action.trim()
            };
            let cmd = format!(
                "am broadcast -a {} --ef lat {:.6} --ef lon {:.6} --ef lng {:.6}",
                sh_quote(action),
                inj_lat,
                inj_lng,
                inj_lng
            );
            adb.shell_timeout(serial, &cmd, Duration::from_secs(15))
                .await
                .context("发送模拟定位广播失败")?;
        } else {
            // Native Android 11-15 `cmd location` test provider setup
            let setup_cmd = format!(
                "cmd location set-location-enabled true >/dev/null 2>&1 || settings put secure location_mode 3 >/dev/null 2>&1; \
                 appops set com.android.shell android:mock_location allow >/dev/null 2>&1 || true; \
                 cmd location providers add-test-provider gps 2>/dev/null || true; \
                 cmd location providers set-test-provider-enabled gps true; \
                 cmd location providers set-test-provider-location gps --location {inj_lat:.6},{inj_lng:.6} --accuracy {:.1}; \
                 (cmd location providers add-test-provider network 2>/dev/null || true; \
                  cmd location providers set-test-provider-enabled network true 2>/dev/null || true; \
                  cmd location providers set-test-provider-location network --location {inj_lat:.6},{inj_lng:.6} --accuracy {:.1} 2>/dev/null || true)",
                cfg.accuracy.max(1.0),
                cfg.accuracy.max(1.0)
            );
            let out = adb
                .shell_timeout(serial, &setup_cmd, Duration::from_secs(15))
                .await
                .context("写入模拟定位失败（若设备为 Android 10 及以下，请切换为广播助手模式）")?;
            if out.contains("Unknown command") || out.contains("Can't find service") {
                bail!("当前设备系统不支持原生 cmd location（通常为 Android 10 及以下），请改用广播助手模式: {}", out.trim());
            }
        }

        let info = ActiveLocationInfo {
            serial: serial.to_string(),
            lat: cfg.lat,
            lng: cfg.lng,
            injected_lat: inj_lat,
            injected_lng: inj_lng,
            address: cfg.address.clone(),
            engine: engine.to_string(),
            jitter: cfg.jitter,
        };

        // Heartbeat task (keeps mock location fresh on Android 11-15)
        let task = if engine == "cmd" {
            let adb_c = adb.clone();
            let ser = serial.to_string();
            let acc = cfg.accuracy.max(1.0);
            let jitter = cfg.jitter;
            Some(tokio::spawn(async move {
                let mut consecutive_failures = 0u32;
                loop {
                    tokio::time::sleep(Duration::from_secs(3)).await;
                    let (dlat, dlng) = if jitter {
                        // ~±2 meters random micro-drift
                        let j1: f64 = (rand::random::<f64>() - 0.5) * 0.000036;
                        let j2: f64 = (rand::random::<f64>() - 0.5) * 0.000036;
                        (j1, j2)
                    } else {
                        (0.0, 0.0)
                    };
                    let la = inj_lat + dlat;
                    let ln = inj_lng + dlng;
                    let cmd = format!(
                        "cmd location providers set-test-provider-location gps --location {la:.6},{ln:.6} --accuracy {acc:.1}; \
                         cmd location providers set-test-provider-location network --location {la:.6},{ln:.6} --accuracy {acc:.1} 2>/dev/null || true"
                    );
                    match adb_c.shell_timeout(&ser, &cmd, Duration::from_secs(8)).await {
                        Ok(_) => consecutive_failures = 0,
                        Err(_) => {
                            consecutive_failures += 1;
                            if consecutive_failures >= 5 {
                                break;
                            }
                        }
                    }
                }
            }))
        } else {
            None
        };

        self.active
            .lock()
            .unwrap()
            .insert(serial.to_string(), RunningMock { info: info.clone(), task });
        Ok(info)
    }

    pub async fn clear(&self, adb: &Adb, serial: &str) -> Result<()> {
        self.stop_local(serial);
        let cmd = "cmd location providers remove-test-provider gps 2>/dev/null || true; \
                   cmd location providers remove-test-provider network 2>/dev/null || true";
        let _ = adb.shell_timeout(serial, cmd, Duration::from_secs(10)).await;
        Ok(())
    }

    pub fn stop_local(&self, serial: &str) {
        if let Some(mut r) = self.active.lock().unwrap().remove(serial) {
            if let Some(t) = r.task.take() {
                t.abort();
            }
        }
    }

    pub fn stop_all(&self) {
        let mut map = self.active.lock().unwrap();
        for (_, mut r) in map.drain() {
            if let Some(t) = r.task.take() {
                t.abort();
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Coordinate system conversion (GCJ-02 <-> WGS-84) + Haversine distance
// ---------------------------------------------------------------------------

fn out_of_china(lat: f64, lng: f64) -> bool {
    !(72.004..=137.8347).contains(&lng) || !(0.8293..=55.8271).contains(&lat)
}

fn transform_lat(x: f64, y: f64) -> f64 {
    let mut ret = -100.0 + 2.0 * x + 3.0 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * x.abs().sqrt();
    ret += (20.0 * (6.0 * x * PI).sin() + 20.0 * (2.0 * x * PI).sin()) * 2.0 / 3.0;
    ret += (20.0 * (y * PI).sin() + 40.0 * (y / 3.0 * PI).sin()) * 2.0 / 3.0;
    ret += (160.0 * (y / 12.0 * PI).sin() + 320.0 * (y * PI / 30.0).sin()) * 2.0 / 3.0;
    ret
}

fn transform_lng(x: f64, y: f64) -> f64 {
    let mut ret = 300.0 + x + 2.0 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * x.abs().sqrt();
    ret += (20.0 * (6.0 * x * PI).sin() + 20.0 * (2.0 * x * PI).sin()) * 2.0 / 3.0;
    ret += (20.0 * (x * PI).sin() + 40.0 * (x / 3.0 * PI).sin()) * 2.0 / 3.0;
    ret += (150.0 * (x / 12.0 * PI).sin() + 300.0 * (x / 30.0 * PI).sin()) * 2.0 / 3.0;
    ret
}

pub fn wgs84_to_gcj02(lat: f64, lng: f64) -> (f64, f64) {
    if out_of_china(lat, lng) {
        return (lat, lng);
    }
    const A: f64 = 6378245.0;
    const EE: f64 = 0.00669342162296594323;
    let mut dlat = transform_lat(lng - 105.0, lat - 35.0);
    let mut dlng = transform_lng(lng - 105.0, lat - 35.0);
    let radlat = lat / 180.0 * PI;
    let magic = radlat.sin();
    let magic = 1.0 - EE * magic * magic;
    let sqrt_magic = magic.sqrt();
    dlat = (dlat * 180.0) / ((A * (1.0 - EE)) / (magic * sqrt_magic) * PI);
    dlng = (dlng * 180.0) / (A / sqrt_magic * radlat.cos() * PI);
    (lat + dlat, lng + dlng)
}

/// Iterative inverse conversion (accuracy < 0.01m).
pub fn gcj02_to_wgs84(lat: f64, lng: f64) -> (f64, f64) {
    if out_of_china(lat, lng) {
        return (lat, lng);
    }
    let (mut wlat, mut wlng) = (lat, lng);
    for _ in 0..4 {
        let (glat, glng) = wgs84_to_gcj02(wlat, wlng);
        wlat += lat - glat;
        wlng += lng - glng;
    }
    (wlat, wlng)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gcj02_roundtrip_accuracy() {
        // Shenzhen Nanshan
        let (lat, lng) = (22.543099, 113.934528);
        let (glat, glng) = wgs84_to_gcj02(lat, lng);
        assert!((glat - lat).abs() > 0.0005 || (glng - lng).abs() > 0.0005);
        let (back_lat, back_lng) = gcj02_to_wgs84(glat, glng);
        assert!((back_lat - lat).abs() < 1e-6);
        assert!((back_lng - lng).abs() < 1e-6);

        // Outside China unchanged
        let (ny_lat, ny_lng) = gcj02_to_wgs84(40.7128, -74.0060);
        assert_eq!((ny_lat, ny_lng), (40.7128, -74.0060));
    }
}
