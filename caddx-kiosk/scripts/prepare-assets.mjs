// Copies the MediaPipe face-detection runtime into public/vendor and downloads
// the face model into public/models, so the kiosk never depends on a CDN.
// A failed model download is NOT fatal: the app falls back to motion detection.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const src = path.join(root, "node_modules", "@mediapipe", "tasks-vision");
const vendor = path.join(root, "public", "vendor", "mediapipe");
const modelDir = path.join(root, "public", "models");
const MODEL_URL =
  "https://storage.googleapis.com/mediapipe-models/face_detector/blaze_face_short_range/float16/1/blaze_face_short_range.tflite";
const modelFile = path.join(modelDir, "blaze_face_short_range.tflite");

function copy(from, to) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, to);
}

if (fs.existsSync(src)) {
  copy(path.join(src, "vision_bundle.mjs"), path.join(vendor, "vision_bundle.mjs"));
  for (const f of fs.readdirSync(path.join(src, "wasm"))) {
    copy(path.join(src, "wasm", f), path.join(vendor, "wasm", f));
  }
  console.log("[caddx] MediaPipe runtime copied to public/vendor/mediapipe");
} else {
  console.warn("[caddx] @mediapipe/tasks-vision not installed - camera will use motion detection");
}

// HeyGen LiveAvatar SDK (lip-synced live avatar): bundle it into one browser file.
try {
  const esbuild = await import("esbuild");
  await esbuild.build({
    entryPoints: [path.join(root, "node_modules", "@heygen", "liveavatar-web-sdk", "lib", "index.esm.js")],
    outfile: path.join(root, "public", "vendor", "liveavatar.mjs"),
    bundle: true,
    format: "esm",
    platform: "browser",
    target: "es2020",
    minify: true,
    legalComments: "none",
    logLevel: "error",
  });
  console.log("[caddx] LiveAvatar SDK bundled to public/vendor/liveavatar.mjs");
} catch (err) {
  console.warn(`[caddx] LiveAvatar SDK not bundled (${err.message}). The photo avatar will be used.`);
}

fs.mkdirSync(modelDir, { recursive: true });
if (fs.existsSync(modelFile) && fs.statSync(modelFile).size > 100_000) {
  console.log("[caddx] Face model already present");
} else {
  try {
    const res = await fetch(MODEL_URL);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    fs.writeFileSync(modelFile, Buffer.from(await res.arrayBuffer()));
    console.log("[caddx] Face model downloaded");
  } catch (err) {
    console.warn(`[caddx] Could not download face model (${err.message}). Motion detection will be used instead.`);
  }
}
