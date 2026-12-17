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
export type MediaInputPart =
  | { type: "text"; text?: string; path?: string } // ровно одно из text/path
  | { type: "image"; path?: string; url?: string; resolution?: MediaResolution }
  | {
      type: "audio";
      path?: string;
      url?: string;
      sample_rate?: number;
      channels?: number;
    }
  | {
      type: "video";
      path?: string;
      url?: string;
      resolution?: MediaResolution;
      fps?: number;
      content_layers?: VideoLayer[];
      layers?: VideoLayer[];
      start_offset?: string;
      end_offset?: string;
    }
  | {
      type: "pdf";
      path?: string;
      url?: string;
      resolution?: MediaResolution;
      content_layers?: PdfLayer[];
      layers?: PdfLayer[];
      page_options?: {
        content_layers?: PdfLayer[];
        start_page?: number;
        end_page?: number;
      };
      pages?: { start?: number; end?: number };
    };

export interface MediaSource {
  type: "media";
  /** Legacy: ровно одно из path/paths/url/urls/parts. */
  path?: string;
  paths?: string[];
  url?: string;
  urls?: string[];
  /** Canonical mixed-вход: упорядоченные text + media части. */
  parts?: MediaInputPart[];
  /** Явный вид для legacy path/paths/url/urls; для parts задаётся в части. */
  kind?: MediaKind;
  /** Legacy shared-настройки (для path/paths/url/urls). */
  resolution?: MediaResolution;
  fps?: number;
  layers?: VideoLayer[] | PdfLayer[];
  content_layers?: VideoLayer[] | PdfLayer[];
  pages?: { start?: number; end?: number };
  page_options?: {
    content_layers?: PdfLayer[];
    start_page?: number;
    end_page?: number;
  };
  start_offset?: string;
  end_offset?: string;
  sample_rate?: number;
  channels?: number;
}```

### Правила `files`, `glob` и Pi v3 JSONL
* **`files`** — явный список текстовых файлов. Каждый путь проверяется `resolveInsideRoot` (лексически и через `realpath`); выход за `DECIDE_ALLOWED_ROOT` даёт `path_outside_root` и не маскируется предупреждением. Дубликаты после нормализации дедуплицируются, `item_id` — относительный путь от `allowedRoot` с прямыми слэшами. Явно перечисленные файлы **не** отбрасываются `BASE_IGNORE` (включая `build/`). Отсутствующий/нечитаемый/бинарный файл не роняет прогон: в `warnings` попадает причина, `items_skipped` увеличивается, `items_total` включает пропущенный явный файл.
* **`glob`** по умолчанию применяет `BASE_IGNORE` (`**/.git/**`, `**/node_modules/**`, `**/dist/**`, `**/build/**`, `**/.venv/**`, `**/*.lock`) и бинарный фильтр по null-байтам. Если `BASE_IGNORE` отсекает совпадения (в том числе для шаблона `build/**`), в `warnings` (и в `dry_run`) добавляется предупреждение с количеством и причинами; предупреждение не увеличивает `items_skipped` (это отфильтрованные, а не перечисленные элементы). `include_default_ignored: true` отключает `BASE_IGNORE`, оставляя пользовательский `ignore` и бинарный фильтр.
* **Pi v3 JSONL (`jsonl_format`)**. `auto` определяет формат по структуре строк (верхнеуровневые `type: "session"`/`"message"` с вложенным `message.content[]` или известные служебные типы); `generic` принудительно включает старый построчный парсер, `pi_session_v3` — новый. Служебные строки (`session`, `model_change`, `thinking_level_change`, `context_edit`, `compaction`, `branch_summary`, `label`, `custom*`) пропускаются до проекции и **не** считаются шагами и `items_skipped`; битые строки в Pi-режиме также пропускаются. `offset`/`limit` применяются к уже нормализованным шагам. Блоки `message.content[]` (`thinking`, `text`, `toolCall`, `toolResult`, `image`) дают шаги с полями `step_id`, `role`, `tool_name`, `text`, `thinking`, `tool_args`, `tool_result`, `is_error`; `toolResult` сопоставляется с `toolCall` по id и склеивается в тот же шаг (сиротский `toolResult` становится отдельным шагом). Все inline-картинки и `data:image/...;base64,...` вырезаются с заменой на `[image omitted]`; base64 не попадает в `parts`, `meta`, SQLite или сеть. `skeleton` даёт компактные поля + `prefilter_tags`, `full` — полные `thinking`/`tool_args`/`tool_result`, `raw` для Pi v3 — компактный санитизированный JSON шага. Плоский generic JSONL остаётся без изменений.

### Правила источника `media`
* **Режимы:** ровно одно из `path`, `paths`, `url`, `urls`, `parts`. `path`/`paths` и `url`/`urls` — legacy-режимы «один элемент на файл/URL» с shared-настройками; `parts` — canonical mixed-режим (один упорядоченный элемент: порядок чередования `text` и media-частей сохраняется ровно как во входе, без сортировки text→media). При `parts` верхнеуровневые настройки запрещены. Внутри `parts` допускается alias `{type:"media", kind:"image|audio|video|pdf", ...}` → `type`.
* **Per-part параметры:** `resolution` (image/video/pdf), `fps`/`content_layers`/`start_offset`/`end_offset` (video), `content_layers`/`page_options`/`pages` (pdf), `sample_rate`/`channels` (audio). Legacy-поля `layers`/`pages` сохраняются и нормализуются в одни и те же `ContentPart[]` (дублируются в `content_layers`/`page_options` для новых потребителей). `start_offset`/`end_offset` — строки секунд вида `"0s"`/`"10.5s"`, `end_offset > start_offset`.
* **Локальные пути:** `resolveInsideRoot` + `realpath`; выход за `DECIDE_ALLOWED_ROOT` или symlink/junction наружу — `path_outside_root`. MIME определяется по magic bytes/расширению (для raw `.l16`/`.pcm` — `audio/l16`); `kind` обязан совпадать. `audio/l16` получает default `sample_rate=16000`, `channels=1`, если не заданы явно.
* **URL-медиа (SSRF):** только `https://`; отклоняются `http://`, `file://`, логин/пароль в URL, `localhost`/`.localhost`/`.local`, loopback/private/link-local/CGNAT IPv4 (`0/8`, `10/8`, `100.64/10`, `127/8`, `169.254/16`, `172.16/12`, `192.168/16`, multicast/reserved), IPv6 (`::1`, `::`, `fc00::/7`, `fe80::/10`, multicast, IPv4-mapped private) и домены, резолвящиеся в эти диапазоны (DNS-ошибка — fail-closed; для тестов lookup инжектируется). Нарушение — `invalid_url` до адаптера. MIME/kind выводятся из расширения/типа; несовпадение расширения и `kind` — `invalid_mime_type` (`.webm`/`.mpeg`/`.mp4` для legacy URL без kind трактуются как video; `.mpeg` с `kind:"audio"` — audio/mpeg). Google принимает HTTPS URL только для image и YouTube для video; OpenRouter URL не подтверждён (`remote_url=false`).
* **Нормализация:** старые и новые поля превращаются в `ContentPart[]` в одном месте (`media.ts`) до preflight и `dry_run`; `parts`/`meta` не содержат base64/байтов. Для URL в `ContentPart` есть `url` (без `path`/`bytes`) и `contentHash=sha256(url)`; для локальных — `path`, `bytes`, `contentHash=sha256(файла)`.
* **Доменные настройки:** `fps` только video в `(0,24]`; `layers`/`content_layers` video — `frames`/`audio`, pdf — `page_image`/`page_text`; `pages`/`page_options` только pdf, положительные, `start <= end`; `sample_rate`/`channels` только audio. `ultra_high` для video/pdf схемой допускается, но отклоняется preflight-матрицей (`unsupported_capability`) до оценки/сети.
* **Батчинг:** несколько `paths`/URL изображений допустимы пачкой кадров в `scope: "whole"`; аудио/видео/PDF в одном запросе — один файл. В `per_item` каждый медиаэлемент идёт отдельным батчем (для тяжёлых audio/video/pdf — строго 1 файл = 1 батч). Смешанный `parts`-элемент содержит text + media и в `per_item` также изолируется как медиаэлемент. Legacy-склейка text→media (текст в `state`, затем плоский список медиа) применяется только к `scope: "whole"` без canonical `parts` — к склейке нескольких legacy-элементов; одиночный `parts`-элемент сохраняет исходное чередование частей.
* **Размер и capability:** проверка размера локального файла до base64/загрузки — `media_too_large`. Неподдерживаемая пара `(provider, model)`, модальность, resolution или фича — `unsupported_capability` с `feature`, `provider`, `model`, `model_alias`, `supported_providers`; адаптерный fallback — `unsupported_media_for_provider` (например, прямой вызов адаптера в обход preflight).
* **Бинарники в `glob` не меняются:** автоисключение бинарных файлов и мусорных каталогов сохраняется; медиа автоматически через текстовый `glob` не подхватываются.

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

export interface TextPart { type: "text"; text: string; }

interface MediaLocation {
  /** Локальный путь относительно DECIDE_ALLOWED_ROOT (прямые слэши). */
  path?: string;
  /** Публичный HTTPS URL; взаимоисключающе с path. */
  url?: string;
  /** Размер локального файла; у URL-части отсутствует. */
  bytes?: number;
  /** SHA-256 байт файла (или SHA-256 URL для удалённой части). */
  contentHash: string;
}

export interface ImagePart extends MediaLocation {
  type: "image";
  mimeType: string;
  resolution?: MediaResolution;
  durationSec?: number;
}

export interface AudioPart extends MediaLocation {
  type: "audio";
  mimeType: string;
  sampleRate?: number;
  channels?: number;
  durationSec?: number;
}

export interface VideoPart extends MediaLocation {
  type: "video";
  mimeType: string;
  resolution?: MediaResolution;
  fps?: number;
  /** Legacy-алиас content_layers; нормализатор заполняет оба поля. */
  layers?: VideoLayer[];
  content_layers?: VideoLayer[];
  start_offset?: string;
  end_offset?: string;
  durationSec?: number;
}

export interface PdfPart extends MediaLocation {
  type: "pdf";
  mimeType: string;
  resolution?: MediaResolution;
  layers?: PdfLayer[];
  content_layers?: PdfLayer[];
  pages?: { start?: number; end?: number };
  page_options?: {
    content_layers?: PdfLayer[];
    start_page?: number;
    end_page?: number;
  };
  pageCount?: number;
}

export interface SourceItem {
  id: string;
  seqIndex: number;
  sourceRef: string | null;
  meta: Record<string, unknown>;
  /** Текст и/или медиа-части; для media-источника только пути/URL/метаданные, без base64. */
  parts: ContentPart[];
  contentHash: string;
}
```

* Текстовые источники материализуются в один `TextPart` (плюс `preview`/текстовый `content` для совместимости); медиа-источник — в `ImagePart`/`AudioPart`/`VideoPart`/`PdfPart` с метаданными и `contentHash`.
* В SQLite метаданные частей (тип, путь, MIME, размер, настройки, хэш) лежат в `items.meta_json`, сводный хэш — в `items.content_hash`; base64 и сырые байты не пишутся ни в одну таблицу.
* `decide_query` с `action: "inspect"` для медиа возвращает `parts` с путями/метаданными и `preview`, а не пытается читать бинарник как UTF-8 и не кодирует его в base64. `from_run` сверяет `contentHash` перезагруженного файла и помечает изменившийся источник (`meta.sourceChanged`).

---

### Capability-матрица `(provider, model)` (`src/core/registry.ts`)

Ключ — пара `(provider, providerModelId)`; движок не содержит ветвлений `if (provider === ...)` в логике возможностей, а читает матрицу через `getCapabilities(alias, provider)`. Для каждой записи хранятся:
* `modalities`: явный список модальностей (`text`, `image`, `audio`, `video`, `pdf`);
* `resolutionsByModality`: явные допустимые значения `resolution` для `image`/`video`/`pdf`;
* `features`: `video_offsets`, `video_fps`, `video_content_layers`, `youtube_url`, `remote_url`, `pdf_page_options`, `mixed_text_and_media`, `mixed_resolution_per_part`, `telephony_audio_mime`;
* `imageDetail` (только OpenRouter): явный маппинг подтверждённого `low → detail:"low"`;
* `remoteUrlModalities` (Google: `["image"]`) — для каких модальностей подтверждён HTTPS URL; YouTube — отдельно только для video;
* `audioMimeTypes` (Google: wav/mp3/aac/ogg/flac/opus/aiff/l16 и др.; OpenRouter: только `audio/wav`/`audio/x-wav`/`audio/wave`) — неподтверждённый MIME даёт `unsupported_capability` (`audio_mime_type`). `telephony_audio_mime` подтверждён только для `audio/l16`.

Факты Step 0: `google/gemini-decision-2` — все 5 модальностей, image `low|medium|high|ultra_high`, video/pdf `low|medium|high`, все 9 features `true`; `openrouter/google/gemini-decision-2` — все 5 модальностей, image только `detail:"low"`, все поля-модификаторы (resolution/fps/offsets/content_layers/page_options/URL/telephony) `false`, `mixed_text_and_media=true`; `polza/google/gemini-decision-2` — консервативно `modalities=[]`, все features `false`. Preflight возвращает `unsupported_capability` с `feature`, `provider`, `model`, `model_alias`, `supported_providers`.

---

## 3. Контракты трёх MCP-инструментов

### Инструмент 1: `decide_run`
Выполняет оценку данных через выбранную decision-модель, сохраняет сырые вероятности в SQLite и возвращает компактную сводку.

**Вход (`DecideRunInput`):**
```json
{
  "model": "gemini2",
  "provider": "google",
  "source": {
    "type": "jsonl",
    "path": "logs/session_01.jsonl",
    "id_field": "step_id",
    "projection": "skeleton",
    "prefilter_tags": true
  },
  "scope": "per_item",
  "rubric": "agent_funnel_stage1.json",
  "dry_run": false,
  "return_top": 15,
  "sort_by": {
    "question_id": "problem_score",
    "field": "score",
    "order": "desc"
  }
}
```
* **Иерархия выбора:** CLI-флаг/MCP-параметр → ENV (`DECIDE_PROVIDER`, `DECIDE_MODEL`) → `.env`/конфиг → встроенный дефолт **`google / gemini2` (`gemini-decision-2`)**. `model` принимает алиас из `MODEL_REGISTRY` (`gemini` | `gemini2` | `ms` | `jev` | `luna`) или provider model ID (`gemini-decision-2`, `google/gemini-decision-2`, ...), который резолвится в алиас. `DECIDE_DEFAULT_MODEL` поддерживается как legacy-алиас `DECIDE_MODEL` (приоритет ниже). Пустые/пробельные значения `DECIDE_PROVIDER`, `DECIDE_MODEL` и `DECIDE_DEFAULT_MODEL` нормализуются как незаданные и ведут к следующему уровню/встроенному дефолту.
* `provider`: опционально (`polza` | `openrouter` | `google`), по умолчанию из `DECIDE_PROVIDER` (встроенный дефолт `google`). MCP-сервер держит ленивый пул адаптеров по включённым API-ключам: явный `provider` берёт/создаёт адаптер из пула, отсутствие ключа даёт `provider_not_configured` с именем нужной env-переменной (без значения). Если `provider` не указан, а `model` не поддерживается дефолтным шлюзом, движок не переключает шлюз молча: возвращается `provider_mismatch` с подсказкой `provider: "<alt>"`, если ровно один другой настроенный шлюз поддерживает модель. `provider_mismatch` возникает только когда запрошенная модель реально не поддерживается выбранным шлюзом. Capability-несовместимость (модальность/resolution/фича) даёт `unsupported_capability` до `dry_run`/сети.
* `scope`:
  * `"whole"` — все элементы источника склеиваются в один общий контекст, и вопросы рубрики задаются 1 раз к целому (например, аудит одного PR, сравнение набора файлов или пачка кадров). Для `source.type: "media"` это один медиафайл или пачка изображений-кадров в одном запросе + до лимита вопросов модели (у `gemini2` на Google — до 1000).
  * `"per_item"` — каждый элемент оценивается по всем вопросам рубрики. Если элементы помещаются вместе в общий `state` (как шаги одной сессии), движок упаковывает их в матрицу `N × M` с явными якорями `item_id` (экономия сетевых раундов и сохранение контекста соседних шагов); если элементы независимы и крупны (например, отдельные файлы кода), каждый файл оценивается в своём батче. Для медиа `per_item`: один файл = один батч для аудио/видео/PDF (подробнее — providers-and-models §4).
* `rubric`: либо inline-объект `Rubric`, либо имя JSON-файла пресета внутри папки `rubrics/` (например, `"agent_funnel_stage1.json"`, без префикса `rubrics/`).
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
    "output_tokens": 0,
    "cost_rub": 7.12,
    "cost_usd": null,
    "duration_ms": 2340,
    "provider_meta": {
      "provider": "polza",
      "response_model": "google/gemini-decision-1"
    }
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

* **`stats.provider_meta` (`RunStats.provider_meta`):** у `dry_run` — `null`; у живого прогона — объект, который всегда содержит `provider` и `response_model` (если батчи ответили разными версиями модели — через запятую) плюс метаданные адаптера: `cost_usd` (суммируется по батчам), `response_id`, `upstream_provider`, `cost_details` у System One/OpenRouter и `input_tokens_by_modality` у Google. При нескольких батчах `input_tokens_by_modality` агрегируется суммированием токенов по модальности только если адаптер реально его вернул; для OpenRouter эта разбивка не выдумывается.

> `summary.<question>.buckets` для `score` использует целочисленные ключи: индекс уровня с максимальной вероятностью из `probabilities`, а если вероятностей нет — `floor(score)`. Для `bool` ключи — диапазоны вероятности `0.0..0.1 … 0.9..1.0`.

---

### Инструмент 2: `decide_query`
Бесплатный просмотр, перефильтрация, агрегация и сравнение уже сохранённых прогонов в SQLite.

**Режимы (`action`):**
1. `"filter"` — вернуть список `item_id` и оценок по новому `FilterExpr` (с `sort_by`, `limit`, `offset`). Дополнительно только для `filter`: `compact?: boolean` (по умолчанию false) и `questions?: string[]` (фильтр `question_id` в ответе). При `compact: true` возвращается `{ runId, total, returned, items }`, где `total` — все совпадения до `limit/offset`, `returned` — число возвращённых, а элемент содержит только `item_id`, `status` и плоскую карту `values: Record<string, number | string | null>` (`prob` для `bool`, `score` для `score`, `choice` для `choice`; у не-ok ответа — `null`). Без `compact` сохраняется прежний формат с `itemId`/`seqIndex`/`preview`/`answers`, но `questions` фильтрует карту `answers`. `compact`/`questions` для других `action` отклоняются `invalid_request`.
2. `"aggregate"` — вернуть распределения по вопросам (гистограммы `score`/`prob`, счётчики категорий `choice`, доли статусов `safety_blocked` / `skipped_too_large`).
3. `"inspect"` — вернуть полные исходные тексты (с диска или из кэша) для конкретного списка `item_ids` (максимум 20 за вызов) с опциональным `context_window: N`, чтобы агент-System-Two мог прочитать конкретные кейсы перед написанием правок. Для `media` возвращает `ContentPart[]` с метаданными (`path`/`url`, `mimeType`, `bytes`, `resolution`, `fps`, `content_layers`/`layers`, `start_offset`/`end_offset`, `page_options`/`pages`, `sample_rate`/`channels`, `contentHash`) и короткий `preview`, без base64 и бинарных байтов; бинарник не читается как UTF-8; изменившийся/пропавший файл даёт предупреждение.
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

**Выход:** `models` перечисляет модели всех настроенных шлюзов (имеющих API-ключ), каждая запись содержит `provider` и `capabilities` (модальности, разрешения, features); `configured_providers` — их порядок; `active_provider`/`default_provider`/`default_model`/`default_model_id` — активный дефолт; `builtin_default` — встроенный `google/gemini2/gemini-decision-2`; `providers` — статус настроенности каждого провайдера (`configured`, `env_key`, `is_default`); `capability_matrix` — матрица по ключу `(provider, modelId)`.
```json
{
  "active_provider": "google",
  "default_provider": "google",
  "default_model": "gemini2",
  "default_model_id": "gemini-decision-2",
  "builtin_default": {
    "provider": "google",
    "model": "gemini2",
    "model_id": "gemini-decision-2"
  },
  "configured_providers": ["polza", "google"],
  "providers": [
    { "provider": "polza", "configured": true, "env_key": "POLZA_API_KEY", "is_default": false },
    { "provider": "openrouter", "configured": false, "env_key": "OPENROUTER_API_KEY", "is_default": false },
    { "provider": "google", "configured": true, "env_key": "GEMINI_API_KEY", "is_default": true }
  ],
  "capability_matrix": {
    "google": {
      "gemini-decision-2": {
        "modalities": ["text", "image", "audio", "video", "pdf"],
        "resolutionsByModality": {
          "image": ["low", "medium", "high", "ultra_high"],
          "video": ["low", "medium", "high"],
          "pdf": ["low", "medium", "high"]
        },
        "features": {
          "video_offsets": true, "video_fps": true, "video_content_layers": true,
          "youtube_url": true, "remote_url": true, "pdf_page_options": true,
          "mixed_text_and_media": true, "mixed_resolution_per_part": true,
          "telephony_audio_mime": true
        }
      }
    },
    "openrouter": {
      "google/gemini-decision-2": {
        "modalities": ["text", "image", "audio", "video", "pdf"],
        "resolutionsByModality": { "image": ["low"], "video": [], "pdf": [] },
        "imageDetail": { "low": "low" },
        "features": {
          "video_offsets": false, "video_fps": false, "video_content_layers": false,
          "youtube_url": false, "remote_url": false, "pdf_page_options": false,
          "mixed_text_and_media": true, "mixed_resolution_per_part": false,
          "telephony_audio_mime": false
        }
      }
    }
  },
  "models": [
    {
      "provider": "google",
      "alias": "gemini2",
      "provider_model_id": "gemini-decision-2",
      "supports_media": true,
      "capabilities": { "...": "та же матрица для пары" }
    }
  ],
  "presets": ["rubrics/logs_triage.json"]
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
    /** Провайдерские метаданные ответа (usage breakdown, response_id, response_model). */
    providerMeta?: Record<string, unknown>;
  };
  latencyMs: number;
  /** Ответившая версия модели (`jev-1.14.0`, `google/gemini-decision-1-20261111`): хранится для аудита и `compare`. `null`, если провайдер не вернул поле `model` (нативный Google Decisions API). */
  responseModel: string | null;
  /** Те же нормализованные метаданные, что и в `usage.providerMeta`. */
  providerMeta?: Record<string, unknown>;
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
| `unsupported_capability` | Preflight-матрица `(provider, model)` не поддерживает модальность/resolution/фичу (`ultra_high` video/pdf, `fps`/offsets/`content_layers`/`page_options` на OpenRouter, URL/YouTube/`audio/l16` где не подтверждено) | Ошибка до `dry_run`-оценки и сети; поля `feature` (`modality:*`, `resolution:*`, `video_offsets`, `video_fps`, `video_content_layers`, `pdf_page_options`, `remote_url`, `youtube_url`, `audio_mime_type`, `telephony_audio_mime`, `mixed_*`), `provider`, `model`, `model_alias`, `supported_providers`, опционально `value`; подсказка без автопереключения провайдера |
| `invalid_url` | URL медиа не прошёл SSRF-валидацию (не https, localhost/private IP, домен резолвится в приватный IP, ошибка DNS) | Ошибка до передачи адаптеру и сети |
| `unsupported_media_for_provider` | Адаптерный отказ вне preflight (например, прямой вызов адаптера с неподтверждённым полем/медиа для OpenRouter или media на Polza) | Понятная ошибка без вызова API |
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
