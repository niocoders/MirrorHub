import React, { useState } from "react";
import { taskRunNow, taskStop } from "../lib/ipc";
import type { DeviceGroup, ScheduledTask, TaskLogEntry, TaskStep } from "../types";

interface TasksViewProps {
  tasks: ScheduledTask[];
  groups: DeviceGroup[];
  selectedSerials: Set<string>;
  runningTaskIds: string[];
  taskLogs: TaskLogEntry[];
  onSaveTasks: (tasks: ScheduledTask[]) => void;
  onToast: (msg: string, level?: "info" | "ok" | "error") => void;
}

const STEP_TEMPLATES: { label: string; step: TaskStep }[] = [
  { label: "启动应用", step: { action: "StartApp", package: "com.android.settings" } },
  { label: "等待延时", step: { action: "Sleep", ms: 2000 } },
  { label: "点击比例坐标", step: { action: "Tap", x: 0.5, y: 0.5 } },
  { label: "滑动屏幕", step: { action: "Swipe", x1: 0.5, y1: 0.78, x2: 0.5, y2: 0.25, duration: 320 } },
  { label: "输入文字", step: { action: "Text", text: "Hello MirrorHub" } },
  { label: "按键 (Home/Back)", step: { action: "Key", code: "home" } },
  { label: "执行 ADB Shell", step: { action: "Shell", command: "input keyevent 224" } },
  { label: "批量截图", step: { action: "Screenshot", save: true } },
  { label: "亮屏", step: { action: "ScreenOn" } },
  { label: "息屏", step: { action: "ScreenOff" } },
];

export const TasksView: React.FC<TasksViewProps> = ({
  tasks,
  groups,
  selectedSerials,
  runningTaskIds,
  taskLogs,
  onSaveTasks,
  onToast,
}) => {
  const [selectedTaskId, setSelectedTaskId] = useState<string>(tasks[0]?.id || "");
  const activeTask = tasks.find((t) => t.id === selectedTaskId) || tasks[0] || null;

  const createTask = () => {
    const t: ScheduledTask = {
      id: `task-${Date.now()}`,
      name: `自动化任务 ${tasks.length + 1}`,
      enabled: false,
      mode: "manual",
      intervalSec: 300,
      timeOfDay: "09:00",
      devices: "all",
      steps: [
        { action: "ScreenOn" },
        { action: "Sleep", ms: 1000 },
        { action: "Swipe", x1: 0.5, y1: 0.78, x2: 0.5, y2: 0.22, duration: 300 },
      ],
    };
    const next = [...tasks, t];
    onSaveTasks(next);
    setSelectedTaskId(t.id);
  };

  const updateTask = (id: string, patch: Partial<ScheduledTask>) => {
    onSaveTasks(tasks.map((t) => (t.id === id ? { ...t, ...patch } : t)));
  };

  const deleteTask = (id: string) => {
    const next = tasks.filter((t) => t.id !== id);
    onSaveTasks(next);
    if (selectedTaskId === id) {
      setSelectedTaskId(next[0]?.id || "");
    }
  };

  const updateStep = (task: ScheduledTask, idx: number, patch: Record<string, unknown>) => {
    const nextSteps = task.steps.map((s, i) => (i === idx ? { ...s, ...patch } : s));
    updateTask(task.id, { steps: nextSteps });
  };

  const moveStep = (task: ScheduledTask, idx: number, dir: -1 | 1) => {
    const target = idx + dir;
    if (target < 0 || target >= task.steps.length) return;
    const copy = [...task.steps];
    [copy[idx], copy[target]] = [copy[target], copy[idx]];
    updateTask(task.id, { steps: copy });
  };

  const removeStep = (task: ScheduledTask, idx: number) => {
    updateTask(task.id, { steps: task.steps.filter((_, i) => i !== idx) });
  };

  const handleRun = async (id: string) => {
    try {
      const started = await taskRunNow(id);
      if (started) onToast("任务已启动执行", "ok");
      else onToast("该任务正在运行中", "info");
    } catch (e) {
      onToast(`启动任务失败: ${String(e)}`, "error");
    }
  };

  const handleStop = async (id: string) => {
    await taskStop(id);
    onToast("已请求停止任务", "info");
  };

  return (
    <div className="workspace">
      <div className="toolbar">
        <button className="btn btn-sm btn-primary" onClick={createTask}>
          + 新建自动化任务
        </button>
        <span className="pill">共 {tasks.length} 个任务</span>
        <span className="pill ok">运行中：{runningTaskIds.length}</span>
      </div>

      <div className="page-scroll">
        <div className="cards-grid" style={{ gridTemplateColumns: "300px 1fr 340px" }}>
          {/* Task List */}
          <div className="panel-card">
            <h3>🕒 任务列表</h3>
            {tasks.length === 0 ? (
              <div style={{ color: "var(--text-muted)", fontSize: 12 }}>
                点击左上角“新建自动化任务”即可可视化编排步骤，支持定时循环与每日定时执行。
              </div>
            ) : (
              <div className="col">
                {tasks.map((t) => {
                  const isRunning = runningTaskIds.includes(t.id);
                  return (
                    <div
                      key={t.id}
                      className={`device-row ${activeTask?.id === t.id ? "selected" : ""}`}
                      style={{ cursor: "pointer", flexDirection: "column", gap: 6 }}
                      onClick={() => setSelectedTaskId(t.id)}
                    >
                      <div className="row-between" style={{ width: "100%" }}>
                        <div className="row" style={{ gap: 6 }}>
                          <span className={`dot ${isRunning ? "accent" : t.enabled ? "ok" : ""}`} />
                          <strong>{t.name}</strong>
                        </div>
                        <label
                          className="row"
                          style={{ fontSize: 11, color: "var(--text-dim)" }}
                          onClick={(e) => e.stopPropagation()}
                        >
                          <input
                            type="checkbox"
                            checked={t.enabled}
                            onChange={(e) => updateTask(t.id, { enabled: e.target.checked })}
                          />
                          启用
                        </label>
                      </div>
                      <div style={{ fontSize: 11, color: "var(--text-dim)" }}>
                        模式：
                        {t.mode === "manual"
                          ? "手动触发"
                          : t.mode === "interval"
                          ? `每 ${t.intervalSec} 秒循环`
                          : `每日 ${t.timeOfDay}`}
                        {" · "}
                        {t.steps.length} 步
                      </div>
                      {t.lastRunAt && (
                        <div style={{ fontSize: 10.5, color: "var(--text-muted)" }}>
                          上次：{t.lastRunAt} ({t.lastStatus || "-"})
                        </div>
                      )}
                      <div className="row" style={{ gap: 4 }} onClick={(e) => e.stopPropagation()}>
                        {isRunning ? (
                          <button className="btn btn-xs btn-danger" onClick={() => handleStop(t.id)}>
                            停止
                          </button>
                        ) : (
                          <button className="btn btn-xs btn-ok" onClick={() => handleRun(t.id)}>
                            立即运行
                          </button>
                        )}
                        <button className="btn btn-xs btn-danger" onClick={() => deleteTask(t.id)}>
                          删除
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Visual Step Editor */}
          <div className="panel-card">
            <h3>🧩 步骤编排与调度设置</h3>
            {!activeTask ? (
              <div style={{ color: "var(--text-muted)" }}>请先在左侧选择或新建一个任务</div>
            ) : (
              <div className="col" style={{ gap: 10 }}>
                <div className="row">
                  <input
                    className="input"
                    value={activeTask.name}
                    onChange={(e) => updateTask(activeTask.id, { name: e.target.value })}
                    placeholder="任务名称"
                  />
                  <select
                    className="select"
                    style={{ width: 140 }}
                    value={activeTask.mode}
                    onChange={(e) =>
                      updateTask(activeTask.id, {
                        mode: e.target.value as ScheduledTask["mode"],
                      })
                    }
                  >
                    <option value="manual">仅手动执行</option>
                    <option value="interval">间隔循环</option>
                    <option value="daily">每日定时</option>
                  </select>
                  {activeTask.mode === "interval" && (
                    <input
                      type="number"
                      min={5}
                      className="input"
                      style={{ width: 100 }}
                      value={activeTask.intervalSec}
                      onChange={(e) =>
                        updateTask(activeTask.id, {
                          intervalSec: Math.max(5, Number(e.target.value) || 60),
                        })
                      }
                      title="循环间隔（秒）"
                    />
                  )}
                  {activeTask.mode === "daily" && (
                    <input
                      type="time"
                      className="input"
                      style={{ width: 120 }}
                      value={activeTask.timeOfDay || "09:00"}
                      onChange={(e) => updateTask(activeTask.id, { timeOfDay: e.target.value })}
                    />
                  )}
                </div>

                {/* Target devices selector */}
                <div className="row">
                  <span style={{ fontSize: 12, color: "var(--text-dim)", whiteSpace: "nowrap" }}>
                    执行设备
                  </span>
                  <select
                    className="select"
                    value={
                      typeof activeTask.devices === "string"
                        ? activeTask.devices
                        : "__custom__"
                    }
                    onChange={(e) => {
                      if (e.target.value === "__selected__") {
                        updateTask(activeTask.id, { devices: Array.from(selectedSerials) });
                      } else {
                        updateTask(activeTask.id, { devices: e.target.value });
                      }
                    }}
                  >
                    <option value="all">全部在线设备</option>
                    {groups.map((g) => (
                      <option key={g.id} value={`group:${g.id}`}>
                        分组：{g.name} ({g.serials.length}台)
                      </option>
                    ))}
                    <option value="__selected__">
                      锁定当前侧边栏勾选设备 ({selectedSerials.size}台)
                    </option>
                    {Array.isArray(activeTask.devices) && (
                      <option value="__custom__">
                        已锁定指定设备 ({activeTask.devices.length}台)
                      </option>
                    )}
                  </select>
                </div>

                {/* Add step palette */}
                <div className="row" style={{ flexWrap: "wrap", gap: 5 }}>
                  {STEP_TEMPLATES.map((tpl) => (
                    <button
                      key={tpl.label}
                      className="btn btn-xs"
                      onClick={() =>
                        updateTask(activeTask.id, {
                          steps: [...activeTask.steps, { ...tpl.step }],
                        })
                      }
                    >
                      + {tpl.label}
                    </button>
                  ))}
                </div>

                {/* Steps list */}
                <div className="col" style={{ gap: 7 }}>
                  {activeTask.steps.map((step, idx) => (
                    <div key={idx} className="step-row">
                      <div className="row-between">
                        <strong className="mono" style={{ fontSize: 12, color: "var(--accent)" }}>
                          #{idx + 1} {step.action}
                        </strong>
                        <div className="row" style={{ gap: 4 }}>
                          <button className="btn btn-xs" onClick={() => moveStep(activeTask, idx, -1)}>
                            ↑
                          </button>
                          <button className="btn btn-xs" onClick={() => moveStep(activeTask, idx, 1)}>
                            ↓
                          </button>
                          <button
                            className="btn btn-xs btn-danger"
                            onClick={() => removeStep(activeTask, idx)}
                          >
                            删除
                          </button>
                        </div>
                      </div>

                      {/* Step-specific fields */}
                      {step.action === "Sleep" && (
                        <div className="row">
                          <span style={{ fontSize: 12, color: "var(--text-dim)" }}>毫秒(ms)</span>
                          <input
                            type="number"
                            className="input"
                            value={Number(step.ms ?? 1000)}
                            onChange={(e) =>
                              updateStep(activeTask, idx, { ms: Number(e.target.value) || 0 })
                            }
                          />
                        </div>
                      )}
                      {step.action === "Tap" && (
                        <div className="row">
                          <input
                            type="number"
                            step="0.01"
                            className="input"
                            value={Number(step.x ?? 0.5)}
                            onChange={(e) =>
                              updateStep(activeTask, idx, { x: Number(e.target.value) })
                            }
                            placeholder="x (0~1)"
                          />
                          <input
                            type="number"
                            step="0.01"
                            className="input"
                            value={Number(step.y ?? 0.5)}
                            onChange={(e) =>
                              updateStep(activeTask, idx, { y: Number(e.target.value) })
                            }
                            placeholder="y (0~1)"
                          />
                        </div>
                      )}
                      {step.action === "Swipe" && (
                        <div className="row">
                          {(["x1", "y1", "x2", "y2", "duration"] as const).map((k) => (
                            <input
                              key={k}
                              type="number"
                              step={k === "duration" ? "50" : "0.01"}
                              className="input"
                              title={k}
                              placeholder={k}
                              value={Number(step[k] ?? 0)}
                              onChange={(e) =>
                                updateStep(activeTask, idx, { [k]: Number(e.target.value) })
                              }
                            />
                          ))}
                        </div>
                      )}
                      {step.action === "Text" && (
                        <input
                          className="input"
                          value={String(step.text ?? "")}
                          onChange={(e) => updateStep(activeTask, idx, { text: e.target.value })}
                          placeholder="要输入的文字"
                        />
                      )}
                      {step.action === "Key" && (
                        <input
                          className="input mono"
                          value={String(step.code ?? "home")}
                          onChange={(e) => updateStep(activeTask, idx, { code: e.target.value })}
                          placeholder="home / back / recent / enter / 26..."
                        />
                      )}
                      {step.action === "StartApp" && (
                        <input
                          className="input mono"
                          value={String(step.package ?? "")}
                          onChange={(e) => updateStep(activeTask, idx, { package: e.target.value })}
                          placeholder="Android 包名"
                        />
                      )}
                      {step.action === "Shell" && (
                        <input
                          className="input mono"
                          value={String(step.command ?? "")}
                          onChange={(e) => updateStep(activeTask, idx, { command: e.target.value })}
                          placeholder="ADB Shell 命令"
                        />
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>

          {/* Live Execution Logs */}
          <div className="panel-card">
            <h3>📜 实时执行日志</h3>
            <div className="log-box mono" style={{ maxHeight: 560, flex: 1 }}>
              {taskLogs.length === 0 ? (
                <span style={{ color: "var(--text-muted)" }}>暂无任务日志</span>
              ) : (
                taskLogs.map((l, i) => (
                  <div
                    key={i}
                    style={{
                      marginBottom: 5,
                      color:
                        l.level === "error"
                          ? "#fca5a5"
                          : l.level === "ok"
                          ? "#86efac"
                          : "#cbd5e1",
                    }}
                  >
                    [{l.time}] [{l.taskName}] {l.message}
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
