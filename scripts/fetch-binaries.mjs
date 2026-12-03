#!/usr/bin/env node
/**
 * Cross-platform helper that downloads official `scrcpy-server` (v5.0.1) and
 * platform-specific `adb` binaries into `src-tauri/resources/` before building.
 *
 * Usage:
 *   node scripts/fetch-binaries.mjs                  # auto-detect current OS
 *   node scripts/fetch-binaries.mjs --platform win   # win | mac | linux
 */

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const SCRCPY_VERSION = "5.0.1";
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const RES_DIR = path.join(ROOT, "src-tauri", "resources");

function parseTarget() {
  const idx = process.argv.indexOf("--platform");
  const arg = idx >= 0 ? process.argv[idx + 1] : null;
  if (arg) return arg.toLowerCase();
  if (process.platform === "win32") return "win";
  if (process.platform === "darwin") return "mac";
  return "linux";
}

async function download(url, dest) {
  console.log(`[fetch-binaries] Downloading ${url}`);
  const res = await fetch(url, {
    redirect: "follow",
    headers: { "User-Agent": "MirrorHub-Builder/1.0" },
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} downloading ${url}`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, buf);
  console.log(`[fetch-binaries] Saved ${dest} (${buf.length} bytes)`);
}

function extractZip(zipPath, outDir) {
  fs.mkdirSync(outDir, { recursive: true });
  if (process.platform === "win32") {
    execFileSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-Command",
        `Expand-Archive -Path '${zipPath.replace(/'/g, "''")}' -DestinationPath '${outDir.replace(/'/g, "''")}' -Force`,
      ],
      { stdio: "inherit" }
    );
  } else {
    execFileSync("unzip", ["-o", zipPath, "-d", outDir], { stdio: "inherit" });
  }
}

async function ensureScrcpyServer() {
  const dst = path.join(RES_DIR, "scrcpy-server");
  if (fs.existsSync(dst) && fs.statSync(dst).size > 100_000) {
    console.log(`[fetch-binaries] scrcpy-server already present (${dst})`);
    return;
  }
  const url = `https://github.com/Genymobile/scrcpy/releases/download/v${SCRCPY_VERSION}/scrcpy-server-v${SCRCPY_VERSION}`;
  await download(url, dst);
}

async function ensurePlatformTools(target) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mirrorhub-adb-"));
  try {
    if (target === "win") {
      const dstDir = path.join(RES_DIR, "windows");
      fs.mkdirSync(dstDir, { recursive: true });
      const needed = ["adb.exe", "AdbWinApi.dll", "AdbWinUsbApi.dll"];
      if (needed.every((f) => fs.existsSync(path.join(dstDir, f)))) {
        console.log("[fetch-binaries] Windows adb binaries already present");
        return;
      }
      const zip = path.join(tmp, "platform-tools-win.zip");
      try {
        await download("https://dl.google.com/android/repository/platform-tools-latest-windows.zip", zip);
      } catch {
        // Fallback to official scrcpy release zip which bundles adb.exe + DLLs
        await download(
          `https://github.com/Genymobile/scrcpy/releases/download/v${SCRCPY_VERSION}/scrcpy-win64-v${SCRCPY_VERSION}.zip`,
          zip
        );
      }
      const ext = path.join(tmp, "extracted");
      extractZip(zip, ext);
      for (const f of needed) {
        const found = findFileRecursive(ext, f);
        if (!found) throw new Error(`Missing ${f} in downloaded archive`);
        fs.copyFileSync(found, path.join(dstDir, f));
      }
      console.log(`[fetch-binaries] Installed Windows adb into ${dstDir}`);
    } else if (target === "mac") {
      const dstDir = path.join(RES_DIR, "macos");
      fs.mkdirSync(dstDir, { recursive: true });
      const dst = path.join(dstDir, "adb");
      if (fs.existsSync(dst)) {
        fs.chmodSync(dst, 0o755);
        console.log("[fetch-binaries] macOS adb already present");
        return;
      }
      const zip = path.join(tmp, "platform-tools-mac.zip");
      await download("https://dl.google.com/android/repository/platform-tools-latest-darwin.zip", zip);
      const ext = path.join(tmp, "extracted");
      extractZip(zip, ext);
      const found = findFileRecursive(ext, "adb");
      if (!found) throw new Error("Missing adb in macOS platform-tools zip");
      fs.copyFileSync(found, dst);
      fs.chmodSync(dst, 0o755);
      console.log(`[fetch-binaries] Installed macOS universal adb into ${dst}`);
    } else {
      const dstDir = path.join(RES_DIR, "linux");
      fs.mkdirSync(dstDir, { recursive: true });
      const dst = path.join(dstDir, "adb");
      if (fs.existsSync(dst)) {
        fs.chmodSync(dst, 0o755);
        console.log("[fetch-binaries] Linux adb already present");
        return;
      }
      const zip = path.join(tmp, "platform-tools-linux.zip");
      await download("https://dl.google.com/android/repository/platform-tools-latest-linux.zip", zip);
      const ext = path.join(tmp, "extracted");
      extractZip(zip, ext);
      const found = findFileRecursive(ext, "adb");
      if (!found) throw new Error("Missing adb in Linux platform-tools zip");
      fs.copyFileSync(found, dst);
      fs.chmodSync(dst, 0o755);
      console.log(`[fetch-binaries] Installed Linux adb into ${dst}`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function findFileRecursive(dir, filename) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isFile() && entry.name === filename) return full;
    if (entry.isDirectory()) {
      const found = findFileRecursive(full, filename);
      if (found) return found;
    }
  }
  return null;
}

async function main() {
  const target = parseTarget();
  console.log(`[fetch-binaries] Target platform: ${target}`);
  await ensureScrcpyServer();
  await ensurePlatformTools(target);
  console.log("[fetch-binaries] All bundled binaries ready.");
}

main().catch((err) => {
  console.error("[fetch-binaries] Failed:", err);
  process.exit(1);
});
