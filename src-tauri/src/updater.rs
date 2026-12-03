//! Built-in cross-platform auto-updater backed by GitHub Releases.
//!
//! Checks `https://api.github.com/repos/niocoders/MirrorHub/releases/latest`,
//! compares SemVer against `CARGO_PKG_VERSION`, downloads the exact installer
//! for the current OS & CPU architecture with live progress events, and launches
//! the installer cleanly.

use std::cmp::Ordering;
use std::path::PathBuf;
use std::process::Stdio;
use std::time::Duration;

use anyhow::{anyhow, bail, Context, Result};
use serde::Serialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter};
use tokio::io::AsyncReadExt;
use tokio::process::Command;

pub const CURRENT_VERSION: &str = env!("CARGO_PKG_VERSION");
pub const GITHUB_REPO: &str = "niocoders/MirrorHub";

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
    pub has_update: bool,
    pub current_version: String,
    pub latest_version: String,
    pub release_name: String,
    pub notes: String,
    pub release_url: String,
    pub published_at: String,
    pub asset_name: Option<String>,
    pub asset_url: Option<String>,
    pub asset_size: u64,
}

fn parse_semver(v: &str) -> (u64, u64, u64) {
    let cleaned = v.trim().trim_start_matches(['v', 'V']);
    let main = cleaned.split('-').next().unwrap_or(cleaned);
    let mut parts = main.split('.').map(|s| s.parse::<u64>().unwrap_or(0));
    (
        parts.next().unwrap_or(0),
        parts.next().unwrap_or(0),
        parts.next().unwrap_or(0),
    )
}

pub fn is_newer(latest: &str, current: &str) -> bool {
    parse_semver(latest).cmp(&parse_semver(current)) == Ordering::Greater
}

/// Choose the most suitable release installer asset for the current OS & CPU arch.
fn select_asset(assets: &[Value]) -> Option<(String, String, u64)> {
    let items: Vec<(String, String, u64)> = assets
        .iter()
        .filter_map(|a| {
            let name = a.get("name")?.as_str()?.to_string();
            let url = a.get("browser_download_url")?.as_str()?.to_string();
            let size = a.get("size").and_then(|v| v.as_u64()).unwrap_or(0);
            Some((name, url, size))
        })
        .collect();

    let patterns: &[&str] = match (std::env::consts::OS, std::env::consts::ARCH) {
        ("windows", _) => &["-setup.exe", ".msi", "portable.zip"],
        ("macos", "aarch64") => &["aarch64.dmg", "universal.dmg", ".dmg"],
        ("macos", _) => &["x64.dmg", "x86_64.dmg", "universal.dmg", ".dmg"],
        ("linux", _) => &[".AppImage", ".deb"],
        _ => &[],
    };

    for pat in patterns {
        if let Some(found) = items
            .iter()
            .find(|(name, _, _)| name.to_ascii_lowercase().ends_with(&pat.to_ascii_lowercase()))
        {
            return Some(found.clone());
        }
    }
    None
}

pub async fn check_update() -> Result<UpdateInfo> {
    let url = format!("https://api.github.com/repos/{GITHUB_REPO}/releases/latest");
    let curl_bin = if cfg!(windows) { "curl.exe" } else { "curl" };
    let mut cmd = Command::new(curl_bin);
    cmd.args([
        "-sS",
        "-L",
        "--max-time",
        "15",
        "-H",
        "Accept: application/vnd.github+json",
        "-A",
        "MirrorHub-Updater/1.0",
        &url,
    ])
    .stdin(Stdio::null())
    .stdout(Stdio::piped())
    .stderr(Stdio::piped())
    .kill_on_drop(true);
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);

    let out = tokio::time::timeout(Duration::from_secs(20), cmd.output())
        .await
        .map_err(|_| anyhow!("检查更新超时"))?
        .with_context(|| format!("无法调用 {curl_bin}"))?;

    if !out.status.success() {
        bail!("检查更新失败: {}", String::from_utf8_lossy(&out.stderr).trim());
    }

    let val: Value = serde_json::from_slice(&out.stdout).context("解析 GitHub Release 响应失败")?;
    if let Some(msg) = val.get("message").and_then(|v| v.as_str()) {
        if val.get("tag_name").is_none() {
            bail!("GitHub API 返回: {msg}");
        }
    }

    let tag = val
        .get("tag_name")
        .and_then(|v| v.as_str())
        .unwrap_or(CURRENT_VERSION);
    let latest = tag.trim_start_matches(['v', 'V']).to_string();
    let release_name = val
        .get("name")
        .and_then(|v| v.as_str())
        .unwrap_or(tag)
        .to_string();
    let notes = val
        .get("body")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let release_url = val
        .get("html_url")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let published_at = val
        .get("published_at")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();

    let assets = val
        .get("assets")
        .and_then(|v| v.as_array())
        .map(|v| v.as_slice())
        .unwrap_or(&[]);
    let chosen = select_asset(assets);

    Ok(UpdateInfo {
        has_update: is_newer(&latest, CURRENT_VERSION),
        current_version: CURRENT_VERSION.to_string(),
        latest_version: latest,
        release_name,
        notes,
        release_url,
        published_at,
        asset_name: chosen.as_ref().map(|c| c.0.clone()),
        asset_url: chosen.as_ref().map(|c| c.1.clone()),
        asset_size: chosen.as_ref().map(|c| c.2).unwrap_or(0),
    })
}

/// Download the installer with live progress events, then launch it and exit MirrorHub.
pub async fn download_and_install(
    app: &AppHandle,
    asset_url: &str,
    asset_name: &str,
    expected_size: u64,
) -> Result<String> {
    if asset_url.trim().is_empty() || asset_name.trim().is_empty() {
        bail!("未找到适配当前系统的安装包下载地址");
    }
    let safe_name: String = asset_name
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || "._-".contains(*c))
        .collect();
    if safe_name.is_empty() {
        bail!("安装包文件名无效");
    }

    let dir = std::env::temp_dir().join("MirrorHub-Updates");
    std::fs::create_dir_all(&dir)?;
    let dst = dir.join(&safe_name);
    let _ = std::fs::remove_file(&dst);

    let _ = app.emit(
        "update-progress",
        json!({
            "phase": "downloading",
            "downloaded": 0,
            "total": expected_size,
            "percent": 0,
            "message": format!("正在下载 {safe_name}...")
        }),
    );

    let curl_bin = if cfg!(windows) { "curl.exe" } else { "curl" };
    let mut cmd = Command::new(curl_bin);
    cmd.args([
        "-fSL",
        "--connect-timeout",
        "20",
        "--max-time",
        "600",
        "-A",
        "MirrorHub-Updater/1.0",
        asset_url,
        "-o",
    ])
    .arg(&dst)
    .stdin(Stdio::null())
    .stdout(Stdio::null())
    .stderr(Stdio::piped())
    .kill_on_drop(true);
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);

    let mut child = cmd
        .spawn()
        .with_context(|| format!("无法启动 {curl_bin} 下载更新"))?;

    // Poll downloaded file size every 300ms to stream live download progress to UI.
    let dst_poll = dst.clone();
    let app_poll = app.clone();
    let safe_clone = safe_name.clone();
    let monitor = tokio::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_millis(300)).await;
            let cur = std::fs::metadata(&dst_poll).map(|m| m.len()).unwrap_or(0);
            let pct = if expected_size > 0 {
                ((cur as f64 / expected_size as f64) * 100.0).min(99.0) as u32
            } else {
                0
            };
            let _ = app_poll.emit(
                "update-progress",
                json!({
                    "phase": "downloading",
                    "downloaded": cur,
                    "total": expected_size,
                    "percent": pct,
                    "message": format!("正在下载 {safe_clone} ({:.1} MB)", cur as f64 / 1048576.0)
                }),
            );
        }
    });

    let mut stderr_buf = Vec::new();
    if let Some(mut se) = child.stderr.take() {
        let _ = se.read_to_end(&mut stderr_buf).await;
    }
    let status = child.wait().await?;
    monitor.abort();

    if !status.success() {
        let err = String::from_utf8_lossy(&stderr_buf);
        bail!("下载更新安装包失败: {}", err.trim());
    }

    let final_size = std::fs::metadata(&dst).map(|m| m.len()).unwrap_or(0);
    if final_size < 100_000 {
        bail!("下载的安装包文件不完整（仅 {final_size} 字节）");
    }

    let _ = app.emit(
        "update-progress",
        json!({
            "phase": "installing",
            "downloaded": final_size,
            "total": final_size,
            "percent": 100,
            "message": "下载完成，正在启动安装程序..."
        }),
    );

    launch_installer(&dst)?;
    Ok(dst.to_string_lossy().to_string())
}

fn launch_installer(path: &PathBuf) -> Result<()> {
    let lower = path.to_string_lossy().to_ascii_lowercase();
    #[cfg(windows)]
    {
        if lower.ends_with(".exe") {
            std::process::Command::new("cmd")
                .args(["/C", "start", "", &path.to_string_lossy()])
                .spawn()
                .context("无法启动 Windows 安装程序")?;
        } else if lower.ends_with(".msi") {
            std::process::Command::new("msiexec")
                .args(["/i", &path.to_string_lossy()])
                .spawn()
                .context("无法启动 MSI 安装程序")?;
        } else {
            std::process::Command::new("explorer.exe")
                .arg(format!("/select,{}", path.display()))
                .spawn()
                .context("无法打开安装包所在目录")?;
        }
    }
    #[cfg(target_os = "macos")]
    {
        let _ = lower;
        std::process::Command::new("open")
            .arg(path)
            .spawn()
            .context("无法打开 macOS 安装镜像")?;
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        use std::os::unix::fs::PermissionsExt;
        if lower.ends_with(".appimage") {
            let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755));
            std::process::Command::new(path).spawn().ok();
        } else if let Some(parent) = path.parent() {
            std::process::Command::new("xdg-open").arg(parent).spawn().ok();
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn semver_comparison() {
        assert!(is_newer("0.2.0", "0.1.0"));
        assert!(is_newer("v1.0.0", "0.9.9"));
        assert!(!is_newer("0.1.0", "0.1.0"));
        assert!(!is_newer("0.1.0", "0.2.0"));
    }
}
