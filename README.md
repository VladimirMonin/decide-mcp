# decide-mcp — Универсальный MCP-инструмент анализа на Decision-моделях (MVP)

Универсальный движок на TypeScript для массового анализа кода, логов, тестов и многошаговых агентских сессий с помощью моделей принятия решений (**System One / Decision Models**).

Работает через три шлюза:
* **Google AI Studio** — нативный Decisions API (`v1beta`, `gemini2` / `gemini-decision-2`): все мультимодальные возможности Step 0 2026-12-17;
* **OpenRouter** — протокол System One и мультимодальный `state` для `gemini2`: live подтверждены text/image/audio/video/PDF (`detail:"low"`, PDF `type:"file"`), строгий отказ неподтверждённых полей;
* **Polza AI** — протокол System One `POST /api/v1/systemone`; `google/gemini-decision-2` консервативно `modalities=[]` (модели пока нет).

Один MCP-сервер может работать сразу с несколькими шлюзами: адаптеры создаются лениво по ключам из `.env`, а `provider` в `decide_run` переключает шлюз в той же сессии.

Главная идея архитектуры: **данные с диска не проходят через контекст основного агента**. Агент передаёт путь к файлам (или `run_id` прошлого прогона), имя модели и JSON-рубрику. Ядро само читает данные, режет их на безопасные батчи, запрашивает decision-модель, сохраняет сырые вероятности в локальный файл SQLite и возвращает агенту только короткую сводку и топ находок.

---

## Стартовые модели MVP

| Алиас | ID на Google | ID на Polza AI | ID на OpenRouter | Окно контекста | Лимит вопросов | Основное применение |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `gemini2` | `gemini-decision-2` | `google/gemini-decision-2` | `google/gemini-decision-2` | 262K (262 144) | до 1 000 на Google | Мультимодальные проверки (изображения, аудио, видео, PDF), длинный контекст |
| `gemini` | — | `google/gemini-decision-1` | `google/gemini-decision-1` | 262K | до 1 000 | Широкий скрининг (до 1 000 элементов за 1 вызов), первый этап воронок |
| `ms` | — | `microsoft/microsoft-decision-1` | `microsoft/microsoft-decision-1` | 33K (32 768) | в рамках окна (мягкий лимит ~150) | Локальная проверка коротких шагов, вызовы инструментов (When2Call) |
| `jev` | — | `typesafe/jev` | `typesafe/jev-1.14` | 64K (до 262K) | до 256 на Polza AI | Базовая рабочая модель для кода и текстов, лучшая калибровка вероятностей |
| `luna` | — | `openai/gpt-6-luna-decisions` | `openai/gpt-6-luna-decisions` | до 1,05M* | до 400 | Длинные истории диалогов и крупные модули |

*\*`gemini2` на Google — полный набор подтверждённых возможностей; на OpenRouter — 5 модальностей с подтверждённым `detail:"low"`/PDF `file` и без `resolution/fps/offsets/page_options/URL`; на Polza `google/gemini-decision-2` консервативно `modalities=[]` и `supportsMedia: false`.*

---

## Структура проекта

```text
decide-core/
├── README.md                          # Быстрый старт, .env и подключение MCP
├── AGENTS.md                          # Инженерный вход для coding-агента
├── .env.example                       # Шаблон конфигурации (реальный .env не коммитится)
├── package.json / package-lock.json / tsconfig.json
├── src/
│   ├── core/
│   │   ├── types.ts / config.ts / paths.ts / registry.ts
│   │   ├── schema.ts / media.ts / sources.ts / prefilter.ts
│   │   ├── registry.ts                # MODEL_REGISTRY + CAPABILITY_MATRIX (provider, model)
│   │   ├── preflight.ts / url.ts      # capability-валидатор и SSRF-проверка URL
│   │   ├── tokenizer.ts / batcher.ts / store.ts / query.ts / engine.ts
│   │   └── providers/
│   │       ├── types.ts
│   │       ├── systemone.ts           # Polza AI и OpenRouter
│   │       └── google.ts              # GoogleDecisionsProvider (v1beta + Files API)
│   ├── servers/
│   │   └── mcp.ts                     # stdio MCP-сервер (3 инструмента, ленивый ProviderPool)
│   └── cli/
│       ├── decide.ts                  # --provider/--model, дефолт/провайдеры/capability-матрица
│       └── smoke.ts                   # Шаг 0: каталог и живые ответы моделей
├── skills/
│   └── decide-core/SKILL.md           # Основной навык агента для decide-core/decide-mcp
├── fixtures/                          # Сырые ответы Шага 0 (синтетические данные)
├── docs/
│   ├── README.md                      # Навигация по документации
│   ├── architecture/
│   │   ├── system.md                  # Слои системы, потоки данных, SQLite, безопасность
│   │   ├── contracts.md               # Единый формат рубрик, источники, контракты MCP
│   │   └── providers-and-models.md    # Polza AI, OpenRouter, реестр моделей, батчинг
│   ├── foundation/
│   │   ├── observability-policy.md    # Политика логирования и наблюдаемости
│   │   └── testing-strategy.md        # Стратегия тестирования
│   ├── instructions/
│   │   ├── logging.md                 # Как добавить и проверить событие диагностики
│   │   └── testing.md                 # Как выбрать, изолировать и запустить проверку
│   ├── plans/
│   │   └── mvp-scope.md               # План реализации от Шага 0 до готовности MVP
│   ├── verification/
│   │   └── step0-smoke-2026-11-22.md  # Фактические ответы, лимиты и стоимость
│   └── guides/ru/
│       ├── rubrics-and-funnels.md     # Правила составления рубрик и 4-этапная воронка
│       └── cookbook-use-cases.md      # Базовые и продвинутые кейсы по гайдам разработчиков
└── rubrics/
    ├── code_review_and_logs.json      # Аудит кода, логирования и тестов
    ├── logs_triage.json               # Быстрый триаж логов и ошибок
    ├── agent_funnel_stage1.json       # Этап 1 воронки: скрининг скелета сессии
    ├── agent_funnel_stage2.json       # Этап 2 воронки: диагностика с полным reasoning
    └── agent_funnel_stage3.json       # Этап 3 воронки: кластеризация первопричин
```

**Состояние на 2026-12-24 (`v0.2.1`):** ядро, capability-матрица/preflight, MCP-сервер с ленивым пулом провайдеров, `SystemOneProvider`, `GoogleDecisionsProvider`, `gemini2`, mixed `media`/`ContentPart[]` (path/url/per-part), SSRF-валидатор, калиброванный медиа-токенизатор, нативный Pi v3 JSONL, `files`, компактный `filter`, TARGET-маркеры, CLI `decide`, TARGET `from_run` и кроссплатформенная канонизация путей/конфига под macOS/POSIX (`paths.ts`, симлинки `/var -> /private/var`, `/tmp -> /private/tmp`, пустые необязательные ENV в `.env`, поиск `ffprobe` в Homebrew) реализованы — `npm run typecheck` (exit 0), `npm test` на macOS с дефолтным `TMPDIR` (237 pass / 0 fail / 1 optional skip `artifacts/gemini-d2-probe`), живой E2E через `DecisionEngine`: Google mixed text+2 image / видео-окно / PDF `page_options` (`files.list=0`) и OpenRouter text+PDF, суммарно `$0.0005774` (`[PAID]`). Полная проба — в [отчёте Step 0 multimodal full](docs/verification/step0-multimodal-full-2026-12-17.md), ранние факты — в [Step 0 Polza](docs/verification/step0-smoke-2026-11-22.md) и [Step 0 Google](docs/verification/step0-gemini-d2-2026-12-16.md). Открытые live-проверки: OpenRouter URL/YouTube/telephony/`detail` кроме `low`; Polza `gemini2` — `modalities=[]`.

---

## Требования и установка

* **Node.js 22.5+** (используется встроенный `fetch` и встроенный `node:sqlite`, внешние C++ драйверы БД не требуются).
* **TypeScript 5.x**
* Минимальный набор зависимостей: `@modelcontextprotocol/sdk`, `zod`, `fast-glob` (для чтения масок файлов).

```bash
# Установка зависимостей (Windows PowerShell / macOS / Linux)
npm install

# Сборка TypeScript и офлайн-тесты
npm run build
npm test
```

---

## Конфигурация (`.env`)

Создайте файл `.env` в корне проекта (не коммитить в Git). Готовый шаблон — [`.env.example`](.env.example):

```env
# Активный провайдер по умолчанию: google | openrouter | polza (встроенный дефолт: google)
DECIDE_PROVIDER=google

# Ключи доступа
POLZA_API_KEY=your_polza_api_key_here
OPENROUTER_API_KEY=your_openrouter_api_key_here
GEMINI_API_KEY=your_gemini_api_key_here

# Опционально: переопределение базовых URL
POLZA_BASE_URL=https://polza.ai/api/v1
OPENROUTER_BASE_URL=https://openrouter.ai/api/v1
GEMINI_BASE_URL=https://generativelanguage.googleapis.com

# Модель по умолчанию: alias или provider model ID (встроенный дефолт: gemini2 / gemini-decision-2)
DECIDE_MODEL=gemini2

# Ограничения и хранение
DECIDE_DB_PATH=.decide-mcp/runs.sqlite
DECIDE_ALLOWED_ROOT=.
DECIDE_MAX_CONCURRENCY=4
DECIDE_TIMEOUT_MS=30000
```

Встроенный дефолт — `provider=google`, `model=gemini2` (`gemini-decision-2`). Иерархия выбора: CLI-флаг/MCP-параметр `provider`/`model` → ENV `DECIDE_PROVIDER`/`DECIDE_MODEL` (legacy `DECIDE_DEFAULT_MODEL`) → `.env`/конфиг → встроенный дефолт; пустые/пробельные значения этих переменных, а также неиспользуемых ключей (`POLZA_API_KEY=`, `OPENROUTER_API_KEY=`, `GEMINI_API_KEY=`) и необязательных параметров в `.env` считаются незаданными; `model` принимает alias или provider model ID. Для нативного Google используйте `DECIDE_PROVIDER=google`, `GEMINI_API_KEY` и (опционально) `GEMINI_BASE_URL`; в одном `.env` можно держать ключи нескольких шлюзов: MCP-сервер создаст адаптер для явно выбранного `provider` по его ключу (`POLZA_API_KEY`, `OPENROUTER_API_KEY`, `GEMINI_API_KEY`), а без ключа вернёт `provider_not_configured` с именем нужной переменной. Посмотреть активный дефолт, настроенных провайдеров и capability-матрицу можно бесплатно: `node dist/cli/decide.js` (флаги `--provider`, `--model`, `--matrix`, `--json`).

---

## Запуск и проверка

### 1. Разведка боем (Шаг 0 — smoke-test)
Перед первым запуском MCP-сервера проверьте живые ответы всех четырёх моделей и актуальный каталог лимитов. Живой прогон платный и помечается `[PAID]`:

```powershell
# Бесплатно: только каталог и проверка четырёх ID
node dist/cli/smoke.js --catalog-only

# Проверка через Polza AI: четыре живых вызова
$env:DECIDE_PROVIDER="polza"
npm run smoke

# Проверка через OpenRouter (нужен OPENROUTER_API_KEY в .env)
$env:DECIDE_PROVIDER="openrouter"
npm run smoke
```

### 2. Запуск MCP-сервера (stdio) и CLI-обзор

```powershell
npm run start:mcp

# Бесплатный обзор: дефолт, настроенные провайдеры и capability-матрица
node dist/cli/decide.js --provider google --model gemini-decision-2 --matrix --json
```

### 3. Подключение в MCP-клиенте

Пример секции `mcpServers` для **Windows**:

```json
{
  "mcpServers": {
    "decide-mcp": {
      "command": "node",
      "args": ["C:/projects/decide-core/dist/servers/mcp.js"],
      "env": {
        "DECIDE_PROVIDER": "google",
        "GEMINI_API_KEY": "your_gemini_api_key_here",
        "GEMINI_BASE_URL": "https://generativelanguage.googleapis.com",
        "DECIDE_MODEL": "gemini2",
        "DECIDE_DB_PATH": "C:/projects/decide-core/.decide-mcp/runs.sqlite",
        "DECIDE_ALLOWED_ROOT": "C:/projects/decide-core"
      }
    }
  }
}
```

Пример секции `mcpServers` для **macOS (Apple Silicon / Homebrew)** и **Linux**:

```json
{
  "mcpServers": {
    "decide-mcp": {
      "command": "/opt/homebrew/bin/node",
      "args": ["/Users/you/projects/decide-mcp/dist/servers/mcp.js"],
      "env": {
        "DECIDE_PROVIDER": "google",
        "DECIDE_MODEL": "gemini2",
        "DECIDE_DB_PATH": "/Users/you/projects/decide-mcp/.decide-mcp/runs.sqlite",
        "DECIDE_ALLOWED_ROOT": "/Users/you"
      }
    }
  }
}
```

*На macOS GUI-хосты MCP часто запускают процессы с минимальным `PATH` без Homebrew, поэтому указывайте полный путь к `node` (`/opt/homebrew/bin/node` на Apple Silicon или `/usr/local/bin/node` на Intel). Ключ `GEMINI_API_KEY` можно хранить в `.env` в корне репозитория (`chmod 600 .env`) — MCP-сервер подхватывает `.env` относительно `dist/servers/mcp.js`, не требуя дублировать секрет в JSON. Симлинк-корни (`/tmp -> /private/tmp`, `/var -> /private/var` и пользовательские симлинки) и поиск `ffprobe` в `/opt/homebrew/bin` и `/usr/local/bin` поддерживаются автоматически.*

Для Polza AI или OpenRouter замените `DECIDE_PROVIDER`, ключ (`POLZA_API_KEY` / `OPENROUTER_API_KEY`) и при необходимости `DECIDE_MODEL` (`gemini2`, `jev` и др.; можно `gemini-decision-2`). Если в `.env` задано несколько ключей, в одном MCP-сеансе можно передавать `provider: "google" | "polza" | "openrouter"` и `model` в `decide_run`; `decide_models` покажет дефолт, статусы провайдеров, `capability_matrix` и `capabilities` моделей. Без `provider` действует `DECIDE_PROVIDER`; при несовместимой модели движок не переключает шлюз молча, а возвращает `provider_mismatch` с подсказкой `provider`; неподдерживаемая модальность/resolution/фича даёт `unsupported_capability` с `feature`, `provider`, `model`, `supported_providers`.

---

## Мультимедиа (быстрый старт)

Источник `type: "media"` принимает **изображения, аудио, видео и PDF**: на `google/gemini2` подтверждён весь набор Step 0 (mixed text+media, per-part `resolution`, видео-окна, PDF `page_options`, HTTPS/YouTube URL, `audio/l16`); на OpenRouter подтверждены все 5 модальностей с `detail:"low"`, PDF `type:"file"` и запретом неподтверждённых полей; на Polza `gemini2` capabilities консервативно `false`. Legacy `path/paths/layers/pages` сохранены; canonical `parts` позволяет смешивать text+media и задавать per-part `content_layers`/`page_options`/`start_offset`/`end_offset`/`url`. URL проходят SSRF-проверку (только https, без localhost/private IP/приватного DNS). Пути локальных файлов — относительно `DECIDE_ALLOWED_ROOT`; MIME по magic bytes, текстовый `glob` бинарники не подхватывает. Полный контракт — [contracts.md](docs/architecture/contracts.md) §2, детали — [providers-and-models.md](docs/architecture/providers-and-models.md).

* `path`/`paths` — legacy один элемент на файл (изображения/аудио/видео/PDF); `url`/`urls` — HTTPS URL; `parts` — canonical mixed-вход (`text` + media с per-part параметрами), порядок частей сохраняется ровно как во входе (чередование text/media; legacy-склейка text→media — только для `whole` без `parts`). `kind` можно не указывать, если он определяется по magic bytes/расширению.
* `resolution`: `low` | `medium` | `high` | `ultra_high` (изображения; для видео/PDF `ultra_high` отклоняется preflight `unsupported_capability`, допустимы low/medium/high). `fps`/`content_layers`/`start_offset`/`end_offset` — только video; `page_options`/`pages`/`content_layers` — только PDF; `sample_rate`/`channels` — audio (в т.ч. `audio/l16`).
* `scope: "per_item"`: медиаэлемент (включая тяжёлый файл) идёт отдельным батчем; `scope: "whole"`: один медиафайл/пачка кадров/mixed parts + до лимита вопросов модели (у `gemini2` на Google — до 1000).
* `dry_run: true` возвращает оценку медиа-токенов и план батчей без HTTP-вызовов. Калибровка Step 0: image 256/529/1089/2209 (URL ×1.25), видео 64/160/256 ток/кадр (low/medium/high), standalone audio 31 ток/с, видео-аудио 52 ток/с, PDF page_image 260/532/1080 ток/стр., page_text без image-токенов. На Google видео/крупные файлы идут через Files API с удалением в `finally` (`files.list=0`).

**Картинка (скриншот):**
```json
{
  "model": "gemini2",
  "provider": "google",
  "source": {
    "type": "media",
    "path": "artifacts/screenshot.png",
    "kind": "image",
    "resolution": "low"
  },
  "scope": "whole",
  "rubric": {
    "questions": {
      "ui_ok": { "type": "bool", "instructions": "Is the UI layout clean and aligned?" },
      "quality": { "type": "score", "instructions": "Rate visual quality.", "levels": ["poor", "ok", "good"] }
    }
  },
  "dry_run": false,
  "return_top": 5
}
```

**Аудио (сырой WAV/MP3/Opus, без STT):**
```json
{
  "model": "gemini2",
  "provider": "google",
  "source": {
    "type": "media",
    "path": "artifacts/voice-note.wav",
    "kind": "audio"
  },
  "scope": "per_item",
  "rubric": {
    "questions": {
      "has_speech": { "type": "bool", "instructions": "Is there clear speech in the audio?" }
    }
  },
  "dry_run": false
}
```

**Видео (кадры + аудио через Files API):**
```json
{
  "model": "gemini2",
  "provider": "google",
  "source": {
    "type": "media",
    "path": "artifacts/clip.mp4",
    "kind": "video",
    "resolution": "low",
    "fps": 2,
    "layers": ["frames", "audio"]
  },
  "scope": "whole",
  "rubric": {
    "questions": {
      "raises_cup_at_end": { "type": "bool", "instructions": "Does the person raise the cup near the end of the video?" }
    }
  },
  "dry_run": false
}
```

**Mixed text + 2 изображения с per-part resolution (canonical `parts`):**
```json
{
  "model": "gemini2",
  "provider": "google",
  "source": {
    "type": "media",
    "parts": [
      { "type": "text", "text": "Сравни два изображения одного кадра." },
      { "type": "image", "path": "artifacts/frame.png", "resolution": "low" },
      { "type": "image", "path": "artifacts/frame.png", "resolution": "ultra_high" }
    ]
  },
  "scope": "whole",
  "dry_run": true
}
```
PDF: `page_options: { "content_layers": ["page_image", "page_text"] }`; видео: `start_offset: "0s"`, `end_offset: "5s"`, `fps: 2`, `content_layers: ["frames", "audio"]`; URL: `{ "type": "image", "url": "https://...", "resolution": "low" }`.

---

## Источники и компактный `decide_query`

* **Pi v3 JSONL нативно:** `source: { "type": "jsonl", "path": "sessions/a.jsonl" }` сам определяет формат Pi v3 (или задайте `jsonl_format: "pi_session_v3" | "generic"`); `thinking`, `toolCall`, `toolResult` и `text` разворачиваются в шаги, служебные строки пропускаются, inline-картинки/base64 заменяются `[image omitted]`, `skeleton`/`full` и `prefilter_tags` работают штатно.
* **`source: { "type": "files", "paths": [...] }`** берёт явный список файлов (включая `build/`) без `BASE_IGNORE`, проверяет пути через `DECIDE_ALLOWED_ROOT`, дедуплицирует; бинарники/отсутствующие файлы дают `warnings` и `items_skipped`. `glob` по-прежнему скрывает `BASE_IGNORE`-каталоги, но предупреждает об этом в `warnings` (включая `dry_run`); `include_default_ignored: true` отключает базовый ignore.
* **Компактный `filter`:** `decide_query` с `action: "filter"`, `compact: true` и `questions: [...]` возвращает `total`, `returned` и `items: [{ item_id, status, values }]` с плоскими `prob`/`score`/`choice` вместо тяжёлого JSON с `preview`/`probabilities`.
* **`from_run` с `context_window > 0`:** целевой шаг помечен `=== TARGET ITEM [<id>] (EVALUATE THIS ITEM) ===`, соседи — `--- CONTEXT BEFORE/AFTER [<id>] ---`; вопросы вешаются только на цель (см. `rubrics/agent_funnel_stage2.json`).

---

## Порядок чтения документации

1. **Понять границы системы и схему БД:** `docs/architecture/system.md`
2. **Посмотреть точные JSON-схемы и MCP-инструменты:** `docs/architecture/contracts.md`
3. **Настроить Google AI Studio / Polza AI / OpenRouter, лимиты и батчер:** `docs/architecture/providers-and-models.md`
4. **Научиться писать точные рубрики и собирать воронки:** `docs/guides/ru/rubrics-and-funnels.md`
5. **Изучить проверенные паттерны и кукбуки вендоров:** `docs/guides/ru/cookbook-use-cases.md`
6. **Свериться с чек-листом реализации MVP:** `docs/plans/mvp-scope.md`
7. **Понять правила логирования и тестирования:** `docs/foundation/observability-policy.md`, `docs/foundation/testing-strategy.md`
8. **Добавить событие диагностики или проверку:** `docs/instructions/logging.md`, `docs/instructions/testing.md`
