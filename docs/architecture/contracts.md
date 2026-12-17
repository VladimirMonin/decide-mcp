# 02. Контракты данных, JSON-схемы и интерфейсы MCP (`decide-mcp`)

Этот документ — единый источник правды для `zod`-валидации в `src/core/schema.ts` и описаний инструментов в `src/servers/mcp.ts`.

---

## 1. Единый внутренний стандарт рубрики (`Rubric`)

Агент всегда описывает рубрики во внутреннем нейтральном формате. Адаптер провайдера сам переводит имена примитивов под конкретный API (`bool -> noul` для `/api/v1/systemone`; в будущем `bool -> predicate` для прямого OpenAI).

```ts
export interface Rubric {
  /** Необязательное имя/версия для логов и сохранённых пресетов */
  name?: string;

  /**
   * Общий справочник правил и определений.
   * Движок вставляет его ОДИН РАЗ в шапку state/input, а не дублирует
   * в каждый вопрос матрицы N×M — это экономит тысячи входных токенов.
   */
  guide?: string;

  /** Словарь атомарных вопросов. Ключ = стабильный question_id (snake_case). */
  questions: Record<string, QuestionDef>;
}

export type QuestionDef =
  | BoolQuestion
  | ChoiceQuestion
  | ScoreQuestion
  | BoxQuestion; // зарезервирован, в текстовом MVP отклоняется с понятной ошибкой

export interface BoolQuestion {
  type: "bool";
  instructions: string;
  true_description?: string;
  false_description?: string;
}

export interface ChoiceQuestion {
  type: "choice";
  instructions: string;
  /**
   * Словарь { key: description }.
   * Минимум 2 варианта. Рекомендуется <= 50 вариантов (после ~50 калибровка падает).
   * Заглушку рекомендуется называть строго "other" (алфавитная сортировка в Gemini).
   */
  options: Record<string, string>;
}

export interface ScoreQuestion {
  type: "score";
  instructions: string;
  /**
   * Упорядоченный массив ступеней от минимума (индекс 0) к максимуму (индекс N-1).
   * Минимум 2, жёстко рекомендовано <= 10 ступеней.
   * ВАЖНО: итоговый дробный балл score всегда усредняет индексы 0..N-1,
   * а не числа, написанные в строках levels.
   */
  levels: string[];
}

export interface BoxQuestion {
  type: "box";
  instructions: string;
  /** Требует поддержки медиа и Jev 1.14; в MVP v1 возвращает ошибку unsupported_in_mvp */
}
```

> Внутренние имена примитивов не равны провайдерским. Адаптер `/api/v1/systemone` переводит `bool` → `noul`, `choice.options` → `criteria` и `score.levels` → `criteria`. Внутренний контракт выше остаётся нейтральным; в запрос к провайдеру `options` и `levels` не уходят. Проверено 2026-11-22: запрос с `options`/`levels` получил `HTTP 400 BAD_REQUEST` по пути `questions.<id>.criteria`.

### Жёсткие правила валидации рубрики (`zod` + линтер)
* **Ошибки (блокируют запуск):**
  * пустой словарь `questions`;
  * некорректный `question_id` (разрешены `[a-zA-Z0-9_-]`, длина `1..64`);
  * `choice` с `< 2` или `> 255` опциями;
  * `score` с `< 2` ступенями;
  * `score` выше жёсткого потолка модели `maxScoreLevels` из `MODEL_REGISTRY`: `> 10` у `ms`, `jev` и `luna`, `> 255` у `gemini` и `gemini2`;
  * `type: "box"` вне согласованного объёма (box остаётся зарезервированным).
* **Предупреждения (возвращаются в поле `warnings` ответа, не блокируют запуск):**
  * `choice` с `> 50` вариантами — предупреждение о деградации калибровки;
  * `score` выше рекомендации модели `recommendedScoreLevels` (у всех стартовых моделей и `gemini2` — 10): `11..255` ступеней у `gemini` и `gemini2` проходят с предупреждением, потому что Google рекомендует `2..10`; у `ms`, `jev` и `luna` те же 11 ступеней уже блокируются как ошибка;
  * в `choice` на модели `gemini` или `gemini2` присутствует ключ `none_of_the_above` или `none` (и нет `other`) — предупреждение об алфавитной сортировке ключей.

Потолки и рекомендации живут в паспорте модели (`src/core/registry.ts`, `MODEL_REGISTRY`), линтер `src/core/schema.ts` читает их оттуда, а не держит собственные копии.

---

## 2. Формат источников данных (`Source`)

```ts
export type Source =
  | TextSource
  | FileSource
  | FilesSource
  | GlobSource
  | JsonlSource
  | FromRunSource
  | MediaSource;

export interface TextSource {
  type: "text";
  /** Один текст или массив поименованных фрагментов */
  items: Array<{ id: string; content: string; meta?: Record<string, unknown> }>;
}

export interface FileSource {
  type: "file";
  path: string;
  /** Опционально: разбить файл по строкам или оставить целиком */
  mode?: "whole" | "lines";
  max_lines?: number;
}

export interface FilesSource {
  type: "files";
  /** Явный список файлов; каждый проверяется resolveInsideRoot + realpath. */
  paths: string[];
}

export interface GlobSource {
  type: "glob";
  pattern: string;              // например, "src/**/*.ts"
  ignore?: string[];            // дополняет базовый список (.git, node_modules, dist, build, .venv, *.lock)
  /** Включать пути из BASE_IGNORE; по умолчанию false. Бинарники всё равно не читаются. */
  include_default_ignored?: boolean;
  max_files?: number;           // страховка по умолчанию: 500
}

export interface JsonlSource {
  type: "jsonl";
  path: string;
  /** Имя поля для стабильного item_id (если не указано — line_0001, line_0002...) */
  id_field?: string;
  /** "auto" (по умолчанию) определяет Pi v3 по структуре строк. */
  jsonl_format?: "auto" | "generic" | "pi_session_v3";
  /**
   * Проекция для сжатия длинных агентских сессий:
   * - "raw": исходная JSON-строка целиком (для Pi v3 — компактный санитизированный JSON шага)
   * - "skeleton": step_id, роль, запрос/ответ, tool_name, аргументы, статус,
   *   метаданные reasoning (длина + первые/последние предложения + маркеры разворотов)
   * - "full": полный текст включая полное поле reasoning и выводы инструментов
   */
  projection?: "raw" | "skeleton" | "full";
  /** Включить Этап 0 (детерминированные теги повторов и длины reasoning) */
  prefilter_tags?: boolean;
  limit?: number;
  offset?: number;
}

export interface FromRunSource {
  type: "from_run";
  run_id: string;
  /** Необязательный фильтр: без него берутся все элементы прогона */
  where?: FilterExpr;
  /**
   * Подтянуть по N соседних элементов до и после каждого отобранного
   * (по seq_index). Пересекающиеся окна склеиваются в непрерывный эпизод,
   * но вопросы вешаются строго на целевые item_id. В тексте эпизода цель
   * выделена маркером `=== TARGET ITEM [<id>] (EVALUATE THIS ITEM) ===`,
   * соседи — `--- CONTEXT BEFORE/AFTER [<id>] ---`.
   */
  context_window?: number;
  /** Проекция при догрузке исходных данных из файла (например, "full" на Этапе 2) */
  projection?: "raw" | "skeleton" | "full";
  limit?: number;
}

export type MediaKind = "image" | "audio" | "video" | "pdf";
export type MediaResolution = "low" | "medium" | "high" | "ultra_high";
export type VideoLayer = "frames" | "audio";
export type PdfLayer = "page_text" | "page_image";

/**
 * Явный медиа-источник. Текстовые `file`/`glob`/`jsonl` остаются текстовыми:
 * `glob` продолжает автоматически исключать бинарные файлы и null-байты, поэтому
 * изображения/аудио/видео/PDF попадают в ядро только через `type: "media"`.
 */
export interface MediaSource {
  type: "media";
  /** Один файл внутри DECIDE_ALLOWED_ROOT; взаимоисключающе с `paths`. */
  path?: string;
  /** Пачка файлов (например, кадры); все пути внутри DECIDE_ALLOWED_ROOT. */
  paths?: string[];
  /** Явный вид; если не задан — определяется по MIME/расширению. */
  kind?: MediaKind;
  /** Изображения, видео, PDF; `ultra_high` допустим только для изображений. */
  resolution?: MediaResolution;
  /** Только видео: частота кадров в `(0, 24]`, по умолчанию 1. */
  fps?: number;
  /** Видео: `frames | audio`; PDF: `page_text | page_image`. */
  layers?: VideoLayer[] | PdfLayer[];
  /** Только PDF: 1-indexed включительно, `start <= end`. */
  pages?: { start?: number; end?: number };
}
```

### Правила `files`, `glob` и Pi v3 JSONL
* **`files`** — явный список текстовых файлов. Каждый путь проверяется `resolveInsideRoot` (лексически и через `realpath`); выход за `DECIDE_ALLOWED_ROOT` даёт `path_outside_root` и не маскируется предупреждением. Дубликаты после нормализации дедуплицируются, `item_id` — относительный путь от `allowedRoot` с прямыми слэшами. Явно перечисленные файлы **не** отбрасываются `BASE_IGNORE` (включая `build/`). Отсутствующий/нечитаемый/бинарный файл не роняет прогон: в `warnings` попадает причина, `items_skipped` увеличивается, `items_total` включает пропущенный явный файл.
* **`glob`** по умолчанию применяет `BASE_IGNORE` (`**/.git/**`, `**/node_modules/**`, `**/dist/**`, `**/build/**`, `**/.venv/**`, `**/*.lock`) и бинарный фильтр по null-байтам. Если `BASE_IGNORE` отсекает совпадения (в том числе для шаблона `build/**`), в `warnings` (и в `dry_run`) добавляется предупреждение с количеством и причинами; предупреждение не увеличивает `items_skipped` (это отфильтрованные, а не перечисленные элементы). `include_default_ignored: true` отключает `BASE_IGNORE`, оставляя пользовательский `ignore` и бинарный фильтр.
* **Pi v3 JSONL (`jsonl_format`)**. `auto` определяет формат по структуре строк (верхнеуровневые `type: "session"`/`"message"` с вложенным `message.content[]` или известные служебные типы); `generic` принудительно включает старый построчный парсер, `pi_session_v3` — новый. Служебные строки (`session`, `model_change`, `thinking_level_change`, `context_edit`, `compaction`, `branch_summary`, `label`, `custom*`) пропускаются до проекции и **не** считаются шагами и `items_skipped`; битые строки в Pi-режиме также пропускаются. `offset`/`limit` применяются к уже нормализованным шагам. Блоки `message.content[]` (`thinking`, `text`, `toolCall`, `toolResult`, `image`) дают шаги с полями `step_id`, `role`, `tool_name`, `text`, `thinking`, `tool_args`, `tool_result`, `is_error`; `toolResult` сопоставляется с `toolCall` по id и склеивается в тот же шаг (сиротский `toolResult` становится отдельным шагом). Все inline-картинки и `data:image/...;base64,...` вырезаются с заменой на `[image omitted]`; base64 не попадает в `parts`, `meta`, SQLite или сеть. `skeleton` даёт компактные поля + `prefilter_tags`, `full` — полные `thinking`/`tool_args`/`tool_result`, `raw` для Pi v3 — компактный санитизированный JSON шага. Плоский generic JSONL остаётся без изменений.

### Правила источника `media`
* `path` и `paths` взаимоисключающие; должен быть задан ровно один. Все пути проходят ту же проверку `path.resolve` + `realpath`, что и текстовые источники; выход за `DECIDE_ALLOWED_ROOT` или symlink/junction наружу даёт `path_outside_root`.
* `kind` определяется по сигнатуре файла и расширению (PNG/JPEG/WebP/HEIC/GIF/BMP/TIFF, WAV/MP3/AIFF/AAC/OGG/FLAC/M4A/Opus/WebM/L16/ALAW/MULAW, MP4/MPEG/MOV/AVI/WebM/WMV/FLV/3GPP, `application/pdf`). Явный `kind` обязан совпадать с фактическим MIME; несовпадение, `application/octet-stream` или неподдерживаемый тип — ошибка `invalid_mime_type` без сетевого вызова.
* `resolution`, `fps`, `layers`, `pages` проверяются по виду медиа: `fps` только для видео и в диапазоне `(0, 24]`; `layers` видео — только `frames`/`audio`, PDF — только `page_text`/`page_image`; `pages` только для PDF, положительные, `start <= end`. Неверная комбинация — `invalid_source`. Если `layers` не задан, адаптер использует дефолт провайдера (для видео это эквивалент `frames` + `audio`, для PDF — оба слоя; см. providers-and-models §2a/§4).
* Несколько `paths` допустимы для пачки изображений (кадров) в `scope: "whole"`; аудио, видео и PDF в одном запросе — один файл. В `scope: "per_item"` каждый медиафайл — отдельный элемент и отдельный батч для аудио/видео/PDF (правило батчера — providers-and-models §4).
* Проверка размера файла выполняется до кодирования base64/загрузки: превышение лимита провайдера или настроенного предохранителя — `media_too_large`; неподдерживаемая моделью/провайдером медиа или настройка — `unsupported_media_for_provider`.
* **Бинарники в `glob` не меняются:** автоисключение бинарных файлов (null-байты в первых 8 КБ) и мусорных каталогов сохраняется для текстового `glob`; медиа никогда не подхватываются текстовым `glob` автоматически.

### Формат безопасных фильтров (`FilterExpr`)
Никакого сырого SQL — фильтры задаются декларативно и компилируются в параметризованный запрос:

```ts
export interface FilterCondition {
  question_id: string;
  field: "prob" | "score" | "choice" | "confidence";
  op: ">=" | ">" | "<=" | "<" | "=" | "!=" | "in";
  value: number | string | string[];
}

export interface FilterExpr {
  /** По умолчанию "and" */
  logic?: "and" | "or";
  conditions: FilterCondition[];
}
```

### Внутреннее представление мультимодального контента (`ContentPart[]`)

Внутри `src/core/` и в SQLite не хранятся base64 и байты медиа: по ядру ходят только пути (относительно `DECIDE_ALLOWED_ROOT`, с прямыми слэшами), метаданные и `content_hash`. Адаптер провайдера читает файл с диска только на границе сети и сам кодирует его в inline base64 или загружает через Files API.

```ts
export type ContentPart =
  | TextPart
  | ImagePart
  | AudioPart
  | VideoPart
  | PdfPart;

export interface TextPart {
  type: "text";
  text: string;
}

export interface ImagePart {
  type: "image";
  /** Путь относительно DECIDE_ALLOWED_ROOT (прямые слэши), не абсолютный. */
  path: string;
  mimeType: string;
  bytes: number;
  resolution?: MediaResolution;
  /** SHA-256 байт файла; в SQLite сводный хэш элемента — items.content_hash. */
  contentHash: string;
  /** Необязательная длительность (у изображений обычно не используется). */
  durationSec?: number;
}

export interface AudioPart {
  type: "audio";
  path: string;
  mimeType: string;
  bytes: number;
  contentHash: string;
  /** Длительность из ffprobe, если доступна. */
  durationSec?: number;
}

export interface VideoPart {
  type: "video";
  path: string;
  mimeType: string;
  bytes: number;
  resolution?: MediaResolution;
  fps?: number;
  layers?: VideoLayer[];
  contentHash: string;
  /** Длительность из ffprobe, если доступна. */
  durationSec?: number;
}

export interface PdfPart {
  type: "pdf";
  path: string;
  mimeType: string;
  bytes: number;
  resolution?: MediaResolution;
  layers?: PdfLayer[];
  pages?: { start?: number; end?: number };
  contentHash: string;
  /** Число страниц PDF (из метаданных/разбора файла). */
  pageCount?: number;
}

export interface SourceItem {
  id: string;
  seqIndex: number;
  sourceRef: string | null;
  meta: Record<string, unknown>;
  /** Текст и/или медиа-части; для media-источника только пути/метаданные, без base64. */
  parts: ContentPart[];
  /** SHA-256 текста (для текстовых источников) или упорядоченных хэшей частей (для media). */
  contentHash: string;
  /** Короткое текстовое представление для preview/ответа агенту; бинарные байты в него не попадают. */
  preview: string;
}
```

* Текстовые источники материализуются в один `TextPart` (плюс `preview`/текстовый `content` для совместимости); медиа-источник — в `ImagePart`/`AudioPart`/`VideoPart`/`PdfPart` с метаданными и `contentHash`.
* В SQLite метаданные частей (тип, путь, MIME, размер, настройки, хэш) лежат в `items.meta_json`, сводный хэш — в `items.content_hash`; base64 и сырые байты не пишутся ни в одну таблицу.
* `decide_query` с `action: "inspect"` для медиа возвращает `parts` с путями/метаданными и `preview`, а не пытается читать бинарник как UTF-8 и не кодирует его в base64. `from_run` сверяет `contentHash` перезагруженного файла и помечает изменившийся источник (`meta.sourceChanged`).

---

## 3. Контракты трёх MCP-инструментов

### Инструмент 1: `decide_run`
Выполняет оценку данных через выбранную decision-модель, сохраняет сырые вероятности в SQLite и возвращает компактную сводку.

**Вход (`DecideRunInput`):**
```json
{
  "model": "gemini",
  "provider": "polza",
  "source": {
    "type": "jsonl",
    "path": "logs/session_01.jsonl",
    "id_field": "step_id",
    "projection": "skeleton",
    "prefilter_tags": true
  },
  "scope": "per_item",
  "rubric": "rubrics/agent_funnel_stage1.json",
  "dry_run": false,
  "return_top": 15,
  "sort_by": {
    "question_id": "problem_score",
    "field": "score",
    "order": "desc"
  }
}
```
* `model`: только алиас из `MODEL_REGISTRY` (`gemini` | `gemini2` | `ms` | `jev` | `luna`); необязателен — берётся `DECIDE_DEFAULT_MODEL`. Явный ID модели в MVP не принимается.
* `provider`: опционально (`polza` | `openrouter` | `google`), по умолчанию из `DECIDE_PROVIDER`. MCP-сервер держит ленивый пул адаптеров по включённым API-ключам: явный `provider` берёт/создаёт адаптер из пула, отсутствие ключа даёт `provider_not_configured` с именем нужной env-переменной (без значения). Если `provider` не указан, а `model` не поддерживается дефолтным шлюзом, движок не переключает шлюз молча: возвращается `provider_mismatch` с подсказкой `provider: "<alt>"`, если ровно один другой настроенный шлюз поддерживает модель. `provider_mismatch` возникает только когда запрошенная модель реально не поддерживается выбранным шлюзом.
* `scope`:
  * `"whole"` — все элементы источника склеиваются в один общий контекст, и вопросы рубрики задаются 1 раз к целому (например, аудит одного PR, сравнение набора файлов или пачка кадров). Для `source.type: "media"` это один медиафайл или пачка изображений-кадров в одном запросе + до лимита вопросов модели (у `gemini2` на Google — до 1000).
  * `"per_item"` — каждый элемент оценивается по всем вопросам рубрики. Если элементы помещаются вместе в общий `state` (как шаги одной сессии), движок упаковывает их в матрицу `N × M` с явными якорями `item_id` (экономия сетевых раундов и сохранение контекста соседних шагов); если элементы независимы и крупны (например, отдельные файлы кода), каждый файл оценивается в своём батче. Для медиа `per_item`: один файл = один батч для аудио/видео/PDF (подробнее — providers-and-models §4).
* `rubric`: либо inline-объект `Rubric`, либо относительный путь к JSON-файлу пресета в папке `rubrics/`.
* `dry_run`: если `true`, API не вызывается; возвращается точный план (число элементов, примерные токены, количество батчей, предупреждения).
* `return_top`: сколько лучших/худших записей вернуть агенту (по умолчанию `15`, максимум `50`, чтобы не забивать контекст агента).

**Выход (`DecideRunOutput`):**
```json
{
  "run_id": "run_20261122_221500_7f3a",
  "status": "completed",
  "dry_run": false,
  "provider": "polza",
  "model_alias": "gemini",
  "model_id": "google/gemini-decision-1",
  "stats": {
    "items_total": 1000,
    "items_processed": 998,
    "items_skipped": 1,
    "items_blocked": 1,
    "batches_total": 1,
    "input_tokens": 84320,
    "cost_rub": 7.12,
    "cost_usd": null,
    "duration_ms": 2340
  },
  "warnings": [],
  "summary": {
    "problem_score": {
      "type": "score",
      "min": 0.04,
      "avg": 0.62,
      "max": 3.88,
      "buckets": { "0": 740, "1": 115, "2": 98, "3": 45 }
    }
  },
  "top_items": [
    {
      "item_id": "step_0421",
      "preview": "tool=write_file error=PermissionError [repeat_tool=3, reasoning_toks=4200]",
      "answers": {
        "problem_score": {
          "type": "score",
          "score": 3.88,
          "confidence": 0.91,
          "probabilities": [0.0, 0.0, 0.02, 0.08, 0.90]
        }
      }
    }
  ]
}
```

> `summary.<question>.buckets` для `score` использует целочисленные ключи: индекс уровня с максимальной вероятностью из `probabilities`, а если вероятностей нет — `floor(score)`. Для `bool` ключи — диапазоны вероятности `0.0..0.1 … 0.9..1.0`.

---

### Инструмент 2: `decide_query`
Бесплатный просмотр, перефильтрация, агрегация и сравнение уже сохранённых прогонов в SQLite.

**Режимы (`action`):**
1. `"filter"` — вернуть список `item_id` и оценок по новому `FilterExpr` (с `sort_by`, `limit`, `offset`). Дополнительно только для `filter`: `compact?: boolean` (по умолчанию false) и `questions?: string[]` (фильтр `question_id` в ответе). При `compact: true` возвращается `{ runId, total, returned, items }`, где `total` — все совпадения до `limit/offset`, `returned` — число возвращённых, а элемент содержит только `item_id`, `status` и плоскую карту `values: Record<string, number | string | null>` (`prob` для `bool`, `score` для `score`, `choice` для `choice`; у не-ok ответа — `null`). Без `compact` сохраняется прежний формат с `itemId`/`seqIndex`/`preview`/`answers`, но `questions` фильтрует карту `answers`. `compact`/`questions` для других `action` отклоняются `invalid_request`.
2. `"aggregate"` — вернуть распределения по вопросам (гистограммы `score`/`prob`, счётчики категорий `choice`, доли статусов `safety_blocked` / `skipped_too_large`).
3. `"inspect"` — вернуть полные исходные тексты (с диска или из кэша) для конкретного списка `item_ids` (максимум 20 за вызов) с опциональным `context_window: N`, чтобы агент-System-Two мог прочитать конкретные кейсы перед написанием правок. Для `media` возвращает `ContentPart[]` с путями и метаданными (`path`, `mimeType`, `bytes`, `resolution`, `fps`, `layers`, `pages`, `contentHash`) и короткий `preview`; бинарник не читается как UTF-8 и не кодируется в base64; изменившийся/пропавший файл даёт предупреждение.
4. `"compare"` — сравнить два прогона (`run_id` и `compare_run_id`) по общим `item_id` и `question_id`: показать среднее расхождение, количество совпадений и самые контрастные элементы (для калибровки моделей или сравнения до/после правки промпта).

**Пример вызова `decide_query` (компактный срез):**
```json
{
  "run_id": "run_20261122_221500_7f3a",
  "action": "filter",
  "compact": true,
  "questions": ["problem_score", "bad_tool_call"],
  "where": {
    "logic": "and",
    "conditions": [
      { "question_id": "problem_score", "field": "score", "op": ">=", "value": 1.2 }
    ]
  },
  "sort_by": { "question_id": "problem_score", "field": "score", "order": "desc" },
  "limit": 20
}
```

Ответ в компактном режиме: `{ "runId", "total", "returned", "items": [{ "item_id", "status", "values" }] }`.

**Пример обычного вызова `decide_query`:**
```json
{
  "run_id": "run_20261122_221500_7f3a",
  "action": "filter",
  "where": {
    "logic": "and",
    "conditions": [
      { "question_id": "problem_score", "field": "score", "op": ">=", "value": 1.2 }
    ]
  },
  "sort_by": { "question_id": "problem_score", "field": "score", "order": "desc" },
  "limit": 20
}
```

---

### Инструмент 3: `decide_models`
Возвращает агенту актуальный паспорт доступных моделей, активный шлюз, лимиты окон и вопросов, а также список готовых JSON-рубрик из папки `rubrics/`.

**Вход:** `{ "refresh_catalog": false }`. В MVP каталог статический: `true` возвращает тот же паспорт с предупреждением, что живое обновление каталога ещё не реализовано.

**Выход:** `models` перечисляет модели всех настроенных шлюзов (имеющих API-ключ), каждая запись содержит `provider`; `configured_providers` — их порядок, `active_provider`/`default_model` — шлюз и модель по умолчанию.
```json
{
  "active_provider": "google",
  "default_model": "gemini2",
  "configured_providers": ["polza", "google"],
  "models": [
    {
      "provider": "google",
      "alias": "gemini2",
      "provider_model_id": "gemini-decision-2",
      "context_window": 262144,
      "max_questions_per_request": 1000,
      "max_score_levels": 255,
      "supports_media": true,
      "recommended_for": "Мультимодальные проверки (текст, изображения, аудио, видео, PDF), длинный контекст 262K и до 1000 вопросов на Google; на OpenRouter supports_media=true, на Polza=false до живого probe"
    }
  ],
  "presets": [
    "rubrics/code_review_and_logs.json",
    "rubrics/logs_triage.json",
    "rubrics/agent_funnel_stage1.json",
    "rubrics/agent_funnel_stage2.json",
    "rubrics/agent_funnel_stage3.json"
  ]
}
```

---

## 4. Нормализованный формат ответа и коды ошибок

Независимо от того, какая модель и какой шлюз ответили, ядро нормализует каждый ответ в единый вид:

```ts
export interface NormalizedAnswer {
  type: "bool" | "choice" | "score";
  status: "ok" | "refusal" | "safety_blocked" | "error";
  /** Для bool: вероятность истинности [0..1] */
  prob?: number;
  /** Для score: взвешенное среднее индексов уровней */
  score?: number;
  /** Для choice: ключ победившего варианта */
  choice?: string;
  /**
   * Нормализованная уверенность [0..1]:
   * - Если модель вернула confidence — сохраняется оно (confidenceSource: "provider").
   * - Для bool без поля confidence (Jev, MS): max(prob, 1 - prob).
   * - Для choice/score без поля confidence: разница между top-1 и top-2 вероятностью (margin) или top-1 prob (помечается в meta).
   * - Smoke 2026-11-22: confidence был у всех типов Gemini и Luna; у MS и Jev — у choice/score, но не у noul.
   * - Gemini Decision 2 (gemini2): score.confidence spread-aware и не равен p_max; сохранять отдельно от probabilities.
   */
  confidence: number;
  probabilities?: Record<string, number> | number[];
  /**
   * Откуда взялась уверенность: `provider` — поле модели; `max_prob` — fallback
   * для bool `max(prob, 1 - prob)`; `margin` — разница top-1 и top-2 для
   * choice/score; `top1` — единственная вероятность; `none` — данных нет.
   */
  confidenceSource: "provider" | "max_prob" | "margin" | "top1" | "none";
}

/** Ответ адаптера на один батч; `answers` уже нормализованы. */
export interface ProviderBatchResponse {
  answers: Record<string, NormalizedAnswer>;
  rawAnswers: Record<string, unknown>;
  usage: {
    inputTokens: number;
    outputTokens: number;
    costRub?: number;
    costUsd?: number;
  };
  latencyMs: number;
  /** Ответившая версия модели (`jev-1.14.0`, `google/gemini-decision-1-20261111`): хранится для аудита и `compare`. `null`, если провайдер не вернул поле `model` (нативный Google Decisions API). */
  responseModel: string | null;
}
```

### Диапазоны вероятностей и `score.confidence` (v1 vs Gemini Decision 2)
* **`noul`:** у `gemini` (Decision 1) значение может быть зажато провайдером в `[0.01, 0.99]`; у `gemini2` (Decision 2) диапазон полный **`[0, 1]`** — в Step 0 наблюдались `0.00943153` и `0.00734876` ниже `0.01`. Ядро не зажимает и не пересчитывает `prob`; пороги фильтров не должны хардкодить `0.01/0.99`. `confidence` у `noul` при наличии от провайдера сохраняется как есть, fallback — `max(prob, 1 - prob)`.
* **`score.confidence` у `gemini2`:** spread-aware и **не равен `max(probabilities)`**. В Step 0: `0.89985741` против `p_max 0.95383978`; `0.67497079` против `p_max 0.55144117` (confidence больше `p_max`); `0.75234613` против `p_max 0.82754807`. Адаптер сохраняет `score` и `confidence` раздельно, не заменяет `confidence` на `p_max` и не пересчитывает его по v1-формуле; `p_max` остаётся доступным через `probabilities`.
* Подробности замеров и расхождения: [Шаг 0 — Gemini Decision 2](../verification/step0-gemini-d2-2026-12-16.md).

### Стандартные коды ошибок ядра
| Код | Значение | Реакция движка |
| :--- | :--- | :--- |
| `invalid_rubric` | Ошибка `zod`-валидации рубрики | Немедленный возврат ошибки с указанием поля |
| `path_outside_root` | Попытка чтения за пределами `DECIDE_ALLOWED_ROOT` | Блокировка запроса |
| `unsupported_in_mvp` | Попытка использовать возможность вне согласованного объёма (например, `box` или неподдерживаемый режим) | Понятная ошибка без вызова API |
| `unsupported_media_for_provider` | Провайдер/модель не поддерживает медиа, вид медиа или настройку (`supportsMedia: false`, Polza для `gemini2` до probe, Google-специфичные `fps`/`layers`/`pages`/Files API на OpenRouter) | Понятная ошибка без вызова API |
| `invalid_mime_type` | MIME не распознан, не совпадает с `kind` или не поддерживается; в том числе Google `HTTP 400 error.code: "invalid_request"` с сообщением про unsupported `mime_type` | Ошибка контракта без сетевого вызова или без деления/ретрая; не `safety_blocked` |
| `media_too_large` | Медиафайл превышает лимит размера провайдера/предохранителя до кодирования inline base64 или загрузки | Ошибка подготовки источника без сетевого вызова; не путать с `skipped_too_large` по токенам |
| `skipped_too_large` | Один элемент + вопросы не влезает в `per_question_context` | Элемент пропускается, остальные обрабатываются |
| `bad_request` | `HTTP 400` с `error.code=BAD_REQUEST` / `detail.error_type=bad_request`: ошибка схемы или переполнение `state` + вопросы; для Google также общий `error.code: "invalid_request"` без MIME-маркера | Не ретраится и не делится. Переполнение предотвращает батчер оценкой токенов и `skipped_too_large` |
| `safety_blocked` | `HTTP 400` (`content_blocked` / `safety`) на элементе после бинарного деления | Изолируется конкретный элемент; не путается с `prob = 0.01` |
| `refusal` | Частичный отказ модели по одному вопросу (`type: "refusal"`) | Сохраняется на уровне конкретного ответа |
| `rate_limited` | `HTTP 429` после исчерпания ретраев | Статус прогона `partial`, уже полученные батчи сохранены в SQLite |
| `provider_error` | Сетевой сбой / `5xx` после ретраев | Статус прогона `partial` или `failed`, детали в `error_summary` |
| `provider_required` | Живой прогон без переданного адаптера провайдера | Ошибка до чтения источника и сети |
| `provider_not_configured` | Явно выбранный `provider` не имеет API-ключа в `.env` | Ошибка до сети; в сообщении имя нужной env-переменной (`POLZA_API_KEY`, `OPENROUTER_API_KEY`, `GEMINI_API_KEY`), без значения ключа |
| `provider_mismatch` | Запрошенная `model` не поддерживается выбранным/дефолтным `provider` | Ошибка до сети; при единственном настроенном альтернативном шлюзе сообщение содержит подсказку `provider: "<alt>"` (автопереключения нет) |

> **HTTP 400 бывает трёх видов.** Ошибка схемы или контракта приходит как `error.code=BAD_REQUEST` / `detail.error_type=bad_request`; переполнение окна — тем же `bad_request`, но с подробностями в `error.metadata.raw` (проба 2026-11-22: «request is about 67074 tokens; the limit for the state plus all questions is 64000»). Оба случая нельзя делить и ретраить как токсичный элемент — это дефект запроса. Бинарное деление и статус `safety_blocked` применяются только к `content_blocked` / `safety`, причём маркеры узкие: адаптер сверяет `error.code` и `detail.error_type` с этими двумя значениями точно, без подстрок; при первом реальном другом коде блокировки список `SAFETY_ERROR_MARKERS` в `src/core/providers/systemone.ts` расширяется по пробе. Ответ `model` содержит версию с датой или патчем (`jev-1.14.0`), её нужно сохранять для аудита — адаптер возвращает её в `ProviderBatchResponse.responseModel`. Нативный Google Decisions API возвращает `HTTP 400` с `{"error":{"message":"...","code":"invalid_request"}}` (например, неверный MIME) — это ошибка контракта (`invalid_mime_type`/`bad_request`), не `safety_blocked` и не повод для бинарного деления; поля `model` в ответе Google нет, поэтому `responseModel` там `null` ([Step 0](../verification/step0-gemini-d2-2026-12-16.md)).
