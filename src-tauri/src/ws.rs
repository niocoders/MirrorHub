//! HTTP + WebSocket server powering:
//!   - Local automation JSON API (`GET /`, `GET /api`, Laixi-compatible)
//!   - Local & Remote WebCodecs binary H.264 streams (`GET /stream/{serial}`, `GET /api/stream/{clusterId}/{deviceId}`)
//!   - Built-in B/S Remote Management Console (`GET /admin`)
//!   - Cluster Hub REST/WS endpoints (`POST /api/auth/login`, `GET /api/clusters`, `POST /api/dispatch`, `GET /cluster/agent`)

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::Arc;

use axum::extract::connect_info::ConnectInfo;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{Html, IntoResponse, Redirect, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio::net::TcpListener;
use tokio::sync::broadcast::error::RecvError;
use tokio::sync::oneshot;

use crate::api;
use crate::cluster::{self, StreamFrame};
use crate::mirror::{self, HubMsg, Profile, Quality};
use crate::AppState;

const PACKET_FLAG_SESSION: u64 = 1 << 63;
const PACKET_FLAG_CONFIG: u64 = 1 << 62;
const PACKET_FLAG_KEY_FRAME: u64 = 1 << 61;

pub const DEFAULT_WS_PORT: u16 = 22221;

const WEB_ADMIN_HTML: &str = include_str!("../web-admin/index.html");

/// Start (or hot-restart) the HTTP/WS server on `127.0.0.1` (local) or `0.0.0.0` (B/S remote).
pub async fn start_server(state: Arc<AppState>, preferred_port: u16, remote_enabled: bool) -> u16 {
    let bind_ip = if remote_enabled { "0.0.0.0" } else { "127.0.0.1" };
    let listener = match TcpListener::bind((bind_ip, preferred_port)).await {
        Ok(l) => l,
        Err(e) => {
            log::warn!("端口 {bind_ip}:{preferred_port} 占用 ({e})，回退到随机端口");
            TcpListener::bind((bind_ip, 0))
                .await
                .expect("无法绑定 HTTP/WS 服务端口")
        }
    };
    let port = listener.local_addr().map(|a| a.port()).unwrap_or(preferred_port);
    log::info!(
        "MirrorHub 服务已启动: http://{bind_ip}:{port}/admin (remote={remote_enabled})"
    );

    let (stop_tx, stop_rx) = oneshot::channel::<()>();
    state.cluster.set_server_stop(stop_tx);

    let app = Router::new()
        .route("/", get(api_ws_handler))
        .route("/api", get(api_ws_handler))
        .route("/stream/{serial}", get(stream_ws_handler))
        .route("/health", get(health_handler))
        .route("/admin", get(admin_html_handler))
        .route("/admin/", get(|| async { Redirect::permanent("/admin") }))
        .route("/api/auth/login", post(auth_login_handler))
        .route("/api/clusters", get(api_clusters_handler))
        .route("/api/dispatch", post(api_dispatch_handler))
        .route(
            "/api/stream/{cluster_id}/{device_id}",
            get(api_cluster_stream_handler),
        )
        .route("/cluster/agent", get(cluster_agent_ws_handler))
        .with_state(state);

    tokio::spawn(async move {
        let server = axum::serve(
            listener,
            app.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .with_graceful_shutdown(async {
            let _ = stop_rx.await;
        });
        if let Err(e) = server.await {
            log::error!("HTTP/WS 服务异常退出: {e}");
        }
    });

    port
}

fn extract_token(headers: &HeaderMap, query: &HashMap<String, String>) -> String {
    if let Some(auth) = headers.get("authorization").and_then(|v| v.to_str().ok()) {
        if let Some(tok) = auth.strip_prefix("Bearer ").or_else(|| auth.strip_prefix("bearer ")) {
            return tok.trim().to_string();
        }
    }
    if let Some(tok) = headers.get("x-mirrorhub-token").and_then(|v| v.to_str().ok()) {
        return tok.trim().to_string();
    }
    query.get("token").cloned().unwrap_or_default()
}

fn is_authorized(
    state: &Arc<AppState>,
    addr: SocketAddr,
    headers: &HeaderMap,
    query: &HashMap<String, String>,
    allow_loopback_no_token: bool,
) -> bool {
    if allow_loopback_no_token && addr.ip().is_loopback() {
        return true;
    }
    let tok = extract_token(headers, query);
    state.cluster.verify_token(&tok)
}

async fn admin_html_handler() -> Html<&'static str> {
    Html(WEB_ADMIN_HTML)
}

async fn health_handler(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let cfg = state.cluster.config();
    let clusters = state.cluster.clusters_snapshot(&state);
    Json(json!({
        "ok": true,
        "name": "MirrorHub",
        "version": env!("CARGO_PKG_VERSION"),
        "clusterId": cfg.cluster_id,
        "clusterName": cfg.cluster_name,
        "mode": cfg.mode,
        "nodes": clusters.len(),
        "devices": state.registry.snapshot().len(),
        "mirroring": state.mirror.running().len()
    }))
}

async fn auth_login_handler(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Response {
    let tok = body.get("token").and_then(|v| v.as_str()).unwrap_or("").trim();
    if state.cluster.verify_token(tok) {
        let cfg = state.cluster.config();
        Json(json!({
            "ok": true,
            "clusterId": cfg.cluster_id,
            "clusterName": cfg.cluster_name
        }))
        .into_response()
    } else {
        (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "ok": false, "error": "鉴权 Token 错误，请在桌面端「集群与后台」查看最新 Token" })),
        )
            .into_response()
    }
}

async fn api_clusters_handler(
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
    State(state): State<Arc<AppState>>,
) -> Response {
    if !is_authorized(&state, addr, &headers, &query, false) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "ok": false, "error": "未授权 (401)" })),
        )
            .into_response();
    }
    let clusters = state.cluster.clusters_snapshot(&state);
    Json(json!({ "ok": true, "clusters": clusters })).into_response()
}

async fn api_dispatch_handler(
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
    State(state): State<Arc<AppState>>,
    Json(req): Json<Value>,
) -> Response {
    if !is_authorized(&state, addr, &headers, &query, false) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "ok": false, "error": "未授权 (401)" })),
        )
            .into_response();
    }
    let normalized = normalize_laixi_compat(req);
    match state.cluster.dispatch_cluster(&state, normalized).await {
        Ok(data) => Json(json!({ "ok": true, "data": data })).into_response(),
        Err(e) => (
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "error": format!("{e:#}") })),
        )
            .into_response(),
    }
}

async fn cluster_agent_ws_handler(
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    ws: WebSocketUpgrade,
    State(state): State<Arc<AppState>>,
) -> impl IntoResponse {
    ws.on_upgrade(move |socket| async move {
        state
            .cluster
            .handle_agent_socket(state.clone(), socket, addr.to_string())
            .await;
    })
}

async fn api_cluster_stream_handler(
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Path((cluster_id, device_id)): Path<(String, String)>,
    Query(query): Query<HashMap<String, String>>,
    ws: WebSocketUpgrade,
    State(state): State<Arc<AppState>>,
) -> Response {
    if !is_authorized(&state, addr, &headers, &query, true) {
        return (StatusCode::UNAUTHORIZED, "Unauthorized").into_response();
    }
    let profile = query
        .get("profile")
        .cloned()
        .unwrap_or_else(|| "thumb".to_string());
    let auto_start = query
        .get("autoStart")
        .map(|v| v != "0" && v != "false")
        .unwrap_or(true);

    let local_id = state.cluster.config().cluster_id;
    if cluster_id == local_id {
        let serial = cluster::resolve_device_to_serial(&state, &device_id);
        return ws
            .on_upgrade(move |socket| async move {
                if auto_start && state.mirror.session(&serial).is_none() {
                    let prof = if profile == "main" {
                        Profile::Main
                    } else {
                        Profile::Thumb
                    };
                    let q = Quality::default_for(prof);
                    let _ = state.mirror.start(&serial, prof, q).await;
                }
                handle_stream_socket(socket, state, serial).await;
            })
            .into_response();
    }

    // Remote Agent tunneled stream
    ws.on_upgrade(move |socket| {
        handle_remote_stream_socket(socket, state, cluster_id, device_id, profile)
    })
    .into_response()
}

async fn handle_remote_stream_socket(
    socket: WebSocket,
    state: Arc<AppState>,
    cluster_id: String,
    device_id: String,
    profile: String,
) {
    let (mut sender, mut receiver) = socket.split();
    let Ok((stream_id, mut rx, agent_arc)) = state
        .cluster
        .subscribe_remote_stream(&cluster_id, &device_id, &profile)
        .await
    else {
        let _ = sender
            .send(Message::Text(
                json!({ "type": "ended", "reason": "远端集群节点不可用" })
                    .to_string()
                    .into(),
            ))
            .await;
        return;
    };

    let mut wait_keyframe = false;
    loop {
        tokio::select! {
            res = rx.recv() => {
                match res {
                    Ok(StreamFrame::Meta(txt)) => {
                        wait_keyframe = false;
                        if sender.send(Message::Text(txt.into())).await.is_err() {
                            break;
                        }
                    }
                    Ok(StreamFrame::Packet(bytes)) => {
                        if wait_keyframe && bytes.len() >= 12 {
                            let flags = u64::from_be_bytes(bytes[0..8].try_into().unwrap());
                            let is_session = (flags & PACKET_FLAG_SESSION) != 0;
                            let is_config = (flags & PACKET_FLAG_CONFIG) != 0;
                            let is_key = (flags & PACKET_FLAG_KEY_FRAME) != 0;
                            if is_key {
                                wait_keyframe = false;
                            } else if !is_session && !is_config {
                                continue;
                            }
                        }
                        if sender.send(Message::Binary(bytes)).await.is_err() {
                            break;
                        }
                    }
                    Err(RecvError::Lagged(_)) => {
                        wait_keyframe = true;
                        cluster::ClusterManager::reset_remote_stream(&agent_arc, &stream_id);
                    }
                    Err(RecvError::Closed) => break,
                }
            }
            incoming = receiver.next() => {
                match incoming {
                    Some(Ok(Message::Ping(p))) => {
                        let _ = sender.send(Message::Pong(p)).await;
                    }
                    Some(Ok(Message::Text(t))) => {
                        if t.as_str() == "reset" {
                            cluster::ClusterManager::reset_remote_stream(&agent_arc, &stream_id);
                        }
                    }
                    Some(Ok(Message::Close(_))) | None => break,
                    _ => {}
                }
            }
        }
    }

    cluster::ClusterManager::close_remote_stream(&agent_arc, &stream_id);
}

async fn api_ws_handler(
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
    ws: WebSocketUpgrade,
    State(state): State<Arc<AppState>>,
) -> Response {
    if !is_authorized(&state, addr, &headers, &query, true) {
        return (StatusCode::UNAUTHORIZED, "Unauthorized").into_response();
    }
    ws.on_upgrade(move |socket| handle_api_socket(socket, state))
        .into_response()
}

async fn handle_api_socket(socket: WebSocket, state: Arc<AppState>) {
    let (mut sender, mut receiver) = socket.split();
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<Message>();

    let writer = tokio::spawn(async move {
        while let Some(msg) = rx.recv().await {
            if sender.send(msg).await.is_err() {
                break;
            }
        }
    });

    while let Some(Ok(msg)) = receiver.next().await {
        match msg {
            Message::Text(text) => {
                let st = state.clone();
                let tx = tx.clone();
                tokio::spawn(async move {
                    let reply = process_api_text(&st, text.as_str()).await;
                    let _ = tx.send(Message::Text(reply.to_string().into()));
                });
            }
            Message::Ping(p) => {
                let _ = tx.send(Message::Pong(p));
            }
            Message::Close(_) => break,
            _ => {}
        }
    }

    writer.abort();
}

/// Supports both MirrorHub native JSON schema, cluster routing (`clusterId` / `deviceId`),
/// and common Laixi-compatible aliases (`AllInfo`, `SendKeys`, `BasisOperate`, `Adb`, `ScreenShot`).
async fn process_api_text(state: &Arc<AppState>, text: &str) -> Value {
    let parsed: Value = match serde_json::from_str(text) {
        Ok(v) => v,
        Err(e) => return json!({ "ok": false, "error": format!("JSON 解析失败: {e}") }),
    };

    let req_id = parsed.get("id").cloned();
    let normalized = normalize_laixi_compat(parsed);
    let result = if normalized.get("clusterId").is_some() || normalized.get("deviceId").is_some() {
        state.cluster.dispatch_cluster(state, normalized).await
    } else {
        api::dispatch(state, normalized).await
    };

    let mut resp = match result {
        Ok(data) => json!({ "ok": true, "statusCode": 200, "data": data }),
        Err(e) => json!({ "ok": false, "statusCode": 400, "error": format!("{e:#}") }),
    };
    if let Some(id) = req_id {
        if let Some(obj) = resp.as_object_mut() {
            obj.insert("id".into(), id);
        }
    }
    resp
}

fn normalize_laixi_compat(mut v: Value) -> Value {
    let Some(obj) = v.as_object_mut() else {
        return v;
    };
    if let Some(comm) = obj.remove("comm").and_then(|c| c.as_object().cloned()) {
        for (k, val) in comm {
            obj.entry(k).or_insert(val);
        }
    }
    if let Some(act) = obj
        .get("action")
        .and_then(|a| a.as_str())
        .map(|s| s.to_ascii_lowercase())
    {
        match act.as_str() {
            "allinfo" | "listdevices" => {
                obj.insert("action".into(), json!("list"));
            }
            "sendkeys" | "writeclipboard" => {
                obj.insert("action".into(), json!("text"));
                if let Some(content) = obj.get("content").cloned() {
                    obj.entry("text").or_insert(content);
                }
            }
            "pointevent" => {
                if let Some(mask) = obj.get("mask").and_then(|m| m.as_i64()) {
                    let act_str = match mask {
                        0 => "down",
                        2 => "up",
                        _ => "move",
                    };
                    obj.insert("action".into(), json!("touch"));
                    obj.insert("act".into(), json!(act_str));
                }
            }
            "basisoperate" => {
                if let Some(t) = obj.get("type").and_then(|x| x.as_i64()) {
                    let mapped = match t {
                        1 => Some("back"),
                        2 => Some("home"),
                        3 => Some("recent"),
                        4 => Some("volumeup"),
                        5 => Some("volumedown"),
                        6 => Some("screenoff"),
                        7 => Some("screenon"),
                        _ => None,
                    };
                    if let Some(m) = mapped {
                        obj.insert("action".into(), json!(m));
                    }
                }
            }
            "currentappinfo" => {
                obj.insert("action".into(), json!("shell"));
                obj.insert(
                    "command".into(),
                    json!("dumpsys window | grep -E 'mCurrentFocus|mFocusedApp' | head -n 2"),
                );
            }
            _ => {}
        }
    }
    v
}

async fn stream_ws_handler(
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
    Path(serial): Path<String>,
    ws: WebSocketUpgrade,
    State(state): State<Arc<AppState>>,
) -> Response {
    if !is_authorized(&state, addr, &headers, &query, true) {
        return (StatusCode::UNAUTHORIZED, "Unauthorized").into_response();
    }
    ws.on_upgrade(move |socket| handle_stream_socket(socket, state, serial))
        .into_response()
}

async fn handle_stream_socket(socket: WebSocket, state: Arc<AppState>, serial: String) {
    let (mut sender, mut receiver) = socket.split();
    let hub = state.mirror.hub(&serial);
    let mut rx = hub.tx.subscribe();

    for msg in hub.replay() {
        if send_hub_msg(&mut sender, msg).await.is_err() {
            return;
        }
    }

    if state.mirror.session(&serial).is_some() {
        state.mirror.send(&serial, mirror::reset_video_msg());
    }

    let mut wait_keyframe = false;

    loop {
        tokio::select! {
            res = rx.recv() => {
                match res {
                    Ok(msg) => {
                        if wait_keyframe {
                            match &msg {
                                HubMsg::Packet(bytes) if bytes.len() >= 12 => {
                                    let flags = u64::from_be_bytes(bytes[0..8].try_into().unwrap());
                                    let is_session = (flags & PACKET_FLAG_SESSION) != 0;
                                    let is_config = (flags & PACKET_FLAG_CONFIG) != 0;
                                    let is_key = (flags & PACKET_FLAG_KEY_FRAME) != 0;
                                    if is_session || is_config {
                                    } else if is_key {
                                        wait_keyframe = false;
                                    } else {
                                        continue;
                                    }
                                }
                                HubMsg::Codec(_) | HubMsg::Ended(_) => {
                                    wait_keyframe = false;
                                }
                                _ => {}
                            }
                        }
                        if send_hub_msg(&mut sender, msg).await.is_err() {
                            break;
                        }
                    }
                    Err(RecvError::Lagged(skipped)) => {
                        log::debug!("[stream {serial}] subscriber lagged by {skipped} packets, waiting for keyframe");
                        wait_keyframe = true;
                        state.mirror.send(&serial, mirror::reset_video_msg());
                    }
                    Err(RecvError::Closed) => break,
                }
            }
            incoming = receiver.next() => {
                match incoming {
                    Some(Ok(Message::Ping(p))) => {
                        let _ = sender.send(Message::Pong(p)).await;
                    }
                    Some(Ok(Message::Text(t))) => {
                        if t.as_str() == "reset" {
                            state.mirror.send(&serial, mirror::reset_video_msg());
                        }
                    }
                    Some(Ok(Message::Close(_))) | None => break,
                    _ => {}
                }
            }
        }
    }
}

async fn send_hub_msg(
    sender: &mut futures_util::stream::SplitSink<WebSocket, Message>,
    msg: HubMsg,
) -> Result<(), axum::Error> {
    match msg {
        HubMsg::Codec(codec) => {
            let txt = json!({ "type": "codec", "codec": codec }).to_string();
            sender.send(Message::Text(txt.into())).await
        }
        HubMsg::Packet(bytes) => sender.send(Message::Binary(bytes)).await,
        HubMsg::Ended(reason) => {
            let txt = json!({ "type": "ended", "reason": reason }).to_string();
            sender.send(Message::Text(txt.into())).await
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn laixi_compat_aliases() {
        let req = json!({
            "action": "SendKeys",
            "comm": { "deviceIds": "all", "content": "你好" }
        });
        let norm = normalize_laixi_compat(req);
        assert_eq!(norm["action"], "text");
        assert_eq!(norm["deviceIds"], "all");
        assert_eq!(norm["text"], "你好");

        let all_info = normalize_laixi_compat(json!({ "action": "AllInfo" }));
        assert_eq!(all_info["action"], "list");

        let home = normalize_laixi_compat(json!({ "action": "BasisOperate", "comm": { "type": 2 } }));
        assert_eq!(home["action"], "home");

        let pt = normalize_laixi_compat(json!({ "action": "PointEvent", "comm": { "mask": 0, "x": 0.5, "y": 0.5 } }));
        assert_eq!(pt["action"], "touch");
        assert_eq!(pt["act"], "down");
    }
}
