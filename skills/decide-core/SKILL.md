---
name: decide-core
description: "Use when working with decide-core / decide-mcp: decide_run, decide_query, decide_models, rubrics, decision models (gemini2/gemini/jev/luna/ms), large code/log/test audits, Pi v3 session JSONL retrospectives, files/glob/jsonl/media sources, or compact filter results. Trigger on decide_run/decide_query/decide_models, decision screening, funnel from_run, Pi v3 JSONL, source files, or provider switching between google, polza, and openrouter."
---

# decide-core / decide-mcp

`decide-core` — локальный MCP-инструмент и движок для массового анализа кода, логов, тестов, агентских сессий и медиа на decision-моделях. Основной агент передаёт источник и рубрику, а ядро само читает диск, режет батчи, сохраняет вероятности в SQLite и возвращает компактную сводку/топ. Не пересказывай и не заменяй контракт: точные схемы и параметры — в [contracts.md](../../docs/architecture/contracts.md), шлюзы и лимиты — в [providers-and-models.md](../../docs/architecture/providers-and-models.md), правила рубрик — в [rubrics-and-funnels.md](../../docs/guides/ru/rubrics-and-funnels.md), рецепты — в [cookbook-use-cases.md](../../docs/guides/ru/cookbook-use-cases.md).

## Рабочий цикл

1. Выбери источник и однородную единицу анализа; при сомнениях сначала `dry_run: true` — он покажет план, токены и `warnings` без сети и записи в БД.
2. `decide_run` сохраняет прогон и отдаёт `run_id`, статистику, `warnings`, `summary` и `top_items`.
3. `decide_query` бесплатно уточняет срез: `filter` (при необходимости `compact: true`), `aggregate`, `inspect`, `compare`.
4. Топ проверяй по первичке (код, лог, тест, дифф, оригинал сессии); decision-модель не является финальным судьёй.
5. Живые платные вызовы помечай `[PAID]` в команде, выводе и отчёте. Ключи и личные пути не выводи.

## Мультипровайдерный MCP

- MCP-сервер держит ленивый пул адаптеров `Map<ProviderName, DecisionProvider>`: адаптер создаётся при первом живом вызове шлюза и переиспользуется в сессии.
- `decide_run` принимает `provider: "google" | "polza" | "openrouter"`. Явный `provider` выбирает шлюз по его env-ключу (`GEMINI_API_KEY`, `POLZA_API_KEY`, `OPENROUTER_API_KEY`). Если ключа нет — ошибка `provider_not_configured` с именем нужной переменной (без значения ключа).
- Без `provider` используется `DECIDE_PROVIDER`. Если запрошенная `model` не поддерживается дефолтным шлюзом, движок не переключает шлюз молча: вернись с `provider_mismatch` и передай `provider` из подсказки (если альтернативный шлюз с ключом ровно один).
- `provider_mismatch` означает только реальную неподдержку `model` выбранным шлюзом. Не лови его как сетевой сбой и не обходи внешними скриптами.
- `decide_models` возвращает `configured_providers` и `models` всех настроенных шлюзов с полем `provider`; `supports_media` зависит от шлюза (`gemini2`: `google=true`, `openrouter=true`, `polza=false`).

## Источники без костылей

- **Pi v3 JSONL.** `source: { "type": "jsonl", "path": "sessions/a.jsonl" }` автоопределяет Pi v3 по структуре строк; при необходимости задай `jsonl_format: "auto" | "generic" | "pi_session_v3"`. Служебные строки (`session`, `model_change`, `thinking_level_change`, `context_edit`, `compaction` и т.п.) пропускаются и не становятся шагами. Блоки `message.content[]` (`thinking`, `toolCall`, `toolResult`, `text`, `image`) дают поля `step_id`, `role`, `tool_name`, `text`, `thinking`, `tool_args`, `tool_result`, `is_error`; `toolResult` сопоставляется с `toolCall` и склеивается в шаг. Base64/`data:image/...` автоматически заменяются `[image omitted]` и не пишутся в SQLite. Используй `projection: "skeleton"` + `prefilter_tags: true` на скрининге и `projection: "full"` через `from_run` на разборе. Не пиши внешние Python-нормализаторы.
- **Явные файлы.** `source: { "type": "files", "paths": ["build/build.py", "src/a.ts", "logs/a.log"] }` читает именно перечисленные текстовые файлы из разных папок (включая `build/`), не отбрасывает их `BASE_IGNORE`, дедуплицирует и проверяет `DECIDE_ALLOWED_ROOT`. Бинарники и отсутствующие пути дают `warnings` и увеличивают `items_skipped`. Не собирай временные деревья хардлинков и не переименовывай `build/`.
- **Glob.** `glob` по-прежнему исключает `.git`, `node_modules`, `dist`, `build`, `.venv`, `*.lock` и бинарники; если `BASE_IGNORE` что-то скрыл, в `warnings` (включая `dry_run`) будет количество и причина. Для осознанного включения игнорируемых каталогов используй `include_default_ignored: true` или явный `files`.
- **Медиа.** `source: { "type": "media", ... }` — изображения, аудио, видео, PDF с `resolution`/`fps`/`layers`/`pages`; на Google видео/крупные файлы идут через Files API и автоматически удаляются. Сначала `dry_run: true`. OpenRouter отклоняет PDF и явные `fps`/`layers` кодом `unsupported_media_for_provider` до сети.

## Компактный `decide_query`

- Для `action: "filter"` используй `compact: true` (и при необходимости `questions: ["q1", "q2"]`): ответ содержит `total` (до `limit/offset`), `returned` и `items` вида `{ item_id, status, values }`, где `values` — плоские `prob` для `bool`, `score` для `score`, `choice` для `choice` (у не-ok ответа `null`). Без `compact` сохраняется полный формат.
- Не читай `runs.sqlite` напрямую ради срезов: `filter` + `aggregate` + `inspect` покрывают пороги, распределения и 3–5 примеров. `compact`/`questions` относятся только к `filter`.

## Практические правила из боевого опыта

1. **Однородность `per_item`.** Не смешивай разнородные файлы (UI-диалоги, SQL-миграции, тесты, логи) под одну рубрику с узкими `bool`: неприменимые вопросы искусственно занижают `quality_score`. Дели на однородные срезы, используй `choice` с вариантом `n/a` или проверяй связку «план + код» через `scope: "whole"` по подсистемам.
2. **Крупные файлы (>100 КБ) в `per_item`.** Оценка на весь файл сглаживает локальные дефекты; воспринимай скор как сигнал/приоритет или чанкуй файл перед прогоном.
3. **Роль инструмента.** `Decision Core` — скоростной дешёвый скринер, который сжимает большой объём в топ точек внимания, а не финальный судья; топ проверяется по первичке.

## Воронка `from_run`

- Stage 1: скелет + 1 `score` (`rubrics/agent_funnel_stage1.json`), порог отбирается через `decide_query` `filter` (можно `compact`).
- Stage 2: `from_run` с `context_window: 2`, `projection: "full"`, `rubrics/agent_funnel_stage2.json`. В эпизоде цель выделена `=== TARGET ITEM [<id>] (EVALUATE THIS ITEM) ===`, соседи — `--- CONTEXT BEFORE/AFTER [<id>] ---`; оценивай только целевой шаг, ошибка соседа не переносится на цель.
- Stage 3: классификация первопричин (`agent_funnel_stage3.json`), затем `aggregate` + `inspect` 3–5 примеров и точечные правки силами основного агента.
