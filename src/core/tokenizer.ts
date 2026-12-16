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

// --- Медиа-токенизатор (Step 0 Gemini Decision 2, 2026-12-16) -----------------
//
// Для неизвестных/непроверенных настроек оценка обязана быть верхней, а не занижать
// бюджет. Точные замеры: image low 256, medium 529; audio 30–52 ток/с;
// video low ≈64 ток/кадр (консервативно 70), high 280; PDF — docs-only 266/520.

export const IMAGE_TOKENS_LOW = 256;
export const IMAGE_TOKENS_MEDIUM = 529;
/** high/ultra_high в Step 0 не измерялись: 4× medium как консервативный запас. */
export const IMAGE_TOKENS_HIGH = 4 * IMAGE_TOKENS_MEDIUM;
export const IMAGE_TOKENS_ULTRA_HIGH = IMAGE_TOKENS_HIGH;

export const AUDIO_TOKENS_PER_SECOND_MIN = 30;
export const AUDIO_TOKENS_PER_SECOND_MAX = 52;
/** Консервативная верхняя граница диапазона 30–52 ток/с. */
export const AUDIO_TOKENS_PER_SECOND = AUDIO_TOKENS_PER_SECOND_MAX;

export const VIDEO_FRAME_TOKENS_LOW_MEASURED = 64;
export const VIDEO_FRAME_TOKENS_LOW = 70;
export const VIDEO_FRAME_TOKENS_MEDIUM = 70;
export const VIDEO_FRAME_TOKENS_HIGH = 280;
export const VIDEO_FRAME_TOKENS_ULTRA_HIGH = 280;
export const VIDEO_FPS_DEFAULT = 1;

export const PDF_PAGE_TOKENS_LOW = 266;
export const PDF_PAGE_TOKENS_MEDIUM = 520;
export const PDF_PAGE_TOKENS_HIGH = 520;
export const PDF_PAGE_TOKENS_ULTRA_HIGH = 520;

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

function audioTokensForDuration(durationSec: number | undefined): number {
  const seconds = durationSec ?? 0;
  if (!Number.isFinite(seconds) || seconds <= 0) return 0;
  return Math.ceil(seconds * AUDIO_TOKENS_PER_SECOND);
}

export function estimatePartTokens(part: ContentPart): number {
  switch (part.type) {
    case "text":
      return estimateTokens(part.text);
    case "image":
      return imageTokensForResolution(part.resolution);
    case "audio":
      return audioTokensForDuration(part.durationSec);
    case "video": {
      const durationSec = part.durationSec ?? 0;
      const layers = part.layers;
      const includeFrames =
        layers === undefined || layers.includes("frames");
      const includeAudio = layers === undefined || layers.includes("audio");
      let total = 0;
      if (includeFrames) {
        const fps = part.fps ?? VIDEO_FPS_DEFAULT;
        const frames = Math.ceil(
          Math.max(0, Number.isFinite(durationSec) ? durationSec : 0) * fps,
        );
        total += frames * videoFrameTokensForResolution(part.resolution);
      }
      if (includeAudio) {
        total += audioTokensForDuration(durationSec);
      }
      return total;
    }
    case "pdf": {
      const pageTokens = pdfPageTokensForResolution(part.resolution);
      let pages: number;
      if (part.pages !== undefined) {
        const start = part.pages.start ?? 1;
        const end = part.pages.end ?? part.pageCount ?? start;
        pages = end - start + 1;
      } else {
        pages = part.pageCount ?? 1;
      }
      return Math.max(1, pages) * pageTokens;
    }
  }
}

/** Сумма токенов всех ContentPart (текст + медиа) батча. */
export function estimateMediaTokens(parts: ContentPart[]): number {
  let total = 0;
  for (const part of parts) total += estimatePartTokens(part);
  return total;
}
