/**
 * Быстрая оценка токенов без бинарных токенизаторов
 * (docs/architecture/providers-and-models.md §4).
 *
 * Калибровка 2026-11-22 по пробе переполнения (`fixtures/probes/overflow-ms.json`):
 * state на 150 145 символов шлюз насчитал как 67 074 токена, то есть ~2.24
 * символа на токен для кириллицы. Прежняя оценка 2.8 недооценивала такие
 * запросы на ~25% и пропускала батч, который получал `HTTP 400` целиком.
 * Поэтому тяжёлый текст (кириллица, код) считается как 2.2 символа на токен,
 * латиница и проза — как 3.0 (пропорционально прежним 2.8 / 3.8).
 * К каждому запросу провайдер добавляет служебный overhead 280 токенов.
 * Длина везде измеряется в UTF-16 единицах (`text.length`).
 */
import type { ContentPart } from "./media.js";
import type { MediaResolution } from "./schema.js";

/** Служебный overhead провайдера на каждый запрос (задокументирован Polza AI). */
export const REQUEST_OVERHEAD_TOKENS = 280;

/**
 * Доля окна, которую планировщик считает безопасной. Оставлена 0.80 из
 * docs/architecture/providers-and-models.md §4: после калибровки оценка выше
 * факта (150 145 символов → 68 248 против 67 074 токенов шлюза), поэтому
 * 20% буфера дают ~21% реального запаса к лимиту. Уменьшать долю не нужно:
 * систематическая недооценка была в коэффициенте, а не в буфере.
 */
export const SAFE_WINDOW_RATIO = 0.8;

/** Порог доли «тяжёлых» символов, после которого берётся оценка 2.2. */
export const HEAVY_CHAR_SHARE_THRESHOLD = 0.2;

/**
 * Проба `overflow-ms` 2026-11-22: 150 145 символов кириллицы → 67 074 токена
 * у шлюза (~2.24 символа/токен). 2.2 даёт 68 248 — на 1.7% строже факта.
 */
const HEAVY_CHARS_PER_TOKEN = 2.2;
const LIGHT_CHARS_PER_TOKEN = 3.0;

const CYRILLIC_CHAR = /[\u0400-\u04FF]/;
const CODE_CHAR = /[{}()[\];=<>"'`\\/+*&|!?:.#$%^~]/;

function isHeavyChar(char: string): boolean {
  return CYRILLIC_CHAR.test(char) || CODE_CHAR.test(char);
}

/**
 * Консервативная оценка числа токенов текста.
 * Для пустой строки — 0. Для смеси кириллицы/кода выше 20% — `chars / 2.2`,
 * иначе `chars / 3.0` (округление вверх).
 *
 * Доля и делитель считаются в одних и тех же UTF-16 единицах: цикл идёт по
 * индексам `text.length`, поэтому суррогатная пара — это два символа, и
 * размерности не расходятся (раньше доля считалась по code points, а деление
 * по `text.length`).
 */
export function estimateTokens(text: string): number {
  if (text.length === 0) return 0;

  let heavy = 0;
  for (let index = 0; index < text.length; index += 1) {
    if (isHeavyChar(text[index])) heavy += 1;
  }
  const heavyShare = heavy / text.length;
  const charsPerToken =
    heavyShare > HEAVY_CHAR_SHARE_THRESHOLD
      ? HEAVY_CHARS_PER_TOKEN
      : LIGHT_CHARS_PER_TOKEN;
  return Math.ceil(text.length / charsPerToken);
}

/** Полная оценка запроса: текст плюс служебный overhead провайдера. */
export function estimateRequestTokens(text: string): number {
  return estimateTokens(text) + REQUEST_OVERHEAD_TOKENS;
}

/** Безопасный потолок окна: 80% контекста модели, округление вниз. */
export function safeRequestLimit(contextWindow: number): number {
  return Math.floor(contextWindow * SAFE_WINDOW_RATIO);
}

// --- Медиа-токенизатор (Step 0 Gemini Decision 2, 2026-12-17) -------------
//
// Калибровка по живым замерам docs/verification/step0-multimodal-full-2026-12-17.md:
// image low/medium/high/ultra_high = 256/529/1089/2209; видео low=64 кадр,
// high=256 кадр (medium — линейная интерполяция 160); видео-аудио — верхняя
// граница 52 tok/s; standalone audio/wav|l16 ~30.3 tok/s (31 — с запасом);
// PDF page_image 260/532/1080 на страницу (low/medium/high), page_text не даёт
// image-токенов. URL-картинки неизвестного размера получают запас ×1.25.

export const IMAGE_TOKENS_LOW = 256;
export const IMAGE_TOKENS_MEDIUM = 529;
export const IMAGE_TOKENS_HIGH = 1089;
export const IMAGE_TOKENS_ULTRA_HIGH = 2209;
export const URL_IMAGE_CONSERVATIVE_FACTOR = 1.25;

export const AUDIO_TOKENS_PER_SECOND_MIN = 30;
export const AUDIO_TOKENS_PER_SECOND_MAX = 52;
export const AUDIO_TOKENS_PER_SECOND = AUDIO_TOKENS_PER_SECOND_MAX;
export const STANDALONE_AUDIO_TOKENS_PER_SECOND = 31;

export const VIDEO_FRAME_TOKENS_LOW_MEASURED = 64;
export const VIDEO_FRAME_TOKENS_LOW = 64;
export const VIDEO_FRAME_TOKENS_MEDIUM = 160;
export const VIDEO_FRAME_TOKENS_HIGH = 256;
export const VIDEO_FRAME_TOKENS_ULTRA_HIGH = 256;
export const VIDEO_FPS_DEFAULT = 1;

export const PDF_PAGE_TOKENS_LOW = 260;
export const PDF_PAGE_TOKENS_MEDIUM = 532;
export const PDF_PAGE_TOKENS_HIGH = 1080;
export const PDF_PAGE_TOKENS_ULTRA_HIGH = 1080;

export function imageTokensForResolution(
  resolution: MediaResolution | undefined,
): number {
  switch (resolution) {
    case "low":
      return IMAGE_TOKENS_LOW;
    case "medium":
      return IMAGE_TOKENS_MEDIUM;
    case "high":
      return IMAGE_TOKENS_HIGH;
    case "ultra_high":
      return IMAGE_TOKENS_ULTRA_HIGH;
    case undefined:
      return IMAGE_TOKENS_HIGH;
  }
}

export function videoFrameTokensForResolution(
  resolution: MediaResolution | undefined,
): number {
  switch (resolution) {
    case "low":
      return VIDEO_FRAME_TOKENS_LOW;
    case "medium":
      return VIDEO_FRAME_TOKENS_MEDIUM;
    case "high":
      return VIDEO_FRAME_TOKENS_HIGH;
    case "ultra_high":
      return VIDEO_FRAME_TOKENS_ULTRA_HIGH;
    case undefined:
      return VIDEO_FRAME_TOKENS_HIGH;
  }
}

export function pdfPageTokensForResolution(
  resolution: MediaResolution | undefined,
): number {
  switch (resolution) {
    case "low":
      return PDF_PAGE_TOKENS_LOW;
    case "medium":
      return PDF_PAGE_TOKENS_MEDIUM;
    case "high":
      return PDF_PAGE_TOKENS_HIGH;
    case "ultra_high":
      return PDF_PAGE_TOKENS_ULTRA_HIGH;
    case undefined:
      return PDF_PAGE_TOKENS_MEDIUM;
  }
}

function audioTokensForDuration(
  durationSec: number | undefined,
  ratePerSecond: number = STANDALONE_AUDIO_TOKENS_PER_SECOND,
): number {
  const seconds = durationSec ?? 0;
  if (!Number.isFinite(seconds) || seconds <= 0) return 0;
  return Math.ceil(seconds * ratePerSecond);
}

function parseOffsetSeconds(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const match = /^(\d+(?:\.\d+)?)s$/.exec(value.trim());
  if (match === null) return undefined;
  const seconds = Number.parseFloat(match[1] ?? "");
  return Number.isFinite(seconds) && seconds >= 0 ? seconds : undefined;
}

function videoEffectiveDuration(part: Extract<ContentPart, { type: "video" }>): number {
  const start = parseOffsetSeconds(part.start_offset);
  const end = parseOffsetSeconds(part.end_offset);
  if (start !== undefined && end !== undefined) return Math.max(0, end - start);
  if (end !== undefined) return Math.max(0, end);
  if (start !== undefined && part.durationSec !== undefined) {
    return Math.max(0, part.durationSec - start);
  }
  return part.durationSec ?? 0;
}

function pdfEffectiveLayers(
  part: Extract<ContentPart, { type: "pdf" }>,
): readonly string[] | undefined {
  return part.page_options?.content_layers ?? part.content_layers ?? part.layers;
}

function pdfPageRange(part: Extract<ContentPart, { type: "pdf" }>): number {
  const start =
    part.page_options?.start_page ?? part.pages?.start ?? 1;
  const end =
    part.page_options?.end_page ?? part.pages?.end ?? part.pageCount ?? start;
  return Math.max(1, end - start + 1);
}

export function estimatePartTokens(part: ContentPart): number {
  switch (part.type) {
    case "text":
      return estimateTokens(part.text);
    case "image": {
      const base = imageTokensForResolution(part.resolution);
      // URL-картинка: размер/пиксели неизвестны, берём консервативный запас.
      return part.url !== undefined
        ? Math.ceil(base * URL_IMAGE_CONSERVATIVE_FACTOR)
        : base;
    }
    case "audio":
      return audioTokensForDuration(part.durationSec);
    case "video": {
      const durationSec = videoEffectiveDuration(part);
      const layers = part.content_layers ?? part.layers;
      const includeFrames = layers === undefined || layers.includes("frames");
      const includeAudio = layers === undefined || layers.includes("audio");
      let total = 0;
      if (includeFrames) {
        const fps = part.fps ?? VIDEO_FPS_DEFAULT;
        const frames = Math.ceil(Math.max(0, durationSec) * fps);
        total += frames * videoFrameTokensForResolution(part.resolution);
      }
      if (includeAudio) {
        total += audioTokensForDuration(durationSec, AUDIO_TOKENS_PER_SECOND);
      }
      return total;
    }
    case "pdf": {
      const layers = pdfEffectiveLayers(part);
      if (layers !== undefined && !layers.includes("page_image")) {
        // page_text не даёт image-токенов; извлечённый текст в ContentPart не хранится.
        return 0;
      }
      const pageTokens = pdfPageTokensForResolution(part.resolution);
      return pdfPageRange(part) * pageTokens;
    }
  }
}

/** Сумма токенов всех ContentPart (текст + медиа) батча. */
export function estimateMediaTokens(parts: ContentPart[]): number {
  let total = 0;
  for (const part of parts) total += estimatePartTokens(part);
  return total;
}
