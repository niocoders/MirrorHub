mod adb;
mod adbkey;
mod ai;
mod api;
mod cluster;
mod control;
mod devices;
mod geo;
mod location;
mod mirror;
mod proxy;
mod scheduler;
mod store;
mod updater;
mod ws;

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU16, Ordering};
use std::sync::Arc;

use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, RunEvent, State};

use crate::adb::Adb;
use crate::cluster::{ClusterConfig, ClusterManager};
use crate::devices::Registry;
use crate::location::LocationManager;
use crate::mirror::MirrorManager;
use crate::proxy::ProxyManager;
use crate::scheduler::Scheduler;
use crate::store::Store;

pub struct AppState {
    pub adb: Adb,
    pub server_file: PathBuf,
    pub data_dir: PathBuf,
    pub mirror: Arc<MirrorManager>,
    pub proxy: Arc<ProxyManager>,
    pub location: Arc<LocationManager>,
    pub registry: Arc<Registry>,
    pub store: Arc<Store>,
    pub scheduler: Arc<Scheduler>,
    pub cluster: Arc<ClusterManager>,
    pub ws_port: AtomicU16,
    pub app: AppHandle,
}

fn locate_server(resource_dir: Option<&Path>) -> PathBuf {
    if let Ok(p) = std::env::var("MIRRORHUB_SERVER") {
        let p = PathBuf::from(p);
        if p.exists() {
            return p;
        }
    }
    if let Some(dir) = resource_dir {
        for cand in [
            dir.join("bin").join("scrcpy-server"),
            dir.join("scrcpy-server"),
            dir.join("resources").join("scrcpy-server"),
        ] {
            if cand.exists() {
                return cand;
            }
        }
    }
    // Dev fallback relative to cargo manifest / current working directory
    for cand in [
        PathBuf::from("resources/scrcpy-server"),
        PathBuf::from("src-tauri/resources/scrcpy-server"),
    ] {
        if cand.exists() {
            return cand;
        }
    }
    PathBuf::from("scrcpy-server")
}

fn locate_adb_with_dev_fallback(resource_dir: Option<&Path>) -> PathBuf {
    let found = Adb::locate(resource_dir);
    if found.exists() {
        return found;
    }
    let rel = if cfg!(windows) {
        "resources/windows/adb.exe"
    } else if cfg!(target_os = "macos") {
        "resources/macos/adb"
    } else {
        "resources/linux/adb"
    };
    for cand in [PathBuf::from(rel), PathBuf::from("src-tauri").join(rel)] {
        if cand.exists() {
            return cand;
        }
    }
    found
}

#[tauri::command]
async fn api_call(state: State<'_, Arc<AppState>>, req: Value) -> Result<Value, String> {
    api::dispatch(&state, req)
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
fn store_get_all(state: State<'_, Arc<AppState>>) -> Value {
    state.store.all()
}

#[tauri::command]
fn store_set(state: State<'_, Arc<AppState>>, key: String, value: Value) -> Result<(), String> {
    state.store.set(&key, value).map_err(|e| format!("{e:#}"))
}

#[tauri::command]
fn ws_info(state: State<'_, Arc<AppState>>) -> Value {
    let port = state.ws_port.load(Ordering::Relaxed);
    json!({
        "port": port,
        "apiUrl": format!("ws://127.0.0.1:{port}/"),
        "streamBaseUrl": format!("ws://127.0.0.1:{port}/stream")
    })
}

#[tauri::command]
fn env_info(state: State<'_, Arc<AppState>>) -> Value {
    let port = state.ws_port.load(Ordering::Relaxed);
    json!({
        "platform": std::env::consts::OS,
        "arch": std::env::consts::ARCH,
        "adbPath": state.adb.path.to_string_lossy(),
        "adbExists": state.adb.path.exists(),
        "serverPath": state.server_file.to_string_lossy(),
        "serverExists": state.server_file.exists(),
        "serverVersion": mirror::SERVER_VERSION,
        "wsPort": port
    })
}

#[tauri::command]
fn task_run_now(state: State<'_, Arc<AppState>>, id: String) -> Result<bool, String> {
    let tasks = scheduler::load_tasks(&state);
    let task = tasks
        .into_iter()
        .find(|t| t.id == id)
        .ok_or_else(|| format!("未找到任务 {id}"))?;
    Ok(state.scheduler.trigger(state.inner().clone(), task))
}

#[tauri::command]
fn task_stop(state: State<'_, Arc<AppState>>, id: String) -> bool {
    state.scheduler.stop_task(&state, &id)
}

#[tauri::command]
fn task_status(state: State<'_, Arc<AppState>>) -> Value {
    json!({
        "running": state.scheduler.running_ids(),
        "logs": state.scheduler.logs_snapshot()
    })
}

#[tauri::command]
fn adbkey_status(state: State<'_, Arc<AppState>>) -> Result<adbkey::AdbKeyStatus, String> {
    adbkey::status(&state.data_dir).map_err(|e| format!("{e:#}"))
}

#[tauri::command]
async fn adbkey_import(
    state: State<'_, Arc<AppState>>,
    paths: Vec<String>,
    mode: String,
    name: Option<String>,
    restart_adb: bool,
) -> Result<adbkey::ImportResult, String> {
    let (imported_key, imported_pub, backup_path) =
        adbkey::import_keys(&state.data_dir, &paths, &mode, name.as_deref())
            .map_err(|e| format!("{e:#}"))?;

    let mut restarted_adb = false;
    if restart_adb {
        state.mirror.stop_all().await;
        state.adb.restart_server().await.map_err(|e| format!("密钥已导入，但重启 ADB 失败: {e:#}"))?;
        restarted_adb = true;
    }

    Ok(adbkey::ImportResult {
        mode,
        imported_key,
        imported_pub,
        backup_path,
        restarted_adb,
    })
}

#[tauri::command]
async fn adbkey_restore(
    state: State<'_, Arc<AppState>>,
    source_path: String,
    restart_adb: bool,
) -> Result<adbkey::ImportResult, String> {
    let (imported_key, imported_pub, backup_path) =
        adbkey::import_keys(&state.data_dir, &[source_path], "replace", None)
            .map_err(|e| format!("{e:#}"))?;
    let mut restarted_adb = false;
    if restart_adb {
        state.mirror.stop_all().await;
        state.adb.restart_server().await.map_err(|e| format!("已恢复，但重启 ADB 失败: {e:#}"))?;
        restarted_adb = true;
    }
    Ok(adbkey::ImportResult {
        mode: "replace".into(),
        imported_key,
        imported_pub,
        backup_path,
        restarted_adb,
    })
}

#[tauri::command]
async fn adbkey_delete_vendor(
    state: State<'_, Arc<AppState>>,
    name: String,
    restart_adb: bool,
) -> Result<(), String> {
    adbkey::delete_vendor_key(&state.data_dir, &name).map_err(|e| format!("{e:#}"))?;
    if restart_adb {
        state.mirror.stop_all().await;
        let _ = state.adb.restart_server().await;
    }
    Ok(())
}

#[tauri::command]
fn adbkey_backup(state: State<'_, Arc<AppState>>, label: Option<String>) -> Result<Option<String>, String> {
    adbkey::backup_default(&state.data_dir, label.as_deref())
        .map(|o| o.map(|p| p.to_string_lossy().to_string()))
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
fn adbkey_export(target_dir: String) -> Result<Vec<String>, String> {
    adbkey::export_default(&target_dir).map_err(|e| format!("{e:#}"))
}

#[tauri::command]
async fn adbkey_restart_adb(state: State<'_, Arc<AppState>>) -> Result<(), String> {
    state.mirror.stop_all().await;
    state.adb.restart_server().await.map_err(|e| format!("{e:#}"))
}

#[tauri::command]
fn adbkey_open_dir() -> Result<String, String> {
    adbkey::open_android_dir().map_err(|e| format!("{e:#}"))
}

#[tauri::command]
async fn ai_test(config: ai::AiConfig) -> Result<String, String> {
    ai::test_connection(&config)
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
async fn ai_generate_addresses(
    req: ai::AiGenerateRequest,
) -> Result<Vec<ai::GeneratedAddress>, String> {
    ai::generate_addresses(&req)
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
async fn geo_search(query: String, coord_system: String) -> Result<Vec<geo::GeoSearchItem>, String> {
    geo::search(&query, &coord_system)
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
async fn geo_reverse(lat: f64, lng: f64, coord_system: String) -> Result<String, String> {
    geo::reverse(lat, lng, &coord_system)
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
async fn updater_check() -> Result<updater::UpdateInfo, String> {
    updater::check_update().await.map_err(|e| format!("{e:#}"))
}

#[tauri::command]
async fn updater_install(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    asset_url: String,
    asset_name: String,
    asset_size: u64,
) -> Result<String, String> {
    let path = updater::download_and_install(&app, &asset_url, &asset_name, asset_size)
        .await
        .map_err(|e| format!("{e:#}"))?;
    // On Windows NSIS/MSI install, close running sessions and exit shortly so the installer can replace MirrorHub.exe cleanly.
    #[cfg(windows)]
    {
        if asset_name.to_ascii_lowercase().ends_with(".exe")
            || asset_name.to_ascii_lowercase().ends_with(".msi")
        {
            let st = state.inner().clone();
            let app_c = app.clone();
            tokio::spawn(async move {
                st.proxy.stop_all();
                st.location.stop_all();
                st.mirror.stop_all().await;
                tokio::time::sleep(std::time::Duration::from_millis(900)).await;
                app_c.exit(0);
            });
        }
    }
    #[cfg(not(windows))]
    let _ = state;
    Ok(path)
}

#[tauri::command]
fn cluster_get_info(state: State<'_, Arc<AppState>>) -> Value {
    let cfg = state.cluster.config();
    let port = state.ws_port.load(Ordering::Relaxed);
    let lan_ip = cluster::local_lan_ip().unwrap_or_else(|| "127.0.0.1".to_string());
    let host_for_url = if cfg.remote_enabled { lan_ip.as_str() } else { "127.0.0.1" };
    let clusters = state.cluster.clusters_snapshot(state.inner());
    let agent_status = state.cluster.agent_status();
    json!({
        "config": cfg,
        "lanIp": lan_ip,
        "boundPort": port,
        "adminUrl": format!("http://{host_for_url}:{port}/admin"),
        "localAdminUrl": format!("http://127.0.0.1:{port}/admin"),
        "agentWsUrl": format!("ws://{host_for_url}:{port}/cluster/agent"),
        "agentStatus": agent_status,
        "clusters": clusters
    })
}

#[tauri::command]
async fn cluster_save_config(
    state: State<'_, Arc<AppState>>,
    config: ClusterConfig,
) -> Result<Value, String> {
    let prev = state.cluster.config();
    let saved = state
        .cluster
        .set_config(&state.store, config)
        .map_err(|e| format!("{e:#}"))?;

    // Hot-restart HTTP/WS listener if bind mode or port changed
    if prev.remote_enabled != saved.remote_enabled || prev.listen_port != saved.listen_port {
        let bound = ws::start_server(state.inner().clone(), saved.listen_port, saved.remote_enabled).await;
        state.ws_port.store(bound, Ordering::Relaxed);
        let _ = state.app.emit(
            "ws-ready",
            json!({
                "port": bound,
                "apiUrl": format!("ws://127.0.0.1:{bound}/"),
                "streamBaseUrl": format!("ws://127.0.0.1:{bound}/stream")
            }),
        );
    }

    // Restart outbound Agent connector when mode or Hub endpoint changes
    state.cluster.restart_agent_connector(state.inner().clone());
    Ok(cluster_get_info(state))
}

#[tauri::command]
async fn cluster_dispatch(state: State<'_, Arc<AppState>>, req: Value) -> Result<Value, String> {
    state
        .cluster
        .dispatch_cluster(state.inner(), req)
        .await
        .map_err(|e| format!("{e:#}"))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .setup(|app| {
            let handle = app.handle().clone();
            let res_dir = app.path().resource_dir().ok();
            let adb_path = locate_adb_with_dev_fallback(res_dir.as_deref());
            let server_file = locate_server(res_dir.as_deref());
            let data_dir = app
                .path()
                .app_data_dir()
                .unwrap_or_else(|_| std::env::temp_dir().join("MirrorHub"));
            let store = Arc::new(Store::open(data_dir.join("store.json")));
            let adb = Adb::new(adb_path).with_vendor_keys(adbkey::vendor_dir(&data_dir));
            let mirror = MirrorManager::new(adb.clone(), server_file.clone(), handle.clone());
            let proxy = ProxyManager::new();
            let location = LocationManager::new();
            let registry = Arc::new(Registry::default());
            let scheduler = Scheduler::new();
            let cluster_mgr = ClusterManager::new(&store);
            let cluster_cfg = cluster_mgr.config();

            let preferred_port = if cluster_cfg.listen_port > 0 {
                cluster_cfg.listen_port
            } else {
                store
                    .get("settings")
                    .get("wsPort")
                    .and_then(|v| v.as_u64())
                    .map(|p| p as u16)
                    .unwrap_or(ws::DEFAULT_WS_PORT)
            };

            let state = Arc::new(AppState {
                adb,
                server_file,
                data_dir,
                mirror,
                proxy,
                location,
                registry,
                store,
                scheduler,
                cluster: cluster_mgr,
                ws_port: AtomicU16::new(preferred_port),
                app: handle,
            });

            app.manage(state.clone());

            // Start local / B/S HTTP+WS server (stream + automation API + /admin + /cluster/agent)
            let st_ws = state.clone();
            let remote_enabled = cluster_cfg.remote_enabled;
            tauri::async_runtime::spawn(async move {
                let bound = ws::start_server(st_ws.clone(), preferred_port, remote_enabled).await;
                st_ws.ws_port.store(bound, Ordering::Relaxed);
                let _ = st_ws.app.emit(
                    "ws-ready",
                    json!({
                        "port": bound,
                        "apiUrl": format!("ws://127.0.0.1:{bound}/"),
                        "streamBaseUrl": format!("ws://127.0.0.1:{bound}/stream")
                    }),
                );
            });

            // Start outbound cluster Agent connector if configured in agent mode
            state.cluster.restart_agent_connector(state.clone());

            // Start ADB device tracker
            let st_dev = state.clone();
            tauri::async_runtime::spawn(async move {
                devices::track(st_dev).await;
            });

            // Start scheduled task loop
            let st_sched = state.clone();
            tauri::async_runtime::spawn(async move {
                scheduler::run_loop(st_sched).await;
            });

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            api_call,
            store_get_all,
            store_set,
            ws_info,
            env_info,
            task_run_now,
            task_stop,
            task_status,
            adbkey_status,
            adbkey_import,
            adbkey_restore,
            adbkey_delete_vendor,
            adbkey_backup,
            adbkey_export,
            adbkey_restart_adb,
            adbkey_open_dir,
            ai_test,
            ai_generate_addresses,
            geo_search,
            geo_reverse,
            updater_check,
            updater_install,
            cluster_get_info,
            cluster_save_config,
            cluster_dispatch
        ])
        .build(tauri::generate_context!())
        .expect("构建 MirrorHub 应用失败");

    app.run(|app_handle, event| {
        if let RunEvent::Exit = event {
            if let Some(state) = app_handle.try_state::<Arc<AppState>>() {
                state.proxy.stop_all();
                state.location.stop_all();
                tauri::async_runtime::block_on(state.mirror.stop_all());
            }
        }
    });
}
