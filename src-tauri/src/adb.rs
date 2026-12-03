//! Thin async wrapper around the `adb` executable.
//!
//! All platform specific bits (console window suppression on Windows, binary
//! name) are isolated here so the rest of the backend stays cross-platform.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use anyhow::{anyhow, Context, Result};
use serde::Serialize;
use tokio::process::Command;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Clone, Debug)]
pub struct Adb {
    pub path: PathBuf,
    pub vendor_keys_dir: Option<PathBuf>,
}

#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct AdbDevice {
    pub serial: String,
    /// device | unauthorized | offline | ...
    pub state: String,
    pub model: String,
    pub product: String,
    pub transport_id: String,
}

impl Adb {
    pub fn new(path: PathBuf) -> Self {
        Self { path, vendor_keys_dir: None }
    }

    pub fn with_vendor_keys(mut self, dir: PathBuf) -> Self {
        self.vendor_keys_dir = Some(dir);
        self
    }

    /// Locate the adb binary: bundled resource dir first, then env, then PATH.
    pub fn locate(resource_dir: Option<&Path>) -> PathBuf {
        let exe = if cfg!(windows) { "adb.exe" } else { "adb" };
        if let Ok(p) = std::env::var("MIRRORHUB_ADB") {
            let p = PathBuf::from(p);
            if p.exists() {
                return p;
            }
        }
        if let Some(dir) = resource_dir {
            for cand in [dir.join("bin").join(exe), dir.join(exe)] {
                if cand.exists() {
                    return cand;
                }
            }
        }
        PathBuf::from(exe)
    }

    /// Build a raw command (stdout/stderr piped, no console window on Windows).
    pub fn command(&self) -> Command {
        let mut c = Command::new(&self.path);
        c.stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        if let Some(dir) = &self.vendor_keys_dir {
            if dir.exists() {
                let sep = if cfg!(windows) { ";" } else { ":" };
                let dir_str = dir.to_string_lossy().to_string();
                let merged = match std::env::var("ADB_VENDOR_KEYS") {
                    Ok(existing) if !existing.trim().is_empty() => format!("{dir_str}{sep}{existing}"),
                    _ => dir_str,
                };
                c.env("ADB_VENDOR_KEYS", merged);
            }
        }
        #[cfg(windows)]
        c.creation_flags(CREATE_NO_WINDOW);
        c
    }

    pub fn command_for(&self, serial: Option<&str>) -> Command {
        let mut c = self.command();
        if let Some(s) = serial {
            c.arg("-s").arg(s);
        }
        c
    }

    /// Run adb and return stdout. Fails on non-zero exit code or timeout.
    pub async fn run_timeout<S: AsRef<str>>(
        &self,
        serial: Option<&str>,
        args: &[S],
        timeout: Duration,
    ) -> Result<String> {
        let mut c = self.command_for(serial);
        for a in args {
            c.arg(a.as_ref());
        }
        let out = tokio::time::timeout(timeout, c.output())
            .await
            .map_err(|_| anyhow!("adb 命令超时"))?
            .with_context(|| format!("无法执行 adb: {}", self.path.display()))?;
        let stdout = String::from_utf8_lossy(&out.stdout).to_string();
        if !out.status.success() {
            let stderr = String::from_utf8_lossy(&out.stderr);
            return Err(anyhow!("{}{}", stdout.trim(), stderr.trim()));
        }
        Ok(stdout)
    }

    pub async fn run<S: AsRef<str>>(&self, serial: Option<&str>, args: &[S]) -> Result<String> {
        self.run_timeout(serial, args, Duration::from_secs(30)).await
    }

    pub async fn shell(&self, serial: &str, cmd: &str) -> Result<String> {
        self.run(Some(serial), &["shell", cmd]).await
    }

    pub async fn shell_timeout(&self, serial: &str, cmd: &str, timeout: Duration) -> Result<String> {
        self.run_timeout(Some(serial), &["shell", cmd], timeout).await
    }

    /// `adb exec-out <cmd>` returning raw bytes (used for screencap).
    pub async fn exec_out_bytes(&self, serial: &str, cmd: &str) -> Result<Vec<u8>> {
        let mut c = self.command_for(Some(serial));
        c.arg("exec-out").arg(cmd);
        let out = tokio::time::timeout(Duration::from_secs(20), c.output())
            .await
            .map_err(|_| anyhow!("adb exec-out 超时"))??;
        if !out.status.success() {
            return Err(anyhow!("{}", String::from_utf8_lossy(&out.stderr)));
        }
        Ok(out.stdout)
    }

    pub async fn start_server(&self) -> Result<()> {
        self.run_timeout::<&str>(None, &["start-server"], Duration::from_secs(20))
            .await
            .map(|_| ())
    }

    pub async fn kill_server(&self) -> Result<()> {
        let res = self
            .run_timeout::<&str>(None, &["kill-server"], Duration::from_secs(4))
            .await;
        if res.is_err() {
            self.force_kill_daemon().await;
        }
        Ok(())
    }

    /// Force-terminate a deadlocked `adb` server daemon that no longer responds on port 5037.
    pub async fn force_kill_daemon(&self) {
        #[cfg(windows)]
        {
            let mut c = Command::new("taskkill");
            c.args(["/F", "/IM", "adb.exe"])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .creation_flags(CREATE_NO_WINDOW);
            let _ = tokio::time::timeout(Duration::from_secs(5), c.status()).await;
        }
        #[cfg(not(windows))]
        {
            let mut c = Command::new("pkill");
            c.args(["-9", "adb"])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null());
            let _ = tokio::time::timeout(Duration::from_secs(5), c.status()).await;
        }
    }

    pub async fn restart_server(&self) -> Result<()> {
        self.kill_server().await?;
        tokio::time::sleep(Duration::from_millis(600)).await;
        if self.start_server().await.is_err() {
            self.force_kill_daemon().await;
            tokio::time::sleep(Duration::from_millis(600)).await;
            self.start_server().await?;
        }
        Ok(())
    }

    pub async fn devices(&self) -> Result<Vec<AdbDevice>> {
        let out = self
            .run_timeout::<&str>(None, &["devices", "-l"], Duration::from_secs(10))
            .await?;
        Ok(parse_devices(&out))
    }
}

pub fn parse_devices(out: &str) -> Vec<AdbDevice> {
    let mut list = Vec::new();
    for line in out.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with("List of devices") || line.starts_with('*') {
            continue;
        }
        let mut parts = line.split_whitespace();
        let (Some(serial), Some(state)) = (parts.next(), parts.next()) else {
            continue;
        };
        let mut dev = AdbDevice {
            serial: serial.to_string(),
            state: state.to_string(),
            model: String::new(),
            product: String::new(),
            transport_id: String::new(),
        };
        for kv in parts {
            if let Some((k, v)) = kv.split_once(':') {
                match k {
                    "model" => dev.model = v.replace('_', " "),
                    "product" => dev.product = v.to_string(),
                    "transport_id" => dev.transport_id = v.to_string(),
                    _ => {}
                }
            }
        }
        list.push(dev);
    }
    list
}

/// Quote an argument for the Android `sh` shell.
pub fn sh_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse() {
        let out = "List of devices attached\nR58M123\tdevice product:a51 model:SM_A515F device:a51 transport_id:1\n192.168.1.5:5555 unauthorized transport_id:2\n\n";
        let d = parse_devices(out);
        assert_eq!(d.len(), 2);
        assert_eq!(d[0].model, "SM A515F");
        assert_eq!(d[1].state, "unauthorized");
    }
}
