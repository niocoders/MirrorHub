import React, { useEffect, useRef, useState } from "react";
import { apiCall } from "../lib/ipc";
import { mapKeyToAndroid } from "../lib/keyMap";
import { VideoStreamPlayer } from "../lib/videoDecoder";

interface DeviceScreenProps {
  serial: string;
  streamBaseUrl: string;
  active: boolean;
  /** Devices receiving pointer/key events (1 device normally, or all synced devices when Group Sync is ON). */
  targetDevices: string[];
  interactive: boolean;
  isMaster?: boolean;
  statusMessage?: string;
  onClickNonInteractive?: () => void;
  onDoubleClickExpand?: () => void;
  onStartMirror?: () => void;
}

interface Ripple {
  id: number;
  x: number;
  y: number;
}

export const DeviceScreen: React.FC<DeviceScreenProps> = ({
  serial,
  streamBaseUrl,
  active,
  targetDevices,
  interactive,
  isMaster = false,
  statusMessage,
  onClickNonInteractive,
  onDoubleClickExpand,
  onStartMirror,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const playerRef = useRef<VideoStreamPlayer | null>(null);
  const draggingRef = useRef(false);
  const lastMoveRef = useRef(0);

  const [streamStatus, setStreamStatus] = useState<"idle" | "connecting" | "streaming" | "ended" | "error">("idle");
  const [detail, setDetail] = useState<string>("");
  const [fps, setFps] = useState<number>(0);
  const [res, setRes] = useState<{ w: number; h: number }>({ w: 0, h: 0 });
  const [ripples, setRipples] = useState<Ripple[]>([]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!active || !canvas || !streamBaseUrl) {
      playerRef.current?.destroy();
      playerRef.current = null;
      setStreamStatus("idle");
      setFps(0);
      return;
    }

    const url = `${streamBaseUrl}/${encodeURIComponent(serial)}`;
    const player = new VideoStreamPlayer(canvas, url, {
      onStatus: (st, msg) => {
        setStreamStatus(st);
        if (msg) setDetail(msg);
      },
      onSize: (w, h) => setRes({ w, h }),
      onFps: (f) => setFps(f),
    });
    playerRef.current = player;

    return () => {
      player.destroy();
      playerRef.current = null;
    };
  }, [active, serial, streamBaseUrl]);

  /** Convert a mouse/pointer event into normalized [0..1] coordinates inside the rendered video box. */
  const getNormalizedCoords = (e: React.PointerEvent | React.WheelEvent) => {
    const canvas = canvasRef.current;
    if (!canvas) return null;
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;

    // Account for `object-fit: contain` letterboxing inside the canvas element.
    const vidW = canvas.width || rect.width;
    const vidH = canvas.height || rect.height;
    const scale = Math.min(rect.width / vidW, rect.height / vidH);
    const drawW = vidW * scale;
    const drawH = vidH * scale;
    const offX = (rect.width - drawW) / 2;
    const offY = (rect.height - drawH) / 2;

    const localX = e.clientX - rect.left - offX;
    const localY = e.clientY - rect.top - offY;
    if (localX < 0 || localY < 0 || localX > drawW || localY > drawH) return null;

    return {
      nx: Math.max(0, Math.min(1, localX / drawW)),
      ny: Math.max(0, Math.min(1, localY / drawH)),
      px: e.clientX - rect.left,
      py: e.clientY - rect.top,
    };
  };

  const addRipple = (x: number, y: number) => {
    const id = Date.now() + Math.random();
    setRipples((prev) => [...prev.slice(-4), { id, x, y }]);
    window.setTimeout(() => {
      setRipples((prev) => prev.filter((r) => r.id !== id));
    }, 420);
  };

  const targets = targetDevices.length > 0 ? targetDevices : [serial];

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!active) return;
    if (!interactive) {
      if (e.button === 0 && e.detail === 1) {
        onClickNonInteractive?.();
      }
      return;
    }
    if (e.button === 2) {
      e.preventDefault();
      apiCall({ action: "Back", devices: targets }).catch(() => {});
      return;
    }
    if (e.button !== 0) return;

    const pt = getNormalizedCoords(e);
    if (!pt) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    e.currentTarget.focus();
    draggingRef.current = true;
    addRipple(pt.px, pt.py);
    apiCall({ action: "Touch", devices: targets, act: "down", x: pt.nx, y: pt.ny }).catch(() => {});
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!interactive || !draggingRef.current) return;
    const now = performance.now();
    if (now - lastMoveRef.current < 16) return; // cap at ~60Hz
    lastMoveRef.current = now;
    const pt = getNormalizedCoords(e);
    if (!pt) return;
    apiCall({ action: "Touch", devices: targets, act: "move", x: pt.nx, y: pt.ny }).catch(() => {});
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!interactive || !draggingRef.current) return;
    draggingRef.current = false;
    const pt = getNormalizedCoords(e);
    const nx = pt ? pt.nx : 0.5;
    const ny = pt ? pt.ny : 0.5;
    apiCall({ action: "Touch", devices: targets, act: "up", x: nx, y: ny }).catch(() => {});
  };

  const handleWheel = (e: React.WheelEvent<HTMLCanvasElement>) => {
    if (!interactive || !active) return;
    const pt = getNormalizedCoords(e);
    if (!pt) return;
    const dy = e.deltaY > 0 ? -1.5 : 1.5;
    apiCall({ action: "Scroll", devices: targets, x: pt.nx, y: pt.ny, dx: 0, dy }).catch(() => {});
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLCanvasElement>) => {
    if (!interactive || !active) return;
    const mapped = mapKeyToAndroid(e.nativeEvent);
    if (!mapped) return;
    e.preventDefault();
    if (mapped.keycode !== undefined) {
      apiCall({ action: "Key", devices: targets, code: mapped.keycode }).catch(() => {});
    } else if (mapped.text) {
      apiCall({ action: "Text", devices: targets, text: mapped.text, mode: "inject" }).catch(() => {});
    }
  };

  const handleDoubleClick = (e: React.MouseEvent) => {
    if (isMaster || !onDoubleClickExpand) return;
    // Do not hijack double-click on overlay action buttons
    if ((e.target as HTMLElement)?.closest("button")) return;
    draggingRef.current = false;
    onDoubleClickExpand();
  };

  return (
    <div
      style={{
        position: "relative",
        width: "100%",
        height: "100%",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
      }}
      title={!isMaster ? "双击小屏放大高清主控" : undefined}
      onDoubleClick={handleDoubleClick}
    >
      <canvas
        ref={canvasRef}
        tabIndex={interactive ? 0 : -1}
        className="screen-canvas"
        style={{ cursor: active ? (interactive ? "crosshair" : "pointer") : "pointer" }}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        onWheel={handleWheel}
        onKeyDown={handleKeyDown}
        onContextMenu={(e) => e.preventDefault()}
      />

      {ripples.map((r) => (
        <span key={r.id} className="ripple" style={{ left: r.x, top: r.y }} />
      ))}

      {active && streamStatus === "streaming" && (
        <div className="screen-hud mono">
          {fps} FPS{res.w > 0 ? ` · ${res.w}×${res.h}` : ""}
          {isMaster ? " · HD" : ""}
        </div>
      )}

      {(!active || streamStatus !== "streaming") && (
        <div className="screen-overlay">
          {!active ? (
            <>
              <div style={{ fontSize: 12 }}>未开启投屏</div>
              {!isMaster && (
                <div style={{ fontSize: 10.5, color: "var(--text-muted)" }}>
                  双击小屏可直接放大主控
                </div>
              )}
              {onStartMirror && (
                <button
                  className="btn btn-sm btn-primary"
                  onClick={(e) => {
                    e.stopPropagation();
                    onStartMirror();
                  }}
                >
                  开始投屏
                </button>
              )}
            </>
          ) : streamStatus === "error" || streamStatus === "ended" ? (
            <>
              <div style={{ color: "#fca5a5", fontSize: 12 }}>
                {statusMessage || detail || "投屏流已中断"}
              </div>
              {onStartMirror && (
                <button
                  className="btn btn-sm"
                  onClick={(e) => {
                    e.stopPropagation();
                    onStartMirror();
                  }}
                >
                  重新连接
                </button>
              )}
            </>
          ) : (
            <div style={{ fontSize: 12 }}>正在建立视频流...</div>
          )}
        </div>
      )}
    </div>
  );
};
