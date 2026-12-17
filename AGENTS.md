# AGENTS.md — Инструкция для coding-агента проекта decide-mcp

Этот проект — универсальный движок анализа на базе System One (decision) моделей с чистым TypeScript-ядром (`core/`) и тонким MCP-сервером поверх него (`servers/mcp.ts`). Вторая очередь развития — расширение для Pi (`pi-extension/`).

## Обязательные источники правды

Перед написанием или изменением любого кода сверяйся с документацией в папке `docs/`:

1. `docs/architecture/system.md` — слои, структура каталогов, схема SQLite и правила безопасности.
2. `docs/architecture/contracts.md` — точные JSON-схемы рубрик, источников (включая `media` и `ContentPart[]`), MCP-инструментов (`decide_run`, `decide_query`, `decide_models`), диапазонов `noul`/`score.confidence` и кодов ошибок.
3. `docs/architecture/providers-and-models.md` — интерфейс `DecisionProvider`, различия Google AI Studio / Polza AI / OpenRouter, `MODEL_REGISTRY` (включая `gemini2`), медиа-токенизатор, расчёт токенов и батчинг.
4. `docs/guides/ru/rubrics-and-funnels.md` — правила составления рубрик и 4-этапная воронка анализа логов.
5. `docs/plans/mvp-scope.md` — строгий объём MVP и список того, что делать НЕ нужно.
6. `docs/guides/ru/cookbook-use-cases.md` — прикладные паттерны из документации TypeSafe AI, Google, OpenAI и Microsoft.

## Жёсткие архитектурные правила

* **Ядро не зависит от MCP и Pi.** В папке `core/` запрещены импорты из `@modelcontextprotocol/sdk` и любого кода обёрток.
* **Контракты первичны.** Не меняй имена полей JSON-рубрик, таблиц SQLite или параметров MCP-инструментов без синхронного обновления `docs/architecture/contracts.md`.
* **Никаких «сырых» данных в ответ агенту.** `decide_run` всегда пишет все оценки в SQLite и возвращает только сводку и ограниченный топ (`return_top`), чтобы не забивать контекст основного агента.
* **Единый внутренний стандарт примитивов.** Внутри рубрик используются `bool`, `choice`, `score` (и зарезервированный `box`). Перевод `bool -> noul` (или `predicate`) выполняется строго внутри провайдера.
* **Никогда не терять прогон из-за одного токсичного фрагмента.** При `HTTP 400` (safety / content_blocked) батчер обязан делить упавший батч пополам (бинарный поиск проблемного элемента) и помечать только проблемный элемент статусом `safety_blocked`, а не `p = 0.01`.
* **Мультимодальность и Google Decisions API.** `gemini2` (`gemini-decision-2`), источник `media` (изображения, аудио, видео, PDF), `ContentPart[]` без base64 в ядре/SQLite, `GoogleDecisionsProvider` (Google AI Studio v1beta + Files API) и мультимодальный `state` OpenRouter реализованы. Для Polza AI `google/gemini-decision-2` остаётся `supportsMedia: false` до появления модели и живого probe; OpenRouter отклоняет PDF, а также видео с явными `fps`/`layers`, кодом `unsupported_media_for_provider` до сети. `box`, Pi-плагин и произвольный сырой SQL от агента остаются вне объёма до отдельного согласования.
* **Мультипровайдерный MCP и новые источники.** MCP-сервер держит ленивый `ProviderPool` (`Map<ProviderName, DecisionProvider>`): явный `provider` выбирает шлюз по ключу из `.env` (`POLZA_API_KEY`, `OPENROUTER_API_KEY`, `GEMINI_API_KEY`), отсутствие ключа — `provider_not_configured` без значения ключа; без `provider` действует `DECIDE_PROVIDER`, а несовместимая модель даёт `provider_mismatch` (без молчаливой смены шлюза). `source: "files"` читает явный список без `BASE_IGNORE`; `jsonl` распознаёт Pi v3, склеивает `toolCall`/`toolResult` и вырезает base64-картинки в `[image omitted]`; `glob` предупреждает о скрытых `BASE_IGNORE` файлах; `filter` поддерживает `compact`/`questions`; `from_run` помечает цель `=== TARGET ITEM [...] (EVALUATE THIS ITEM) ===`. Детали — `contracts.md` §2–3.
* **Безопасность путей.** Все файловые источники (`glob`, `file`, `files`, `jsonl`, `media`) обязаны проверяться на выход за пределы `DECIDE_ALLOWED_ROOT` (включая `realpath`). Текстовый `glob` остаётся текстовым и автоматически исключает `.git`, `node_modules`, `dist`, `build`, `.venv`, `*.lock` и бинарные файлы (предупреждая о срабатывании `BASE_IGNORE`); явный `files` не подчиняется `BASE_IGNORE`, но проверяет каждый путь. Медиа передаётся только через явный `type: "media"` с проверкой MIME и лимитов размера; Pi v3 JSONL не хранит base64-картинки.
* **Сначала Шаг 0.** Реальные ответы и лимиты Polza AI зафиксированы в `fixtures/` и [отчёте](docs/verification/step0-smoke-2026-11-22.md); пробы safety/overflow — в `fixtures/probes/`; нативный Google Decisions API (`gemini-decision-2`, v1beta, медиа) — в [отчёте 2026-12-16](docs/verification/step0-gemini-d2-2026-12-16.md) и `fixtures/google-gemini-d2-*.json`. OpenRouter live probe остаётся NOT RUN (нет `OPENROUTER_API_KEY`); новые адаптеры/форматы не пишутся без живой пробы или явного проектного решения владельца.
* **Сначала скриптовая проба, потом код.** Никогда не пиши адаптер под внешнее API по описанию из документации. Сначала короткий скрипт-проба против живого API, зафиксируй фактический формат в `fixtures/` и в отчёте, и только потом пиши код. Обидно писать код под API, которое работает не так, как ожидалось.

## Инструкции по trigger

- До добавления или изменения события, метрики, обработчика ошибок, DEV- или support-вывода — [логирование](docs/instructions/logging.md) и [политика наблюдаемости](docs/foundation/observability-policy.md).
- До создания или изменения теста, fixture, runner-а либо выбора проверки — [тестирование](docs/instructions/testing.md) и [стратегия тестирования](docs/foundation/testing-strategy.md).
- Перед подготовкой коммита или разбиением на коммиты — [коммиты](docs/instructions/git.md).
- Перед новым документом в docs/ или правкой правила — [правка инструкций](docs/instructions/instruction-authoring.md).
- **stdout MCP-сервера зарезервирован под протокол.** Диагностика идёт в stderr или файловый приёмник; `console.log` в `src/servers/` и в коде, который он импортирует, запрещён.

## Платные запросы

- Живые запросы к Polza AI/OpenRouter и Google AI Studio Decisions API разрешены без отдельного согласования.
- Каждый платный прогон помечай `[PAID]` в команде, выводе и отчёте: шлюз, модели, фактическая стоимость из `usage.cost_rub` / `usage.cost`; для нативного Google API стоимость не отдаётся — указывай токены и оценку `costUsd` по `$0.10 / 1M` входных. Для приватных медиа в Google использовать платный тариф, не free tier.
- Сначала `--catalog-only` или `dry_run`, затем минимальный живой вызов. Не повторяй платный прогон без причины.
- Ключи только в `.env`; не выводить в чат, логи, fixtures и коммиты.

## Отчёты и ретроспективы

Ретроспективы и отчёты о работе лежат в `retrospectives/`, отдельно от инженерной документации. Один отчёт — один файл с датой в имени.

## Состояние репозитория

Ядро, батчер, SQLite-store, query-движок, `SystemOneProvider` (Polza/OpenRouter), `GoogleDecisionsProvider`, `gemini2`, источник `media`/`ContentPart[]`, медиа-токенизатор/батчинг, нативный Pi v3 JSONL, `files`, компактный `filter`, TARGET-маркеры, MCP-сервер с ленивым `ProviderPool` и основной навык (`skills/decide-core/SKILL.md`) реализованы; проверено 2026-12-17: `npm run build` — 0, `npm test` — 202/202 pass, живой E2E через `DecisionEngine` (`google`/`gemini2`: `frame_mid.png`, `audio.wav`, `source.mp4`) пройден. Шаг 0 Polza AI (`google/gemini-decision-1` и др.) — [отчёт 2026-11-22](docs/verification/step0-smoke-2026-11-22.md); пробы safety/overflow — [отчёт 2026-11-22](docs/verification/probes-safety-overflow-2026-11-22.md); нативный Google Decisions API (`gemini-decision-2`) — [отчёт 2026-12-16](docs/verification/step0-gemini-d2-2026-12-16.md).

Открытые live-проверки: OpenRouter-медиа — NOT RUN (нет `OPENROUTER_API_KEY`); PDF и высокие `resolution` на живом Google API не проверялись; Polza для `google/gemini-decision-2` — `supportsMedia: false` до появления модели и живого probe.
