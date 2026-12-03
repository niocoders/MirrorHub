//! Per-device HTTP / SOCKS5 proxy manager and local bridge.
//!
//! Android's `settings put global http_proxy` only natively supports
//! unauthenticated HTTP proxies. To let every device use authenticated HTTP or
//! SOCKS5 proxies (without installing any extra VPN APK on the phone), this
//! module spins up a lightweight per-device local HTTP/HTTPS CONNECT bridge on
//! `127.0.0.1:<local_port>`, forwards all traffic to the device's upstream
//! SOCKS5 or HTTP proxy (with optional username/password auth), and exposes it
//! to the phone over `adb reverse tcp:18888 tcp:<local_port>`.
//!
//! For unauthenticated HTTP proxies, callers may also choose `mode = "direct"`,
//! which writes `host:port` directly to Android global `http_proxy`.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::{anyhow, bail, Context, Result};
use base64::Engine;
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::task::JoinHandle;

use crate::adb::Adb;

pub const DEVICE_BRIDGE_PORT: u16 = 18888;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyConfig {
    /// "http" | "socks5"
    #[serde(default = "default_scheme")]
    pub scheme: String,
    pub host: String,
    pub port: u16,
    #[serde(default)]
    pub username: String,
    #[serde(default)]
    pub password: String,
    /// "bridge" (via PC + adb reverse, supports SOCKS5 & auth) | "direct" (unauthenticated HTTP only)
    #[serde(default = "default_mode")]
    pub mode: String,
}

fn default_scheme() -> String {
    "socks5".into()
}
fn default_mode() -> String {
    "bridge".into()
}

impl ProxyConfig {
    pub fn normalized(&self) -> Result<Self> {
        let scheme = self.scheme.trim().to_ascii_lowercase();
        if scheme != "http" && scheme != "socks5" {
            bail!("不支持的代理协议: {}（仅支持 http 或 socks5）", self.scheme);
        }
        let host = self.host.trim().to_string();
        if host.is_empty() {
            bail!("代理服务器地址不能为空");
        }
        if self.port == 0 {
            bail!("代理端口不能为 0");
        }
        let mut mode = self.mode.trim().to_ascii_lowercase();
        if mode != "direct" && mode != "bridge" {
            mode = "bridge".into();
        }
        // SOCKS5 or authenticated HTTP requires bridge mode on Android.
        if scheme == "socks5" || !self.username.trim().is_empty() {
            mode = "bridge".into();
        }
        Ok(Self {
            scheme,
            host,
            port: self.port,
            username: self.username.trim().to_string(),
            password: self.password.clone(),
            mode,
        })
    }

    pub fn summary(&self) -> String {
        let auth = if self.username.is_empty() { "" } else { "auth@" };
        format!("{}://{}{}:{}", self.scheme, auth, self.host, self.port)
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ActiveProxyInfo {
    pub serial: String,
    pub config: ProxyConfig,
    pub effective_mode: String,
    pub local_port: Option<u16>,
    pub device_proxy: String,
}

struct RunningBridge {
    config: ProxyConfig,
    effective_mode: String,
    local_port: Option<u16>,
    device_proxy: String,
    task: Option<JoinHandle<()>>,
}

impl Drop for RunningBridge {
    fn drop(&mut self) {
        if let Some(t) = self.task.take() {
            t.abort();
        }
    }
}

#[derive(Default)]
pub struct ProxyManager {
    active: Mutex<HashMap<String, RunningBridge>>,
}

impl ProxyManager {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    pub fn list_active(&self) -> HashMap<String, ActiveProxyInfo> {
        self.active
            .lock()
            .unwrap()
            .iter()
            .map(|(serial, b)| {
                (
                    serial.clone(),
                    ActiveProxyInfo {
                        serial: serial.clone(),
                        config: b.config.clone(),
                        effective_mode: b.effective_mode.clone(),
                        local_port: b.local_port,
                        device_proxy: b.device_proxy.clone(),
                    },
                )
            })
            .collect()
    }

    pub async fn apply(&self, adb: &Adb, serial: &str, raw_cfg: &ProxyConfig) -> Result<ActiveProxyInfo> {
        let cfg = raw_cfg.normalized()?;

        // Clean up any previous bridge for this device first.
        self.stop_local(serial);

        if cfg.mode == "direct" {
            let _ = adb
                .run(Some(serial), &["reverse", "--remove", &format!("tcp:{DEVICE_BRIDGE_PORT}")])
                .await;
            let addr = format!("{}:{}", cfg.host, cfg.port);
            adb.shell(serial, &format!("settings put global http_proxy {addr}"))
                .await
                .context("写入手机系统代理失败")?;
            let info = ActiveProxyInfo {
                serial: serial.to_string(),
                config: cfg.clone(),
                effective_mode: "direct".into(),
                local_port: None,
                device_proxy: addr.clone(),
            };
            self.active.lock().unwrap().insert(
                serial.to_string(),
                RunningBridge {
                    config: cfg,
                    effective_mode: "direct".into(),
                    local_port: None,
                    device_proxy: addr,
                    task: None,
                },
            );
            return Ok(info);
        }

        // Bridge mode: bind local loopback listener + adb reverse + global http_proxy
        let listener = TcpListener::bind(("127.0.0.1", 0))
            .await
            .context("无法绑定本地代理桥接端口")?;
        let local_port = listener.local_addr()?.port();

        let cfg_arc = Arc::new(cfg.clone());
        let task = tokio::spawn(async move {
            loop {
                match listener.accept().await {
                    Ok((client, _)) => {
                        let c = cfg_arc.clone();
                        tokio::spawn(async move {
                            let _ = handle_client(client, &c).await;
                        });
                    }
                    Err(_) => break,
                }
            }
        });

        let reverse_res = adb
            .run(
                Some(serial),
                &[
                    "reverse",
                    &format!("tcp:{DEVICE_BRIDGE_PORT}"),
                    &format!("tcp:{local_port}"),
                ],
            )
            .await;

        if let Err(e) = reverse_res {
            task.abort();
            return Err(e).context("建立 adb reverse 代理隧道失败");
        }

        let device_proxy = format!("127.0.0.1:{DEVICE_BRIDGE_PORT}");
        if let Err(e) = adb
            .shell(serial, &format!("settings put global http_proxy {device_proxy}"))
            .await
        {
            task.abort();
            let _ = adb
                .run(Some(serial), &["reverse", "--remove", &format!("tcp:{DEVICE_BRIDGE_PORT}")])
                .await;
            return Err(e).context("写入手机全局代理失败");
        }

        let info = ActiveProxyInfo {
            serial: serial.to_string(),
            config: cfg.clone(),
            effective_mode: "bridge".into(),
            local_port: Some(local_port),
            device_proxy: device_proxy.clone(),
        };
        self.active.lock().unwrap().insert(
            serial.to_string(),
            RunningBridge {
                config: cfg,
                effective_mode: "bridge".into(),
                local_port: Some(local_port),
                device_proxy,
                task: Some(task),
            },
        );
        Ok(info)
    }

    pub async fn clear(&self, adb: &Adb, serial: &str) -> Result<()> {
        self.stop_local(serial);
        let _ = adb
            .run(Some(serial), &["reverse", "--remove", &format!("tcp:{DEVICE_BRIDGE_PORT}")])
            .await;
        // Setting `:0` broadcasts the proxy reset immediately on Android before deleting keys.
        adb.shell(
            serial,
            "settings put global http_proxy :0; settings delete global http_proxy; \
             settings delete global global_http_proxy_host; settings delete global global_http_proxy_port",
        )
        .await
        .context("清除手机代理失败")?;
        Ok(())
    }

    pub fn stop_local(&self, serial: &str) {
        if let Some(mut b) = self.active.lock().unwrap().remove(serial) {
            if let Some(t) = b.task.take() {
                t.abort();
            }
        }
    }

    pub fn stop_all(&self) {
        let mut map = self.active.lock().unwrap();
        for (_, mut b) in map.drain() {
            if let Some(t) = b.task.take() {
                t.abort();
            }
        }
    }
}

/// Test upstream proxy reachability and fetch exit IP + latency.
pub async fn test_proxy(raw_cfg: &ProxyConfig) -> Result<(String, u128)> {
    let cfg = raw_cfg.normalized()?;
    let start = Instant::now();

    let mut stream = tokio::time::timeout(
        Duration::from_secs(12),
        dial_upstream_target(&cfg, "api.ipify.org", 80),
    )
    .await
    .map_err(|_| anyhow!("连接代理超时 (12s)"))??;

    let req = "GET /?format=text HTTP/1.1\r\nHost: api.ipify.org\r\nUser-Agent: MirrorHub/1.0\r\nConnection: close\r\n\r\n";
    stream.write_all(req.as_bytes()).await?;
    let mut resp = Vec::new();
    tokio::time::timeout(Duration::from_secs(10), stream.read_to_end(&mut resp))
        .await
        .map_err(|_| anyhow!("读取代理出口 IP 超时"))??;

    let text = String::from_utf8_lossy(&resp);
    let body = text
        .split_once("\r\n\r\n")
        .map(|(_, b)| b.trim())
        .unwrap_or("")
        .lines()
        .last()
        .unwrap_or("")
        .trim()
        .to_string();

    if body.is_empty() || !text.starts_with("HTTP/1.") {
        bail!("代理已连通，但返回内容异常: {}", text.lines().next().unwrap_or(""));
    }
    Ok((body, start.elapsed().as_millis()))
}

// ---------------------------------------------------------------------------
// Local HTTP/HTTPS CONNECT bridge implementation
// ---------------------------------------------------------------------------

async fn handle_client(mut client: TcpStream, cfg: &ProxyConfig) -> Result<()> {
    let _ = client.set_nodelay(true);
    let (header_bytes, leftover) = read_http_headers(&mut client).await?;
    let header_str = String::from_utf8_lossy(&header_bytes);
    let mut lines = header_str.split("\r\n");
    let first_line = lines.next().ok_or_else(|| anyhow!("空 HTTP 请求"))?;
    let mut parts = first_line.split_whitespace();
    let method = parts.next().unwrap_or("");
    let target = parts.next().unwrap_or("");
    let version = parts.next().unwrap_or("HTTP/1.1");

    if method.eq_ignore_ascii_case("CONNECT") {
        let (host, port) = split_host_port(target, 443)?;
        match dial_upstream_target(cfg, &host, port).await {
            Ok(mut upstream) => {
                client
                    .write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n")
                    .await?;
                if !leftover.is_empty() {
                    upstream.write_all(&leftover).await?;
                }
                let _ = tokio::io::copy_bidirectional(&mut client, &mut upstream).await;
            }
            Err(e) => {
                let msg = format!("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n");
                let _ = client.write_all(msg.as_bytes()).await;
                return Err(e);
            }
        }
        return Ok(());
    }

    // Plain HTTP request (GET http://example.com/path HTTP/1.1)
    if cfg.scheme == "http" {
        let mut upstream = TcpStream::connect((cfg.host.as_str(), cfg.port)).await?;
        let _ = upstream.set_nodelay(true);
        let rewritten = inject_http_proxy_auth(&header_bytes, cfg);
        upstream.write_all(&rewritten).await?;
        if !leftover.is_empty() {
            upstream.write_all(&leftover).await?;
        }
        let _ = tokio::io::copy_bidirectional(&mut client, &mut upstream).await;
        return Ok(());
    }

    // Plain HTTP request through SOCKS5 upstream
    let (host, port, path) = parse_http_target(target, &header_str)?;
    let mut upstream = dial_socks5(cfg, &host, port).await?;

    let mut out = format!("{method} {path} {version}\r\n");
    for line in lines {
        if line.is_empty() {
            continue;
        }
        let lower = line.to_ascii_lowercase();
        if lower.starts_with("proxy-connection:") || lower.starts_with("proxy-authorization:") {
            continue;
        }
        out.push_str(line);
        out.push_str("\r\n");
    }
    out.push_str("\r\n");

    upstream.write_all(out.as_bytes()).await?;
    if !leftover.is_empty() {
        upstream.write_all(&leftover).await?;
    }
    let _ = tokio::io::copy_bidirectional(&mut client, &mut upstream).await;
    Ok(())
}

async fn read_http_headers(stream: &mut TcpStream) -> Result<(Vec<u8>, Vec<u8>)> {
    let mut buf = Vec::with_capacity(1024);
    let mut tmp = [0u8; 2048];
    loop {
        let n = tokio::time::timeout(Duration::from_secs(30), stream.read(&mut tmp))
            .await
            .map_err(|_| anyhow!("读取请求头超时"))??;
        if n == 0 {
            bail!("客户端提前断开");
        }
        buf.extend_from_slice(&tmp[..n]);
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            let split = pos + 4;
            let leftover = buf.split_off(split);
            return Ok((buf, leftover));
        }
        if buf.len() > 64 * 1024 {
            bail!("HTTP 请求头过大");
        }
    }
}

fn proxy_auth_header(cfg: &ProxyConfig) -> Option<String> {
    if cfg.username.is_empty() {
        return None;
    }
    let cred = format!("{}:{}", cfg.username, cfg.password);
    let encoded = base64::engine::general_purpose::STANDARD.encode(cred.as_bytes());
    Some(format!("Proxy-Authorization: Basic {encoded}\r\n"))
}

fn inject_http_proxy_auth(raw_headers: &[u8], cfg: &ProxyConfig) -> Vec<u8> {
    let Some(auth) = proxy_auth_header(cfg) else {
        return raw_headers.to_vec();
    };
    if raw_headers.len() >= 4 && raw_headers.ends_with(b"\r\n\r\n") {
        let mut out = Vec::with_capacity(raw_headers.len() + auth.len());
        out.extend_from_slice(&raw_headers[..raw_headers.len() - 2]);
        out.extend_from_slice(auth.as_bytes());
        out.extend_from_slice(b"\r\n");
        out
    } else {
        raw_headers.to_vec()
    }
}

/// Establish a TCP tunnel to `(target_host, target_port)` via the configured upstream proxy.
async fn dial_upstream_target(cfg: &ProxyConfig, target_host: &str, target_port: u16) -> Result<TcpStream> {
    if cfg.scheme == "socks5" {
        dial_socks5(cfg, target_host, target_port).await
    } else {
        dial_http_connect(cfg, target_host, target_port).await
    }
}

async fn dial_http_connect(cfg: &ProxyConfig, host: &str, port: u16) -> Result<TcpStream> {
    let mut stream = TcpStream::connect((cfg.host.as_str(), cfg.port))
        .await
        .with_context(|| format!("无法连接上游 HTTP 代理 {}:{}", cfg.host, cfg.port))?;
    let _ = stream.set_nodelay(true);

    let mut req = format!("CONNECT {host}:{port} HTTP/1.1\r\nHost: {host}:{port}\r\n");
    if let Some(auth) = proxy_auth_header(cfg) {
        req.push_str(&auth);
    }
    req.push_str("\r\n");
    stream.write_all(req.as_bytes()).await?;

    let (hdr, _) = read_http_headers(&mut stream).await?;
    let first = String::from_utf8_lossy(&hdr);
    let status_line = first.lines().next().unwrap_or("");
    if !status_line.contains(" 200") {
        bail!("上游 HTTP 代理拒绝连接: {status_line}");
    }
    Ok(stream)
}

async fn dial_socks5(cfg: &ProxyConfig, host: &str, port: u16) -> Result<TcpStream> {
    let mut stream = TcpStream::connect((cfg.host.as_str(), cfg.port))
        .await
        .with_context(|| format!("无法连接上游 SOCKS5 代理 {}:{}", cfg.host, cfg.port))?;
    let _ = stream.set_nodelay(true);

    // 1. Method negotiation
    let has_auth = !cfg.username.is_empty();
    if has_auth {
        stream.write_all(&[0x05, 0x02, 0x00, 0x02]).await?;
    } else {
        stream.write_all(&[0x05, 0x01, 0x00]).await?;
    }
    let mut method_resp = [0u8; 2];
    stream.read_exact(&mut method_resp).await?;
    if method_resp[0] != 0x05 {
        bail!("上游不是有效的 SOCKS5 代理");
    }
    match method_resp[1] {
        0x00 => {}
        0x02 => {
            if !has_auth {
                bail!("SOCKS5 代理需要用户名和密码");
            }
            let u = cfg.username.as_bytes();
            let p = cfg.password.as_bytes();
            if u.len() > 255 || p.len() > 255 {
                bail!("SOCKS5 账号或密码过长");
            }
            let mut auth = Vec::with_capacity(3 + u.len() + p.len());
            auth.push(0x01);
            auth.push(u.len() as u8);
            auth.extend_from_slice(u);
            auth.push(p.len() as u8);
            auth.extend_from_slice(p);
            stream.write_all(&auth).await?;

            let mut auth_resp = [0u8; 2];
            stream.read_exact(&mut auth_resp).await?;
            if auth_resp[1] != 0x00 {
                bail!("SOCKS5 用户名或密码认证失败");
            }
        }
        0xff => bail!("SOCKS5 代理不支持当前认证方式"),
        other => bail!("不支持的 SOCKS5 认证方式: {other}"),
    }

    // 2. CONNECT request (domain name ATYP=0x03 so remote resolves DNS)
    let hb = host.as_bytes();
    if hb.len() > 255 {
        bail!("目标域名过长");
    }
    let mut req = Vec::with_capacity(7 + hb.len());
    req.extend_from_slice(&[0x05, 0x01, 0x00, 0x03, hb.len() as u8]);
    req.extend_from_slice(hb);
    req.extend_from_slice(&port.to_be_bytes());
    stream.write_all(&req).await?;

    let mut head = [0u8; 4];
    stream.read_exact(&mut head).await?;
    if head[0] != 0x05 || head[1] != 0x00 {
        bail!("SOCKS5 连接目标失败 (code={})", head[1]);
    }
    match head[3] {
        0x01 => {
            let mut skip = [0u8; 6];
            stream.read_exact(&mut skip).await?;
        }
        0x03 => {
            let len = stream.read_u8().await? as usize;
            let mut skip = vec![0u8; len + 2];
            stream.read_exact(&mut skip).await?;
        }
        0x04 => {
            let mut skip = [0u8; 18];
            stream.read_exact(&mut skip).await?;
        }
        other => bail!("未知 SOCKS5 地址类型: {other}"),
    }
    Ok(stream)
}

fn split_host_port(s: &str, default_port: u16) -> Result<(String, u16)> {
    let s = s.trim();
    if s.starts_with('[') {
        if let Some(end) = s.find(']') {
            let host = &s[1..end];
            let rest = &s[end + 1..];
            let port = rest
                .strip_prefix(':')
                .and_then(|p| p.parse().ok())
                .unwrap_or(default_port);
            return Ok((host.to_string(), port));
        }
    }
    if let Some((h, p)) = s.rsplit_once(':') {
        if let Ok(port) = p.parse::<u16>() {
            return Ok((h.to_string(), port));
        }
    }
    if s.is_empty() {
        bail!("目标主机为空");
    }
    Ok((s.to_string(), default_port))
}

fn parse_http_target(target: &str, header_str: &str) -> Result<(String, u16, String)> {
    if let Some(rest) = target.strip_prefix("http://") {
        let (authority, path) = match rest.find('/') {
            Some(i) => (&rest[..i], rest[i..].to_string()),
            None => (rest, "/".to_string()),
        };
        let (h, p) = split_host_port(authority, 80)?;
        return Ok((h, p, path));
    }
    // Relative target: fall back to Host header
    let host_hdr = header_str
        .lines()
        .find_map(|l| {
            let (k, v) = l.split_once(':')?;
            if k.trim().eq_ignore_ascii_case("host") {
                Some(v.trim())
            } else {
                None
            }
        })
        .ok_or_else(|| anyhow!("HTTP 请求缺少 Host 头"))?;
    let (h, p) = split_host_port(host_hdr, 80)?;
    Ok((h, p, target.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_forces_bridge_for_socks5_and_auth() {
        let c1 = ProxyConfig {
            scheme: "socks5".into(),
            host: "1.2.3.4".into(),
            port: 1080,
            username: "".into(),
            password: "".into(),
            mode: "direct".into(),
        }
        .normalized()
        .unwrap();
        assert_eq!(c1.mode, "bridge");

        let c2 = ProxyConfig {
            scheme: "http".into(),
            host: "1.2.3.4".into(),
            port: 8080,
            username: "u".into(),
            password: "p".into(),
            mode: "direct".into(),
        }
        .normalized()
        .unwrap();
        assert_eq!(c2.mode, "bridge");

        let c3 = ProxyConfig {
            scheme: "http".into(),
            host: "1.2.3.4".into(),
            port: 8080,
            username: "".into(),
            password: "".into(),
            mode: "direct".into(),
        }
        .normalized()
        .unwrap();
        assert_eq!(c3.mode, "direct");
    }

    #[test]
    fn host_port_and_http_target_parse() {
        assert_eq!(split_host_port("example.com:443", 80).unwrap(), ("example.com".into(), 443));
        let (h, p, path) = parse_http_target("http://ip.sb:8080/ip?a=1", "").unwrap();
        assert_eq!((h, p, path), ("ip.sb".into(), 8080, "/ip?a=1".into()));
    }
}
