import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  SourceError,
  readSource,
  type ReadSourceOptions,
} from "./sources.js";
import { RunStore, createRunId } from "./store.js";
import type { Source } from "./schema.js";
import type { ContentPart } from "./media.js";

const PROJECT_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const ARTIFACTS_DIR = path.join(PROJECT_ROOT, "artifacts", "gemini-d2-probe");

const PNG_BYTES = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from("0000000d49484452", "hex"),
  Buffer.alloc(16, 0),
]);
const PDF_BYTES = Buffer.from(
  "%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n" +
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>\nendobj\n" +
    "3 0 obj\n<< /Type /Page /Parent 2 0 R >>\nendobj\n" +
    "4 0 obj\n<< /Type /Page /Parent 2 0 R >>\nendobj\n%%EOF\n",
  "latin1",
);
const WAV_BYTES = Buffer.concat([
  Buffer.from("RIFF", "latin1"),
  Buffer.from([0x24, 0x00, 0x00, 0x00]),
  Buffer.from("WAVEfmt ", "latin1"),
  Buffer.alloc(24, 0),
]);
const MP4_BYTES = Buffer.concat([
  Buffer.from([0x00, 0x00, 0x00, 0x20]),
  Buffer.from("ftypisom", "latin1"),
  Buffer.from([0x00, 0x00, 0x02, 0x00]),
  Buffer.from("isomiso2avc1mp41", "latin1"),
  Buffer.alloc(16, 0),
]);

function makeRoot(): string {
  return mkdtempSync(path.join(tmpdir(), "decide-media-"));
}

function write(root: string, relativePath: string, content: string | Buffer): string {
  const absolute = path.join(root, relativePath);
  mkdirSync(path.dirname(absolute), { recursive: true });
  writeFileSync(absolute, content);
  return absolute;
}

function cleanup(target: string): void {
  rmSync(target, { recursive: true, force: true });
}

function sha256(buffer: Buffer): string {
  return createHash("sha256").update(buffer).digest("hex");
}

function isSourceError(code: string) {
  return (error: unknown): boolean =>
    error instanceof SourceError && error.code === code;
}

function mediaSource(input: Record<string, unknown>): Source {
  return { type: "media", ...input } as unknown as Source;
}

test("реальные артефакты Step 0: PNG, WAV и AV1/MP4 детектируются по magic bytes", async (t) => {
  if (
    !existsSync(path.join(ARTIFACTS_DIR, "frame_mid.png")) ||
    !existsSync(path.join(ARTIFACTS_DIR, "audio.wav")) ||
    !existsSync(path.join(ARTIFACTS_DIR, "source.mp4"))
  ) {
    t.skip("артефакты artifacts/gemini-d2-probe отсутствуют");
    return;
  }

  const options: ReadSourceOptions = { allowedRoot: ARTIFACTS_DIR };
  const png = await readSource(
    mediaSource({ path: "frame_mid.png", kind: "image", resolution: "low" }),
    options,
  );
  assert.equal(png.length, 1);
  assert.equal(png[0]?.id, "frame_mid.png");
  assert.equal(png[0]?.sourceRef, "frame_mid.png");
  const imagePart = png[0]?.parts[0];
  assert.equal(imagePart?.type, "image");
  if (imagePart?.type !== "image") return;
  assert.equal(imagePart.mimeType, "image/png");
  assert.equal(imagePart.bytes, 80480);
  assert.equal(imagePart.resolution, "low");
  assert.equal(imagePart.path, "frame_mid.png");
  assert.match(imagePart.contentHash, /^[0-9a-f]{64}$/);
  assert.match(png[0]?.content ?? "", /^\[media image\/png .*low\]$/);

  const wav = await readSource(
    mediaSource({ path: "audio.wav", kind: "audio" }),
    options,
  );
  const audioPart = wav[0]?.parts[0];
  assert.equal(audioPart?.type, "audio");
  if (audioPart?.type !== "audio") return;
  assert.equal(audioPart.mimeType, "audio/wav");
  assert.equal(audioPart.bytes, 676238);
  assert.match(wav[0]?.content ?? "", /^\[media audio\/wav/);

  const mp4 = await readSource(
    mediaSource({
      path: "source.mp4",
      kind: "video",
      resolution: "low",
      fps: 2,
      layers: ["frames", "audio"],
    }),
    options,
  );
  const videoPart = mp4[0]?.parts[0];
  assert.equal(videoPart?.type, "video");
  if (videoPart?.type !== "video") return;
  assert.equal(videoPart.mimeType, "video/mp4");
  assert.equal(videoPart.bytes, 544983);
  assert.equal(videoPart.resolution, "low");
  assert.equal(videoPart.fps, 2);
  assert.deepEqual(videoPart.layers, ["frames", "audio"]);
  assert.match(mp4[0]?.content ?? "", /^\[media video\/mp4 .*low.*fps=2/);
});

test("PNG: ContentPart без base64, хэш байт файла, meta и preview-дескриптор", async () => {
  const root = makeRoot();
  try {
    write(root, "frame.png", PNG_BYTES);
    const items = await readSource(
      mediaSource({ path: "frame.png", resolution: "low" }),
      { allowedRoot: root },
    );

    assert.equal(items.length, 1);
    const item = items[0];
    assert.ok(item);
    assert.equal(item.id, "frame.png");
    assert.equal(item.seqIndex, 0);
    assert.equal(item.sourceRef, "frame.png");
    assert.equal(item.contentHash, sha256(PNG_BYTES));

    assert.equal(item.parts.length, 1);
    const part = item.parts[0];
    assert.ok(part);
    assert.equal(part.type, "image");
    if (part.type !== "image") return;
    assert.equal(part.path, "frame.png");
    assert.equal(part.mimeType, "image/png");
    assert.equal(part.bytes, PNG_BYTES.length);
    assert.equal(part.resolution, "low");
    assert.equal(part.contentHash, sha256(PNG_BYTES));

    assert.equal(item.meta["path"], "frame.png");
    assert.equal(item.meta["kind"], "image");
    assert.equal(item.meta["mimeType"], "image/png");
    assert.equal(item.meta["bytes"], PNG_BYTES.length);
    assert.equal(item.meta["resolution"], "low");

    assert.match(item.content, /^\[media image\/png /);
    assert.ok(item.content.length < 200);
    const serialized = JSON.stringify({ parts: item.parts, meta: item.meta });
    assert.equal(serialized.includes("base64"), false);
    assert.equal(serialized.includes(PNG_BYTES.toString("base64")), false);
    assert.equal(item.content.includes("base64"), false);
  } finally {
    cleanup(root);
  }
});

test("paths: один элемент на путь, порядок и уникальные id сохраняются", async () => {
  const root = makeRoot();
  try {
    write(root, "frames/a.png", PNG_BYTES);
    write(root, "frames/b.png", PNG_BYTES);
    const items = await readSource(
      mediaSource({
        paths: ["frames/a.png", "frames/b.png", "frames/a.png"],
        resolution: "low",
      }),
      { allowedRoot: root },
    );
    assert.deepEqual(
      items.map((item) => item.id),
      ["frames/a.png", "frames/b.png", "frames/a.png#2"],
    );
    assert.deepEqual(
      items.map((item) => item.seqIndex),
      [0, 1, 2],
    );
    for (const item of items) {
      assert.deepEqual(
        item.parts.map((part) => part.type),
        ["image"],
      );
      assert.equal(item.meta["kind"], "image");
    }
  } finally {
    cleanup(root);
  }
});

test("PDF: pageCount по /Type /Page, layers/pages и дескриптор", async () => {
  const root = makeRoot();
  try {
    write(root, "doc.pdf", PDF_BYTES);
    const items = await readSource(
      mediaSource({
        path: "doc.pdf",
        kind: "pdf",
        resolution: "low",
        layers: ["page_text", "page_image"],
        pages: { start: 1, end: 2 },
      }),
      { allowedRoot: root },
    );
    const item = items[0];
    assert.ok(item);
    const part = item.parts[0];
    assert.ok(part);
    assert.equal(part.type, "pdf");
    if (part.type !== "pdf") return;
    assert.equal(part.mimeType, "application/pdf");
    assert.equal(part.pageCount, 2);
    assert.equal(part.resolution, "low");
    assert.deepEqual(part.layers, ["page_text", "page_image"]);
    assert.deepEqual(part.pages, { start: 1, end: 2 });
    assert.equal(part.contentHash, sha256(PDF_BYTES));
    assert.equal(item.meta["pageCount"], 2);
    assert.equal(item.meta["kind"], "pdf");
    assert.match(item.content, /^\[media application\/pdf .*low/);
  } finally {
    cleanup(root);
  }
});

test("PDF без /Type /Page получает минимум одну страницу", async () => {
  const root = makeRoot();
  try {
    write(root, "minimal.pdf", Buffer.from("%PDF-1.4\n%%EOF\n", "latin1"));
    const items = await readSource(mediaSource({ path: "minimal.pdf" }), {
      allowedRoot: root,
    });
    const part = items[0]?.parts[0];
    assert.equal(part?.type, "pdf");
    if (part?.type !== "pdf") return;
    assert.ok((part.pageCount ?? 1) >= 1);
  } finally {
    cleanup(root);
  }
});

test("аудио и видео: durationSec null/undefined при недоступном ffprobe, meta сохраняет null", async () => {
  const root = makeRoot();
  try {
    write(root, "sound.wav", WAV_BYTES);
    write(root, "clip.mp4", MP4_BYTES);
    const audioItems = await readSource(mediaSource({ path: "sound.wav" }), {
      allowedRoot: root,
    });
    const audioPart = audioItems[0]?.parts[0];
    assert.equal(audioPart?.type, "audio");
    if (audioPart?.type !== "audio") return;
    assert.equal(audioPart.mimeType, "audio/wav");
    // Синтетический WAV невалиден для ffprobe — деградируем до undefined/null.
    if (audioPart.durationSec !== undefined) {
      assert.ok(Number.isFinite(audioPart.durationSec));
    }
    assert.equal(
      audioItems[0]?.meta["durationSec"] === null ||
        typeof audioItems[0]?.meta["durationSec"] === "number",
      true,
    );

    const videoItems = await readSource(
      mediaSource({
        path: "clip.mp4",
        resolution: "low",
        fps: 1,
        layers: ["frames"],
      }),
      { allowedRoot: root },
    );
    const videoPart = videoItems[0]?.parts[0];
    assert.equal(videoPart?.type, "video");
    if (videoPart?.type !== "video") return;
    assert.equal(videoPart.mimeType, "video/mp4");
    assert.equal(videoPart.fps, 1);
    assert.deepEqual(videoPart.layers, ["frames"]);
  } finally {
    cleanup(root);
  }
});

test("несовпадение расширения/MIME, мусор, пустой файл и неверный kind — invalid_mime_type", async () => {
  const root = makeRoot();
  try {
    write(root, "png_as_wav.wav", PNG_BYTES);
    write(root, "text_as_png.png", "hello");
    write(root, "empty.png", Buffer.alloc(0));
    write(root, "random.bin", Buffer.from([0x00, 0x01, 0x02, 0x03, 0x04, 0x05]));
    write(root, "png_as_jpg.jpg", PNG_BYTES);
    write(root, "valid.png", PNG_BYTES);

    for (const source of [
      mediaSource({ path: "png_as_wav.wav" }),
      mediaSource({ path: "text_as_png.png" }),
      mediaSource({ path: "empty.png" }),
      mediaSource({ path: "random.bin" }),
      mediaSource({ path: "png_as_jpg.jpg" }),
      mediaSource({ path: "valid.png", kind: "video" }),
      mediaSource({ path: "valid.png", kind: "audio" }),
    ]) {
      await assert.rejects(
        readSource(source, { allowedRoot: root }),
        isSourceError("invalid_mime_type"),
      );
    }
  } finally {
    cleanup(root);
  }
});

test("поддержанные magic bytes: JPEG/GIF/WebP/BMP/TIFF/HEIC/FLAC/Ogg/MP3/AAC/MOV/WebM/AVI/FLV/MPEG/WMV", async () => {
  const root = makeRoot();
  try {
    const cases: Array<{ file: string; bytes: Buffer; kind: string; mime: string }> = [
      { file: "a.jpg", bytes: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16]), kind: "image", mime: "image/jpeg" },
      { file: "a.gif", bytes: Buffer.from("GIF89a....", "latin1"), kind: "image", mime: "image/gif" },
      {
        file: "a.webp",
        bytes: Buffer.concat([Buffer.from("RIFF", "latin1"), Buffer.alloc(4), Buffer.from("WEBP", "latin1")]),
        kind: "image",
        mime: "image/webp",
      },
      { file: "a.bmp", bytes: Buffer.from("BM....", "latin1"), kind: "image", mime: "image/bmp" },
      { file: "a.tiff", bytes: Buffer.from([0x49, 0x49, 0x2a, 0x00, 8, 0]), kind: "image", mime: "image/tiff" },
      {
        file: "a.heic",
        bytes: Buffer.concat([
          Buffer.from([0, 0, 0, 0x18]),
          Buffer.from("ftypheic", "latin1"),
          Buffer.from([0, 0, 0, 0]),
          Buffer.from("mif1heic", "latin1"),
        ]),
        kind: "image",
        mime: "image/heic",
      },
      { file: "a.flac", bytes: Buffer.from("fLaC" + "\0\0\0", "latin1"), kind: "audio", mime: "audio/flac" },
      { file: "a.ogg", bytes: Buffer.from("OggS" + "....", "latin1"), kind: "audio", mime: "audio/ogg" },
      { file: "a.mp3", bytes: Buffer.from("ID3" + "\x04\0\0", "latin1"), kind: "audio", mime: "audio/mpeg" },
      { file: "a.aac", bytes: Buffer.from([0xff, 0xf1, 0x50, 0x80, 0x00, 0x00]), kind: "audio", mime: "audio/aac" },
      {
        file: "a.m4a",
        bytes: Buffer.concat([
          Buffer.from([0, 0, 0, 0x18]),
          Buffer.from("ftypM4A ", "latin1"),
          Buffer.from([0, 0, 0, 0]),
          Buffer.from("isomM4A ", "latin1"),
        ]),
        kind: "audio",
        mime: "audio/mp4",
      },
      {
        file: "a.mov",
        bytes: Buffer.concat([
          Buffer.from([0, 0, 0, 0x14]),
          Buffer.from("ftypqt  ", "latin1"),
          Buffer.alloc(8, 0),
        ]),
        kind: "video",
        mime: "video/quicktime",
      },
      {
        file: "a.3gp",
        bytes: Buffer.concat([
          Buffer.from([0, 0, 0, 0x14]),
          Buffer.from("ftyp3gp4", "latin1"),
          Buffer.alloc(8, 0),
        ]),
        kind: "video",
        mime: "video/3gpp",
      },
      {
        file: "a.avi",
        bytes: Buffer.concat([Buffer.from("RIFF", "latin1"), Buffer.alloc(4), Buffer.from("AVI ", "latin1")]),
        kind: "video",
        mime: "video/x-msvideo",
      },
      { file: "a.flv", bytes: Buffer.from([0x46, 0x4c, 0x56, 0x01, 0, 0]), kind: "video", mime: "video/x-flv" },
      { file: "a.mpeg", bytes: Buffer.from([0, 0, 1, 0xba, 0, 0]), kind: "video", mime: "video/mpeg" },
      {
        file: "a.webm",
        bytes: Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x01, 0x00]),
        kind: "video",
        mime: "video/webm",
      },
      {
        file: "a.wmv",
        bytes: Buffer.from([
          0x30, 0x26, 0xb2, 0x75, 0x8e, 0x66, 0xcf, 0x11, 0xa6, 0xd9, 0x00, 0xaa, 0x00, 0x62, 0xce, 0x6c,
        ]),
        kind: "video",
        mime: "video/x-ms-wmv",
      },
    ];

    for (const entry of cases) {
      write(root, entry.file, entry.bytes);
      const items = await readSource(mediaSource({ path: entry.file }), {
        allowedRoot: root,
      });
      const part = items[0]?.parts[0];
      assert.equal(part?.type, entry.kind, entry.file);
      assert.ok(part !== undefined && part.type !== "text", entry.file);
      assert.equal(part.mimeType, entry.mime, entry.file);
    }
  } finally {
    cleanup(root);
  }
});

test("выход за DECIDE_ALLOWED_ROOT, junction и отсутствие файла", async (t) => {
  const base = makeRoot();
  const root = path.join(base, "root");
  const outside = path.join(base, "outside");
  mkdirSync(root);
  mkdirSync(outside);
  write(outside, "secret.png", PNG_BYTES);
  write(root, "ok.png", PNG_BYTES);

  try {
    await assert.rejects(
      readSource(mediaSource({ path: "../outside/secret.png" }), {
        allowedRoot: root,
      }),
      isSourceError("path_outside_root"),
    );
    await assert.rejects(
      readSource(mediaSource({ path: path.join(outside, "secret.png") }), {
        allowedRoot: root,
      }),
      isSourceError("path_outside_root"),
    );
    await assert.rejects(
      readSource(mediaSource({ path: "missing.png" }), { allowedRoot: root }),
      isSourceError("source_not_found"),
    );

    const link = path.join(root, "link");
    try {
      symlinkSync(outside, link, "junction");
    } catch {
      t.skip("junction недоступен в этой среде");
      return;
    }
    try {
      await assert.rejects(
        readSource(mediaSource({ path: "link/secret.png" }), {
          allowedRoot: root,
        }),
        isSourceError("path_outside_root"),
      );
    } finally {
      try {
        rmdirSync(link);
      } catch {
        // ссылки уже нет
      }
    }
  } finally {
    cleanup(base);
  }
});

test("лимит размера проверяется до чтения/кодирования: maxMediaBytes -> media_too_large", async () => {
  const root = makeRoot();
  try {
    write(root, "small.png", PNG_BYTES);
    write(root, "doc.pdf", PDF_BYTES);
    await assert.rejects(
      readSource(mediaSource({ path: "small.png" }), {
        allowedRoot: root,
        maxMediaBytes: 4,
      }),
      isSourceError("media_too_large"),
    );
    await assert.rejects(
      readSource(mediaSource({ path: "doc.pdf" }), {
        allowedRoot: root,
        maxMediaBytes: 4,
      }),
      isSourceError("media_too_large"),
    );
    const ok = await readSource(mediaSource({ path: "small.png" }), {
      allowedRoot: root,
      maxMediaBytes: PNG_BYTES.length,
    });
    assert.equal(ok.length, 1);
  } finally {
    cleanup(root);
  }
});

test("доменные правила по фактическому виду: fps/layers/pages/ultra_high -> invalid_source", async () => {
  const root = makeRoot();
  try {
    write(root, "img.png", PNG_BYTES);
    write(root, "clip.mp4", MP4_BYTES);
    write(root, "sound.wav", WAV_BYTES);
    write(root, "doc.pdf", PDF_BYTES);

    const bad: Array<Record<string, unknown>> = [
      { path: "img.png", fps: 2 },
      { path: "img.png", layers: ["frames"] },
      { path: "img.png", pages: { start: 1 } },
      { path: "clip.mp4", pages: { start: 1, end: 2 } },
      { path: "clip.mp4", resolution: "ultra_high" },
      { path: "clip.mp4", layers: ["page_text"] },
      { path: "sound.wav", resolution: "low" },
      { path: "sound.wav", layers: ["audio"] },
      { path: "doc.pdf", resolution: "ultra_high" },
      { path: "doc.pdf", fps: 2 },
      { path: "doc.pdf", layers: ["frames"] },
      { path: "doc.pdf", pages: { start: 3, end: 2 } },
    ];
    for (const input of bad) {
      await assert.rejects(
        readSource(mediaSource(input), { allowedRoot: root }),
        isSourceError("invalid_source"),
        JSON.stringify(input),
      );
    }

    const goodImage = await readSource(
      mediaSource({ path: "img.png", resolution: "ultra_high" }),
      { allowedRoot: root },
    );
    assert.equal(goodImage[0]?.parts[0]?.type, "image");
    const goodVideo = await readSource(
      mediaSource({
        path: "clip.mp4",
        kind: "video",
        fps: 24,
        layers: ["frames"],
      }),
      { allowedRoot: root },
    );
    assert.equal(goodVideo[0]?.parts[0]?.type, "video");
    const goodPdf = await readSource(
      mediaSource({
        path: "doc.pdf",
        kind: "pdf",
        resolution: "medium",
        layers: ["page_image"],
      }),
      { allowedRoot: root },
    );
    assert.equal(goodPdf[0]?.parts[0]?.type, "pdf");
  } finally {
    cleanup(root);
  }
});

test("текстовый glob по-прежнему исключает бинарные медиа и не подхватывает их", async () => {
  const root = makeRoot();
  try {
    write(root, "notes.txt", "plain text");
    write(root, "frame.png", PNG_BYTES);
    write(root, "sound.wav", WAV_BYTES);
    // Реальный PDF с бинарным потоком содержит null-байты; sniff их исключает.
    write(root, "doc.pdf", Buffer.concat([PDF_BYTES, Buffer.from([0x00, 0x01, 0x02])]));

    const items = await readSource({ type: "glob", pattern: "**/*" }, {
      allowedRoot: root,
    });
    assert.deepEqual(
      items.map((item) => item.id),
      ["notes.txt"],
    );
    for (const item of items) {
      assert.equal(item.parts[0]?.type, "text");
    }
    // Файл, явно переданный как media, при этом читается.
    const media = await readSource(mediaSource({ path: "frame.png" }), {
      allowedRoot: root,
    });
    assert.equal(media[0]?.parts[0]?.type, "image");
  } finally {
    cleanup(root);
  }
});

test("from_run корректно перечитывает media-источник по contentHash", async () => {
  const root = makeRoot();
  const store = new RunStore(":memory:");
  try {
    write(root, "frame.png", PNG_BYTES);
    const runId = createRunId(new Date("2026-12-16T10:00:00Z"), "media");
    const source = { type: "media", path: "frame.png", resolution: "low" };
    store.createRun({
      runId,
      createdAt: "2026-12-16T10:00:00.000Z",
      provider: "google",
      modelAlias: "gemini2",
      modelId: "gemini-decision-2",
      scope: "per_item",
      sourceJson: JSON.stringify(source),
      rubricJson: "{}",
      itemsTotal: 1,
    });
    store.addItems(runId, [
      {
        itemId: "frame.png",
        seqIndex: 0,
        sourceRef: "frame.png",
        meta: { kind: "image" },
        preview: "[media image/png]",
        contentHash: sha256(PNG_BYTES),
        status: "ok",
      },
    ]);
    store.saveAnswers(runId, [
      {
        itemId: "frame.png",
        questionId: "quality",
        answer: {
          type: "score",
          status: "ok",
          score: 2,
          confidence: 0.9,
          confidenceSource: "provider",
        },
      },
    ]);

    const items = await readSource(
      { type: "from_run", run_id: runId },
      { allowedRoot: root, store },
    );
    assert.equal(items.length, 1);
    assert.match(items[0]?.content ?? "", /\[media image\/png/);
    assert.equal(items[0]?.meta["sourceChanged"], false);
    assert.equal(items[0]?.parts[0]?.type, "text");

    const parts: ContentPart[] | undefined = items[0]?.parts;
    assert.ok(Array.isArray(parts));
  } finally {
    store.close();
    cleanup(root);
  }
});
