//! OpenAI-compatible AI client for generating realistic addresses & coordinates
//! within a user-specified geographic region/radius.
//!
//! Uses system `curl` (`curl.exe` on Windows, `curl` on macOS/Linux) so:
//!   - Zero CORS restrictions from WebView2/WebKit.
//!   - Uses OS native TLS roots & system proxy automatically.
//!   - Works with OpenAI, DeepSeek, Qwen (DashScope), SiliconFlow, OpenRouter,
//!     Ollama, or any self-hosted OpenAI-compatible relay.

use std::f64::consts::PI;
use std::process::Stdio;
use std::time::Duration;

use anyhow::{anyhow, bail, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::io::AsyncWriteExt;
use tokio::process::Command;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiConfig {
    pub base_url: String,
    pub api_key: String,
    pub model: String,
    #[serde(default)]
    pub extra_prompt: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiGenerateRequest {
    pub config: AiConfig,
    /// Human region description, e.g. "深圳市南山区科技园"
    pub region_name: String,
    /// "circle" | "bbox"
    #[serde(default = "default_shape")]
    pub shape: String,
    pub center_lat: f64,
    pub center_lng: f64,
    pub radius_km: f64,
    #[serde(default)]
    pub min_lat: Option<f64>,
    #[serde(default)]
    pub max_lat: Option<f64>,
    #[serde(default)]
    pub min_lng: Option<f64>,
    #[serde(default)]
    pub max_lng: Option<f64>,
    pub count: usize,
    /// "gcj02" | "wgs84"
    #[serde(default = "default_coord_sys")]
    pub coord_system: String,
}

fn default_shape() -> String {
    "circle".into()
}
fn default_coord_sys() -> String {
    "gcj02".into()
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GeneratedAddress {
    pub name: String,
    pub address: String,
    pub lat: f64,
    pub lng: f64,
    pub distance_km: f64,
}

fn chat_endpoint(base_url: &str) -> Result<String> {
    let base = base_url.trim().trim_end_matches('/');
    if base.is_empty() {
        bail!("请先填写 AI 接口 Base URL");
    }
    if base.ends_with("/chat/completions") {
        Ok(base.to_string())
    } else {
        Ok(format!("{base}/chat/completions"))
    }
}

async fn post_json_curl(url: &str, api_key: &str, body: &Value, timeout_secs: u64) -> Result<Value> {
    let curl_bin = if cfg!(windows) { "curl.exe" } else { "curl" };
    let mut cmd = Command::new(curl_bin);
    cmd.arg("-sS")
        .arg("-X")
        .arg("POST")
        .arg(url)
        .arg("--max-time")
        .arg(timeout_secs.to_string())
        .arg("-H")
        .arg("Content-Type: application/json")
        .arg("--data-binary")
        .arg("@-")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    if !api_key.trim().is_empty() {
        cmd.arg("-H")
            .arg(format!("Authorization: Bearer {}", api_key.trim()));
    }

    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);

    let mut child = cmd
        .spawn()
        .with_context(|| format!("无法启动系统 {curl_bin}"))?;

    let payload = serde_json::to_vec(body)?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin.write_all(&payload).await?;
        drop(stdin);
    }

    let out = tokio::time::timeout(Duration::from_secs(timeout_secs + 5), child.wait_with_output())
        .await
        .map_err(|_| anyhow!("请求 AI 接口超时"))??;

    let stdout = String::from_utf8_lossy(&out.stdout).to_string();
    let stderr = String::from_utf8_lossy(&out.stderr).to_string();
    if !out.status.success() {
        bail!("请求 AI 接口失败: {}", stderr.trim());
    }

    let parsed: Value = serde_json::from_str(&stdout).with_context(|| {
        format!(
            "AI 返回非 JSON 内容: {}",
            stdout.chars().take(240).collect::<String>()
        )
    })?;

    if let Some(err) = parsed.get("error") {
        let msg = err
            .get("message")
            .and_then(|v| v.as_str())
            .map(String::from)
            .unwrap_or_else(|| err.to_string());
        bail!("AI 接口返回错误: {msg}");
    }
    Ok(parsed)
}

pub async fn test_connection(cfg: &AiConfig) -> Result<String> {
    let url = chat_endpoint(&cfg.base_url)?;
    if cfg.model.trim().is_empty() {
        bail!("请先填写模型名称 (Model)");
    }
    let body = json!({
        "model": cfg.model.trim(),
        "messages": [
            { "role": "user", "content": "Reply with only: OK" }
        ],
        "max_tokens": 16,
        "temperature": 0
    });
    let resp = post_json_curl(&url, &cfg.api_key, &body, 30).await?;
    let content = resp
        .pointer("/choices/0/message/content")
        .and_then(|v| v.as_str())
        .unwrap_or("OK")
        .trim()
        .to_string();
    Ok(content)
}

pub async fn generate_addresses(req: &AiGenerateRequest) -> Result<Vec<GeneratedAddress>> {
    let url = chat_endpoint(&req.config.base_url)?;
    if req.config.model.trim().is_empty() {
        bail!("请先配置 AI 模型名称");
    }
    let count = req.count.clamp(1, 80);

    let area_desc = if req.shape == "bbox" {
        let (min_la, max_la, min_ln, max_ln) = (
            req.min_lat.unwrap_or(req.center_lat - 0.02),
            req.max_lat.unwrap_or(req.center_lat + 0.02),
            req.min_lng.unwrap_or(req.center_lng - 0.02),
            req.max_lng.unwrap_or(req.center_lng + 0.02),
        );
        format!(
            "矩形范围：纬度 [{min_la:.6}, {max_la:.6}]，经度 [{min_ln:.6}, {max_ln:.6}]（中心区域参考：{}）",
            req.region_name
        )
    } else {
        format!(
            "以「{}」（中心点纬度 {:.6}，经度 {:.6}）为圆心、半径 {:.2} 公里范围内的真实地点",
            req.region_name, req.center_lat, req.center_lng, req.radius_km
        )
    };

    let coord_hint = if req.coord_system == "gcj02" {
        "高德/腾讯坐标系 (GCJ-02)"
    } else {
        "国际 GPS 坐标系 (WGS-84)"
    };

    let extra = if req.config.extra_prompt.trim().is_empty() {
        String::new()
    } else {
        format!("\n额外偏好要求：{}", req.config.extra_prompt.trim())
    };

    let system_prompt = "你是一个专业的地理坐标与真实地标数据生成器。严格只输出合法的 JSON 数组，不要输出任何解释、注释或 Markdown 之外的废话。";
    let user_prompt = format!(
        "请生成 {count} 个分散且彼此不同的真实地点（如商圈、写字楼、住宅小区、公园、地铁口、商场、咖啡馆等），要求全部位于以下范围内：\n\
         {area_desc}\n\
         坐标系：{coord_hint}{extra}\n\n\
         严格返回 JSON 数组，每个元素包含以下字段：\n\
         - name: 简短地标/小区/写字楼名称\n\
         - address: 完整街道地址\n\
         - lat: 数字类型纬度（保留 6 位小数）\n\
         - lng: 数字类型经度（保留 6 位小数）\n\
         示例：[{{\"name\":\"万象天地\",\"address\":\"广东省深圳市南山区深南大道9668号\",\"lat\":22.540821,\"lng\":113.954723}}]"
    );

    let body = json!({
        "model": req.config.model.trim(),
        "messages": [
            { "role": "system", "content": system_prompt },
            { "role": "user", "content": user_prompt }
        ],
        "temperature": 0.8
    });

    let resp = post_json_curl(&url, &req.config.api_key, &body, 90).await?;
    let content = resp
        .pointer("/choices/0/message/content")
        .and_then(|v| v.as_str())
        .ok_or_else(|| anyhow!("AI 响应缺少 choices[0].message.content"))?;

    let raw_items = parse_json_array_from_llm(content)?;
    let mut results = Vec::new();

    for item in raw_items {
        let Some(lat) = item.get("lat").and_then(|v| v.as_f64().or_else(|| v.as_str().and_then(|s| s.parse().ok()))) else {
            continue;
        };
        let Some(lng) = item.get("lng").and_then(|v| v.as_f64().or_else(|| v.as_str().and_then(|s| s.parse().ok()))) else {
            continue;
        };
        if !lat.is_finite() || !lng.is_finite() || lat.abs() > 90.0 || lng.abs() > 180.0 {
            continue;
        }
        let name = item
            .get("name")
            .and_then(|v| v.as_str())
            .unwrap_or("AI 生成点位")
            .trim()
            .to_string();
        let address = item
            .get("address")
            .and_then(|v| v.as_str())
            .unwrap_or(&name)
            .trim()
            .to_string();
        let dist = haversine_km(req.center_lat, req.center_lng, lat, lng);
        results.push(GeneratedAddress {
            name,
            address,
            lat,
            lng,
            distance_km: (dist * 100.0).round() / 100.0,
        });
    }

    if results.is_empty() {
        bail!("未能从 AI 输出中解析出有效坐标，请检查模型返回格式");
    }
    Ok(results)
}

/// Extract a JSON array from LLM output (tolerates ```json fences or wrapper objects).
pub fn parse_json_array_from_llm(content: &str) -> Result<Vec<Value>> {
    let trimmed = content.trim();
    // Strip markdown fences if present
    let cleaned = if let Some(start) = trimmed.find('[') {
        if let Some(end) = trimmed.rfind(']') {
            if end >= start {
                &trimmed[start..=end]
            } else {
                trimmed
            }
        } else {
            trimmed
        }
    } else {
        trimmed
    };

    if let Ok(Value::Array(arr)) = serde_json::from_str::<Value>(cleaned) {
        return Ok(arr);
    }
    if let Ok(Value::Object(map)) = serde_json::from_str::<Value>(trimmed) {
        for v in map.values() {
            if let Value::Array(arr) = v {
                return Ok(arr.clone());
            }
        }
    }
    bail!(
        "解析 AI JSON 数组失败: {}",
        trimmed.chars().take(240).collect::<String>()
    )
}

pub fn haversine_km(lat1: f64, lng1: f64, lat2: f64, lng2: f64) -> f64 {
    const R: f64 = 6371.0;
    let dlat = (lat2 - lat1) * PI / 180.0;
    let dlng = (lng2 - lng1) * PI / 180.0;
    let a = (dlat / 2.0).sin().powi(2)
        + (lat1 * PI / 180.0).cos() * (lat2 * PI / 180.0).cos() * (dlng / 2.0).sin().powi(2);
    2.0 * R * a.sqrt().asin()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_fenced_llm_json() {
        let raw = "好的，以下是生成的地点：\n```json\n[{\"name\":\"科技园\",\"address\":\"深圳南山\",\"lat\":22.541,\"lng\":113.951}]\n```";
        let arr = parse_json_array_from_llm(raw).unwrap();
        assert_eq!(arr.len(), 1);
        assert_eq!(arr[0]["name"], "科技园");
    }

    #[test]
    fn haversine_distance_reasonable() {
        // ~1.1km for 0.01 deg lat
        let d = haversine_km(22.54, 113.95, 22.55, 113.95);
        assert!(d > 1.0 && d < 1.2);
    }
}
