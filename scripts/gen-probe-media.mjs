#!/usr/bin/env node
// One-off synthetic media generator for Gemini Decision 2 Step 0 probes.
// No network access. Produces:
//   - probe.png  (256x256 RGB, red circle on white background)
//   - probe.wav  (1.5 s, 16 kHz mono PCM16, 440 Hz tone)
//   - probe.mp4  (2.5 s, 320x240 25 fps H.264 + AAC 440 Hz tone, via ffmpeg)
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

const outDir = path.resolve(
  process.argv[2] ?? "artifacts/probe-media-gemini-d2",
);
mkdirSync(outDir, { recursive: true });

function crc32(buf) {
  let crc = 0xffffffff;
  for (const byte of buf) {
    crc ^= byte;
    for (let i = 0; i < 8; i += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, "ascii");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

function makePng(width, height) {
  const bytesPerRow = width * 3 + 1;
  const raw = Buffer.alloc(bytesPerRow * height);
  const cx = (width - 1) / 2;
  const cy = (height - 1) / 2;
  const radius = Math.min(width, height) * 0.28;
  for (let y = 0; y < height; y += 1) {
    const row = y * bytesPerRow;
    raw[row] = 0; // filter: none
    for (let x = 0; x < width; x += 1) {
      const inside = (x - cx) ** 2 + (y - cy) ** 2 <= radius ** 2;
      const offset = row + 1 + x * 3;
      raw[offset] = inside ? 220 : 255;
      raw[offset + 1] = inside ? 30 : 255;
      raw[offset + 2] = inside ? 30 : 255;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type: RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", zlib.deflateSync(raw, { level: 9 })),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function makeWav({ sampleRate = 16000, seconds = 1.5, frequency = 440 } = {}) {
  const samples = Math.floor(sampleRate * seconds);
  const dataSize = samples * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16); // PCM fmt chunk size
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28); // byte rate
  buf.writeUInt16LE(2, 32); // block align
  buf.writeUInt16LE(16, 34); // bits per sample
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < samples; i += 1) {
    const value = Math.sin((2 * Math.PI * frequency * i) / sampleRate);
    buf.writeInt16LE(Math.round(value * 0.3 * 32767), 44 + i * 2);
  }
  return buf;
}

function reportFile(file, data) {
  const sha256 = createHash("sha256").update(data).digest("hex");
  console.log(
    `${path.relative(process.cwd(), file)} · ${statSync(file).size} bytes · sha256 ${sha256}`,
  );
}

function writeAndReport(file, data) {
  writeFileSync(file, data);
  reportFile(file, data);
}

const pngPath = path.join(outDir, "probe.png");
writeAndReport(pngPath, makePng(256, 256));

const wavPath = path.join(outDir, "probe.wav");
writeAndReport(wavPath, makeWav());

const mp4Path = path.join(outDir, "probe.mp4");
const ffmpeg = spawnSync(
  "ffmpeg",
  [
    "-y",
    "-loglevel",
    "error",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=size=320x240:rate=25:duration=2.5",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440:sample_rate=44100:duration=2.5",
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    "-b:a",
    "64k",
    "-shortest",
    "-movflags",
    "+faststart",
    mp4Path,
  ],
  { encoding: "utf8" },
);

if (ffmpeg.error) {
  console.error(
    `ffmpeg недоступен: ${ffmpeg.error.message}. PNG и WAV созданы, MP4 не создан.`,
  );
  process.exitCode = 1;
} else if (ffmpeg.status !== 0) {
  console.error(`ffmpeg завершился с кодом ${ffmpeg.status}: ${ffmpeg.stderr.trim()}`);
  process.exitCode = 1;
} else if (!existsSync(mp4Path)) {
  console.error("ffmpeg завершился успешно, но MP4 не найден.");
  process.exitCode = 1;
} else {
  reportFile(mp4Path, readFileSync(mp4Path));
}

if (process.exitCode === undefined) {
  console.log(`Готово: ${outDir}`);
}
