//! ADB mainboard / phone-farm key management (`adbkey` & `adbkey.pub`).
//!
//! Supports two workflows across Windows / macOS / Linux:
//!   1. **Replace system default (`~/.android/adbkey`)**: Global across MirrorHub,
//!      Laixi, scrcpy, and CLI `adb`. Automatically backs up existing keys first.
//!   2. **Multi-vendor pool (`ADB_VENDOR_KEYS`)**: Stores multiple vendor private
//!      keys side-by-side without overwriting the default key, allowing one PC to
//!      authorize mainboards from several vendors simultaneously.

use std::fs;
use std::path::{Path, PathBuf};

use anyhow::{anyhow, bail, Context, Result};
use chrono::{DateTime, Local};
use serde::Serialize;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyFileInfo {
    pub exists: bool,
    pub path: String,
    pub size: u64,
    pub modified: Option<String>,
    pub fingerprint: Option<String>,
    pub comment: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedKeyEntry {
    pub name: String,
    pub path: String,
    pub has_pub: bool,
    pub size: u64,
    pub modified: Option<String>,
    pub fingerprint: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AdbKeyStatus {
    pub android_dir: String,
    pub default_key: KeyFileInfo,
    pub default_pub: KeyFileInfo,
    pub vendor_dir: String,
    pub vendor_keys: Vec<SavedKeyEntry>,
    pub backup_dir: String,
    pub backups: Vec<SavedKeyEntry>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportResult {
    pub mode: String,
    pub imported_key: String,
    pub imported_pub: Option<String>,
    pub backup_path: Option<String>,
    pub restarted_adb: bool,
}

/// Resolve Android's `.android` directory (matching adb's own lookup order).
pub fn android_dir() -> Result<PathBuf> {
    if let Ok(v) = std::env::var("ANDROID_USER_HOME") {
        let p = PathBuf::from(v.trim());
        if !p.as_os_str().is_empty() {
            return Ok(p);
        }
    }
    if let Ok(v) = std::env::var("ANDROID_SDK_HOME") {
        let p = PathBuf::from(v.trim());
        if !p.as_os_str().is_empty() {
            return Ok(p.join(".android"));
        }
    }
    let home = std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
        .ok_or_else(|| anyhow!("无法识别当前用户主目录"))?;
    Ok(home.join(".android"))
}

pub fn vendor_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("adb-vendor-keys")
}

pub fn backup_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("adbkey-backups")
}

/// Stable short 64-bit hex fingerprint (FNV-1a) for visual verification of keys.
fn short_fingerprint(bytes: &[u8]) -> String {
    let mut h1: u64 = 0xcbf29ce484222325;
    let mut h2: u64 = 0x84222325cbf29ce4;
    for (i, &b) in bytes.iter().enumerate() {
        h1 ^= b as u64;
        h1 = h1.wrapping_mul(0x100000001b3);
        h2 ^= (b as u64).wrapping_add(i as u64);
        h2 = h2.wrapping_mul(0x100000001b3);
    }
    format!("{h1:016x}:{h2:08x}")
}

fn format_mtime(meta: &fs::Metadata) -> Option<String> {
    let t = meta.modified().ok()?;
    let dt: DateTime<Local> = DateTime::from(t);
    Some(dt.format("%Y-%m-%d %H:%M:%S").to_string())
}

fn is_valid_private_key(bytes: &[u8]) -> bool {
    let text = String::from_utf8_lossy(bytes);
    text.contains("-----BEGIN") && text.contains("PRIVATE KEY-----")
}

fn is_probably_public_key(bytes: &[u8]) -> bool {
    let text = String::from_utf8_lossy(bytes);
    let trimmed = text.trim();
    if trimmed.is_empty() || trimmed.contains("PRIVATE KEY") {
        return false;
    }
    // Android adbkey.pub is "<base64> <user@host>" (usually > 300 chars)
    trimmed.len() >= 100 && trimmed.chars().take(64).all(|c| c.is_ascii_alphanumeric() || "+/=".contains(c))
}

fn extract_pub_comment(bytes: &[u8]) -> Option<String> {
    let text = String::from_utf8_lossy(bytes);
    let parts: Vec<&str> = text.trim().split_whitespace().collect();
    if parts.len() >= 2 {
        Some(parts[1..].join(" "))
    } else {
        None
    }
}

fn inspect_file(path: &Path, is_pub: bool) -> KeyFileInfo {
    match fs::metadata(path) {
        Ok(meta) if meta.is_file() => {
            let bytes = fs::read(path).unwrap_or_default();
            KeyFileInfo {
                exists: true,
                path: path.to_string_lossy().to_string(),
                size: meta.len(),
                modified: format_mtime(&meta),
                fingerprint: if bytes.is_empty() {
                    None
                } else {
                    Some(short_fingerprint(&bytes))
                },
                comment: if is_pub { extract_pub_comment(&bytes) } else { None },
            }
        }
        _ => KeyFileInfo {
            exists: false,
            path: path.to_string_lossy().to_string(),
            size: 0,
            modified: None,
            fingerprint: None,
            comment: None,
        },
    }
}

#[cfg(unix)]
fn set_private_perms(path: &Path) {
    use std::os::unix::fs::PermissionsExt;
    let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
}

#[cfg(not(unix))]
fn set_private_perms(_path: &Path) {}

pub fn status(data_dir: &Path) -> Result<AdbKeyStatus> {
    let adir = android_dir()?;
    let vdir = vendor_dir(data_dir);
    let bdir = backup_dir(data_dir);

    let mut vendor_keys = Vec::new();
    if let Ok(entries) = fs::read_dir(&vdir) {
        for e in entries.flatten() {
            let p = e.path();
            if !p.is_file() {
                continue;
            }
            let name = e.file_name().to_string_lossy().to_string();
            if name.ends_with(".pub") {
                continue;
            }
            let meta = fs::metadata(&p).ok();
            let bytes = fs::read(&p).unwrap_or_default();
            let pub_path = PathBuf::from(format!("{}.pub", p.display()));
            vendor_keys.push(SavedKeyEntry {
                name,
                path: p.to_string_lossy().to_string(),
                has_pub: pub_path.exists(),
                size: meta.as_ref().map(|m| m.len()).unwrap_or(0),
                modified: meta.as_ref().and_then(format_mtime),
                fingerprint: if bytes.is_empty() { None } else { Some(short_fingerprint(&bytes)) },
            });
        }
    }
    vendor_keys.sort_by(|a, b| a.name.cmp(&b.name));

    let mut backups = Vec::new();
    if let Ok(entries) = fs::read_dir(&bdir) {
        for e in entries.flatten() {
            let p = e.path();
            if !p.is_dir() {
                continue;
            }
            let key_path = p.join("adbkey");
            if !key_path.exists() {
                continue;
            }
            let meta = fs::metadata(&key_path).ok();
            let bytes = fs::read(&key_path).unwrap_or_default();
            backups.push(SavedKeyEntry {
                name: e.file_name().to_string_lossy().to_string(),
                path: p.to_string_lossy().to_string(),
                has_pub: p.join("adbkey.pub").exists(),
                size: meta.as_ref().map(|m| m.len()).unwrap_or(0),
                modified: meta.as_ref().and_then(format_mtime),
                fingerprint: if bytes.is_empty() { None } else { Some(short_fingerprint(&bytes)) },
            });
        }
    }
    backups.sort_by(|a, b| b.name.cmp(&a.name));

    Ok(AdbKeyStatus {
        android_dir: adir.to_string_lossy().to_string(),
        default_key: inspect_file(&adir.join("adbkey"), false),
        default_pub: inspect_file(&adir.join("adbkey.pub"), true),
        vendor_dir: vdir.to_string_lossy().to_string(),
        vendor_keys,
        backup_dir: bdir.to_string_lossy().to_string(),
        backups,
    })
}

/// Given user-selected file(s) or a folder, find the private key & optional `.pub`.
pub fn resolve_key_pair(inputs: &[String]) -> Result<(PathBuf, Option<PathBuf>)> {
    if inputs.is_empty() {
        bail!("请先选择主板机密钥文件（adbkey）或密钥所在目录");
    }

    let mut priv_key: Option<PathBuf> = None;
    let mut pub_key: Option<PathBuf> = None;

    for raw in inputs {
        let p = PathBuf::from(raw);
        if !p.exists() {
            bail!("路径不存在: {}", p.display());
        }
        if p.is_dir() {
            // Check canonical names first
            let cand_priv = p.join("adbkey");
            let cand_pub = p.join("adbkey.pub");
            if cand_priv.is_file() {
                priv_key = Some(cand_priv);
                if cand_pub.is_file() {
                    pub_key = Some(cand_pub);
                }
                continue;
            }
            // Fallback: scan directory for any PEM private key & matching .pub
            for entry in fs::read_dir(&p)?.flatten() {
                let fp = entry.path();
                if !fp.is_file() {
                    continue;
                }
                let Ok(bytes) = fs::read(&fp) else { continue };
                if priv_key.is_none() && is_valid_private_key(&bytes) {
                    priv_key = Some(fp.clone());
                    let sibling_pub = PathBuf::from(format!("{}.pub", fp.display()));
                    if sibling_pub.is_file() {
                        pub_key = Some(sibling_pub);
                    }
                } else if pub_key.is_none() && fp.extension().and_then(|s| s.to_str()) == Some("pub") && is_probably_public_key(&bytes) {
                    pub_key = Some(fp);
                }
            }
        } else if p.is_file() {
            let bytes = fs::read(&p).with_context(|| format!("无法读取文件: {}", p.display()))?;
            if is_valid_private_key(&bytes) {
                priv_key = Some(p.clone());
            } else if is_probably_public_key(&bytes)
                || p.extension().and_then(|s| s.to_str()) == Some("pub")
            {
                pub_key = Some(p.clone());
            } else {
                bail!(
                    "文件 {} 不是有效的 ADB 密钥文件（私钥应包含 -----BEGIN PRIVATE KEY-----）",
                    p.file_name().unwrap_or_default().to_string_lossy()
                );
            }
        }
    }

    // If only `.pub` was selected, look for sibling private key next to it.
    if priv_key.is_none() {
        if let Some(pub_p) = &pub_key {
            let stem_path = pub_p.with_extension("");
            if stem_path.is_file() {
                let bytes = fs::read(&stem_path).unwrap_or_default();
                if is_valid_private_key(&bytes) {
                    priv_key = Some(stem_path);
                }
            }
        }
    }

    let priv_path = priv_key.ok_or_else(|| {
        anyhow!("未找到有效的 ADB 私钥文件（adbkey）。请注意：主板机免授权核心文件是私钥 adbkey，不能仅导入 adbkey.pub。")
    })?;

    // Auto-discover sibling `.pub` if user only selected the private key.
    if pub_key.is_none() {
        let sibling = PathBuf::from(format!("{}.pub", priv_path.display()));
        if sibling.is_file() {
            pub_key = Some(sibling);
        }
    }

    Ok((priv_path, pub_key))
}

/// Backup existing `~/.android/adbkey` (+ `.pub`) into `backup_dir/<tag>/`.
pub fn backup_default(data_dir: &Path, tag: Option<&str>) -> Result<Option<PathBuf>> {
    let adir = android_dir()?;
    let cur_key = adir.join("adbkey");
    if !cur_key.is_file() {
        return Ok(None);
    }
    let stamp = Local::now().format("%Y%m%d_%H%M%S").to_string();
    let folder_name = match tag.map(|t| sanitize_name(t)).filter(|s| !s.is_empty()) {
        Some(t) => format!("{stamp}_{t}"),
        None => format!("backup_{stamp}"),
    };
    let dst_dir = backup_dir(data_dir).join(folder_name);
    fs::create_dir_all(&dst_dir)?;
    fs::copy(&cur_key, dst_dir.join("adbkey"))?;
    let cur_pub = adir.join("adbkey.pub");
    if cur_pub.is_file() {
        fs::copy(&cur_pub, dst_dir.join("adbkey.pub"))?;
    }
    Ok(Some(dst_dir))
}

/// Export current `~/.android/adbkey` (+ `.pub`) to a user-chosen folder.
pub fn export_default(target_dir: &str) -> Result<Vec<String>> {
    let adir = android_dir()?;
    let cur_key = adir.join("adbkey");
    if !cur_key.is_file() {
        bail!("当前电脑 ~/.android/adbkey 不存在，暂无可导出的密钥");
    }
    let dst = PathBuf::from(target_dir);
    fs::create_dir_all(&dst)?;
    let mut exported = Vec::new();
    let dst_key = dst.join("adbkey");
    fs::copy(&cur_key, &dst_key)?;
    exported.push(dst_key.to_string_lossy().to_string());
    let cur_pub = adir.join("adbkey.pub");
    if cur_pub.is_file() {
        let dst_pub = dst.join("adbkey.pub");
        fs::copy(&cur_pub, &dst_pub)?;
        exported.push(dst_pub.to_string_lossy().to_string());
    }
    Ok(exported)
}

/// Import key pair either by replacing `~/.android/adbkey` ("replace")
/// or adding to the multi-vendor key directory ("vendor").
pub fn import_keys(
    data_dir: &Path,
    inputs: &[String],
    mode: &str,
    name: Option<&str>,
) -> Result<(String, Option<String>, Option<String>)> {
    let (src_priv, src_pub) = resolve_key_pair(inputs)?;
    let priv_bytes = fs::read(&src_priv)?;
    if !is_valid_private_key(&priv_bytes) {
        bail!("私钥格式校验失败");
    }

    if mode == "vendor" {
        let vdir = vendor_dir(data_dir);
        fs::create_dir_all(&vdir)?;
        let base_name = name
            .map(sanitize_name)
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| format!("mainboard_{}", Local::now().format("%Y%m%d_%H%M%S")));
        let dst_priv = vdir.join(&base_name);
        fs::write(&dst_priv, &priv_bytes)?;
        set_private_perms(&dst_priv);

        let dst_pub_str = if let Some(sp) = src_pub {
            let dst_pub = PathBuf::from(format!("{}.pub", dst_priv.display()));
            fs::copy(&sp, &dst_pub)?;
            Some(dst_pub.to_string_lossy().to_string())
        } else {
            None
        };
        return Ok((dst_priv.to_string_lossy().to_string(), dst_pub_str, None));
    }

    // Default mode: "replace" -> install into `~/.android/adbkey` (+ backup old)
    let adir = android_dir()?;
    fs::create_dir_all(&adir).with_context(|| format!("无法创建目录: {}", adir.display()))?;

    let backup = backup_default(data_dir, Some("auto"))?
        .map(|p| p.to_string_lossy().to_string());

    let dst_priv = adir.join("adbkey");
    let dst_pub = adir.join("adbkey.pub");
    fs::write(&dst_priv, &priv_bytes)?;
    set_private_perms(&dst_priv);

    let imported_pub = if let Some(sp) = src_pub {
        fs::copy(&sp, &dst_pub)?;
        Some(dst_pub.to_string_lossy().to_string())
    } else {
        // Remove mismatched old `.pub` so adb regenerates the matching public key.
        if dst_pub.exists() {
            let _ = fs::remove_file(&dst_pub);
        }
        None
    };

    Ok((dst_priv.to_string_lossy().to_string(), imported_pub, backup))
}

pub fn delete_vendor_key(data_dir: &Path, name: &str) -> Result<()> {
    let safe = sanitize_name(name);
    if safe.is_empty() {
        bail!("密钥名称无效");
    }
    let vdir = vendor_dir(data_dir);
    let p = vdir.join(&safe);
    if p.is_file() {
        fs::remove_file(&p)?;
    }
    let pub_p = PathBuf::from(format!("{}.pub", p.display()));
    if pub_p.is_file() {
        let _ = fs::remove_file(&pub_p);
    }
    Ok(())
}

pub fn open_android_dir() -> Result<String> {
    let adir = android_dir()?;
    fs::create_dir_all(&adir)?;
    let path_str = adir.to_string_lossy().to_string();
    #[cfg(windows)]
    {
        std::process::Command::new("explorer.exe")
            .arg(&adir)
            .spawn()
            .context("无法打开资源管理器")?;
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open").arg(&adir).spawn()?;
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        std::process::Command::new("xdg-open").arg(&adir).spawn()?;
    }
    Ok(path_str)
}

fn sanitize_name(s: &str) -> String {
    s.trim()
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || c == '-' || c == '_' || (c as u32) >= 0x4e00 {
                c
            } else {
                '_'
            }
        })
        .collect::<String>()
        .trim_matches('_')
        .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validate_and_resolve_pair() {
        let dir = std::env::temp_dir().join(format!("mh_keytest_{}", rand::random::<u32>()));
        fs::create_dir_all(&dir).unwrap();
        let priv_p = dir.join("adbkey");
        let pub_p = dir.join("adbkey.pub");
        fs::write(&priv_p, "-----BEGIN PRIVATE KEY-----\nMIIEFAKE\n-----END PRIVATE KEY-----\n").unwrap();
        fs::write(&pub_p, format!("{} root@mainboard\n", "A".repeat(140))).unwrap();

        // Resolving from directory finds both
        let (k, pb) = resolve_key_pair(&[dir.to_string_lossy().to_string()]).unwrap();
        assert_eq!(k, priv_p);
        assert_eq!(pb.unwrap(), pub_p);

        // Resolving from private key alone auto-discovers sibling .pub
        let (k2, pb2) = resolve_key_pair(&[priv_p.to_string_lossy().to_string()]).unwrap();
        assert_eq!(k2, priv_p);
        assert_eq!(pb2.unwrap(), pub_p);

        // Resolving from .pub alone auto-discovers sibling private key
        let (k3, pb3) = resolve_key_pair(&[pub_p.to_string_lossy().to_string()]).unwrap();
        assert_eq!(k3, priv_p);
        assert_eq!(pb3.unwrap(), pub_p);

        let _ = fs::remove_dir_all(&dir);
    }
}
