#!/usr/bin/env node
/**
 * MirrorHub Standalone Headless Cloud Cluster Hub (Zero external dependencies, Node.js 18+).
 *
 * Deploy on any Linux / Windows / macOS server (VPS or LAN host) so multiple MirrorHub
 * Desktop worker nodes (mode = "agent") can register outbound over WebSocket (NAT-friendly)
 * and be managed + live-screen-mirrored from any browser at `http://<host>:<port>/admin`.
 *
 * Usage:
 *   MIRRORHUB_TOKEN=my-secret-token node server/hub.mjs --port 8080 --host 0.0.0.0
 */

import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ADMIN_HTML_PATH = path.resolve(__dirname, "../src-tauri/web-admin/index.html");

function parseArgs() {
  const args = process.argv.slice(2);
  let host = process.env.MIRRORHUB_HOST || "0.0.0.0";
  let port = Number(process.env.MIRRORHUB_PORT || 8080);
  let token = process.env.MIRRORHUB_TOKEN || "";
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--host" && args[i + 1]) host = args[++i];
    else if (args[i] === "--port" && args[i + 1]) port = Number(args[++i]);
    else if (args[i] === "--token" && args[i + 1]) token = args[++i];
  }
  if (!token) {
    token = `mh_${crypto.randomBytes(8).toString("hex")}`;
    console.log(`[hub] 未指定 MIRRORHUB_TOKEN，已自动生成本次管理 Token: ${token}`);
  }
  return { host, port, token };
}

// ---- Minimal RFC 6455 WebSocket Server (Text + Binary + Ping/Pong/Close) ----
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

class MiniWebSocket {
  constructor(socket) {
    this.socket = socket;
    this.buf = Buffer.alloc(0);
    this.closed = false;
    this.handlers = { text: null, binary: null, close: null };

    socket.on("data", (chunk) => this._onData(chunk));
    socket.on("close", () => this._emitClose());
    socket.on("error", () => this._emitClose());
  }

  on(ev, fn) {
    this.handlers[ev] = fn;
  }

  sendText(str) {
    this._sendFrame(0x1, Buffer.from(str, "utf8"));
  }

  sendBinary(buf) {
    this._sendFrame(0x2, Buffer.isBuffer(buf) ? buf : Buffer.from(buf));
  }

  close() {
    if (this.closed) return;
    try {
      this._sendFrame(0x8, Buffer.alloc(0));
    } catch {}
    try {
      this.socket.end();
    } catch {}
    this._emitClose();
  }

  _sendFrame(opcode, payload) {
    if (this.closed || this.socket.destroyed) return;
    const len = payload.length;
    let header;
    if (len < 126) {
      header = Buffer.alloc(2);
      header[0] = 0x80 | opcode;
      header[1] = len;
    } else if (len < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    this.socket.write(Buffer.concat([header, payload]));
  }

  _onData(chunk) {
    this.buf = Buffer.concat([this.buf, chunk]);
    while (this.buf.length >= 2) {
      const b0 = this.buf[0];
      const b1 = this.buf[1];
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;

      if (len === 126) {
        if (this.buf.length < 4) return;
        len = this.buf.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (this.buf.length < 10) return;
        len = Number(this.buf.readBigUInt64BE(2));
        offset = 10;
      }
      const maskLen = masked ? 4 : 0;
      if (this.buf.length < offset + maskLen + len) return;

      let payload = this.buf.subarray(offset + maskLen, offset + maskLen + len);
      if (masked) {
        const mask = this.buf.subarray(offset, offset + 4);
        const unmasked = Buffer.allocUnsafe(len);
        for (let i = 0; i < len; i++) unmasked[i] = payload[i] ^ mask[i & 3];
        payload = unmasked;
      } else {
        payload = Buffer.from(payload);
      }
      this.buf = this.buf.subarray(offset + maskLen + len);

      if (opcode === 0x8) {
        this.close();
        return;
      } else if (opcode === 0x9) {
        this._sendFrame(0xa, payload); // Pong
      } else if (opcode === 0x1) {
        this.handlers.text?.(payload.toString("utf8"));
      } else if (opcode === 0x2) {
        this.handlers.binary?.(payload);
      }
    }
  }

  _emitClose() {
    if (this.closed) return;
    this.closed = true;
    this.handlers.close?.();
  }
}

function upgradeToWs(req, socket) {
  const key = req.headers["sec-websocket-key"];
  if (!key) {
    socket.destroy();
    return null;
  }
  const accept = crypto.createHash("sha1").update(key + WS_GUID).digest("base64");
  socket.write(
    "HTTP/1.1 101 Switching Protocols\r\n" +
      "Upgrade: websocket\r\n" +
      "Connection: Upgrade\r\n" +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
  );
  return new MiniWebSocket(socket);
}

// ---- Cluster Hub State ----
const { host, port, token: ADMIN_TOKEN } = parseArgs();
const adminHtml = fs.readFileSync(ADMIN_HTML_PATH, "utf8");

/** @type {Map<string, {clusterId:string, clusterName:string, remoteAddr:string, connectedAt:string, lastSeen:number, devices:any[], ws:MiniWebSocket, pendingRpc:Map<string, any>, streams:Map<string, MiniWebSocket>}>} */
const agents = new Map();

function extractToken(req, urlObj) {
  const auth = req.headers.authorization || "";
  if (auth.toLowerCase().startsWith("bearer ")) return auth.slice(7).trim();
  if (req.headers["x-mirrorhub-token"]) return String(req.headers["x-mirrorhub-token"]).trim();
  return urlObj.searchParams.get("token") || "";
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
      } catch (e) {
        reject(e);
      }
    });
    req.on("error", reject);
  });
}

function rpcToAgent(clusterId, payload) {
  const ag = agents.get(clusterId);
  if (!ag) return Promise.reject(new Error(`集群节点 ${clusterId} 未在线`));
  const reqId = `rpc-${crypto.randomBytes(6).toString("hex")}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ag.pendingRpc.delete(reqId);
      reject(new Error(`集群节点 ${clusterId} 响应超时`));
    }, 35000);
    ag.pendingRpc.set(reqId, {
      resolve: (data) => {
        clearTimeout(timer);
        resolve(data);
      },
      reject: (err) => {
        clearTimeout(timer);
        reject(new Error(err));
      },
    });
    ag.ws.sendText(JSON.stringify({ type: "rpc", reqId, payload }));
  });
}

function sendJson(res, status, obj) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(obj));
}

const server = http.createServer(async (req, res) => {
  const urlObj = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
  const p = urlObj.pathname;

  if (p === "/" || p === "/admin" || p === "/admin/") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(adminHtml);
    return;
  }

  if (p === "/health") {
    const list = Array.from(agents.values());
    const totalDevices = list.reduce((a, n) => a + n.devices.length, 0);
    sendJson(res, 200, { ok: true, name: "MirrorHub Cloud Hub", nodes: list.length, devices: totalDevices });
    return;
  }

  if (p === "/api/auth/login" && req.method === "POST") {
    const body = await readJsonBody(req).catch(() => ({}));
    if (String(body.token || "").trim() === ADMIN_TOKEN) {
      sendJson(res, 200, { ok: true, clusterId: "cloud-hub", clusterName: "MirrorHub Cloud Hub" });
    } else {
      sendJson(res, 401, { ok: false, error: "鉴权 Token 错误" });
    }
    return;
  }

  if (extractToken(req, urlObj) !== ADMIN_TOKEN) {
    sendJson(res, 401, { ok: false, error: "未授权 (401)" });
    return;
  }

  if (p === "/api/clusters" && req.method === "GET") {
    const clusters = Array.from(agents.values())
      .map((ag) => ({
        clusterId: ag.clusterId,
        clusterName: ag.clusterName,
        isLocal: false,
        online: Date.now() - ag.lastSeen < 30000,
        remoteAddr: ag.remoteAddr,
        connectedAt: ag.connectedAt,
        deviceCount: ag.devices.length,
        onlineCount: ag.devices.filter((d) => d.state === "device").length,
        mirroringCount: ag.devices.filter((d) => !!d.mirroring).length,
        devices: ag.devices,
      }))
      .sort((a, b) => a.clusterId.localeCompare(b.clusterId));
    sendJson(res, 200, { ok: true, clusters });
    return;
  }

  if (p === "/api/dispatch" && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      const targetCluster = body.clusterId;
      delete body.clusterId;
      if (!targetCluster || targetCluster === "*" || targetCluster === "all") {
        const out = {};
        for (const cid of agents.keys()) {
          try {
            out[cid] = { ok: true, data: await rpcToAgent(cid, body) };
          } catch (e) {
            out[cid] = { ok: false, error: String(e.message || e) };
          }
        }
        sendJson(res, 200, { ok: true, data: out });
      } else {
        const data = await rpcToAgent(targetCluster, body);
        sendJson(res, 200, { ok: true, data });
      }
    } catch (e) {
      sendJson(res, 400, { ok: false, error: String(e.message || e) });
    }
    return;
  }

  sendJson(res, 404, { ok: false, error: "Not Found" });
});

server.on("upgrade", (req, socket) => {
  const urlObj = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
  const p = urlObj.pathname;

  // 1) Worker Node Agent Registration Tunnel
  if (p === "/cluster/agent") {
    const ws = upgradeToWs(req, socket);
    if (!ws) return;
    let registeredId = null;

    ws.on("text", (txt) => {
      let msg;
      try {
        msg = JSON.parse(txt);
      } catch {
        return;
      }
      if (!registeredId) {
        if (msg.type !== "hello" || msg.token !== ADMIN_TOKEN || !msg.clusterId) {
          ws.sendText(JSON.stringify({ type: "welcome", ok: false, error: "Token 或 clusterId 无效" }));
          ws.close();
          return;
        }
        registeredId = String(msg.clusterId).trim();
        const ag = {
          clusterId: registeredId,
          clusterName: String(msg.clusterName || registeredId),
          remoteAddr: req.socket.remoteAddress || "",
          connectedAt: new Date().toLocaleString(),
          lastSeen: Date.now(),
          devices: [],
          ws,
          pendingRpc: new Map(),
          streams: new Map(),
        };
        agents.set(registeredId, ag);
        ws.sendText(JSON.stringify({ type: "welcome", ok: true, hubClusterId: "cloud-hub" }));
        console.log(`[hub] 节点接入: ${registeredId} (${ag.clusterName}) from ${ag.remoteAddr}`);
        return;
      }

      const ag = agents.get(registeredId);
      if (!ag) return;
      ag.lastSeen = Date.now();

      if (msg.type === "devices" && Array.isArray(msg.devices)) {
        ag.devices = msg.devices;
      } else if (msg.type === "rpc_result") {
        const pending = ag.pendingRpc.get(msg.reqId);
        if (pending) {
          ag.pendingRpc.delete(msg.reqId);
          if (msg.ok) pending.resolve(msg.data);
          else pending.reject(msg.error || "执行失败");
        }
      } else if (msg.type === "stream_meta") {
        const viewer = ag.streams.get(msg.streamId);
        if (viewer) viewer.sendText(JSON.stringify(msg.meta));
      } else if (msg.type === "ping") {
        ws.sendText(JSON.stringify({ type: "pong" }));
      }
    });

    ws.on("binary", (buf) => {
      if (!registeredId || buf.length < 2) return;
      const ag = agents.get(registeredId);
      if (!ag) return;
      const idLen = buf.readUInt16BE(0);
      if (buf.length < 2 + idLen) return;
      const sid = buf.subarray(2, 2 + idLen).toString("utf8");
      const payload = buf.subarray(2 + idLen);
      const viewer = ag.streams.get(sid);
      if (viewer) viewer.sendBinary(payload);
    });

    ws.on("close", () => {
      if (registeredId && agents.get(registeredId)?.ws === ws) {
        const ag = agents.get(registeredId);
        for (const v of ag.streams.values()) v.close();
        agents.delete(registeredId);
        console.log(`[hub] 节点断开: ${registeredId}`);
      }
    });
    return;
  }

  // 2) Browser Live H.264 Remote Stream Viewer (/api/stream/:clusterId/:deviceId)
  const streamMatch = p.match(/^\/api\/stream\/([^/]+)\/([^/]+)$/);
  if (streamMatch) {
    if (extractToken(req, urlObj) !== ADMIN_TOKEN) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }
    const clusterId = decodeURIComponent(streamMatch[1]);
    const deviceId = decodeURIComponent(streamMatch[2]);
    const profile = urlObj.searchParams.get("profile") || "thumb";
    const ag = agents.get(clusterId);
    const viewerWs = upgradeToWs(req, socket);
    if (!viewerWs) return;
    if (!ag) {
      viewerWs.sendText(JSON.stringify({ type: "ended", reason: `集群节点 ${clusterId} 未在线` }));
      viewerWs.close();
      return;
    }

    const streamId = `st-${crypto.randomBytes(4).toString("hex")}`;
    ag.streams.set(streamId, viewerWs);
    ag.ws.sendText(JSON.stringify({ type: "stream_open", streamId, deviceId, profile }));

    viewerWs.on("text", (t) => {
      if (t === "reset") {
        ag.ws.sendText(JSON.stringify({ type: "stream_reset", streamId }));
      }
    });
    viewerWs.on("close", () => {
      ag.streams.delete(streamId);
      ag.ws.sendText(JSON.stringify({ type: "stream_close", streamId }));
    });
    return;
  }

  socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
  socket.destroy();
});

server.listen(port, host, () => {
  console.log("=========================================================");
  console.log("  MirrorHub Cloud Cluster Hub 已启动 (B/S 远程控制后台)");
  console.log(`  Web 后台地址 : http://${host === "0.0.0.0" ? "<服务器IP>" : host}:${port}/admin`);
  console.log(`  Agent 接入点 : ws://${host === "0.0.0.0" ? "<服务器IP>" : host}:${port}/cluster/agent`);
  console.log(`  管理 Token   : ${ADMIN_TOKEN}`);
  console.log("=========================================================");
});
