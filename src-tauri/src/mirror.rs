//! Mirroring sessions built on top of the bundled scrcpy-server (v5.x).
//!
//! For each device we keep a persistent [`Hub`] (a broadcast channel + cached
//! stream headers) so the UI can subscribe once and keep receiving video even
//! when the underlying session is restarted with a different quality profile
//! (thumbnail wall <-> high quality main window).

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use anyhow::{anyhow, bail, Context, Result};
use bytes::{Bytes, BytesMut};
use serde::{Deserialize, Serialize};
use serde_json::json;
use tauri::{AppHandle, Emitter};
use tokio::io::{AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;
use tokio::process::Child;
use tokio::sync::{broadcast, mpsc};
use tokio::task::JoinHandle;

use crate::adb::Adb;
use crate::control;

pub const SERVER_VERSION: &str = "5.0.1";
pub const DEVICE_SERVER_PATH: &str = "/data/local/tmp/mirrorhub-server.jar";

const PACKET_FLAG_SESSION: u64 = 1 << 63;
const PACKET_FLAG_CONFIG: u64 = 1 << 62;

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Profile {
    Thumb,
    Main,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Quality {
    pub max_size: u32,
    pub bit_rate: u32,
    pub max_fps: u32,
}

impl Quality {
    pub fn default_for(p: Profile) -> Self {
        match p {
            Profile::Thumb => Quality { max_size: 720, bit_rate: 2_500_000, max_fps: 25 },
            Profile::Main => Quality { max_size: 1920, bit_rate: 10_000_000, max_fps: 60 },
        }
    }
}

#[derive(Clone, Debug)]
pub enum HubMsg {
    /// New stream started with the given codec name ("h264" / "h265" / "av1").
    Codec(String),
    /// Raw scrcpy packet: 12-byte header + payload (session packets have no payload).
    Packet(Bytes),
    /// Stream ended (reason).
    Ended(String),
}

#[derive(Default)]
pub struct HubCache {
    pub codec: Option<String>,
    pub session: Option<Bytes>,
    pub config: Option<Bytes>,
    pub width: u32,
    pub height: u32,
    pub device_name: String,
}

pub struct Hub {
    pub tx: broadcast::Sender<HubMsg>,
    pub cache: Mutex<HubCache>,
}

impl Hub {
    fn new() -> Self {
        let (tx, _) = broadcast::channel(512);
        Self { tx, cache: Mutex::new(HubCache::default()) }
    }

    fn publish(&self, msg: HubMsg) {
        let _ = self.tx.send(msg);
    }

    /// Messages that a late subscriber needs to start decoding.
    pub fn replay(&self) -> Vec<HubMsg> {
        let c = self.cache.lock().unwrap();
        let mut v = Vec::new();
        if let Some(codec) = &c.codec {
            v.push(HubMsg::Codec(codec.clone()));
            if let Some(s) = &c.session {
                v.push(HubMsg::Packet(s.clone()));
            }
            if let Some(cfg) = &c.config {
                v.push(HubMsg::Packet(cfg.clone()));
            }
        }
        v
    }
}

pub struct Session {
    pub id: u64,
    pub profile: Profile,
    pub port: u16,
    pub control_tx: mpsc::UnboundedSender<Vec<u8>>,
    tasks: Mutex<Vec<JoinHandle<()>>>,
    child: Mutex<Option<Child>>,
}

impl Session {
    fn shutdown(&self) {
        for t in self.tasks.lock().unwrap().drain(..) {
            t.abort();
        }
        if let Some(mut c) = self.child.lock().unwrap().take() {
            let _ = c.start_kill();
        }
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        self.shutdown();
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MirrorStateEvent {
    pub serial: String,
    /// starting | running | ended | error
    pub state: String,
    pub profile: Option<Profile>,
    pub message: Option<String>,
    pub width: u32,
    pub height: u32,
}

pub struct MirrorManager {
    adb: Adb,
    server_file: PathBuf,
    app: AppHandle,
    hubs: Mutex<HashMap<String, Arc<Hub>>>,
    sessions: Mutex<HashMap<String, Arc<Session>>>,
    start_locks: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    next_id: AtomicU64,
    clip_seq: AtomicU64,
}

impl MirrorManager {
    pub fn new(adb: Adb, server_file: PathBuf, app: AppHandle) -> Arc<Self> {
        Arc::new(Self {
            adb,
            server_file,
            app,
            hubs: Mutex::new(HashMap::new()),
            sessions: Mutex::new(HashMap::new()),
            start_locks: Mutex::new(HashMap::new()),
            next_id: AtomicU64::new(1),
            clip_seq: AtomicU64::new(1),
        })
    }

    pub fn hub(&self, serial: &str) -> Arc<Hub> {
        self.hubs
            .lock()
            .unwrap()
            .entry(serial.to_string())
            .or_insert_with(|| Arc::new(Hub::new()))
            .clone()
    }

    pub fn session(&self, serial: &str) -> Option<Arc<Session>> {
        self.sessions.lock().unwrap().get(serial).cloned()
    }

    pub fn running(&self) -> Vec<(String, Profile)> {
        self.sessions
            .lock()
            .unwrap()
            .iter()
            .map(|(k, v)| (k.clone(), v.profile))
            .collect()
    }

    /// Current video frame size (needed for positional control events).
    pub fn video_size(&self, serial: &str) -> Option<(u32, u32)> {
        let hubs = self.hubs.lock().unwrap();
        let hub = hubs.get(serial)?;
        let c = hub.cache.lock().unwrap();
        if c.width > 0 && c.height > 0 {
            Some((c.width, c.height))
        } else {
            None
        }
    }

    /// Send a raw control message. Returns false if no session is running.
    pub fn send(&self, serial: &str, msg: Vec<u8>) -> bool {
        match self.session(serial) {
            Some(s) => s.control_tx.send(msg).is_ok(),
            None => false,
        }
    }

    pub fn next_clipboard_seq(&self) -> u64 {
        self.clip_seq.fetch_add(1, Ordering::Relaxed)
    }

    fn emit_state(&self, serial: &str, state: &str, profile: Option<Profile>, message: Option<String>) {
        let (width, height) = self.video_size(serial).unwrap_or((0, 0));
        let _ = self.app.emit(
            "mirror-state",
            MirrorStateEvent {
                serial: serial.to_string(),
                state: state.to_string(),
                profile,
                message,
                width,
                height,
            },
        );
    }

    fn start_lock(&self, serial: &str) -> Arc<tokio::sync::Mutex<()>> {
        self.start_locks
            .lock()
            .unwrap()
            .entry(serial.to_string())
            .or_default()
            .clone()
    }

    /// Stop the session of a device (if any).
    pub async fn stop(&self, serial: &str) {
        let lock = self.start_lock(serial);
        let _g = lock.lock().await;
        self.stop_inner(serial, true).await;
    }

    async fn stop_inner(&self, serial: &str, notify: bool) {
        let removed = self.sessions.lock().unwrap().remove(serial);
        if let Some(s) = removed {
            s.shutdown();
            let port = s.port;
            let adb = self.adb.clone();
            let serial2 = serial.to_string();
            tokio::spawn(async move {
                let _ = adb
                    .run(Some(&serial2), &["forward", "--remove", &format!("tcp:{port}")])
                    .await;
            });
            if notify {
                self.hub(serial).publish(HubMsg::Ended("stopped".into()));
                self.emit_state(serial, "ended", Some(s.profile), Some("stopped".into()));
            }
        }
    }

    pub async fn stop_all(&self) {
        let serials: Vec<String> = self.sessions.lock().unwrap().keys().cloned().collect();
        for s in serials {
            self.stop(&s).await;
        }
    }

    /// Start (or restart) mirroring of a device with the given profile.
    pub async fn start(self: &Arc<Self>, serial: &str, profile: Profile, q: Quality) -> Result<()> {
        let lock = self.start_lock(serial);
        let _g = lock.lock().await;
        // A profile switch is seamless for subscribers: no "ended" notification.
        self.stop_inner(serial, false).await;
        self.emit_state(serial, "starting", Some(profile), None);
        match self.start_inner(serial, profile, &q).await {
            Ok(()) => {
                self.emit_state(serial, "running", Some(profile), None);
                Ok(())
            }
            Err(e) => {
                let msg = format!("{e:#}");
                self.hub(serial).publish(HubMsg::Ended(msg.clone()));
                self.emit_state(serial, "error", Some(profile), Some(msg));
                Err(e)
            }
        }
    }

    async fn ensure_server(&self, serial: &str) -> Result<()> {
        let local_len = std::fs::metadata(&self.server_file)
            .with_context(|| format!("找不到 scrcpy-server: {}", self.server_file.display()))?
            .len();
        let remote = self
            .adb
            .shell(serial, &format!("stat -c %s {DEVICE_SERVER_PATH} 2>/dev/null"))
            .await
            .unwrap_or_default();
        if remote.trim().parse::<u64>().ok() == Some(local_len) {
            return Ok(());
        }
        let local = self.server_file.to_string_lossy().to_string();
        self.adb
            .run_timeout(Some(serial), &["push", local.as_str(), DEVICE_SERVER_PATH], Duration::from_secs(60))
            .await
            .context("推送 scrcpy-server 失败")?;
        Ok(())
    }

    async fn start_inner(self: &Arc<Self>, serial: &str, profile: Profile, q: &Quality) -> Result<()> {
        self.ensure_server(serial).await?;

        let scid: u32 = rand::random::<u32>() & 0x7fff_ffff;
        let socket_name = format!("scrcpy_{scid:08x}");
        let out = self
            .adb
            .run(Some(serial), &["forward", "tcp:0", &format!("localabstract:{socket_name}")])
            .await
            .context("adb forward 失败")?;
        let port: u16 = out
            .trim()
            .lines()
            .last()
            .unwrap_or("")
            .trim()
            .parse()
            .map_err(|_| anyhow!("无法解析 forward 端口: {out}"))?;

        let result = self.connect_session(serial, profile, q, scid, port).await;
        if result.is_err() {
            let _ = self.adb.run(Some(serial), &["forward", "--remove", &format!("tcp:{port}")]).await;
        }
        result
    }

    async fn connect_session(
        self: &Arc<Self>,
        serial: &str,
        profile: Profile,
        q: &Quality,
        scid: u32,
        port: u16,
    ) -> Result<()> {
        let server_cmd = format!(
            "CLASSPATH={DEVICE_SERVER_PATH} app_process / com.genymobile.scrcpy.Server {SERVER_VERSION} \
             scid={scid:08x} log_level=warn tunnel_forward=true audio=false control=true \
             video_codec=h264 max_size={} video_bit_rate={} max_fps={} \
             clipboard_autosync={} cleanup=true power_on=true",
            q.max_size,
            q.bit_rate,
            q.max_fps,
            profile == Profile::Main
        );
        let mut cmd = self.adb.command_for(Some(serial));
        cmd.arg("shell").arg(server_cmd);
        let mut child = cmd.spawn().context("无法启动 adb shell")?;

        // Collect server output (for error reporting) without blocking the pipe.
        let log_buf = Arc::new(Mutex::new(String::new()));
        let mut tasks: Vec<JoinHandle<()>> = Vec::new();
        for pipe in [
            child.stdout.take().map(|s| Box::new(s) as Box<dyn tokio::io::AsyncRead + Send + Unpin>),
            child.stderr.take().map(|s| Box::new(s) as Box<dyn tokio::io::AsyncRead + Send + Unpin>),
        ]
        .into_iter()
        .flatten()
        {
            let buf = log_buf.clone();
            tasks.push(tokio::spawn(async move {
                use tokio::io::AsyncBufReadExt;
                let mut lines = BufReader::new(pipe).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    log::debug!("[server] {line}");
                    let mut b = buf.lock().unwrap();
                    if b.len() < 4096 {
                        b.push_str(&line);
                        b.push('\n');
                    }
                }
            }));
        }

        // Connect the video socket. With a forward tunnel the TCP connection may
        // succeed before the server listens, so wait for the dummy byte.
        let mut video: Option<TcpStream> = None;
        for _ in 0..100 {
            if let Ok(Some(status)) = child.try_wait() {
                let log = log_buf.lock().unwrap().clone();
                for t in &tasks {
                    t.abort();
                }
                bail!("scrcpy-server 已退出 ({status}): {log}");
            }
            if let Ok(mut s) = TcpStream::connect(("127.0.0.1", port)).await {
                let mut b = [0u8; 1];
                if let Ok(Ok(1)) = tokio::time::timeout(Duration::from_millis(1500), s.read(&mut b)).await {
                    video = Some(s);
                    break;
                }
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        let Some(video) = video else {
            for t in &tasks {
                t.abort();
            }
            let log = log_buf.lock().unwrap().clone();
            bail!("连接 scrcpy-server 超时 {log}");
        };
        let control_sock = TcpStream::connect(("127.0.0.1", port))
            .await
            .context("连接控制通道失败")?;
        let _ = video.set_nodelay(true);
        let _ = control_sock.set_nodelay(true);

        let mut video = BufReader::with_capacity(256 * 1024, video);
        let mut meta = [0u8; 64];
        video.read_exact(&mut meta).await.context("读取设备信息失败")?;
        let device_name = String::from_utf8_lossy(&meta)
            .trim_end_matches('\0')
            .to_string();
        let codec_id = video.read_u32().await.context("读取编码信息失败")?;
        let codec = match codec_id {
            0x6832_3634 => "h264",
            0x6832_3635 => "h265",
            0x0061_7631 => "av1",
            0 => bail!("设备禁用了视频流"),
            1 => bail!("视频编码器配置错误"),
            other => bail!("未知编码: {other:#x}"),
        };

        let hub = self.hub(serial);
        {
            let mut c = hub.cache.lock().unwrap();
            c.codec = Some(codec.to_string());
            c.session = None;
            c.config = None;
            c.width = 0;
            c.height = 0;
            c.device_name = device_name;
        }
        hub.publish(HubMsg::Codec(codec.to_string()));

        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (control_tx, mut control_rx) = mpsc::unbounded_channel::<Vec<u8>>();
        let (ctrl_read, mut ctrl_write) = control_sock.into_split();

        // Video reader
        {
            let mgr = self.clone();
            let hub = hub.clone();
            let serial = serial.to_string();
            tasks.push(tokio::spawn(async move {
                let reason = match read_video(&mut video, &hub).await {
                    Ok(()) => "eof".to_string(),
                    Err(e) => format!("{e:#}"),
                };
                mgr.on_session_ended(&serial, id, reason).await;
            }));
        }
        // Control writer
        tasks.push(tokio::spawn(async move {
            while let Some(msg) = control_rx.recv().await {
                if ctrl_write.write_all(&msg).await.is_err() {
                    break;
                }
            }
        }));
        // Device messages (clipboard)
        {
            let app = self.app.clone();
            let serial = serial.to_string();
            tasks.push(tokio::spawn(async move {
                let _ = read_device_messages(ctrl_read, &app, &serial).await;
            }));
        }

        let session = Arc::new(Session {
            id,
            profile,
            port,
            control_tx,
            tasks: Mutex::new(tasks),
            child: Mutex::new(Some(child)),
        });
        self.sessions.lock().unwrap().insert(serial.to_string(), session);
        Ok(())
    }

    async fn on_session_ended(&self, serial: &str, id: u64, reason: String) {
        let removed = {
            let mut s = self.sessions.lock().unwrap();
            match s.get(serial) {
                Some(cur) if cur.id == id => s.remove(serial),
                _ => None,
            }
        };
        if let Some(sess) = removed {
            let profile = sess.profile;
            let port = sess.port;
            self.hub(serial).publish(HubMsg::Ended(reason.clone()));
            self.emit_state(serial, "ended", Some(profile), Some(reason));
            let adb = self.adb.clone();
            let serial2 = serial.to_string();
            tokio::spawn(async move {
                let _ = adb
                    .run(Some(&serial2), &["forward", "--remove", &format!("tcp:{port}")])
                    .await;
            });
            // Must be last: this aborts the calling task (the video reader) too.
            sess.shutdown();
        }
    }
}

async fn read_video(video: &mut BufReader<TcpStream>, hub: &Hub) -> Result<()> {
    let mut header = [0u8; 12];
    loop {
        video.read_exact(&mut header).await?;
        let pts_flags = u64::from_be_bytes(header[0..8].try_into().unwrap());
        if pts_flags & PACKET_FLAG_SESSION != 0 {
            let w = u32::from_be_bytes(header[4..8].try_into().unwrap());
            let h = u32::from_be_bytes(header[8..12].try_into().unwrap());
            let pkt = Bytes::copy_from_slice(&header);
            {
                let mut c = hub.cache.lock().unwrap();
                c.width = w;
                c.height = h;
                c.session = Some(pkt.clone());
                c.config = None;
            }
            hub.publish(HubMsg::Packet(pkt));
            continue;
        }
        let len = u32::from_be_bytes(header[8..12].try_into().unwrap()) as usize;
        if len > 32 * 1024 * 1024 {
            bail!("非法数据包长度 {len}");
        }
        let mut buf = BytesMut::with_capacity(12 + len);
        buf.extend_from_slice(&header);
        buf.resize(12 + len, 0);
        video.read_exact(&mut buf[12..]).await?;
        let pkt = buf.freeze();
        if pts_flags & PACKET_FLAG_CONFIG != 0 {
            hub.cache.lock().unwrap().config = Some(pkt.clone());
        }
        hub.publish(HubMsg::Packet(pkt));
    }
}

async fn read_device_messages(
    sock: tokio::net::tcp::OwnedReadHalf,
    app: &AppHandle,
    serial: &str,
) -> Result<()> {
    let mut r = BufReader::new(sock);
    loop {
        let t = r.read_u8().await?;
        match t {
            0 => {
                let len = r.read_u32().await? as usize;
                if len > 1 << 20 {
                    bail!("clipboard too large");
                }
                let mut buf = vec![0u8; len];
                r.read_exact(&mut buf).await?;
                let text = String::from_utf8_lossy(&buf).to_string();
                let _ = app.emit("device-clipboard", json!({ "serial": serial, "text": text }));
            }
            1 => {
                let _seq = r.read_u64().await?;
            }
            2 => {
                let _id = r.read_u16().await?;
                let len = r.read_u16().await? as usize;
                let mut buf = vec![0u8; len];
                r.read_exact(&mut buf).await?;
            }
            other => bail!("unknown device message {other}"),
        }
    }
}

/// Helper used by the API: request a fresh key frame.
pub fn reset_video_msg() -> Vec<u8> {
    control::simple(control::TYPE_RESET_VIDEO)
}
