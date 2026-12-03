/**
 * Low-latency WebCodecs (VideoDecoder) consumer for MirrorHub's scrcpy v5.x
 * binary WebSocket stream (`ws://127.0.0.1:<port>/stream/<serial>`).
 *
 * Packet framing (sent by Rust `ws.rs`):
 *   - Text JSON `{"type":"codec","codec":"h264"|"h265"|"av1"}`
 *   - Text JSON `{"type":"ended","reason":"..."}`
 *   - Binary:
 *       12-byte big-endian scrcpy v5 header:
 *         * Session packet (bit 63 set): [flags:4][width:4][height:4]
 *         * Media packet (bit 63 clear):
 *             bit 62 = config packet (SPS/PPS Annex-B)
 *             bit 61 = key frame
 *             bits 0..60 = PTS (us)
 *             bytes 8..12 = payload length
 *             bytes 12.. = raw MediaCodec payload
 *
 * Strategy for 30-80 concurrent streams:
 *   - Prefer hardware acceleration + optimizeForLatency.
 *   - Prepend cached Annex-B SPS/PPS config before every keyframe so
 *     VideoDecoder configures cleanly without AVCC conversion and recovers
 *     instantly on rotation or profile switch.
 *   - Drop delta frames whenever decodeQueueSize > 2 to keep latency ~30-60ms.
 *   - Always close VideoFrame immediately after drawImage to avoid GPU leaks.
 */

export interface StreamCallbacks {
  onStatus?: (status: "connecting" | "streaming" | "ended" | "error", detail?: string) => void;
  onSize?: (width: number, height: number) => void;
  onFps?: (fps: number) => void;
}

const FLAG_SESSION = 0x80000000;
const FLAG_CONFIG = 0x40000000;
const FLAG_KEY = 0x20000000;

/** Parse profile/constraint/level bytes from an Annex-B H.264 SPS NAL unit. */
function parseH264CodecString(config: Uint8Array): string {
  for (let i = 0; i + 4 < config.length; i++) {
    let startLen = 0;
    if (
      config[i] === 0 &&
      config[i + 1] === 0 &&
      config[i + 2] === 0 &&
      config[i + 3] === 1
    ) {
      startLen = 4;
    } else if (config[i] === 0 && config[i + 1] === 0 && config[i + 2] === 1) {
      startLen = 3;
    }
    if (startLen > 0) {
      const naluIdx = i + startLen;
      if (naluIdx + 3 < config.length && (config[naluIdx] & 0x1f) === 7) {
        const p = config[naluIdx + 1].toString(16).padStart(2, "0");
        const c = config[naluIdx + 2].toString(16).padStart(2, "0");
        const l = config[naluIdx + 3].toString(16).padStart(2, "0");
        return `avc1.${p}${c}${l}`;
      }
    }
  }
  return "avc1.42e01f";
}

function resolveCodecString(codec: string, config: Uint8Array | null): string {
  if (codec === "h264") {
    return config ? parseH264CodecString(config) : "avc1.42e01f";
  }
  if (codec === "h265") return "hev1.1.6.L93.B0";
  if (codec === "av1") return "av01.0.04M.08";
  return "avc1.42e01f";
}

export class VideoStreamPlayer {
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D | null;
  private url: string;
  private cb: StreamCallbacks;

  private ws: WebSocket | null = null;
  private decoder: VideoDecoder | null = null;
  private codecName = "h264";
  private configPacket: Uint8Array | null = null;
  private configured = false;
  private waitingForKey = true;
  private destroyed = false;

  private width = 0;
  private height = 0;
  private frameCount = 0;
  private fpsTimer: number | null = null;
  private reconnectTimer: number | null = null;

  constructor(canvas: HTMLCanvasElement, url: string, cb: StreamCallbacks = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d", { alpha: false, desynchronized: true });
    this.url = url;
    this.cb = cb;

    this.fpsTimer = window.setInterval(() => {
      this.cb.onFps?.(this.frameCount);
      this.frameCount = 0;
    }, 1000);

    this.connect();
  }

  private connect() {
    if (this.destroyed) return;
    if (typeof VideoDecoder === "undefined") {
      this.cb.onStatus?.("error", "当前 WebView 不支持 WebCodecs VideoDecoder");
      return;
    }

    this.cb.onStatus?.("connecting");
    const ws = new WebSocket(this.url);
    ws.binaryType = "arraybuffer";
    this.ws = ws;

    ws.onmessage = (ev) => {
      if (this.destroyed) return;
      if (typeof ev.data === "string") {
        this.handleText(ev.data);
      } else if (ev.data instanceof ArrayBuffer) {
        this.handleBinary(ev.data);
      }
    };

    ws.onerror = () => {
      if (!this.destroyed) {
        this.cb.onStatus?.("error", "视频流连接失败");
      }
    };

    ws.onclose = () => {
      if (this.destroyed) return;
      this.reconnectTimer = window.setTimeout(() => this.connect(), 1200);
    };
  }

  private handleText(raw: string) {
    try {
      const msg = JSON.parse(raw) as { type: string; codec?: string; reason?: string };
      if (msg.type === "codec" && msg.codec) {
        this.codecName = msg.codec;
        this.resetDecoder();
      } else if (msg.type === "ended") {
        this.resetDecoder();
        this.cb.onStatus?.("ended", msg.reason);
      }
    } catch {
      // ignore malformed text
    }
  }

  private handleBinary(buf: ArrayBuffer) {
    if (buf.byteLength < 12) return;
    const view = new DataView(buf);
    const hi = view.getUint32(0, false);
    const lo = view.getUint32(4, false);

    if ((hi & FLAG_SESSION) !== 0) {
      const w = view.getUint32(4, false);
      const h = view.getUint32(8, false);
      this.width = w;
      this.height = h;
      if (w > 0 && h > 0) {
        if (this.canvas.width !== w || this.canvas.height !== h) {
          this.canvas.width = w;
          this.canvas.height = h;
        }
        this.cb.onSize?.(w, h);
      }
      this.resetDecoder();
      return;
    }

    const isConfig = (hi & FLAG_CONFIG) !== 0;
    const isKey = (hi & FLAG_KEY) !== 0;
    const payload = new Uint8Array(buf, 12);

    if (isConfig) {
      this.configPacket = new Uint8Array(payload);
      this.ensureConfigured();
      return;
    }

    if (!this.configured) {
      if (this.configPacket || this.codecName !== "h264") {
        this.ensureConfigured();
      } else {
        return;
      }
    }

    if (!this.decoder || this.decoder.state !== "configured") {
      return;
    }

    if (this.waitingForKey) {
      if (!isKey) return;
      this.waitingForKey = false;
    }

    // Back-pressure protection for 30-80 simultaneous walls: skip delta frames if falling behind
    if (!isKey && this.decoder.decodeQueueSize > 2) {
      this.waitingForKey = true;
      this.requestReset();
      return;
    }

    let data: Uint8Array = payload;
    if (isKey && this.configPacket && this.configPacket.byteLength > 0) {
      const merged = new Uint8Array(this.configPacket.byteLength + payload.byteLength);
      merged.set(this.configPacket, 0);
      merged.set(payload, this.configPacket.byteLength);
      data = merged;
    }

    const ptsHi = hi & 0x1fffffff;
    const timestamp = ptsHi * 4294967296 + lo;

    try {
      this.decoder.decode(
        new EncodedVideoChunk({
          type: isKey ? "key" : "delta",
          timestamp,
          data,
        })
      );
    } catch {
      this.waitingForKey = true;
      this.requestReset();
    }
  }

  private ensureConfigured() {
    const codec = resolveCodecString(this.codecName, this.configPacket);
    try {
      if (!this.decoder || this.decoder.state === "closed") {
        this.decoder = new VideoDecoder({
          output: (frame) => this.renderFrame(frame),
          error: () => {
            this.resetDecoder();
            this.requestReset();
          },
        });
      }
      this.decoder.configure({
        codec,
        optimizeForLatency: true,
        hardwareAcceleration: "prefer-hardware",
        codedWidth: this.width || undefined,
        codedHeight: this.height || undefined,
      });
      this.configured = true;
      this.waitingForKey = true;
    } catch (err) {
      this.cb.onStatus?.("error", `解码器初始化失败: ${String(err)}`);
    }
  }

  private renderFrame(frame: VideoFrame) {
    try {
      if (this.destroyed || !this.ctx) return;
      const w = frame.displayWidth;
      const h = frame.displayHeight;
      if (w > 0 && h > 0 && (this.canvas.width !== w || this.canvas.height !== h)) {
        this.canvas.width = w;
        this.canvas.height = h;
        this.ctx.imageSmoothingEnabled = true;
        this.ctx.imageSmoothingQuality = "high";
        this.cb.onSize?.(w, h);
      }
      this.ctx.drawImage(frame, 0, 0, this.canvas.width, this.canvas.height);
      this.frameCount++;
      this.cb.onStatus?.("streaming");
    } finally {
      frame.close();
    }
  }

  public requestReset() {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send("reset");
    }
  }

  private resetDecoder() {
    this.configured = false;
    this.waitingForKey = true;
    if (this.decoder) {
      try {
        if (this.decoder.state !== "closed") {
          this.decoder.close();
        }
      } catch {
        // ignore
      }
      this.decoder = null;
    }
  }

  public destroy() {
    this.destroyed = true;
    if (this.fpsTimer !== null) clearInterval(this.fpsTimer);
    if (this.reconnectTimer !== null) clearTimeout(this.reconnectTimer);
    this.resetDecoder();
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
  }
}
