import assert from "node:assert/strict";
import test from "node:test";
import {
  AUDIO_TOKENS_PER_SECOND,
  IMAGE_TOKENS_LOW,
  IMAGE_TOKENS_MEDIUM,
  PDF_PAGE_TOKENS_LOW,
  PDF_PAGE_TOKENS_MEDIUM,
  REQUEST_OVERHEAD_TOKENS,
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

test("медиа: изображение low/medium — точные замеры Step 0, high не ниже medium", () => {
  assert.equal(IMAGE_TOKENS_LOW, 256);
  assert.equal(IMAGE_TOKENS_MEDIUM, 529);
  assert.equal(estimatePartTokens(imagePart("low")), 256);
  assert.equal(estimatePartTokens(imagePart("medium")), 529);
  assert.ok(estimatePartTokens(imagePart("high")) >= 529);
  assert.ok(estimatePartTokens(imagePart("ultra_high")) >= 529);
});

test("медиа: аудио оценивается по верхней границе 52 ток/с", () => {
  assert.ok(AUDIO_TOKENS_PER_SECOND >= 30 && AUDIO_TOKENS_PER_SECOND <= 52);
  assert.equal(estimatePartTokens(audioPart(21.13)), Math.ceil(21.13 * 52));
  assert.equal(estimatePartTokens(audioPart(10)), 520);
  assert.equal(estimatePartTokens(audioPart()), 0);
  const perSecond = estimatePartTokens(audioPart(1));
  assert.ok(perSecond >= 30 && perSecond <= 52);
});

test("медиа: видео — кадры + аудиослой по формуле и layers", () => {
  const frames = Math.ceil(21.13 * 2) * 70;
  const audio = Math.ceil(21.13 * 52);
  assert.equal(
    estimatePartTokens(videoPart({ layers: ["frames", "audio"] })),
    frames + audio,
  );
  // undefined layers — дефолт frames + audio.
  assert.equal(estimatePartTokens(videoPart()), frames + audio);
  assert.equal(estimatePartTokens(videoPart({ layers: ["frames"] })), frames);
  assert.equal(estimatePartTokens(videoPart({ layers: ["audio"] })), audio);
  // fps по умолчанию 1, high — 280/кадр.
  assert.equal(
    estimatePartTokens(
      videoPart({ resolution: "high", fps: undefined, layers: ["frames"] }),
    ),
    Math.ceil(21.13) * 280,
  );
  // Без длительности — 0 (нижняя граница).
  assert.equal(
    estimatePartTokens(videoPart({ durationSec: undefined, layers: ["frames"] })),
    0,
  );
});

test("медиа: PDF — страницы по pages/pageCount и тариф low 266 / medium 520", () => {
  assert.equal(PDF_PAGE_TOKENS_LOW, 266);
  assert.equal(PDF_PAGE_TOKENS_MEDIUM, 520);
  assert.equal(estimatePartTokens(pdfPart({ resolution: "low" })), 3 * 266);
  assert.equal(estimatePartTokens(pdfPart({ resolution: "medium" })), 3 * 520);
  // resolution не задан — консервативно 520.
  assert.equal(estimatePartTokens(pdfPart()), 3 * 520);
  assert.equal(
    estimatePartTokens(
      pdfPart({ resolution: "low", pages: { start: 2, end: 4 }, pageCount: 10 }),
    ),
    3 * 266,
  );
  assert.equal(
    estimatePartTokens(pdfPart({ resolution: "low", pageCount: undefined })),
    266,
  );
  // Слой page_text не уменьшает консервативную оценку.
  assert.equal(
    estimatePartTokens(
      pdfPart({ resolution: "low", layers: ["page_text"], pageCount: 2 }),
    ),
    2 * 266,
  );
  assert.equal(
    estimatePartTokens(
      pdfPart({ resolution: "high", layers: ["page_image"], pageCount: 2 }),
    ),
    2 * 520,
  );
});

test("estimateMediaTokens суммирует text и media части", () => {
  const text: TextPart = { type: "text", text: "a".repeat(300) };
  assert.equal(estimatePartTokens(text), 100);
  assert.equal(
    estimateMediaTokens([text, imagePart("low"), audioPart(10)]),
    100 + 256 + 520,
  );
  assert.equal(estimateMediaTokens([]), 0);
});
