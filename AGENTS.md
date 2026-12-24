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
* **Мультимодальность, capability-матрица и Google/OpenRouter.** `gemini2` (`gemini-decision-2`), источник `media` (legacy `path/paths/layers/pages` + mixed `parts` text+media с per-part `resolution/content_layers/page_options/start_offset/end_offset/url`), `ContentPart[]` без base64 в ядре/SQLite, `GoogleDecisionsProvider` (v1beta + Files API: `document`/`page_options`, video offsets/fps/content_layers, `audio/l16`, HTTPS/YouTube URL) и мультимодальный `state` OpenRouter (image_url `detail:"low"`, input_audio, video_url, PDF `type:"file"` data-URI) реализованы. Единая `CAPABILITY_MATRIX` по `(provider, model)` в `registry.ts` — источник правды; preflight до `dry_run`/сети возвращает `unsupported_capability` (`feature`, `provider`, `model`, `model_alias`, `supported_providers`) без ветвлений по провайдеру в движке. OpenRouter строго отклоняет `resolution` (кроме подтверждённого `detail:"low"`), `fps`, `start_offset`/`end_offset`, `content_layers`, `page_options`, URL/telephony; Polza `google/gemini-decision-2` — консервативно `modalities=[]`, все capabilities `false`. `box`, Pi-плагин и произвольный сырой SQL остаются вне объёма.
* **Мультипровайдерный MCP, CLI и новые источники.** Встроенный дефолт — `google / gemini2` (`gemini-decision-2`); иерархия: CLI-флаг/MCP-параметр → ENV `DECIDE_PROVIDER`/`DECIDE_MODEL` → `.env`/конфиг → встроенный дефолт (`DECIDE_DEFAULT_MODEL` — legacy alias); пустые/пробельные значения этих ENV, а также необязательных параметров и неиспользуемых ключей (`POLZA_API_KEY=`, `OPENROUTER_API_KEY=`, `GEMINI_API_KEY=`) считаются незаданными. `model` принимает alias или provider model ID. MCP-сервер держит ленивый `ProviderPool`: явный `provider` выбирает шлюз по ключу (`POLZA_API_KEY`/`OPENROUTER_API_KEY`/`GEMINI_API_KEY`), отсутствие ключа — `provider_not_configured`; несовместимая модель — `provider_mismatch` с подсказкой без молчаливой смены шлюза. `decide_models` возвращает дефолт, статусы провайдеров, `capability_matrix` и `capabilities` моделей; CLI `node dist/cli/decide.js` (или `npm run decide --`) поддерживает `--provider`, `--model`, `--matrix`, `--json` для просмотра дефолта/провайдеров/матрицы. `source: "files"` читает явный список без `BASE_IGNORE`; `jsonl` распознаёт Pi v3 и вырезает base64-картинки; `glob` предупреждает о скрытых `BASE_IGNORE` файлах; `media.parts` сохраняет порядок частей ровно как во входе (чередование text/media; legacy-склейка text→media — только для `whole` без `parts`); `filter` поддерживает `compact`/`questions`; `from_run` помечает цель `=== TARGET ITEM [...] (EVALUATE THIS ITEM) ===`. Детали — `contracts.md` §2–3.
* **Безопасность путей и URL.** Все файловые источники (`glob`, `file`, `files`, `jsonl`, `media`) и `rubrics/` используют общий модуль `src/core/paths.ts`: проверяют выход за `DECIDE_ALLOWED_ROOT` (включая `realpath`), канонизируют симлинк-корни macOS/POSIX (`/var -> /private/var`, `/tmp -> /private/tmp`) для `item_id`/`source_ref` и смешанных абсолютных путей, сохраняя fail-closed `path_outside_root` для внешних путей и симлинков наружу. URL-медиа до адаптера проходит SSRF-валидацию: только `https://`, запрет `http/file`, логина в URL, `localhost/.local`, private/loopback/link-local/CGNAT IPv4/IPv6 и доменов, резолвящихся в эти диапазоны (ошибка `invalid_url`; DNS fail-closed, lookup инжектируется в тестах). Текстовый `glob` автоматически исключает `.git`, `node_modules`, `dist`, `build`, `.venv`, `*.lock` и бинарники (предупреждая о `BASE_IGNORE`); явный `files` не подчиняется `BASE_IGNORE`, но проверяет каждый путь. Медиа — только через явный `type: "media"` с проверкой MIME/лимитов; base64/байты не попадают в ядро, SQLite и `inspect`. Pi v3 JSONL вырезает base64-картинки.
* **Сначала Шаг 0.** Реальные ответы и лимиты Polza AI зафиксированы в `fixtures/` и [отчёте](docs/verification/step0-smoke-2026-11-22.md); пробы safety/overflow — в `fixtures/probes/`; нативный Google Decisions API (`gemini-decision-2`, v1beta, медиа) — в [отчёте 2026-12-16](docs/verification/step0-gemini-d2-2026-12-16.md); полная мультимодальная проба Google+OpenRouter (mixed, video offsets, PDF page_options, URL/YouTube, `audio/l16`, OpenRouter matrix) — в [отчёте 2026-12-17](docs/verification/step0-multimodal-full-2026-12-17.md). OpenRouter URL/YouTube/telephony и `detail` кроме `low` остаются NOT RUN; новые адаптеры/форматы не пишутся без живой пробы или явного проектного решения владельца.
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

Ядро, capability-матрица/preflight, батчер, SQLite-store, query-движок, `SystemOneProvider` (Polza/OpenRouter), `GoogleDecisionsProvider`, `gemini2`, mixed `media`/`ContentPart[]` (path/url/per-part, порядок `parts` как во входе), `RunStats.provider_meta` (у `dry_run` — `null`), SSRF-валидатор, калиброванный медиа-токенизатор/батчинг, нативный Pi v3 JSONL, `files`, компактный `filter`, TARGET-маркеры, MCP-сервер с ленивым `ProviderPool`, CLI `decide`, кроссплатформенный `paths.ts` (macOS/POSIX симлинки `/var -> /private/var`, `/tmp -> /private/tmp`, пустые необязательные ENV в `.env`, поиск `ffprobe` в Homebrew) и основной навык (`skills/decide-core/SKILL.md`) реализованы. Проверено 2026-12-24 (`v0.2.1`, macOS Apple Silicon, Node v25.9.0): `npm run typecheck` — 0, `npm run build` — 0, `npm test` с дефолтным `TMPDIR` — 237/238 pass (0 fail, 1 optional skip `artifacts/gemini-d2-probe`), stdio MCP handshake + `dry_run` через симлинк-путь — OK. Ранее 2026-12-17: живой E2E через `DecisionEngine` (Google mixed text+2 image / видео-окно / PDF `page_options` `files.list=0`, OpenRouter mixed text+PDF; суммарно `$0.0005774`, `[PAID]`, 4 живых вызова) и dogfooding-аудит diff через `google/gemini-decision-2` (2 прогона, `$0.0085733`). Шаг 0 Polza AI (`google/gemini-decision-1` и др.) — [отчёт 2026-11-22](docs/verification/step0-smoke-2026-11-22.md); пробы safety/overflow — [отчёт 2026-11-22](docs/verification/probes-safety-overflow-2026-11-22.md); нативный Google Decisions API (`gemini-decision-2`) — [отчёт 2026-12-16](docs/verification/step0-gemini-d2-2026-12-16.md); полная мультимодальная проба Google+OpenRouter — [отчёт 2026-12-17](docs/verification/step0-multimodal-full-2026-12-17.md).

Открытые live-проверки: OpenRouter URL/YouTube/telephony и `detail` кроме `low` — NOT RUN (консервативно `false`); Polza `google/gemini-decision-2` — `modalities=[]`, все capabilities `false` (модели нет).

## Gemini Notebook & Drive Sync

- **Methodology & local hub:** follow the `gemini-notebook-curator` skill (Variant B) and locate the local Sync Command Center via `my-notebook-sync`.
- **Command Center profile:** profile `decide-core` (`profiles/decide-core.yaml`, stored outside Git).
- **Gemini Notebook:** **`decide-core`** (also exportable on demand as a read-only Google Drive mirror via `--target gdrive`).
- **Synced scope:** active docs/instructions and deterministic code map (`05_Code_Map_TS.md`); `.env*`, secrets, runtime logs, raw test artifacts, media, and databases are excluded.
- **Who runs what:**
  - NotebookLM (`nlm`) sync works from any agent (`Antigravity`, `Hermes`, `Pi`, `Chatbox`).
  - Google Drive / Docs operations (`--target gdrive`, Master MOC `publish-drive`) run with the **same command** in both **Antigravity** and **Hermes**, because the Command Center scripts (`<sync-hub>/`) share `_google_transport.py` (auto-switches between Antigravity `gdrive`/`gdocs` CLI shims and Hermes Google Drive/Docs connectors; override: `GOOGLE_SYNC_BACKEND=auto|antigravity|hermes`).
  - If running in **Hermes**, execute the standard Command Center command directly — no manual rewrite is needed.
  - Other agents (`Chatbox`, standalone `Pi`) run local `build`/`--dry-run` and `nlm` only — never open Google Drive in Chatbox's built-in browser or read another agent's credentials.
- **Skills & templates:** `my-notebook-sync`, `gemini-notebook-curator` (`references/media-and-formats.md` §4), and `google-drive-doc-mirrors`.
- **Sync commands (run from the Command Center):**
  ```bash
  nlm login --check   # if expired, run: nlm auth refresh
  python <sync-hub>/code-projects/sync_code_projects.py sync --project decide-core --dry-run
  python <sync-hub>/code-projects/sync_code_projects.py sync --project decide-core
  ```
> Sync after releases, tag bumps, major features, or doc restructures (check `triage --project decide-core` for grey-zone files and refresh Master MOC afterwards).
