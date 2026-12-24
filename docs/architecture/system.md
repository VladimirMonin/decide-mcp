# 01. Архитектура системы и схема хранения (`decide-mcp`)

## 1. Назначение и базовый принцип

`decide-mcp` — это универсальный движок оценки и фильтрации произвольных данных (исходный код, тесты, логи приложений, многошаговые траектории агентов, а также изображения, аудио, видео и PDF) с использованием **System One (decision) моделей**.

Главный архитектурный принцип: **данные не проходят через контекст основного рассуждающего агента (System Two)**.
* Основной агент формулирует только задачу: указывает путь к источнику данных на диске (или `run_id` предыдущего прогона), выбирает модель/провайдера и передаёт JSON-рубрику.
* Ядро самостоятельно читает данные, нормализует их, режет на батчи, опрашивает decision-модель, сохраняет все сырые вероятности в локальный файл SQLite и возвращает агенту компактную сводку + ограниченный список топ-находок. Медиа передаётся внутри ядра как `ContentPart[]` с путями/метаданными и `content_hash`; base64 и байты в SQLite не пишутся (контракт — [contracts.md](contracts.md) §2).
* Для повторной фильтрации, смены порогов и выгрузки конкретных фрагментов агент использует бесплатные локальные запросы к SQLite (`decide_query`), не расходуя контекст и не повторяя сетевые вызовы. Для медиа `inspect` отдаёт путь и метаданные, не читая бинарник как UTF-8.

---

## 2. Слоистая архитектура и структура проекта

Проект разделён на независимое ядро на TypeScript и тонкие обёртки. Бизнес-логика не должна протекать в слой MCP или будущего расширения для Pi.

```text
decide-mcp/
├── src/
│   ├── core/                        # Независимое ядро (0 импортов из MCP / Pi)
│   │   ├── types.ts                 # Алиасы моделей, имена провайдеров (polza | openrouter | google)
│   │   ├── config.ts                # .env, дефолт google/gemini2, пустые/пробельные ENV и неиспользуемые ключи = не задано, карта providers со всеми ключами
│   │   ├── paths.ts                 # Кроссплатформенная канонизация путей и изоляция внутри DECIDE_ALLOWED_ROOT (symlink-safe, macOS/Linux/Windows)
│   │   ├── schema.ts                # Zod-схемы рубрик, источников (files, media mixed parts, Pi v3 JSONL), запросов и ответов
│   │   ├── media.ts                 # MIME по magic bytes, mixed ContentPart[] (path/url), лимиты, ffprobe/pdf-метаданные
│   │   ├── registry.ts              # MODEL_REGISTRY + CAPABILITY_MATRIX (provider, model): модальности, resolution, features, imageDetail
│   │   ├── preflight.ts             # Preflight capability-валидатор -> unsupported_capability с feature/provider/model/supported_providers
│   │   ├── url.ts                   # SSRF-валидация HTTPS URL (localhost/private IPv4/IPv6/DNS) и YouTube/telephony MIME
│   │   ├── sources.ts               # Читалки: text, file, files, glob, jsonl (generic + Pi v3), from_run, media; warnings и TARGET-маркеры
│   │   ├── prefilter.ts             # Этап 0: детерминированные метрики для jsonl/кода
│   │   ├── tokenizer.ts             # Текст + медиа-токены (image/audio/video/pdf), overhead (+280), запас 20%
│   │   ├── batcher.ts               # Упаковка N×M, медиа-правила, параллелизм, бинарное деление при safety HTTP 400
│   │   ├── store.ts                 # SQLite через node:sqlite; только пути/метаданные/хэши медиа, без base64
│   │   ├── query.ts                 # Безопасный движок срезов/фильтров/агрегаций; inspect медиа — путь/метаданные
│   │   ├── engine.ts                # Фасад: runDecision(), queryRun(), listModels()
│   │   └── providers/
│   │       ├── types.ts             # Интерфейс DecisionProvider (текст + ContentPart[])
│   │       ├── systemone.ts         # Polza AI и OpenRouter; мультимодальный state-массив на OpenRouter
│   │       └── google.ts            # GoogleDecisionsProvider: v1beta/decisions, ContentPart[], Files API
│   ├── servers/
│   │   └── mcp.ts                   # Тонкий MCP-сервер (stdio, 3 инструмента, ленивый ProviderPool)
│   ├── cli/
│   │   ├── decide.ts                # CLI: --provider/--model, активный дефолт, настроенные провайдеры, capability-матрица
│   │   └── smoke.ts                 # Шаг 0: проверка моделей и каталога (--provider/--model)
│   └── pi-extension/                # Отложено: обёртка под Pi с UI прогресса
├── rubrics/                         # Готовые JSON-примеры рубрик для агента
├── fixtures/                        # Сохранённые реальные ответы API с Шага 0
└── docs/                            # Архитектурная документация
```

### Границы ответственности модулей `core/`

| Модуль | Ответственность |
| :--- | :--- |
| `paths.ts` | Единый владелец безопасности путей (`DECIDE_ALLOWED_ROOT`) и детекции прямого запуска (`isDirectEntry`): канонизирует корень и цель через `realpathSync` с сохранением несуществующего хвоста, корректно обрабатывает системные симлинки macOS (`/var -> /private/var`, `/tmp -> /private/tmp`) и смешанные абсолютные пути, удерживая fail-closed `path_outside_root` для внешних путей и симлинков наружу. |
| `schema.ts` | Валидация входных JSON-контрактов и линтер рубрик (`bool`/`choice`/`score`, резерв `box`); схемы источников `files`, `media` (legacy `path/paths/layers/pages` + canonical `parts` с per-part `resolution/content_layers/page_options/start_offset/end_offset/url` и `sample_rate/channels`), `jsonl_format`, `glob.include_default_ignored`; `url`/`urls` legacy-URL. |
| `media.ts` | MIME по magic bytes/расширению (включая raw `.l16`/`.pcm` → `audio/l16`), единая нормализация old/new полей в `ContentPart[]` в одном месте до preflight/dry_run: исходный порядок чередования text/media для `parts`, path/url, per-part параметры, без base64; проверка лимитов размера, `ffprobe`-длительность (с fallback на Homebrew-пути на macOS при минимальном `PATH`), число страниц PDF; ошибки `invalid_mime_type`, `invalid_url`, `media_too_large`, `invalid_source`. |
| `registry.ts` | Паспорта моделей (`gemini`, `gemini2`, `ms`, `jev`, `luna`), маппинг алиасов на ID шлюзов (`polza` / `openrouter` / `google`), лимиты и `CAPABILITY_MATRIX` по ключу `(provider, providerModelId)`: `modalities`, `resolutionsByModality`, features, `imageDetail`, `remoteUrlModalities`, `audioMimeTypes`; `resolveModelAlias`; `supportingProviders`. |
| `preflight.ts` | Валидация нормализованных `ContentPart[]` по capability-матрице до `dry_run`/сети: модальность, resolution, video offsets/fps/content_layers, pdf page_options, URL/YouTube, telephony MIME, mixed text+media и mixed resolutions; возвращает структурированное нарушение. |
| `url.ts` | SSRF-валидатор: только `https://`, запрет localhost/private/link-local/CGNAT IPv4/IPv6 и доменов, резолвящихся в них (DNS fail-closed); распознавание YouTube URL и telephony MIME. |
| `sources.ts` | Безопасное чтение с диска в `SourceItem[]` с `ContentPart[]`: `text`, `file`, `files`, `glob`, `jsonl` (generic + Pi v3 с вырезанием base64-картинок), `from_run`, `media`. Проверки `DECIDE_ALLOWED_ROOT`/`realpath`; явные `files` не подчиняются `BASE_IGNORE`, `glob` предупреждает о скрытых `BASE_IGNORE` файлах; проекции JSONL, `context_window` и маркеры TARGET/CONTEXT. |
| `prefilter.ts` | Опциональный детерминированный проход до API: подсчёт длины `reasoning`, детекция самоповторов по n-граммам, подсчёт повторных вызовов одного инструмента с одинаковыми аргументами, невалидного JSON. Добавляет короткие теги в `skeleton`. |
| `tokenizer.ts` | Оценка текста (кириллица/код 2.2, латиница 3.0, overhead +280, буфер 0.80) и медиа-токенов по замерам Step 0: image 256/529/1089/2209 (+×1.25 для URL), видео 64/160/256 ток/кадр (low/medium/high) с offsets/content_layers, standalone audio 31 ток/с, видео-аудио 52 ток/с, PDF page_image 260/532/1080 ток/стр., page_text без image-токенов. |
| `batcher.ts` | Разбиение элементов/вопросов по 2D-бюджету и медиа-правилам: `per_item` — 1 файл = 1 батч для audio/video/pdf; `whole` — 1 медиа или пачка кадров + до лимита вопросов (gemini2 Google до 1000). Вынос `guide` в текст один раз; пул `DECIDE_MAX_CONCURRENCY`; бинарное деление только при safety-HTTP 400. |
| `providers/systemone.ts` | HTTP-клиент к `POST /api/v1/systemone` (Polza AI / OpenRouter) и каталогу. Маппинг вопросов, ретраи `429/5xx`, `usage/cost` + `providerMeta`; для OpenRouter — `state` (`image_url` c `detail:"low"`, `input_audio`, `video_url`, PDF `type:"file"` data-URI), строгий отказ от неподтверждённых `resolution/fps/offsets/content_layers/page_options/URL` до сети; `model`/`id`/`provider`/`cost` сохраняются. |
| `providers/google.ts` | `GoogleDecisionsProvider`: `POST .../v1beta/decisions`, `document` + `processing.page_options` для PDF, mixed text+media, per-part resolution, видео-окна `start_offset/end_offset/fps/content_layers` через Files API, `audio/l16` с `sample_rate/channels`, HTTPS image URL и YouTube URL, upload/poll ACTIVE/delete в `finally`, `usage` + `providerMeta.input_tokens_by_modality`, `costUsd` `$0.10/1M`, `invalid_request` — ошибка контракта. |
| `store.ts` | Инициализация схемы БД, потоковая запись результатов, чтение для `query.ts` и `from_run`; хранит только метаданные/хэши медиа, не base64/байты; `cost_usd` для OpenRouter и Google. |
| `query.ts` | Безопасные `filter`/`aggregate`/`inspect`/`compare`; `filter` поддерживает `compact` (плоские `values`, `total`, `returned`) и `questions`; `inspect` для медиа возвращает путь/метаданные `ContentPart[]` и `preview`, не читая бинарник как UTF-8. |
| `engine.ts` | Единый программный API (`runDecision`, `queryRun`, `listModels`); иерархия provider/model (CLI/MCP → ENV → конфиг → built-in google/gemini2; пустые/пробельные ENV считаются незаданными), резолв алиаса/model ID, нормализация источника → preflight capability-матрицы до `dry_run`/сети (без ветвлений `if (provider === ...)`), `listModels` с дефолтом, статусами провайдеров, `capability_matrix` и `capabilities` моделей, сборка `stats.provider_meta` (у `dry_run` — `null`; у живого прогона — `provider`, `response_model`, агрегированный `input_tokens_by_modality` при наличии). |

---

## 3. Три основных потока данных

### Поток A: Прогон оценки (`decide_run`)
1. Агент передаёт `provider`/`model` (необязательны; дефолт google/gemini2; модель — алиас или provider ID), `source` (media: legacy `path/paths/layers/pages` или canonical `parts` с text+media, per-part `resolution/content_layers/page_options/start_offset/end_offset/url`), `scope`, `rubric`, `dry_run`, `return_top`.
2. `sources.ts` + `media.ts` материализуют `SourceItem[]` с `ContentPart[]`: проверяют безопасность путей (`DECIDE_ALLOWED_ROOT`/`realpath`), SSRF для HTTPS URL (до адаптера), MIME по magic bytes, лимиты размера, метаданные, `contentHash`; нормализуют old/new поля в одном месте, сохраняя для canonical `parts` исходное чередование text/media (legacy-склейка text→media остаётся только для `scope: "whole"` без `parts`); `files`, Pi v3 JSONL и `glob` предупреждения работают как раньше; base64/байты в ядро/БД не попадают.
3. `preflight.ts` проверяет `ContentPart[]` по `CAPABILITY_MATRIX` до `dry_run`/сети; при нарушении — `unsupported_capability` (`feature`, `provider`, `model`, `model_alias`, `supported_providers`); `ultra_high` video/pdf отсекается здесь.
4. `batcher.ts` рассчитывает план батчей (элементы, текст + медиа-токены, HTTP-вызовы, медиа-правила `per_item`/`whole`). Если `dry_run: true` — план возвращается сразу без сети и записи в БД (0 HTTP).
5. `store.ts` создаёт запись в `runs` (`running`) и сохраняет `items` (метаданные медиа — в `meta_json`, хэш — `content_hash`); в SQLite нет base64/байтов.
6. `batcher.ts` прогоняет батчи через `DecisionProvider`: адаптер читает файлы только на границе сети и отправляет inline base64/`state`/Files API; Google видео/крупные файлы загружает и удаляет в `finally`, OpenRouter PDF шлёт `file` data-URI; ответы нормализуются в `usage + cost + providerMeta`.
7. При `HTTP 400` safety (`content_blocked`/`safety`) батч делится до изоляции элемента (`safety_blocked`); ошибка контракта (`bad_request`, `invalid_request`, `invalid_mime_type`) не делится и не ретраится.
8. `store.ts` обновляет статус (`completed`/`partial`), суммирует токены и стоимость (`cost_rub` Polza, `cost_usd` OpenRouter/Google).
9. `engine.ts` возвращает компактную сводку: `run_id`, статистика, распределения, `return_top`; `stats.provider_meta` — `null` у `dry_run` и объект у живого прогона (`provider`, `response_model`, при наличии агрегированный `input_tokens_by_modality`; разбивка OpenRouter не выдумывается). `providerMeta` адаптера (разбивка Google по модальностям, id/provider/cost_details OpenRouter) агрегируется по батчам без выдуманных нулей.

### Поток B: Бесплатный анализ результатов (`decide_query`)
1. Агент передаёт `run_id` и режим запроса (`filter`, `aggregate`, `inspect`, `compare`). Для `filter` доступны `compact: true` и `questions` — компактный срез без preview/probabilities, чтобы не читать SQLite напрямую.
2. `query.ts` выполняет параметризованный SQL-запрос к локальному SQLite (без произвольного сырого SQL от агента).
3. Агент получает пересчитанный срез, новые пороги отсечения, распределение категорий или полные тексты выбранных элементов вместе с соседними шагами. Для медиа `inspect` возвращает пути/метаданные `ContentPart[]` и `preview`, не читая бинарник как UTF-8.

### Поток C: Многоэтапная воронка (`from_run`)
1. На Этапе 1 `decide_run` прогоняет 1 000 записей JSONL в проекции `skeleton` (сжатый вид + теги префильтра) с 1 вопросом `score`.
2. На Этапе 2 `decide_run` получает `source: { type: "from_run", run_id: "...", where: { conditions: [{ question_id: "problem_score", field: "score", op: ">=", value: 1.5 }] }, context_window: 2, projection: "full" }`.
3. `sources.ts` забирает отфильтрованные `item_id` из SQLite, догружает для них полные записи (включая полный `reasoning`) и склеивает пересекающиеся окна соседей в непрерывные эпизоды, вешая вопросы только на целевые `item_id`. В тексте эпизода цель выделена `=== TARGET ITEM [<id>] (EVALUATE THIS ITEM) ===`, соседи — `--- CONTEXT BEFORE/AFTER [<id>] ---`.
4. На Этапе 3 аналогично отбираются подтверждённые сбои для таксономической классификации первопричин.
5. На Этапе 4 сам агент через `decide_query` забирает агрегированную статистику и 3–5 показательных примеров на каждую категорию.

---

## 4. Схема локальной БД SQLite (`node:sqlite`)

База хранится в одном файле (по умолчанию `.decide-mcp/runs.sqlite`) с включённым режимом `PRAGMA journal_mode = WAL;` для безопасной конкурентной записи батчей.

```sql
CREATE TABLE IF NOT EXISTS runs (
  run_id            TEXT PRIMARY KEY,          -- например, run_20261122_184500_a1b2
  created_at        TEXT NOT NULL,             -- ISO 8601 UTC
  finished_at       TEXT,                      -- ISO 8601 UTC, когда прогон получил терминальный статус
  status            TEXT NOT NULL,             -- running | completed | partial | failed
  provider          TEXT NOT NULL,             -- polza | openrouter | google
  model_alias       TEXT NOT NULL,             -- gemini | gemini2 | ms | jev | luna
  model_id          TEXT NOT NULL,             -- фактический ID модели на шлюзе
  response_model    TEXT,                      -- версия ответившей модели (jev-1.14.0, …-20261111); NULL, если провайдер не вернул model (Google Decisions API)
  scope             TEXT NOT NULL,             -- whole | per_item
  source_json       TEXT NOT NULL,             -- исходное описание source
  rubric_json       TEXT NOT NULL,             -- валидированная рубрика
  parent_run_id     TEXT,                      -- ссылка на родительский прогон (для from_run)
  items_total       INTEGER NOT NULL DEFAULT 0,
  items_processed   INTEGER NOT NULL DEFAULT 0,
  items_skipped     INTEGER NOT NULL DEFAULT 0,
  items_blocked     INTEGER NOT NULL DEFAULT 0,
  batches_total     INTEGER NOT NULL DEFAULT 0,
  input_tokens      INTEGER NOT NULL DEFAULT 0,
  output_tokens     INTEGER NOT NULL DEFAULT 0,
  cost_rub          REAL,                      -- заполняется для Polza AI
  cost_usd          REAL,                      -- заполняется для OpenRouter и Google (оценка по usage)
  duration_ms       INTEGER NOT NULL DEFAULT 0,
  error_summary     TEXT
);

CREATE TABLE IF NOT EXISTS items (
  run_id            TEXT NOT NULL,
  item_id           TEXT NOT NULL,             -- путь файла, step_042, line_105 и т.д.
  seq_index         INTEGER NOT NULL,          -- порядковый номер (нужен для context_window)
  source_ref        TEXT,                      -- путь к исходному файлу / смещение; для media — относительный путь
  meta_json         TEXT,                      -- метаданные (токены reasoning, repeat_tool, media ContentPart[]: mime/bytes/resolution/fps/layers/pages)
  preview           TEXT,                      -- короткий сниппет до 300 символов; для media — текстовый дескриптор без байтов
  content_hash      TEXT NOT NULL,             -- SHA-256 текста или упорядоченных хэшей медиа-частей (ContentPart[])
  status            TEXT NOT NULL,             -- pending | ok | skipped_too_large | safety_blocked | error
  error_code        TEXT,
  PRIMARY KEY (run_id, item_id),
  FOREIGN KEY (run_id) REFERENCES runs(run_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS answers (
  run_id            TEXT NOT NULL,
  item_id           TEXT NOT NULL,
  question_id       TEXT NOT NULL,             -- ключ вопроса из рубрики
  primitive_type    TEXT NOT NULL,             -- bool | choice | score | box
  prob              REAL,                      -- для bool: вероятность [0..1]
  score_value       REAL,                      -- для score: взвешенное среднее индексов
  choice_value      TEXT,                      -- для choice: ключ-победитель
  confidence        REAL NOT NULL,             -- нормализованная уверенность [0..1] всегда есть
  confidence_source TEXT NOT NULL,             -- provider | max_prob | margin | top1 | none
  probabilities_json TEXT,                     -- сырой словарь/массив вероятностей
  answer_json       TEXT NOT NULL,             -- нормализованный ответ целиком (NormalizedAnswer)
  raw_answer_json   TEXT,                      -- пока всегда NULL: батчер отдаёт только нормализованные ответы
  status            TEXT NOT NULL DEFAULT 'ok',-- ok | refusal | safety_blocked | error
  trace_id          TEXT,                      -- trace_id шлюза из тела ошибки (аудит)
  PRIMARY KEY (run_id, item_id, question_id),
  FOREIGN KEY (run_id, item_id) REFERENCES items(run_id, item_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_items_run_seq ON items(run_id, seq_index);
CREATE INDEX IF NOT EXISTS idx_answers_run_q_score ON answers(run_id, question_id, score_value);
CREATE INDEX IF NOT EXISTS idx_answers_run_q_prob ON answers(run_id, question_id, prob);
CREATE INDEX IF NOT EXISTS idx_answers_run_q_choice ON answers(run_id, question_id, choice_value);
```

> Схема — источник правды для `store.ts`. `answer_json` хранит нормализованный `NormalizedAnswer` (включая `confidenceSource`), `raw_answer_json` оставлена под будущий проброс сырых ответов и пока всегда `NULL`: батчер отдаёт только нормализованные ответы. `context_window` у `from_run` и `inspect` ограничен 10 соседями, а `from_run` сверяет `content_hash` перезагруженного контента/медиа с сохранённым и помечает изменившийся источник в `meta.sourceChanged`. **Медиа в SQLite:** `ContentPart[]` хранится только как метаданные (путь/MIME/размер/настройки/`contentHash`) в `items.meta_json` и сводный хэш в `items.content_hash`; base64 и байты файлов в таблицы не пишутся. У Google `response_model` может быть `NULL` — отсутствие поля `model` в ответе не ошибка.

### Зачем хранить сырые вероятности (`prob`, `score_value`, `probabilities_json`)
* **Бесплатная калибровка порогов:** пересчитать, какие шаги попадут в отбор при пороге `1.2` вместо `1.5`, без повторного вызова API.
* **Обработка неровных шкал `score`:** всегда можно достать индекс с максимальной вероятностью из `probabilities_json`.
* **Воспроизводимость и сравнение моделей:** легко сравнить распределение ответов `jev` против `gemini` или `ms` на одном и том же наборе `items`.

---

## 5. Ограничения безопасности

1. **Изоляция файловой системы (`DECIDE_ALLOWED_ROOT`):** любой путь в `source` (`file`, `files`, `glob`, `jsonl`, `media`) и пресетах `rubrics/` проходит через общий модуль `paths.ts`: корень и цель канонизируются через `realpathSync` (с поддержкой симлинк-корней macOS `/var -> /private/var`, `/tmp -> /private/tmp` и смешанных абсолютных путей внутри одного корня), а относительные `item_id`/`source_ref` вычисляются между каноническими путями. Попытка чтения `../../`, внешних файлов (существующих и несуществующих) или симлинков/junction наружу отклоняется ошибкой `path_outside_root`. Явный `files` не отбрасывается `BASE_IGNORE`, но проходит ту же проверку; Pi v3 JSONL вырезает inline-картинки/base64 в `[image omitted]` до записи в SQLite.
2. **SSRF-защита URL-медиа (`url.ts`):** до передачи адаптеру разрешён только `https://`; отклоняются `http://`, `file://`, логин/пароль в URL, `localhost`/`.localhost`/`.local`, private/loopback/link-local/CGNAT IPv4/IPv6 и домены, резолвящиеся в эти диапазоны (DNS fail-closed; lookup инжектируется в тестах) — ошибка `invalid_url`. YouTube URL разрешён только для video и только там, где capability `youtube_url=true`.
3. **Автоисключение мусора:** при текстовом `glob` всегда применяются базовые исключения: `.git/**`, `node_modules/**`, `dist/**`, `build/**`, `.venv/**`, `*.lock`, бинарные файлы (проверка на null-байты в первых 8 КБ). **Текстовый `glob` остаётся текстовым** — медиа не подхватывается автоматически; для медиа используется только явный `type: "media"` с проверкой MIME по magic bytes/расширению, лимитов размера (`invalid_mime_type`/`media_too_large`) и `DECIDE_ALLOWED_ROOT`.
4. **Защита от переполнения одним файлом:** элемент, размер которого вместе с вопросами превышает `per_question_context` выбранной модели (с учётом медиа-токенов), не роняет весь прогон — он фиксируется со статусом `skipped_too_large` (в будущих версиях — опциональный чанкинг с перекрытием); файл сверх лимита байтов — `media_too_large` до сети.
5. **Защита от Prompt Injection в недоверенных данных:** decision-модели работают за один прямой проход без цепочки рассуждений, поэтому враждебный текст или медиа внутри оцениваемого лога/кода/файла может сместить логиты вероятностей. `decide-mcp` позиционируется строго как **инструмент анализа, фильтрации и маршрутизации** — его выходные вероятности никогда не должны автоматически запускать необратимые действия (удаление данных, финансовые списания, деплой) без подтверждения System Two или человека.
6. **Отсутствие сырого SQL в MCP:** `decide_query` принимает только структурированный объект фильтров (`where`), который компилируется в параметризованные SQL-запросы через белый список полей и операторов.
7. **Приватность медиа:** для приватных/медицинских файлов в Google AI Studio использовать платный тариф, не free tier (данные free tier могут использоваться для улучшения продуктов); учитывать кэш производных медиа-токенов в Google Cloud Preview до 24 часов — подробнее в [providers-and-models.md](providers-and-models.md) §2.

### Известные ограничения (осознанно отложено)

* **`from_run` дублирует текст эпизода** на каждый целевой `item_id` в окне: при плотных целях контент растёт квадратично. Лечится per-item набором вопросов в батчере.
* **`INSERT OR REPLACE` ответов** может каскадно переписывать связанные строки при повторной записи; побочный эффект ограничен ключом `(run_id, item_id, question_id)`.
* **Имена `sort_by`** различаются: снаружи MCP — `question_id`, внутри ядра — `questionId`; маппинг делает сервер.
* **Проверка путей не защищает от hardlink/TOCTOU**: между `realpath` и чтением файл может быть подменён; для MVP это принято.
* **Медиа и провайдеры (2026-12-17):** реализованы capability-матрица `(provider, model)`, preflight `unsupported_capability`, mixed `ContentPart[]` (text+media, per-part параметры, HTTPS URL с SSRF), калибровка `dry_run`, Google PDF `document`/`page_options`/video offsets/`audio/l16`/URL/YouTube, OpenRouter PDF `file` и строгий отказ неподтверждённых полей. Живой E2E через `DecisionEngine`: Google mixed/video/PDF (2615+1086+755 in, `$0.0004456`), `files.list=0`, inspect без base64; OpenRouter text+PDF (1318 in, `$0.0001318`); всего `$0.0005774` (`[PAID]`). OpenRouter URL/YouTube/telephony и `detail` кроме `low` остаются NOT RUN/консервативно `false`; Polza `gemini2` — `modalities=[]`.
* **Pi v3 JSONL:** служебные строки (`session`, `model_change`, `thinking_level_change`, `context_edit`, `compaction` и т.п.) пропускаются до проекции и не считаются шагами/`items_skipped`; `offset`/`limit` режут нормализованные шаги; картинки заменяются `[image omitted]`.
* **Мультипровайдерный MCP:** автопереключение шлюза при несовместимой модели намеренно не делается — возвращается `provider_mismatch` с подсказкой `provider`, если альтернатива единственная; `ProviderPool` ленив и живёт в пределах MCP-сессии.
* **Мелочи:** код `unsupported_source` объявлен, но не используется; суффикс `createRunId` — 4 случайных hex-символа без проверки коллизий.
