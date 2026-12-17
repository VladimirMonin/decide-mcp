import assert from "node:assert/strict";
import test from "node:test";
import {
  AUDIO_TOKENS_PER_SECOND,
  IMAGE_TOKENS_HIGH,
  IMAGE_TOKENS_LOW,
  IMAGE_TOKENS_MEDIUM,
  IMAGE_TOKENS_ULTRA_HIGH,
  PDF_PAGE_TOKENS_HIGH,
  PDF_PAGE_TOKENS_LOW,
  PDF_PAGE_TOKENS_MEDIUM,
  REQUEST_OVERHEAD_TOKENS,
  STANDALONE_AUDIO_TOKENS_PER_SECOND,
  URL_IMAGE_CONSERVATIVE_FACTOR,
  VIDEO_FRAME_TOKENS_HIGH,
  VIDEO_FRAME_TOKENS_LOW,
  VIDEO_FRAME_TOKENS_MEDIUM,
  estimateMediaTokens,
  estimatePartTokens,
  estimateRequestTokens,
  estimateTokens,
  safeRequestLimit,
} from "./tokenizer.js";
import type { AudioPart, ImagePart, PdfPart, TextPart, VideoPart } from "./media.js";

test("латиница оценивается как chars / 3.0", () => {
  const text = "a".repeat(300);

  assert.equal(estimateTokens(text), 100);
  assert.equal(estimateTokens(""), 0);
});

test("кириллица оценивается как chars / 2.2", () => {
  assert.equal(estimateTokens("ж".repeat(220)), 100);
});

test("порог тяжёлых символов — строго больше 20%", () => {
  const exactly20 = `${"ж".repeat(20)}${"a".repeat(80)}`;
  const over20 = `${"ж".repeat(21)}${"a".repeat(79)}`;

  assert.equal(estimateTokens(exactly20), Math.ceil(100 / 3.0));
  assert.equal(estimateTokens(over20), Math.ceil(100 / 2.2));
});

test("код считается тяжёлым, когда пунктуации больше 20%", () => {
  const code = "if (x[i] > 0) { return f(x); }";

  assert.ok(code.length > 0);
  assert.equal(estimateTokens(code), Math.ceil(code.length / 2.2));
});

test("не недооценивает токены пробы переполнения", () => {
  // Проба overflow-ms 2026-11-22: 150 145 символов state шлюз насчитал
  // как 67 074 токена (~2.24 символа на токен).
  const probeState = "ж".repeat(150_145);

  assert.ok(estimateTokens(probeState) >= 67_074);
});

test("длина измеряется в UTF-16 единицах, как text.length", () => {
  const emoji = "😀".repeat(10);

  assert.equal(emoji.length, 20);
  assert.equal(estimateTokens(emoji), Math.ceil(emoji.length / 3.0));
});

test("к каждому запросу добавляется overhead провайдера", () => {
  assert.equal(REQUEST_OVERHEAD_TOKENS, 280);
  assert.equal(estimateRequestTokens(""), 280);
  assert.equal(estimateRequestTokens("a".repeat(300)), 380);
});

test("безопасный потолок окна — 80% контекста", () => {
  assert.equal(safeRequestLimit(32_768), 26_214);
  assert.equal(safeRequestLimit(64_000), 51_200);
  assert.equal(safeRequestLimit(1_050_000), 840_000);
  assert.equal(safeRequestLimit(0), 0);
});

// --- Медиа-токенизатор ------------------------------------------------------

function imagePart(resolution?: ImagePart["resolution"]): ImagePart {
  return {
    type: "image",
    path: "frame.png",
    mimeType: "image/png",
    bytes: 100,
    contentHash: "hash",
    ...(resolution !== undefined ? { resolution } : {}),
  };
}

function audioPart(durationSec?: number): AudioPart {
  return {
    type: "audio",
    path: "audio.wav",
    mimeType: "audio/wav",
    bytes: 100,
    contentHash: "hash",
    ...(durationSec !== undefined ? { durationSec } : {}),
  };
}

function videoPart(overrides: Partial<VideoPart> = {}): VideoPart {
  return {
    type: "video",
    path: "clip.mp4",
    mimeType: "video/mp4",
    bytes: 100,
    contentHash: "hash",
    resolution: "low",
    fps: 2,
    durationSec: 21.13,
    ...overrides,
  };
}

function pdfPart(overrides: Partial<PdfPart> = {}): PdfPart {
  return {
    type: "pdf",
    path: "doc.pdf",
    mimeType: "application/pdf",
    bytes: 100,
    contentHash: "hash",
    pageCount: 3,
    ...overrides,
  };
}

test("медиа: изображение — точные замеры Step 0 256/529/1089/2209 и URL-запас", () => {
  assert.equal(IMAGE_TOKENS_LOW, 256);
  assert.equal(IMAGE_TOKENS_MEDIUM, 529);
  assert.equal(IMAGE_TOKENS_HIGH, 1089);
  assert.equal(IMAGE_TOKENS_ULTRA_HIGH, 2209);
  assert.equal(estimatePartTokens(imagePart("low")), 256);
  assert.equal(estimatePartTokens(imagePart("medium")), 529);
  assert.equal(estimatePartTokens(imagePart("high")), 1089);
  assert.equal(estimatePartTokens(imagePart("ultra_high")), 2209);
  // resolution не задан — консервативно high.
  assert.equal(estimatePartTokens(imagePart()), 1089);
  const remote: ImagePart = {
    type: "image",
    url: "https://93.184.216.34/frame.png",
    mimeType: "image/png",
    resolution: "low",
    contentHash: "url-hash",
  };
  assert.equal(
    estimatePartTokens(remote),
    Math.ceil(256 * URL_IMAGE_CONSERVATIVE_FACTOR),
  );
  assert.ok(estimatePartTokens(remote) > estimatePartTokens(imagePart("low")));
});

test("медиа: standalone аудио ~31 ток/с, видео-аудио по верхней границе 52", () => {
  assert.equal(STANDALONE_AUDIO_TOKENS_PER_SECOND, 31);
  assert.equal(AUDIO_TOKENS_PER_SECOND, 52);
  assert.equal(
    estimatePartTokens(audioPart(21.13)),
    Math.ceil(21.13 * STANDALONE_AUDIO_TOKENS_PER_SECOND),
  );
  assert.equal(estimatePartTokens(audioPart(10)), 310);
  assert.equal(estimatePartTokens(audioPart()), 0);
  const videoAudio = estimatePartTokens(
    videoPart({ layers: ["audio"], durationSec: 10, fps: undefined }),
  );
  assert.equal(videoAudio, 10 * 52);
});

test("медиа: видео — 64 low / 160 medium / 256 high, offsets и content_layers", () => {
  assert.equal(VIDEO_FRAME_TOKENS_LOW, 64);
  assert.equal(VIDEO_FRAME_TOKENS_MEDIUM, 160);
  assert.equal(VIDEO_FRAME_TOKENS_HIGH, 256);
  const framesLow = Math.ceil(21.13 * 2) * 64;
  const audio = Math.ceil(21.13 * 52);
  assert.equal(
    estimatePartTokens(videoPart({ layers: ["frames", "audio"] })),
    framesLow + audio,
  );
  assert.equal(estimatePartTokens(videoPart()), framesLow + audio);
  assert.equal(
    estimatePartTokens(videoPart({ layers: ["frames"] })),
    framesLow,
  );
  assert.equal(estimatePartTokens(videoPart({ layers: ["audio"] })), audio);
  assert.equal(
    estimatePartTokens(
      videoPart({ resolution: "medium", layers: ["frames"], fps: 1 }),
    ),
    Math.ceil(21.13) * 160,
  );
  assert.equal(
    estimatePartTokens(
      videoPart({ resolution: "high", fps: undefined, layers: ["frames"] }),
    ),
    Math.ceil(21.13) * 256,
  );
  // content_layers имеет приоритет над legacy layers.
  assert.equal(
    estimatePartTokens(
      videoPart({ layers: ["audio"], content_layers: ["frames"], durationSec: 5, fps: 2 }),
    ),
    10 * 64,
  );
  // Окно start_offset/end_offset задаёт длительность независимо от durationSec.
  assert.equal(
    estimatePartTokens(
      videoPart({
        durationSec: 21.13,
        start_offset: "5s",
        end_offset: "10s",
        fps: 1,
        resolution: "high",
        layers: ["frames"],
      }),
    ),
    5 * 256,
  );
  assert.equal(
    estimatePartTokens(
      videoPart({ durationSec: 21.13, start_offset: "5s", fps: 1, layers: ["frames"] }),
    ),
    Math.ceil(16.13) * 64,
  );
  // Без длительности/окна — 0 кадров.
  assert.equal(
    estimatePartTokens(videoPart({ durationSec: undefined, layers: ["frames"] })),
    0,
  );
});

test("медиа: PDF — page_image 260/532/1080, page_text без image-токенов", () => {
  assert.equal(PDF_PAGE_TOKENS_LOW, 260);
  assert.equal(PDF_PAGE_TOKENS_MEDIUM, 532);
  assert.equal(PDF_PAGE_TOKENS_HIGH, 1080);
  assert.equal(estimatePartTokens(pdfPart({ resolution: "low" })), 3 * 260);
  assert.equal(estimatePartTokens(pdfPart({ resolution: "medium" })), 3 * 532);
  assert.equal(estimatePartTokens(pdfPart({ resolution: "high" })), 3 * 1080);
  assert.equal(estimatePartTokens(pdfPart()), 3 * 532);
  assert.equal(
    estimatePartTokens(
      pdfPart({ resolution: "low", pages: { start: 2, end: 4 }, pageCount: 10 }),
    ),
    3 * 260,
  );
  assert.equal(
    estimatePartTokens(pdfPart({ resolution: "low", pageCount: undefined })),
    260,
  );
  // page_text не даёт image-токенов; оба слоя считаются по page_image.
  assert.equal(
    estimatePartTokens(
      pdfPart({ resolution: "low", layers: ["page_text"], pageCount: 2 }),
    ),
    0,
  );
  assert.equal(
    estimatePartTokens(
      pdfPart({ resolution: "low", layers: ["page_image"], pageCount: 2 }),
    ),
    2 * 260,
  );
  assert.equal(
    estimatePartTokens(
      pdfPart({
        resolution: "high",
        page_options: { content_layers: ["page_image", "page_text"], start_page: 1, end_page: 2 },
        pageCount: 5,
      }),
    ),
    2 * 1080,
  );
});

test("estimateMediaTokens суммирует text и media части", () => {
  const text: TextPart = { type: "text", text: "a".repeat(300) };
  assert.equal(estimatePartTokens(text), 100);
  assert.equal(
    estimateMediaTokens([text, imagePart("low"), audioPart(10)]),
    100 + 256 + 310,
  );
  assert.equal(estimateMediaTokens([]), 0);
});
