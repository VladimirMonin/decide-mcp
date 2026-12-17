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
│   │   ├── config.ts                # .env, активный провайдер + карта providers со всеми ключами
│   │   ├── schema.ts                # Zod-схемы рубрик, источников (включая files, media, Pi v3 JSONL), запросов и ответов
│   │   ├── media.ts                 # MIME по magic bytes, ContentPart[], лимиты размера, ffprobe/pdf-метаданные
│   │   ├── registry.ts              # MODEL_REGISTRY: gemini, gemini2, ms, jev, luna; лимиты, алиасы, supportsMedia по шлюзам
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
│   │   └── smoke.ts                 # Шаг 0: проверка моделей и каталога
│   └── pi-extension/                # Отложено: обёртка под Pi с UI прогресса
├── rubrics/                         # Готовые JSON-примеры рубрик для агента
├── fixtures/                        # Сохранённые реальные ответы API с Шага 0
└── docs/                            # Архитектурная документация
```

### Границы ответственности модулей `core/`

| Модуль | Ответственность |
| :--- | :--- |
| `schema.ts` | Валидация всех входных JSON-контрактов, нормализация внутренних примитивов (`bool`, `choice`, `score`, резерв `box`), выдача предупреждений (например, `> 50` опций в `choice`, `> 10` ступеней в `score`); схемы источников `files`, `media` (`resolution`, `fps`, `layers`, `pages`), `jsonl_format` и `glob.include_default_ignored`. |
| `media.ts` | MIME по magic bytes + расширению, сборка `ContentPart[]` (путь/метаданные/`contentHash`, без base64), проверка лимитов размера, метаданные длительности (`ffprobe`) и числа страниц PDF; ошибки `invalid_mime_type`, `media_too_large`. |
| `registry.ts` | Паспорта моделей (`gemini`, `gemini2`, `ms`, `jev`, `luna`), маппинг алиасов на ID шлюзов (`polza` / `openrouter` / `google`), лимиты окон/вопросов и `supportsMedia` по провайдерам (`gemini2`: true у Google/OpenRouter, false у Polza до probe). |
| `sources.ts` | Безопасное чтение с диска в `SourceItem[]` с `ContentPart[]`: `text`, `file`, `files`, `glob`, `jsonl` (generic + Pi v3 с вырезанием base64-картинок), `from_run`, `media`. Проверки `DECIDE_ALLOWED_ROOT`/`realpath`; явные `files` не подчиняются `BASE_IGNORE`, `glob` предупреждает о скрытых `BASE_IGNORE` файлах; проекции JSONL, `context_window` и маркеры TARGET/CONTEXT. |
| `prefilter.ts` | Опциональный детерминированный проход до API: подсчёт длины `reasoning`, детекция самоповторов по n-граммам, подсчёт повторных вызовов одного инструмента с одинаковыми аргументами, невалидного JSON. Добавляет короткие теги в `skeleton`. |
| `tokenizer.ts` | Оценка текста (кириллица/код 2.2, латиница 3.0, overhead +280, буфер 0.80) и медиа-токенов по реальным замерам Шага 0: image low 256 / medium 529, audio 30–52 ток/с, видео ~64 ток/кадр low (70 консервативно), PDF по `page_options`. |
| `batcher.ts` | Разбиение элементов/вопросов по 2D-бюджету и медиа-правилам: `per_item` — 1 файл = 1 батч для audio/video/pdf; `whole` — 1 медиа или пачка кадров + до лимита вопросов (gemini2 Google до 1000). Вынос `guide` в текст один раз; пул `DECIDE_MAX_CONCURRENCY`; бинарное деление только при safety-HTTP 400. |
| `providers/systemone.ts` | HTTP-клиент к `POST /api/v1/systemone` (Polza AI / OpenRouter) и каталогу. Маппинг `bool -> noul`, `options/levels -> criteria`, ретраи на `429/5xx`, стоимость `cost_rub`/USD; для OpenRouter — мультимодальный `state` (`image_url`, `input_audio`, `video_url`). |
| `providers/google.ts` | `GoogleDecisionsProvider`: `POST .../v1beta/decisions`, плоский `data` для image/audio/pdf, видео через Files API `uri` + `processing {type, content_layers, fps}`, upload/poll ACTIVE/delete в `finally`, `usage` по модальностям, `costUsd` по `$0.10/1M`, `invalid_request` — ошибка контракта. |
| `store.ts` | Инициализация схемы БД, потоковая запись результатов, чтение для `query.ts` и `from_run`; хранит только метаданные/хэши медиа, не base64/байты; `cost_usd` для OpenRouter и Google. |
| `query.ts` | Безопасные `filter`/`aggregate`/`inspect`/`compare`; `filter` поддерживает `compact` (плоские `values`, `total`, `returned`) и `questions`; `inspect` для медиа возвращает путь/метаданные `ContentPart[]` и `preview`, не читая бинарник как UTF-8. |
| `engine.ts` | Единый программный API ядра (`runDecision`, `queryRun`, `listModels`); выбор провайдера `polza/openrouter/google` из настроенных (ленивый резолвер для MCP), предупреждения/счётчики источника, проверка `supportsMedia` до сети; `listModels` по всем настроенным шлюзам с `provider`. MCP-сервер и Pi-плагин вызывают только `engine.ts`. |

---

## 3. Три основных потока данных

### Поток A: Прогон оценки (`decide_run`)
1. Агент передаёт `model` (`gemini`, `gemini2`, `ms`, `jev`, `luna`), `source` (для медиа — `type: "media"` с `resolution`/`fps`/`layers`/`pages`), `scope`, `rubric` (inline JSON или путь к пресету), `dry_run`, `return_top`.
2. `sources.ts` + `media.ts` материализуют `SourceItem[]` с `ContentPart[]`: проверяют безопасность путей (`DECIDE_ALLOWED_ROOT`/`realpath`), MIME по magic bytes, лимиты размера, метаданные и `contentHash`; `files` читает явный список без `BASE_IGNORE`, `jsonl` распознаёт Pi v3 и вырезает base64-картинки в `[image omitted]`, `glob` собирает предупреждения о скрытых `BASE_IGNORE` файлах. Base64/байты в ядро и SQLite не попадают. При `provider`/модели с `supportsMedia: false` медиа отбивается `unsupported_media_for_provider` до сети.
3. `batcher.ts` рассчитывает план батчей (количество элементов, текст + медиа-токены, число HTTP-вызовов, медиа-правила `per_item`/`whole`). Если `dry_run: true` — план возвращается сразу без сетевых запросов и записи в БД (0 HTTP-вызовов).
4. `store.ts` создаёт запись в таблице `runs` со статусом `running` и сохраняет `items` (метаданные медиа — в `meta_json`, хэш — в `content_hash`).
5. `batcher.ts` прогоняет батчи через `DecisionProvider`: адаптер читает файлы на границе сети и отправляет inline base64/массив `state`/Files API; для Google видео/крупные файлы загружаются через Files API и удаляются в `finally`; ответы сохраняются в `answers`.
6. При `HTTP 400` safety (`content_blocked` / `safety`) батч делится пополам до изоляции проблемного элемента (`safety_blocked`). Ошибка контракта (`bad_request`, `invalid_request`, `invalid_mime_type`) не делится и не ретраится.
7. `store.ts` обновляет статус прогона (`completed` / `partial`), суммирует токены и стоимость (`cost_rub` для Polza, `cost_usd` для OpenRouter/Google).
8. `engine.ts` возвращает агенту компактную сводку: `run_id`, статистику, распределения и `return_top` лучших/худших записей.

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

1. **Изоляция файловой системы (`DECIDE_ALLOWED_ROOT`):** любой путь в `source` (`file`, `files`, `glob`, `jsonl`, `media`) нормализуется через `path.resolve()` и проверяется на нахождение строго внутри `DECIDE_ALLOWED_ROOT` (включая `realpath` против symlink/junction). Попытка чтения `../../` или системных файлов отклоняется ошибкой `path_outside_root`. Явный `files` не отбрасывается `BASE_IGNORE`, но проходит ту же проверку; Pi v3 JSONL вырезает inline-картинки/base64 в `[image omitted]` до записи в SQLite.
2. **Автоисключение мусора:** при текстовом `glob` всегда применяются базовые исключения: `.git/**`, `node_modules/**`, `dist/**`, `build/**`, `.venv/**`, `*.lock`, бинарные файлы (проверка на null-байты в первых 8 КБ). **Текстовый `glob` остаётся текстовым** — медиа не подхватывается автоматически; для медиа используется только явный `type: "media"` с проверкой MIME по magic bytes/расширению, лимитов размера (`invalid_mime_type`/`media_too_large`) и `DECIDE_ALLOWED_ROOT`.
3. **Защита от переполнения одним файлом:** элемент, размер которого вместе с вопросами превышает `per_question_context` выбранной модели (с учётом медиа-токенов), не роняет весь прогон — он фиксируется со статусом `skipped_too_large` (в будущих версиях — опциональный чанкинг с перекрытием); файл сверх лимита байтов — `media_too_large` до сети.
4. **Защита от Prompt Injection в недоверенных данных:** decision-модели работают за один прямой проход без цепочки рассуждений, поэтому враждебный текст или медиа внутри оцениваемого лога/кода/файла может сместить логиты вероятностей. `decide-mcp` позиционируется строго как **инструмент анализа, фильтрации и маршрутизации** — его выходные вероятности никогда не должны автоматически запускать необратимые действия (удаление данных, финансовые списания, деплой) без подтверждения System Two или человека.
5. **Отсутствие сырого SQL в MCP:** `decide_query` принимает только структурированный объект фильтров (`where`), который компилируется в параметризованные SQL-запросы через белый список полей и операторов.
6. **Приватность медиа:** для приватных/медицинских файлов в Google AI Studio использовать платный тариф, не free tier (данные free tier могут использоваться для улучшения продуктов); учитывать кэш производных медиа-токенов в Google Cloud Preview до 24 часов — подробнее в [providers-and-models.md](providers-and-models.md) §2.

### Известные ограничения (осознанно отложено)

* **`from_run` дублирует текст эпизода** на каждый целевой `item_id` в окне: при плотных целях контент растёт квадратично. Лечится per-item набором вопросов в батчере.
* **`INSERT OR REPLACE` ответов** может каскадно переписывать связанные строки при повторной записи; побочный эффект ограничен ключом `(run_id, item_id, question_id)`.
* **Имена `sort_by`** различаются: снаружи MCP — `question_id`, внутри ядра — `questionId`; маппинг делает сервер.
* **Проверка путей не защищает от hardlink/TOCTOU**: между `realpath` и чтением файл может быть подменён; для MVP это принято.
* **Медиа и Google-провайдер (2026-12-16):** источник `media`, `ContentPart[]`, `gemini2`, `media.ts`, `providers/google.ts` и мультимодальный `state` OpenRouter реализованы; живой E2E через `DecisionEngine` пройден (см. [providers-and-models.md](providers-and-models.md) §2). OpenRouter live probe остаётся NOT RUN (нет `OPENROUTER_API_KEY`); PDF и высокие `resolution` на живом Google API не проверялись.
* **Pi v3 JSONL:** служебные строки (`session`, `model_change`, `thinking_level_change`, `context_edit`, `compaction` и т.п.) пропускаются до проекции и не считаются шагами/`items_skipped`; `offset`/`limit` режут нормализованные шаги; картинки заменяются `[image omitted]`.
* **Мультипровайдерный MCP:** автопереключение шлюза при несовместимой модели намеренно не делается — возвращается `provider_mismatch` с подсказкой `provider`, если альтернатива единственная; `ProviderPool` ленив и живёт в пределах MCP-сессии.
* **Мелочи:** код `unsupported_source` объявлен, но не используется; суффикс `createRunId` — 4 случайных hex-символа без проверки коллизий.
