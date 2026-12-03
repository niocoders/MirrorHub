//! Place search (forward geocoding) & click-on-map reverse geocoding.
//!
//! Uses Nominatim (OpenStreetMap) with automatic Photon fallback over system
//! `curl` (zero CORS, respects OS proxy/TLS). Automatically converts coordinates
//! between WGS-84 and GCJ-02 so pins land accurately on both Amap (GCJ-02) and
//! OpenStreetMap (WGS-84) tile layers.

use std::process::Stdio;
use std::time::Duration;

use anyhow::{anyhow, bail, Context, Result};
use serde::Serialize;
use serde_json::Value;
use tokio::process::Command;

use crate::location;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GeoSearchItem {
    pub name: String,
    pub display_name: String,
    pub lat: f64,
    pub lng: f64,
    /// Optional [minLat, maxLat, minLng, maxLng] in the requested coordinate system
    pub bbox: Option<[f64; 4]>,
    pub source: String,
}

fn url_encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len() * 3);
    for b in s.as_bytes() {
        match *b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(*b as char);
            }
            b' ' => out.push_str("%20"),
            other => {
                out.push('%');
                out.push_str(&format!("{other:02X}"));
            }
        }
    }
    out
}

async fn get_json_curl(url: &str, timeout_secs: u64) -> Result<Value> {
    let curl_bin = if cfg!(windows) { "curl.exe" } else { "curl" };
    let mut cmd = Command::new(curl_bin);
    cmd.arg("-sS")
        .arg("-L")
        .arg("--max-time")
        .arg(timeout_secs.to_string())
        .arg("-A")
        .arg("MirrorHub/1.0 (Desktop Map Picker)")
        .arg("-H")
        .arg("Accept-Language: zh-CN,zh;q=0.9,en;q=0.7")
        .arg(url)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);

    let out = tokio::time::timeout(Duration::from_secs(timeout_secs + 4), cmd.output())
        .await
        .map_err(|_| anyhow!("地图搜索请求超时"))?
        .with_context(|| format!("无法调用 {curl_bin}"))?;

    if !out.status.success() {
        bail!("地图搜索网络错误: {}", String::from_utf8_lossy(&out.stderr).trim());
    }
    let stdout = String::from_utf8_lossy(&out.stdout);
    serde_json::from_str(&stdout).context("解析地图搜索结果失败")
}

fn to_target_coord(wgs_lat: f64, wgs_lng: f64, coord_system: &str) -> (f64, f64) {
    if coord_system.eq_ignore_ascii_case("gcj02") {
        location::wgs84_to_gcj02(wgs_lat, wgs_lng)
    } else {
        (wgs_lat, wgs_lng)
    }
}

pub async fn search(query: &str, coord_system: &str) -> Result<Vec<GeoSearchItem>> {
    let q = query.trim();
    if q.is_empty() {
        bail!("请输入要搜索的地名、商圈或地址");
    }
    let enc = url_encode(q);

    // 1. Try Nominatim first (richest Chinese display_name + accurate bbox)
    let nom_url = format!(
        "https://nominatim.openstreetmap.org/search?format=jsonv2&q={enc}&limit=8&accept-language=zh-CN"
    );
    if let Ok(Value::Array(arr)) = get_json_curl(&nom_url, 10).await {
        let items = parse_nominatim(&arr, coord_system);
        if !items.is_empty() {
            return Ok(items);
        }
    }

    // 2. Fallback to Photon (Komoot)
    let ph_url = format!("https://photon.komoot.io/api/?q={enc}&limit=8");
    let ph_val = get_json_curl(&ph_url, 12).await?;
    let items = parse_photon(&ph_val, coord_system);
    if items.is_empty() {
        bail!("未找到匹配地点「{q}」，可尝试加上城市名（如「深圳 万象天地」）或使用 AI 生成");
    }
    Ok(items)
}

fn parse_nominatim(arr: &[Value], coord_system: &str) -> Vec<GeoSearchItem> {
    let mut out = Vec::new();
    for item in arr {
        let Some(lat) = item.get("lat").and_then(|v| v.as_str()).and_then(|s| s.parse::<f64>().ok()) else {
            continue;
        };
        let Some(lng) = item.get("lon").and_then(|v| v.as_str()).and_then(|s| s.parse::<f64>().ok()) else {
            continue;
        };
        let (tlat, tlng) = to_target_coord(lat, lng, coord_system);
        let display_name = item
            .get("display_name")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let name = item
            .get("name")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .map(String::from)
            .unwrap_or_else(|| {
                display_name
                    .split(',')
                    .next()
                    .unwrap_or("未知地点")
                    .trim()
                    .to_string()
            });

        let bbox = item.get("boundingbox").and_then(|b| b.as_array()).and_then(|a| {
            if a.len() < 4 {
                return None;
            }
            let min_la = a[0].as_str()?.parse::<f64>().ok()?;
            let max_la = a[1].as_str()?.parse::<f64>().ok()?;
            let min_ln = a[2].as_str()?.parse::<f64>().ok()?;
            let max_ln = a[3].as_str()?.parse::<f64>().ok()?;
            let (b_min_la, b_min_ln) = to_target_coord(min_la, min_ln, coord_system);
            let (b_max_la, b_max_ln) = to_target_coord(max_la, max_ln, coord_system);
            Some([
                round6(b_min_la),
                round6(b_max_la),
                round6(b_min_ln),
                round6(b_max_ln),
            ])
        });

        out.push(GeoSearchItem {
            name,
            display_name,
            lat: round6(tlat),
            lng: round6(tlng),
            bbox,
            source: "nominatim".into(),
        });
    }
    out
}

fn parse_photon(val: &Value, coord_system: &str) -> Vec<GeoSearchItem> {
    let mut out = Vec::new();
    let Some(features) = val.get("features").and_then(|v| v.as_array()) else {
        return out;
    };
    for feat in features {
        let Some(coords) = feat.pointer("/geometry/coordinates").and_then(|v| v.as_array()) else {
            continue;
        };
        if coords.len() < 2 {
            continue;
        }
        let (Some(lng), Some(lat)) = (coords[0].as_f64(), coords[1].as_f64()) else {
            continue;
        };
        let (tlat, tlng) = to_target_coord(lat, lng, coord_system);
        let props = feat.get("properties");
        let name = props
            .and_then(|p| p.get("name"))
            .and_then(|v| v.as_str())
            .unwrap_or("未命名地点")
            .to_string();
        let parts: Vec<&str> = ["country", "state", "city", "district", "street", "name"]
            .iter()
            .filter_map(|k| props.and_then(|p| p.get(*k)).and_then(|v| v.as_str()))
            .collect();
        let display_name = if parts.is_empty() {
            name.clone()
        } else {
            parts.join(" · ")
        };

        out.push(GeoSearchItem {
            name,
            display_name,
            lat: round6(tlat),
            lng: round6(tlng),
            bbox: None,
            source: "photon".into(),
        });
    }
    out
}

pub async fn reverse(lat: f64, lng: f64, coord_system: &str) -> Result<String> {
    let (wlat, wlng) = if coord_system.eq_ignore_ascii_case("gcj02") {
        location::gcj02_to_wgs84(lat, lng)
    } else {
        (lat, lng)
    };
    let url = format!(
        "https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat={wlat:.6}&lon={wlng:.6}&zoom=16&accept-language=zh-CN"
    );
    let val = get_json_curl(&url, 10).await?;
    if let Some(addr) = val.get("address").and_then(|v| v.as_object()) {
        let city = addr
            .get("city")
            .or_else(|| addr.get("town"))
            .or_else(|| addr.get("state"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let district = addr
            .get("city_district")
            .or_else(|| addr.get("suburb"))
            .or_else(|| addr.get("county"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let road = addr
            .get("road")
            .or_else(|| addr.get("neighbourhood"))
            .or_else(|| addr.get("amenity"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let short: Vec<&str> = [city, district, road]
            .into_iter()
            .filter(|s| !s.is_empty())
            .collect();
        if !short.is_empty() {
            return Ok(short.join("·"));
        }
    }
    Ok(val
        .get("display_name")
        .and_then(|v| v.as_str())
        .unwrap_or("已选位置")
        .to_string())
}

fn round6(v: f64) -> f64 {
    (v * 1_000_000.0).round() / 1_000_000.0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encode_utf8_query() {
        assert_eq!(url_encode("深圳"), "%E6%B7%B1%E5%9C%B3");
        assert_eq!(url_encode("New York"), "New%20York");
    }
}
