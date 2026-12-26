#!/usr/bin/env node

import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { fingerprintFile } from "./fingerprint-file.mjs";
import opentype from "opentype.js";

const execute = promisify(execFile);
const root = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const resourcesRoot = join(root, "resources");
const modelManifestPath = join(resourcesRoot, "models",
  "faster-whisper-small.en-e0e3c0a.manifest.json");
const manifestBytes = await readFile(modelManifestPath);
const modelManifest = JSON.parse(manifestBytes.toString("utf8"));

const specs = [
  {
    id: "ffmpeg", version: "8.1.2+x264-r3222", path: "bin/ffmpeg",
    licenseEvidence: "licenses/FFmpeg-GPLv2.txt", executable: true
  },
  {
    id: "ffprobe", version: "8.1.2", path: "bin/ffprobe",
    licenseEvidence: "licenses/FFmpeg-GPLv2.txt", executable: true
  },
  {
    id: "python-worker",
    version: "0.3.0+python-3.12.12+faster-whisper-1.2.1+ctranslate2-4.8.1",
    path: "worker/short-editor-worker",
    licenseEvidence: "licenses/worker-notices.txt",
    executable: true
  },
  {
    id: "inter-regular", version: fontVersion("fonts/Inter-Regular.otf"),
    path: "fonts/Inter-Regular.otf", licenseEvidence: "fonts/OFL.txt"
  },
  {
    id: "inter-bold", version: fontVersion("fonts/Inter-Bold.otf"),
    path: "fonts/Inter-Bold.otf", licenseEvidence: "fonts/OFL.txt"
  }
];

async function fontVersion(path) {
  const bytes = await readFile(join(resourcesRoot, path));
  const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  const font = opentype.parse(buffer);
  return font.names.version?.en ?? font.names.fontFamily?.en ?? "Inter";
}

for (const spec of specs) {
  if (spec.version instanceof Promise) spec.version = await spec.version;
}

const resources = [];
for (const spec of specs) {
  const { size, sha256 } = await fingerprintFile(join(resourcesRoot, spec.path));
  resources.push({
    id: spec.id,
    version: spec.version,
    path: spec.path,
    licenseEvidence: spec.licenseEvidence,
    size,
    sha256
  });
}

const manifest = {
  schemaVersion: 2,
  generatedBy: "scripts/release/generate-runtime-manifest.mjs",
  releasePlatform: {
    os: "macos",
    minimumVersion: "14.0",
    architecture: "arm64"
  },
  resources,
  models: [{
    id: modelManifest.id,
    bundled: false,
    transfer: "explicit-resumable-only",
    version: modelManifest.version,
    revision: modelManifest.revision,
    license: modelManifest.license,
    archiveUrl: modelManifest.archive.url,
    archiveSize: modelManifest.archive.size,
    archiveSha256: modelManifest.archive.sha256,
    manifestPath: "models/faster-whisper-small.en-e0e3c0a.manifest.json",
    manifestSha256: createHash("sha256").update(manifestBytes).digest("hex")
  }]
};

await writeFile(
  join(resourcesRoot, "runtime-manifest.json"),
  `${JSON.stringify(manifest, null, 2)}\n`
);
await execute(join(root, "scripts/validate-runtime-resources.mjs"));
