//! Scheduled & manual automation task runner.
//!
//! Tasks are stored in `Store` under the `"tasks"` key as a JSON array.
//! Each task contains a target device selector (`"all"`, `"group:<id>"`, or
//! a list of serials) and an ordered list of steps using the unified JSON API
//! schema (`Tap`, `Swipe`, `Text`, `Key`, `StartApp`, `StopApp`, `Shell`,
//! `Sleep`, `Screenshot`, `ScreenOn`, `ScreenOff`, etc.).

use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use chrono::{Local, Timelike};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::Emitter;
use tokio::task::JoinHandle;

use crate::api;
use crate::AppState;

const MAX_LOGS: usize = 200;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduledTask {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub enabled: bool,
    /// "manual" | "interval" | "daily"
    #[serde(default = "default_mode")]
    pub mode: String,
    /// Interval in seconds (when mode == "interval")
    #[serde(default = "default_interval")]
    pub interval_sec: u64,
    /// "HH:MM" in local time (when mode == "daily")
    #[serde(default)]
    pub time_of_day: String,
    /// "all" | "group:<id>" | ["serial1", ...]
    #[serde(default = "default_devices")]
    pub devices: Value,
    #[serde(default)]
    pub steps: Vec<Value>,
    #[serde(default)]
    pub last_run_at: Option<String>,
    #[serde(default)]
    pub last_status: Option<String>,
}

fn default_mode() -> String {
    "manual".into()
}
fn default_interval() -> u64 {
    300
}
fn default_devices() -> Value {
    json!("all")
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskLogEntry {
    pub time: String,
    pub task_id: String,
    pub task_name: String,
    /// info | ok | error
    pub level: String,
    pub message: String,
}

#[derive(Default)]
pub struct Scheduler {
    running: Mutex<HashMap<String, JoinHandle<()>>>,
    last_interval_tick: Mutex<HashMap<String, Instant>>,
    last_daily_key: Mutex<HashMap<String, String>>,
    logs: Mutex<VecDeque<TaskLogEntry>>,
}

impl Scheduler {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    pub fn logs_snapshot(&self) -> Vec<TaskLogEntry> {
        self.logs.lock().unwrap().iter().cloned().collect()
    }

    pub fn running_ids(&self) -> Vec<String> {
        self.running.lock().unwrap().keys().cloned().collect()
    }

    fn push_log(&self, st: &AppState, entry: TaskLogEntry) {
        {
            let mut logs = self.logs.lock().unwrap();
            logs.push_front(entry.clone());
            while logs.len() > MAX_LOGS {
                logs.pop_back();
            }
        }
        let _ = st.app.emit("task-log", &entry);
    }

    fn emit_running(&self, st: &AppState) {
        let ids = self.running_ids();
        let _ = st.app.emit("tasks-running", &ids);
    }

    pub fn stop_task(&self, st: &AppState, task_id: &str) -> bool {
        let handle = self.running.lock().unwrap().remove(task_id);
        if let Some(h) = handle {
            h.abort();
            self.push_log(
                st,
                TaskLogEntry {
                    time: Local::now().format("%H:%M:%S").to_string(),
                    task_id: task_id.to_string(),
                    task_name: task_id.to_string(),
                    level: "info".into(),
                    message: "任务已手动停止".into(),
                },
            );
            self.emit_running(st);
            true
        } else {
            false
        }
    }

    pub fn trigger(&self, st: Arc<AppState>, task: ScheduledTask) -> bool {
        {
            let map = self.running.lock().unwrap();
            if map.contains_key(&task.id) {
                return false;
            }
        }
        let tid = task.id.clone();
        let insert_id = task.id.clone();
        let st2 = st.clone();
        let handle = tokio::spawn(async move {
            run_task_body(st2.clone(), task).await;
            st2.scheduler.running.lock().unwrap().remove(&tid);
            st2.scheduler.emit_running(&st2);
        });
        self.running.lock().unwrap().insert(insert_id, handle);
        self.emit_running(&st);
        true
    }
}

async fn run_task_body(st: Arc<AppState>, task: ScheduledTask) {
    let now_str = Local::now().format("%Y-%m-%d %H:%M:%S").to_string();
    st.scheduler.push_log(
        &st,
        TaskLogEntry {
            time: Local::now().format("%H:%M:%S").to_string(),
            task_id: task.id.clone(),
            task_name: task.name.clone(),
            level: "info".into(),
            message: format!("开始执行，共 {} 步", task.steps.len()),
        },
    );

    let mut had_error = false;
    for (idx, step) in task.steps.iter().enumerate() {
        let mut req = step.clone();
        if let Some(obj) = req.as_object_mut() {
            if !obj.contains_key("devices") && !obj.contains_key("device") {
                obj.insert("devices".into(), task.devices.clone());
            }
        }
        let action_label = req
            .get("action")
            .and_then(|v| v.as_str())
            .unwrap_or("unknown")
            .to_string();

        match api::dispatch(&st, req).await {
            Ok(_) => {
                st.scheduler.push_log(
                    &st,
                    TaskLogEntry {
                        time: Local::now().format("%H:%M:%S").to_string(),
                        task_id: task.id.clone(),
                        task_name: task.name.clone(),
                        level: "ok".into(),
                        message: format!("步骤 {}/{} [{}] 完成", idx + 1, task.steps.len(), action_label),
                    },
                );
            }
            Err(e) => {
                had_error = true;
                st.scheduler.push_log(
                    &st,
                    TaskLogEntry {
                        time: Local::now().format("%H:%M:%S").to_string(),
                        task_id: task.id.clone(),
                        task_name: task.name.clone(),
                        level: "error".into(),
                        message: format!(
                            "步骤 {}/{} [{}] 失败: {e:#}",
                            idx + 1,
                            task.steps.len(),
                            action_label
                        ),
                    },
                );
                break;
            }
        }
    }

    let status = if had_error { "failed" } else { "ok" };
    update_task_meta(&st, &task.id, &now_str, status);
    st.scheduler.push_log(
        &st,
        TaskLogEntry {
            time: Local::now().format("%H:%M:%S").to_string(),
            task_id: task.id.clone(),
            task_name: task.name.clone(),
            level: if had_error { "error".into() } else { "ok".into() },
            message: if had_error {
                "任务执行中止".into()
            } else {
                "任务全部完成".into()
            },
        },
    );
}

fn update_task_meta(st: &AppState, task_id: &str, last_run_at: &str, status: &str) {
    let mut val = st.store.get("tasks");
    if let Some(arr) = val.as_array_mut() {
        for item in arr.iter_mut() {
            if item.get("id").and_then(|v| v.as_str()) == Some(task_id) {
                if let Some(obj) = item.as_object_mut() {
                    obj.insert("lastRunAt".into(), json!(last_run_at));
                    obj.insert("lastStatus".into(), json!(status));
                }
            }
        }
        let _ = st.store.set("tasks", val.clone());
        let _ = st.app.emit("tasks-updated", &val);
    }
}

pub fn load_tasks(st: &AppState) -> Vec<ScheduledTask> {
    serde_json::from_value::<Vec<ScheduledTask>>(st.store.get("tasks")).unwrap_or_default()
}

/// Background ticker: checks every second if any enabled interval/daily task is due.
pub async fn run_loop(st: Arc<AppState>) {
    loop {
        tokio::time::sleep(Duration::from_secs(1)).await;
        let tasks = load_tasks(&st);
        let now = Local::now();
        let today_hm = format!("{}-{:02}:{:02}", now.format("%Y-%m-%d"), now.hour(), now.minute());
        let hm = format!("{:02}:{:02}", now.hour(), now.minute());

        for task in tasks {
            if !task.enabled || task.steps.is_empty() {
                continue;
            }
            match task.mode.as_str() {
                "interval" => {
                    let sec = task.interval_sec.max(5);
                    let due = {
                        let mut map = st.scheduler.last_interval_tick.lock().unwrap();
                        match map.get(&task.id) {
                            Some(last) if last.elapsed() < Duration::from_secs(sec) => false,
                            _ => {
                                map.insert(task.id.clone(), Instant::now());
                                true
                            }
                        }
                    };
                    if due {
                        st.scheduler.trigger(st.clone(), task);
                    }
                }
                "daily" => {
                    if task.time_of_day.trim() == hm {
                        let due = {
                            let mut map = st.scheduler.last_daily_key.lock().unwrap();
                            if map.get(&task.id).map(|s| s.as_str()) == Some(today_hm.as_str()) {
                                false
                            } else {
                                map.insert(task.id.clone(), today_hm.clone());
                                true
                            }
                        };
                        if due {
                            st.scheduler.trigger(st.clone(), task);
                        }
                    }
                }
                _ => {}
            }
        }
    }
}
