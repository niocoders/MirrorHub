//! Multi-node Cluster Hub + Outbound Agent Connector + Remote Stream Tunneling.
//!
//! Architecture:
//!   - Every MirrorHub instance has a unique `clusterId` + `clusterName`, and every attached
//!     Android device has a stable logical `deviceId` (customizable, defaulting to `hardwareSerial`).
//!   - In `hub` mode (default): this instance serves the B/S Web Admin Console (`/admin`),
//!     REST/WS cluster APIs (`/api/clusters`, `/api/dispatch`, `/api/stream/{clusterId}/{deviceId}`),
//!     and accepts inbound Worker Node WebSocket tunnels on `/cluster/agent`.
//!   - In `agent` mode: this instance connects outbound over WebSocket to a remote Hub
//!     (either another MirrorHub Desktop in `hub` mode or the standalone cloud `server/hub.mjs`),
//!     pushes live device snapshots, executes remote RPC commands, and tunnels raw H.264 video frames
//!     for zero-latency remote browser viewing & control.

use std::collections::{HashMap, HashSet};
use std::net::UdpSocket;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::{anyhow, bail, Result};
use axum::extract::ws::{Message as AxumMsg, WebSocket};
use bytes::{BufMut, Bytes, BytesMut};
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::Emitter;
use tokio::sync::{broadcast, mpsc, oneshot, watch};
use tokio_tungstenite::tungstenite::Message as TungMsg;

use crate::api;
use crate::devices::DeviceInfo;
use crate::mirror::{self, HubMsg, Profile, Quality};
use crate::store::Store;
use crate::AppState;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClusterConfig {
    pub cluster_id: String,
    pub cluster_name: String,
    /// "hub" | "agent"
    pub mode: String,
    /// When true, Axum binds 0.0.0.0 so LAN/WAN browsers & worker nodes can reach `/admin` and `/cluster/agent`.
    pub remote_enabled: bool,
    pub listen_port: u16,
    pub admin_token: String,
    /// Target Hub WebSocket URL when `mode == "agent"`, e.g. `ws://192.168.1.10:22221/cluster/agent`
    pub hub_url: String,
    pub hub_token: String,
}

impl ClusterConfig {
    pub fn generate_default() -> Self {
        let short_id = format!("cluster-{:04x}", rand::random::<u16>());
        let token = format!(
            "mh_{:08x}{:08x}",
            rand::random::<u32>(),
            rand::random::<u32>()
        );
        let host = std::env::var("COMPUTERNAME")
            .or_else(|_| std::env::var("HOSTNAME"))
            .unwrap_or_else(|_| "MirrorHub-Node".to_string());
        Self {
            cluster_id: short_id,
            cluster_name: host,
            mode: "hub".to_string(),
            remote_enabled: false,
            listen_port: crate::ws::DEFAULT_WS_PORT,
            admin_token: token,
            hub_url: String::new(),
            hub_token: String::new(),
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClusterDeviceInfo {
    pub cluster_id: String,
    pub cluster_name: String,
    pub device_id: String,
    pub serial: String,
    pub hardware_serial: String,
    pub name: String,
    pub model: String,
    pub brand: String,
    pub android: String,
    pub sdk: u32,
    pub transport: String,
    pub state: String,
    pub battery: i32,
    pub wlan_ip: String,
    pub dual_connected: bool,
    pub mirroring: Option<String>,
    pub groups: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClusterNodeSnapshot {
    pub cluster_id: String,
    pub cluster_name: String,
    pub is_local: bool,
    pub online: bool,
    pub remote_addr: String,
    pub connected_at: String,
    pub device_count: usize,
    pub online_count: usize,
    pub mirroring_count: usize,
    pub devices: Vec<ClusterDeviceInfo>,
}

#[derive(Clone, Debug, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct AgentLinkStatus {
    pub active: bool,
    pub connected: bool,
    pub hub_url: String,
    pub last_error: String,
    pub connected_at: String,
}

#[derive(Clone, Debug)]
pub enum StreamFrame {
    Meta(String),
    Packet(Bytes),
}

enum AgentOutMsg {
    Text(String),
}

pub struct RemoteAgent {
    cluster_id: String,
    cluster_name: String,
    remote_addr: String,
    connected_at: String,
    last_seen: Instant,
    devices: Vec<ClusterDeviceInfo>,
    tx: mpsc::UnboundedSender<AgentOutMsg>,
    pending_rpc: Arc<Mutex<HashMap<String, oneshot::Sender<std::result::Result<Value, String>>>>>,
    streams: Arc<Mutex<HashMap<String, broadcast::Sender<StreamFrame>>>>,
}

pub struct ClusterManager {
    config: Mutex<ClusterConfig>,
    agents: Mutex<HashMap<String, Arc<Mutex<RemoteAgent>>>>,
    agent_status: Mutex<AgentLinkStatus>,
    agent_stop: Mutex<Option<watch::Sender<bool>>>,
    server_stop: Mutex<Option<oneshot::Sender<()>>>,
}

impl ClusterManager {
    pub fn new(store: &Store) -> Arc<Self> {
        let raw = store.get("clusterConfig");
        let cfg = if raw.is_object() {
            serde_json::from_value::<ClusterConfig>(raw).unwrap_or_else(|_| {
                let d = ClusterConfig::generate_default();
                let _ = store.set("clusterConfig", serde_json::to_value(&d).unwrap_or_default());
                d
            })
        } else {
            let d = ClusterConfig::generate_default();
            let _ = store.set("clusterConfig", serde_json::to_value(&d).unwrap_or_default());
            d
        };

        Arc::new(Self {
            config: Mutex::new(cfg),
            agents: Mutex::new(HashMap::new()),
            agent_status: Mutex::new(AgentLinkStatus::default()),
            agent_stop: Mutex::new(None),
            server_stop: Mutex::new(None),
        })
    }

    pub fn config(&self) -> ClusterConfig {
        self.config.lock().unwrap().clone()
    }

    pub fn set_config(&self, store: &Store, mut next: ClusterConfig) -> Result<ClusterConfig> {
        next.cluster_id = next.cluster_id.trim().to_string();
        if next.cluster_id.is_empty() {
            bail!("集群 ID 不能为空");
        }
        if next.cluster_name.trim().is_empty() {
            next.cluster_name = next.cluster_id.clone();
        }
        if next.mode != "hub" && next.mode != "agent" {
            next.mode = "hub".to_string();
        }
        if next.listen_port == 0 {
            next.listen_port = crate::ws::DEFAULT_WS_PORT;
        }
        if next.admin_token.trim().is_empty() {
            next.admin_token = format!(
                "mh_{:08x}{:08x}",
                rand::random::<u32>(),
                rand::random::<u32>()
            );
        }
        store.set("clusterConfig", serde_json::to_value(&next)?)?;
        *self.config.lock().unwrap() = next.clone();
        Ok(next)
    }

    pub fn verify_token(&self, token: &str) -> bool {
        let cfg = self.config.lock().unwrap();
        !cfg.admin_token.is_empty() && token == cfg.admin_token
    }

    pub fn set_server_stop(&self, stop_tx: oneshot::Sender<()>) {
        if let Some(old) = self.server_stop.lock().unwrap().replace(stop_tx) {
            let _ = old.send(());
        }
    }

    pub fn agent_status(&self) -> AgentLinkStatus {
        self.agent_status.lock().unwrap().clone()
    }

    /// Build enriched device list for the local node (with `clusterId`, logical `deviceId`, alias, groups, mirror state).
    pub fn local_devices(&self, st: &Arc<AppState>) -> Vec<ClusterDeviceInfo> {
        let cfg = self.config();
        let snapshot = st.registry.snapshot();
        let running: HashMap<String, Profile> = st.mirror.running().into_iter().collect();
        let aliases = st.store.get("aliases");
        let device_ids = st.store.get("deviceIds");
        let groups = st.store.get("groups");
        let device_order = st.store.get("deviceOrder");

        let mut list: Vec<ClusterDeviceInfo> = snapshot
            .into_iter()
            .map(|d| {
                let hw = if d.hardware_serial.is_empty() {
                    d.serial.clone()
                } else {
                    d.hardware_serial.clone()
                };
                let device_id = lookup_str_map(&device_ids, &d, &hw).unwrap_or_else(|| hw.clone());
                let name = lookup_str_map(&aliases, &d, &hw)
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| {
                        if d.model.is_empty() {
                            d.serial.clone()
                        } else {
                            d.model.clone()
                        }
                    });
                let grp_names = matching_group_names(&groups, &d, &hw);
                let props = d.props.unwrap_or_default();
                let mirror_str = running.get(&d.serial).map(|p| match p {
                    Profile::Main => "main".to_string(),
                    Profile::Thumb => "thumb".to_string(),
                });

                ClusterDeviceInfo {
                    cluster_id: cfg.cluster_id.clone(),
                    cluster_name: cfg.cluster_name.clone(),
                    device_id,
                    serial: d.serial,
                    hardware_serial: hw,
                    name,
                    model: d.model,
                    brand: props.brand,
                    android: props.android,
                    sdk: props.sdk,
                    transport: d.transport,
                    state: d.state,
                    battery: props.battery,
                    wlan_ip: props.wlan_ip,
                    dual_connected: d.dual_connected,
                    mirroring: mirror_str,
                    groups: grp_names,
                }
            })
            .collect();

        // Respect saved custom deviceOrder when present
        if let Some(arr) = device_order.as_array() {
            let order: Vec<String> = arr
                .iter()
                .filter_map(|v| v.as_str().map(String::from))
                .collect();
            if !order.is_empty() {
                list.sort_by_key(|d| {
                    order
                        .iter()
                        .position(|k| *k == d.hardware_serial || *k == d.serial || *k == d.device_id)
                        .unwrap_or(usize::MAX)
                });
            }
        }

        list
    }

    /// Snapshot of local node + all connected remote Agent nodes.
    pub fn clusters_snapshot(&self, st: &Arc<AppState>) -> Vec<ClusterNodeSnapshot> {
        let cfg = self.config();
        let local_devs = self.local_devices(st);
        let local_online = local_devs.iter().filter(|d| d.state == "device").count();
        let local_mirroring = local_devs.iter().filter(|d| d.mirroring.is_some()).count();

        let mut out = vec![ClusterNodeSnapshot {
            cluster_id: cfg.cluster_id.clone(),
            cluster_name: cfg.cluster_name.clone(),
            is_local: true,
            online: true,
            remote_addr: if cfg.remote_enabled {
                format!("{}:{}", local_lan_ip().unwrap_or_else(|| "127.0.0.1".into()), cfg.listen_port)
            } else {
                format!("127.0.0.1:{}", cfg.listen_port)
            },
            connected_at: "local".to_string(),
            device_count: local_devs.len(),
            online_count: local_online,
            mirroring_count: local_mirroring,
            devices: local_devs,
        }];

        let agents_guard = self.agents.lock().unwrap();
        let mut remote_nodes: Vec<ClusterNodeSnapshot> = agents_guard
            .values()
            .map(|a| {
                let ag = a.lock().unwrap();
                let online_count = ag.devices.iter().filter(|d| d.state == "device").count();
                let mirroring_count = ag.devices.iter().filter(|d| d.mirroring.is_some()).count();
                ClusterNodeSnapshot {
                    cluster_id: ag.cluster_id.clone(),
                    cluster_name: ag.cluster_name.clone(),
                    is_local: false,
                    online: ag.last_seen.elapsed() < Duration::from_secs(30),
                    remote_addr: ag.remote_addr.clone(),
                    connected_at: ag.connected_at.clone(),
                    device_count: ag.devices.len(),
                    online_count,
                    mirroring_count,
                    devices: ag.devices.clone(),
                }
            })
            .collect();
        remote_nodes.sort_by(|a, b| a.cluster_id.cmp(&b.cluster_id));
        out.extend(remote_nodes);
        out
    }

    /// Translate logical `deviceId` / `hardwareSerial` in a request to local active ADB `serial`(s).
    pub fn resolve_local_request(&self, st: &Arc<AppState>, mut req: Value) -> Value {
        let local_devs = self.local_devices(st);
        let map_one = |id: &str| -> String {
            if let Some(found) = local_devs.iter().find(|d| {
                d.device_id == id || d.hardware_serial == id || d.serial == id
            }) {
                return found.serial.clone();
            }
            id.to_string()
        };

        if let Some(obj) = req.as_object_mut() {
            if let Some(did) = obj.remove("deviceId").and_then(|v| v.as_str().map(String::from)) {
                if !obj.contains_key("devices") {
                    obj.insert("devices".into(), json!([map_one(&did)]));
                }
            }
            if let Some(devs) = obj.get("devices").cloned() {
                match devs {
                    Value::Array(arr) => {
                        let mapped: Vec<Value> = arr
                            .iter()
                            .filter_map(|v| v.as_str().map(|s| json!(map_one(s))))
                            .collect();
                        obj.insert("devices".into(), Value::Array(mapped));
                    }
                    Value::String(s)
                        if !s.eq_ignore_ascii_case("all") && !s.starts_with("group:") =>
                    {
                        let mapped: Vec<String> = s
                            .split(',')
                            .map(|x| map_one(x.trim()))
                            .filter(|x| !x.is_empty())
                            .collect();
                        obj.insert("devices".into(), json!(mapped));
                    }
                    _ => {}
                }
            }
        }
        req
    }

    /// Dispatch a command to local node, a specific remote `clusterId`, or `"*"` (all clusters).
    pub async fn dispatch_cluster(&self, st: &Arc<AppState>, mut req: Value) -> Result<Value> {
        let local_id = self.config().cluster_id;
        let target_cluster = req
            .as_object_mut()
            .and_then(|o| o.remove("clusterId"))
            .and_then(|v| v.as_str().map(String::from))
            .unwrap_or_else(|| local_id.clone());

        if target_cluster == "*" || target_cluster.eq_ignore_ascii_case("all") {
            let mut combined = serde_json::Map::new();
            let local_req = self.resolve_local_request(st, req.clone());
            match api::dispatch(st, local_req).await {
                Ok(v) => {
                    combined.insert(local_id.clone(), json!({ "ok": true, "data": v }));
                }
                Err(e) => {
                    combined.insert(local_id.clone(), json!({ "ok": false, "error": format!("{e:#}") }));
                }
            }
            let agent_ids: Vec<String> = self.agents.lock().unwrap().keys().cloned().collect();
            for cid in agent_ids {
                match self.rpc_to_agent(&cid, req.clone()).await {
                    Ok(v) => {
                        combined.insert(cid, json!({ "ok": true, "data": v }));
                    }
                    Err(e) => {
                        combined.insert(cid, json!({ "ok": false, "error": format!("{e:#}") }));
                    }
                }
            }
            return Ok(Value::Object(combined));
        }

        if target_cluster == local_id {
            let local_req = self.resolve_local_request(st, req);
            return api::dispatch(st, local_req).await;
        }

        self.rpc_to_agent(&target_cluster, req).await
    }

    async fn rpc_to_agent(&self, cluster_id: &str, payload: Value) -> Result<Value> {
        let agent_arc = self
            .agents
            .lock()
            .unwrap()
            .get(cluster_id)
            .cloned()
            .ok_or_else(|| anyhow!("集群节点 {cluster_id} 未在线"))?;

        let req_id = format!("rpc-{:08x}-{:08x}", rand::random::<u32>(), rand::random::<u32>());
        let (tx_reply, rx_reply) = oneshot::channel();
        let out_tx = {
            let ag = agent_arc.lock().unwrap();
            ag.pending_rpc.lock().unwrap().insert(req_id.clone(), tx_reply);
            ag.tx.clone()
        };

        let msg = json!({
            "type": "rpc",
            "reqId": req_id,
            "payload": payload
        })
        .to_string();
        if out_tx.send(AgentOutMsg::Text(msg)).is_err() {
            bail!("集群节点 {cluster_id} 连接已断开");
        }

        match tokio::time::timeout(Duration::from_secs(35), rx_reply).await {
            Ok(Ok(Ok(data))) => Ok(data),
            Ok(Ok(Err(err))) => Err(anyhow!("{err}")),
            Ok(Err(_)) => Err(anyhow!("集群节点 {cluster_id} 断开连接")),
            Err(_) => {
                let ag = agent_arc.lock().unwrap();
                ag.pending_rpc.lock().unwrap().remove(&req_id);
                Err(anyhow!("集群节点 {cluster_id} 响应超时"))
            }
        }
    }

    /// Open a tunneled video stream from a remote Agent node.
    pub async fn subscribe_remote_stream(
        &self,
        cluster_id: &str,
        device_id: &str,
        profile: &str,
    ) -> Result<(String, broadcast::Receiver<StreamFrame>, Arc<Mutex<RemoteAgent>>)> {
        let agent_arc = self
            .agents
            .lock()
            .unwrap()
            .get(cluster_id)
            .cloned()
            .ok_or_else(|| anyhow!("集群节点 {cluster_id} 不在线"))?;

        let stream_id = format!("st-{:08x}", rand::random::<u32>());
        let (btx, brx) = broadcast::channel::<StreamFrame>(128);
        let out_tx = {
            let ag = agent_arc.lock().unwrap();
            ag.streams.lock().unwrap().insert(stream_id.clone(), btx);
            ag.tx.clone()
        };

        let open_msg = json!({
            "type": "stream_open",
            "streamId": stream_id,
            "deviceId": device_id,
            "profile": profile
        })
        .to_string();
        out_tx
            .send(AgentOutMsg::Text(open_msg))
            .map_err(|_| anyhow!("无法向节点 {cluster_id} 发送推流指令"))?;

        Ok((stream_id, brx, agent_arc))
    }

    pub fn close_remote_stream(agent_arc: &Arc<Mutex<RemoteAgent>>, stream_id: &str) {
        let ag = agent_arc.lock().unwrap();
        ag.streams.lock().unwrap().remove(stream_id);
        let _ = ag.tx.send(AgentOutMsg::Text(
            json!({ "type": "stream_close", "streamId": stream_id }).to_string(),
        ));
    }

    pub fn reset_remote_stream(agent_arc: &Arc<Mutex<RemoteAgent>>, stream_id: &str) {
        let ag = agent_arc.lock().unwrap();
        let _ = ag.tx.send(AgentOutMsg::Text(
            json!({ "type": "stream_reset", "streamId": stream_id }).to_string(),
        ));
    }

    /// Handle an inbound Worker Node WebSocket connection on `/cluster/agent`.
    pub async fn handle_agent_socket(&self, st: Arc<AppState>, socket: WebSocket, remote_addr: String) {
        let (mut ws_tx, mut ws_rx) = socket.split();
        let (out_tx, mut out_rx) = mpsc::unbounded_channel::<AgentOutMsg>();

        // Expect `hello` within 10s
        let hello = match tokio::time::timeout(Duration::from_secs(10), ws_rx.next()).await {
            Ok(Some(Ok(AxumMsg::Text(txt)))) => serde_json::from_str::<Value>(txt.as_str()).ok(),
            _ => None,
        };
        let Some(hello) = hello else {
            return;
        };
        if hello.get("type").and_then(|v| v.as_str()) != Some("hello") {
            return;
        }
        let token = hello.get("token").and_then(|v| v.as_str()).unwrap_or("");
        if !self.verify_token(token) {
            let _ = ws_tx
                .send(AxumMsg::Text(
                    json!({ "type": "welcome", "ok": false, "error": "集群鉴权 Token 无效" })
                        .to_string()
                        .into(),
                ))
                .await;
            return;
        }

        let cluster_id = hello
            .get("clusterId")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        if cluster_id.is_empty() || cluster_id == self.config().cluster_id {
            let _ = ws_tx
                .send(AxumMsg::Text(
                    json!({ "type": "welcome", "ok": false, "error": "clusterId 为空或与主控中心冲突" })
                        .to_string()
                        .into(),
                ))
                .await;
            return;
        }
        let cluster_name = hello
            .get("clusterName")
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
            .unwrap_or(&cluster_id)
            .to_string();

        let _ = ws_tx
            .send(AxumMsg::Text(
                json!({ "type": "welcome", "ok": true, "hubClusterId": self.config().cluster_id })
                    .to_string()
                    .into(),
            ))
            .await;

        let agent = Arc::new(Mutex::new(RemoteAgent {
            cluster_id: cluster_id.clone(),
            cluster_name: cluster_name.clone(),
            remote_addr: remote_addr.clone(),
            connected_at: chrono::Local::now().format("%Y-%m-%d %H:%M:%S").to_string(),
            last_seen: Instant::now(),
            devices: Vec::new(),
            tx: out_tx.clone(),
            pending_rpc: Arc::new(Mutex::new(HashMap::new())),
            streams: Arc::new(Mutex::new(HashMap::new())),
        }));

        self.agents
            .lock()
            .unwrap()
            .insert(cluster_id.clone(), agent.clone());
        let _ = st.app.emit("cluster-updated", json!({ "clusterId": cluster_id, "event": "joined" }));
        log::info!("[cluster] 工作节点已接入: {cluster_id} ({cluster_name}) from {remote_addr}");

        let writer = tokio::spawn(async move {
            while let Some(msg) = out_rx.recv().await {
                match msg {
                    AgentOutMsg::Text(t) => {
                        if ws_tx.send(AxumMsg::Text(t.into())).await.is_err() {
                            break;
                        }
                    }
                }
            }
        });

        while let Some(Ok(msg)) = ws_rx.next().await {
            match msg {
                AxumMsg::Text(txt) => {
                    if let Ok(v) = serde_json::from_str::<Value>(txt.as_str()) {
                        let kind = v.get("type").and_then(|x| x.as_str()).unwrap_or("");
                        match kind {
                            "devices" => {
                                if let Some(devs) = v.get("devices").cloned() {
                                    if let Ok(parsed) = serde_json::from_value::<Vec<ClusterDeviceInfo>>(devs) {
                                        let mut ag = agent.lock().unwrap();
                                        ag.last_seen = Instant::now();
                                        ag.devices = parsed;
                                    }
                                }
                            }
                            "ping" => {
                                agent.lock().unwrap().last_seen = Instant::now();
                                let _ = out_tx.send(AgentOutMsg::Text(json!({ "type": "pong" }).to_string()));
                            }
                            "rpc_result" => {
                                let req_id = v.get("reqId").and_then(|x| x.as_str()).unwrap_or("");
                                let ok = v.get("ok").and_then(|x| x.as_bool()).unwrap_or(false);
                                let pending = agent.lock().unwrap().pending_rpc.clone();
                                let tx_opt = pending.lock().unwrap().remove(req_id);
                                if let Some(tx) = tx_opt {
                                    if ok {
                                        let _ = tx.send(Ok(v.get("data").cloned().unwrap_or(Value::Null)));
                                    } else {
                                        let err = v
                                            .get("error")
                                            .and_then(|x| x.as_str())
                                            .unwrap_or("节点执行失败")
                                            .to_string();
                                        let _ = tx.send(Err(err));
                                    }
                                }
                            }
                            "stream_meta" => {
                                let sid = v.get("streamId").and_then(|x| x.as_str()).unwrap_or("");
                                if let Some(meta) = v.get("meta") {
                                    let streams = agent.lock().unwrap().streams.clone();
                                    let btx_opt = streams.lock().unwrap().get(sid).cloned();
                                    if let Some(btx) = btx_opt {
                                        let _ = btx.send(StreamFrame::Meta(meta.to_string()));
                                    }
                                }
                            }
                            _ => {}
                        }
                    }
                }
                AxumMsg::Binary(bytes) => {
                    // Binary frame layout: [stream_id_len: u16 BE][stream_id][raw scrcpy packet]
                    if let Some((sid, payload)) = decode_tunnel_packet(&bytes) {
                        let streams = agent.lock().unwrap().streams.clone();
                        let btx_opt = streams.lock().unwrap().get(sid).cloned();
                        if let Some(btx) = btx_opt {
                            let _ = btx.send(StreamFrame::Packet(payload));
                        }
                    }
                }
                AxumMsg::Close(_) => break,
                _ => {}
            }
        }

        writer.abort();
        // Only remove if this exact Arc is still the active entry
        {
            let mut map = self.agents.lock().unwrap();
            if let Some(cur) = map.get(&cluster_id) {
                if Arc::ptr_eq(cur, &agent) {
                    map.remove(&cluster_id);
                }
            }
        }
        let _ = st.app.emit("cluster-updated", json!({ "clusterId": cluster_id, "event": "left" }));
        log::info!("[cluster] 工作节点已断开: {cluster_id}");
    }

    /// Start or restart the outbound Agent connector loop according to current config.
    pub fn restart_agent_connector(&self, st: Arc<AppState>) {
        if let Some(old) = self.agent_stop.lock().unwrap().take() {
            let _ = old.send(true);
        }

        let cfg = self.config();
        if cfg.mode != "agent" || cfg.hub_url.trim().is_empty() {
            let status = AgentLinkStatus {
                active: false,
                connected: false,
                hub_url: cfg.hub_url,
                last_error: String::new(),
                connected_at: String::new(),
            };
            *self.agent_status.lock().unwrap() = status.clone();
            let _ = st.app.emit("cluster-agent-status", &status);
            return;
        }

        let (stop_tx, stop_rx) = watch::channel(false);
        *self.agent_stop.lock().unwrap() = Some(stop_tx);
        tokio::spawn(agent_connector_loop(st, cfg, stop_rx));
    }
}

async fn agent_connector_loop(st: Arc<AppState>, cfg: ClusterConfig, mut stop_rx: watch::Receiver<bool>) {
    let url = cfg.hub_url.trim().to_string();
    loop {
        if *stop_rx.borrow() {
            break;
        }

        update_agent_status(
            &st,
            AgentLinkStatus {
                active: true,
                connected: false,
                hub_url: url.clone(),
                last_error: "正在连接主控中心...".into(),
                connected_at: String::new(),
            },
        );

        match run_agent_session(&st, &cfg, &mut stop_rx).await {
            Ok(()) => {
                if *stop_rx.borrow() {
                    break;
                }
                update_agent_status(
                    &st,
                    AgentLinkStatus {
                        active: true,
                        connected: false,
                        hub_url: url.clone(),
                        last_error: "与主控中心连接断开，3 秒后重连...".into(),
                        connected_at: String::new(),
                    },
                );
            }
            Err(e) => {
                update_agent_status(
                    &st,
                    AgentLinkStatus {
                        active: true,
                        connected: false,
                        hub_url: url.clone(),
                        last_error: format!("{e:#}"),
                        connected_at: String::new(),
                    },
                );
            }
        }

        tokio::select! {
            _ = tokio::time::sleep(Duration::from_secs(3)) => {}
            _ = stop_rx.changed() => {
                if *stop_rx.borrow() { break; }
            }
        }
    }
}

async fn run_agent_session(
    st: &Arc<AppState>,
    cfg: &ClusterConfig,
    stop_rx: &mut watch::Receiver<bool>,
) -> Result<()> {
    let (ws, _) = tokio::time::timeout(
        Duration::from_secs(12),
        tokio_tungstenite::connect_async(cfg.hub_url.trim()),
    )
    .await
    .map_err(|_| anyhow!("连接主控中心超时"))?
    .map_err(|e| anyhow!("无法连接主控中心: {e}"))?;

    let (mut sink, mut stream) = ws.split();

    let hello = json!({
        "type": "hello",
        "clusterId": cfg.cluster_id,
        "clusterName": cfg.cluster_name,
        "token": cfg.hub_token,
        "version": env!("CARGO_PKG_VERSION")
    })
    .to_string();
    sink.send(TungMsg::Text(hello.into())).await?;

    let welcome = tokio::time::timeout(Duration::from_secs(10), stream.next())
        .await
        .map_err(|_| anyhow!("主控中心握手超时"))?
        .ok_or_else(|| anyhow!("主控中心提前关闭连接"))??;
    if let TungMsg::Text(txt) = welcome {
        let v: Value = serde_json::from_str(txt.as_str()).unwrap_or_default();
        if v.get("ok").and_then(|x| x.as_bool()) != Some(true) {
            let reason = v
                .get("error")
                .and_then(|x| x.as_str())
                .unwrap_or("主控中心拒绝接入");
            bail!("{reason}");
        }
    }

    update_agent_status(
        st,
        AgentLinkStatus {
            active: true,
            connected: true,
            hub_url: cfg.hub_url.clone(),
            last_error: String::new(),
            connected_at: chrono::Local::now().format("%Y-%m-%d %H:%M:%S").to_string(),
        },
    );

    let (tx, mut rx) = mpsc::unbounded_channel::<TungMsg>();
    let writer = tokio::spawn(async move {
        while let Some(m) = rx.recv().await {
            if sink.send(m).await.is_err() {
                break;
            }
        }
    });

    // Periodic device list sync + heartbeat
    let tx_sync = tx.clone();
    let st_sync = st.clone();
    let sync_task = tokio::spawn(async move {
        let mut tick = tokio::time::interval(Duration::from_secs(2));
        loop {
            tick.tick().await;
            let devs = st_sync.cluster.local_devices(&st_sync);
            let msg = json!({ "type": "devices", "devices": devs }).to_string();
            if tx_sync.send(TungMsg::Text(msg.into())).is_err() {
                break;
            }
        }
    });

    // Active outbound stream relay tasks keyed by streamId
    let active_streams: Arc<Mutex<HashMap<String, (String, tokio::task::JoinHandle<()>)>>> =
        Arc::new(Mutex::new(HashMap::new()));

    loop {
        tokio::select! {
            _ = stop_rx.changed() => {
                if *stop_rx.borrow() { break; }
            }
            incoming = stream.next() => {
                let Some(Ok(msg)) = incoming else { break; };
                match msg {
                    TungMsg::Text(txt) => {
                        if let Ok(v) = serde_json::from_str::<Value>(txt.as_str()) {
                            let kind = v.get("type").and_then(|x| x.as_str()).unwrap_or("");
                            match kind {
                                "rpc" => {
                                    let req_id = v.get("reqId").and_then(|x| x.as_str()).unwrap_or("").to_string();
                                    let payload = v.get("payload").cloned().unwrap_or(Value::Null);
                                    let st_c = st.clone();
                                    let tx_c = tx.clone();
                                    tokio::spawn(async move {
                                        let local_req = st_c.cluster.resolve_local_request(&st_c, payload);
                                        let reply = match api::dispatch(&st_c, local_req).await {
                                            Ok(data) => json!({ "type": "rpc_result", "reqId": req_id, "ok": true, "data": data }),
                                            Err(e) => json!({ "type": "rpc_result", "reqId": req_id, "ok": false, "error": format!("{e:#}") }),
                                        };
                                        let _ = tx_c.send(TungMsg::Text(reply.to_string().into()));
                                    });
                                }
                                "stream_open" => {
                                    let stream_id = v.get("streamId").and_then(|x| x.as_str()).unwrap_or("").to_string();
                                    let device_id = v.get("deviceId").and_then(|x| x.as_str()).unwrap_or("").to_string();
                                    let profile = v.get("profile").and_then(|x| x.as_str()).unwrap_or("thumb").to_string();
                                    let serial = resolve_device_to_serial(st, &device_id);
                                    let st_c = st.clone();
                                    let tx_c = tx.clone();
                                    let sid_c = stream_id.clone();
                                    let serial_c = serial.clone();
                                    let handle = tokio::spawn(async move {
                                        // Auto-start mirror on this agent if not already running
                                        if st_c.mirror.session(&serial_c).is_none() {
                                            let prof = if profile == "main" { Profile::Main } else { Profile::Thumb };
                                            let q = Quality::default_for(prof);
                                            let _ = st_c.mirror.start(&serial_c, prof, q).await;
                                        }
                                        let hub = st_c.mirror.hub(&serial_c);
                                        let mut rx_hub = hub.tx.subscribe();
                                        for m in hub.replay() {
                                            if !forward_hub_msg(&tx_c, &sid_c, m) {
                                                return;
                                            }
                                        }
                                        if st_c.mirror.session(&serial_c).is_some() {
                                            st_c.mirror.send(&serial_c, mirror::reset_video_msg());
                                        }
                                        while let Ok(m) = rx_hub.recv().await {
                                            if !forward_hub_msg(&tx_c, &sid_c, m) {
                                                break;
                                            }
                                        }
                                    });
                                    if let Some((_, old)) = active_streams.lock().unwrap().insert(stream_id, (serial, handle)) {
                                        old.abort();
                                    }
                                }
                                "stream_close" => {
                                    let sid = v.get("streamId").and_then(|x| x.as_str()).unwrap_or("");
                                    if let Some((_, h)) = active_streams.lock().unwrap().remove(sid) {
                                        h.abort();
                                    }
                                }
                                "stream_reset" => {
                                    let sid = v.get("streamId").and_then(|x| x.as_str()).unwrap_or("");
                                    if let Some((ser, _)) = active_streams.lock().unwrap().get(sid) {
                                        st.mirror.send(ser, mirror::reset_video_msg());
                                    }
                                }
                                _ => {}
                            }
                        }
                    }
                    TungMsg::Ping(p) => {
                        let _ = tx.send(TungMsg::Pong(p));
                    }
                    TungMsg::Close(_) => break,
                    _ => {}
                }
            }
        }
    }

    sync_task.abort();
    writer.abort();
    for (_, (_, h)) in active_streams.lock().unwrap().drain() {
        h.abort();
    }
    Ok(())
}

fn forward_hub_msg(tx: &mpsc::UnboundedSender<TungMsg>, stream_id: &str, msg: HubMsg) -> bool {
    match msg {
        HubMsg::Codec(codec) => tx
            .send(TungMsg::Text(
                json!({
                    "type": "stream_meta",
                    "streamId": stream_id,
                    "meta": { "type": "codec", "codec": codec }
                })
                .to_string()
                .into(),
            ))
            .is_ok(),
        HubMsg::Ended(reason) => tx
            .send(TungMsg::Text(
                json!({
                    "type": "stream_meta",
                    "streamId": stream_id,
                    "meta": { "type": "ended", "reason": reason }
                })
                .to_string()
                .into(),
            ))
            .is_ok(),
        HubMsg::Packet(bytes) => {
            let framed = encode_tunnel_packet(stream_id, &bytes);
            tx.send(TungMsg::Binary(framed)).is_ok()
        }
    }
}

pub fn encode_tunnel_packet(stream_id: &str, payload: &[u8]) -> Bytes {
    let id_bytes = stream_id.as_bytes();
    let mut buf = BytesMut::with_capacity(2 + id_bytes.len() + payload.len());
    buf.put_u16(id_bytes.len() as u16);
    buf.put_slice(id_bytes);
    buf.put_slice(payload);
    buf.freeze()
}

pub fn decode_tunnel_packet(raw: &[u8]) -> Option<(&str, Bytes)> {
    if raw.len() < 2 {
        return None;
    }
    let id_len = u16::from_be_bytes([raw[0], raw[1]]) as usize;
    if raw.len() < 2 + id_len {
        return None;
    }
    let sid = std::str::from_utf8(&raw[2..2 + id_len]).ok()?;
    let payload = Bytes::copy_from_slice(&raw[2 + id_len..]);
    Some((sid, payload))
}

pub fn resolve_device_to_serial(st: &Arc<AppState>, device_id: &str) -> String {
    let local = st.cluster.local_devices(st);
    local
        .into_iter()
        .find(|d| d.device_id == device_id || d.hardware_serial == device_id || d.serial == device_id)
        .map(|d| d.serial)
        .unwrap_or_else(|| device_id.to_string())
}

fn update_agent_status(st: &Arc<AppState>, status: AgentLinkStatus) {
    *st.cluster.agent_status.lock().unwrap() = status.clone();
    let _ = st.app.emit("cluster-agent-status", &status);
}

fn lookup_str_map(map_val: &Value, d: &DeviceInfo, hw: &str) -> Option<String> {
    let obj = map_val.as_object()?;
    for key in [
        Some(hw),
        Some(d.serial.as_str()),
        d.usb_serial.as_deref(),
        d.wifi_serial.as_deref(),
    ]
    .into_iter()
    .flatten()
    {
        if let Some(s) = obj.get(key).and_then(|v| v.as_str()) {
            let trimmed = s.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    None
}

fn matching_group_names(groups_val: &Value, d: &DeviceInfo, hw: &str) -> Vec<String> {
    let Some(arr) = groups_val.as_array() else {
        return Vec::new();
    };
    let mut keys = HashSet::new();
    keys.insert(hw.to_string());
    keys.insert(d.serial.clone());
    if let Some(u) = &d.usb_serial {
        keys.insert(u.clone());
    }
    if let Some(w) = &d.wifi_serial {
        keys.insert(w.clone());
    }

    let mut out = Vec::new();
    for g in arr {
        let Some(name) = g.get("name").and_then(|v| v.as_str()) else {
            continue;
        };
        let matched = g
            .get("serials")
            .and_then(|v| v.as_array())
            .map(|sers| {
                sers.iter()
                    .filter_map(|x| x.as_str())
                    .any(|s| keys.contains(s))
            })
            .unwrap_or(false);
        if matched {
            out.push(name.to_string());
        }
    }
    out
}

pub fn local_lan_ip() -> Option<String> {
    let sock = UdpSocket::bind("0.0.0.0:0").ok()?;
    sock.connect("8.8.8.8:80").ok()?;
    match sock.local_addr().ok()?.ip() {
        std::net::IpAddr::V4(ip) => Some(ip.to_string()),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tunnel_packet_roundtrip() {
        let payload = vec![0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0xE0];
        let encoded = encode_tunnel_packet("st-deadbeef", &payload);
        let (sid, decoded) = decode_tunnel_packet(&encoded).unwrap();
        assert_eq!(sid, "st-deadbeef");
        assert_eq!(decoded.as_ref(), payload.as_slice());
    }
}
