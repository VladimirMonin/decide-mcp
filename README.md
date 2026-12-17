# decide-mcp — Универсальный MCP-инструмент анализа на Decision-моделях (MVP)

Универсальный движок на TypeScript для массового анализа кода, логов, тестов и многошаговых агентских сессий с помощью моделей принятия решений (**System One / Decision Models**).

Работает через три шлюза:
* **Google AI Studio** — нативный Decisions API (`v1beta`, `gemini2` / `gemini-decision-2`, поддержка мультимедиа);
* **Polza AI** — протокол System One `POST /api/v1/systemone` (для `gemini2` пока текст, `supportsMedia: false` до живого probe);
* **OpenRouter** — протокол System One и мультимодальный `state` для `gemini2` (живой probe медиа пока NOT RUN).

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

*\*Точный `context_length` на прокси Polza AI проверяется и фиксируется на Шаге 0 через `GET /api/v1/models/catalog`. `gemini2` на Polza AI — текст и `supportsMedia: false` до появления модели и живого probe; на Google и OpenRouter `supportsMedia: true`.*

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
│   │   ├── types.ts / config.ts / registry.ts
│   │   ├── schema.ts / media.ts / sources.ts / prefilter.ts
│   │   ├── tokenizer.ts / batcher.ts / store.ts / query.ts / engine.ts
│   │   └── providers/
│   │       ├── types.ts
│   │       ├── systemone.ts           # Polza AI и OpenRouter
│   │       └── google.ts              # GoogleDecisionsProvider (v1beta + Files API)
│   ├── servers/
│   │   └── mcp.ts                     # stdio MCP-сервер (3 инструмента, ленивый ProviderPool)
│   └── cli/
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

**Состояние на 2026-12-17:** ядро, MCP-сервер с ленивым пулом провайдеров, `SystemOneProvider`, `GoogleDecisionsProvider`, `gemini2`, источник `media`/`ContentPart[]`, нативный Pi v3 JSONL, источник `files`, компактный `filter` и TARGET-маркеры `from_run` реализованы — `npm run build` (exit 0), `npm test` (202/202 pass), живой E2E через `DecisionEngine` (`google`/`gemini2`: изображение, аудио, видео через Files API) пройден. Формат провайдера и расхождения — в [отчёте Шага 0 Polza](docs/verification/step0-smoke-2026-11-22.md) и [отчёте Шага 0 Gemini Decision 2](docs/verification/step0-gemini-d2-2026-12-16.md). Открытые live-проверки: OpenRouter-медиа (нет ключа), PDF и высокие `resolution` на Google.

---

## Требования и установка

* **Node.js 22.5+** (используется встроенный `fetch` и встроенный `node:sqlite`, внешние C++ драйверы БД не требуются).
* **TypeScript 5.x**
* Минимальный набор зависимостей: `@modelcontextprotocol/sdk`, `zod`, `fast-glob` (для чтения масок файлов).

```powershell
# Установка зависимостей
npm install

# Сборка TypeScript и офлайн-тесты
npm run build
npm test
```

---

## Конфигурация (`.env`)

Создайте файл `.env` в корне проекта (не коммитить в Git). Готовый шаблон — [`.env.example`](.env.example):

```env
# Активный провайдер по умолчанию: polza | openrouter | google
DECIDE_PROVIDER=google

# Ключи доступа
POLZA_API_KEY=your_polza_api_key_here
OPENROUTER_API_KEY=your_openrouter_api_key_here
GEMINI_API_KEY=your_gemini_api_key_here

# Опционально: переопределение базовых URL
POLZA_BASE_URL=https://polza.ai/api/v1
OPENROUTER_BASE_URL=https://openrouter.ai/api/v1
GEMINI_BASE_URL=https://generativelanguage.googleapis.com

# Модель по умолчанию (алиас из MODEL_REGISTRY: jev | gemini | gemini2 | ms | luna)
DECIDE_DEFAULT_MODEL=gemini2

# Ограничения и хранение
DECIDE_DB_PATH=.decide-mcp/runs.sqlite
DECIDE_ALLOWED_ROOT=.
DECIDE_MAX_CONCURRENCY=4
DECIDE_TIMEOUT_MS=30000
```

Для нативного Google используйте `DECIDE_PROVIDER=google`, `GEMINI_API_KEY` и (опционально) `GEMINI_BASE_URL`; ключ `GEMINI_API_KEY` обязателен только для активного провайдера `google`. В одном `.env` можно держать ключи нескольких шлюзов: MCP-сервер создаст адаптер для явно выбранного `provider` по его ключу (`POLZA_API_KEY`, `OPENROUTER_API_KEY`, `GEMINI_API_KEY`), а без ключа вернёт `provider_not_configured` с именем нужной переменной.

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

### 2. Запуск MCP-сервера (stdio)

```powershell
npm run start:mcp
```

### 3. Подключение в MCP-клиенте

Пример секции `mcpServers` (путь укажите под вашу машину на Windows):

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
        "DECIDE_DEFAULT_MODEL": "gemini2",
        "DECIDE_DB_PATH": "C:/projects/decide-core/.decide-mcp/runs.sqlite",
        "DECIDE_ALLOWED_ROOT": "C:/projects/decide-core"
      }
    }
  }
}
```

Для Polza AI или OpenRouter замените `DECIDE_PROVIDER`, ключ (`POLZA_API_KEY` / `OPENROUTER_API_KEY`) и при необходимости `DECIDE_DEFAULT_MODEL` (`jev` и др.). Если в `.env` задано несколько ключей, в одном MCP-сеансе можно передавать `provider: "google" | "polza" | "openrouter"` в `decide_run`; `decide_models` покажет `configured_providers` и модели всех настроенных шлюзов с полем `provider`. Без `provider` действует `DECIDE_PROVIDER`; при несовместимой модели движок не переключает шлюз молча, а возвращает `provider_mismatch` с подсказкой `provider`.

---

## Мультимедиа (быстрый старт)

Источник `type: "media"` принимает **изображения, аудио, видео и PDF** на провайдере `google` с моделью `gemini2` (на OpenRouter — по контракту, живой probe пока NOT RUN; на Polza — `supportsMedia: false`). Пути задаются относительно `DECIDE_ALLOWED_ROOT`; MIME определяется по magic bytes, поэтому текстовый `glob` по-прежнему не подхватывает бинарники. Полный контракт — в [contracts.md](docs/architecture/contracts.md) §2, детали провайдеров — в [providers-and-models.md](docs/architecture/providers-and-models.md).

* `path` — один файл или `paths` — пачка изображений (кадров). `kind` можно не указывать, если он определяется по magic bytes.
* `resolution`: `low` | `medium` | `high` | `ultra_high` (изображения/видео/PDF; `ultra_high` только для изображений). `fps`: только видео, `(0, 24]` (по умолчанию 1). `layers`: видео — `frames`/`audio`; PDF — `page_text`/`page_image`. `pages`: только PDF, 1-indexed диапазон `{ "start", "end" }`.
* `scope: "per_item"`: для аудио/видео/PDF один файл = один батч. `scope: "whole"`: один медиафайл или пачка кадров + до лимита вопросов модели (у `gemini2` на Google — до 1000).
* `dry_run: true` возвращает оценку медиа-токенов и план батчей без HTTP-вызовов. На Google видео и крупные файлы автоматически уходят через Files API и удаляются после запроса (результаты: image low ≈ 256 токенов, medium ≈ 529; видео low ≈ 64–70 ток/кадр; аудио ≈ 30–52 ток/с).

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
