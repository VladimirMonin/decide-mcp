---
id: "decide-mcp.docs.index"
title: "decide-mcp — документация"
kind: navigation
status: draft
created: "2026-11-22"
updated: "2026-12-17"
areas: [documentation]
summary: "Маршруты к архитектуре, контрактам, рубрикам, плану MVP, проверкам и диагностике decide-mcp, включая мультимедиа, нативный Google Decisions API, Pi v3 JSONL, files и мультипровайдерный MCP."
---

# С чего начать

`decide-mcp` — универсальный движок анализа кода, логов, тестов и агентских сессий на decision-моделях. Ядро само читает данные с диска, режет их на безопасные батчи, сохраняет сырые вероятности в локальный SQLite и возвращает основному агенту только сводку и ограниченный топ. Быстрый старт, `.env` и подключение MCP — в [корневом README](../README.md).

**Состояние репозитория (2026-12-17):** ядро, батчер, SQLite-store, движок запросов, MCP-сервер с ленивым пулом провайдеров, `SystemOneProvider` (Polza/OpenRouter), `GoogleDecisionsProvider`, `gemini2`, мультимедиа-источник (`media`/`ContentPart[]`), нативный Pi v3 JSONL, источник `files`, компактный `filter` и TARGET-маркеры `from_run` реализованы; `npm run build` — 0, `npm test` — 202/202 pass, живой E2E через `DecisionEngine` (`google`/`gemini2`: изображение, аудио, видео через Files API) пройден. Шаг 0 Polza AI и пробы safety/overflow закрыты отчётами; нативный Google Decisions API (`gemini-decision-2`, v1beta) и медиа проверены — [отчёт](verification/step0-gemini-d2-2026-12-16.md) и [providers-and-models](architecture/providers-and-models.md) §2. Открытые live-проверки: OpenRouter-медиа — NOT RUN (нет `OPENROUTER_API_KEY`); PDF и высокие `resolution` на живом Google API не проверялись; Polza для `gemini2` — `supportsMedia: false` до живого probe.

| Вопрос | Основной источник | Как читать |
|---|---|---|
| Как настроить `.env`, `mcpServers`, мультипровайдерный MCP и мультимедиа | [Корневой README](../README.md) | Google AI Studio / Polza / OpenRouter, разделы «Мультимедиа (быстрый старт)» и «Источники и компактный `decide_query`» |
| Основной навык агента для работы с инструментом | [SKILL.md](../skills/decide-core/SKILL.md) | Когда агент должен сам выбрать источник, рубрику, воронку и компактный query без костылей |
| Как устроены слои, потоки данных и SQLite | [Архитектура](architecture/system.md) | До изменения границ `core/`, `servers/` и схемы БД; включает модули `media.ts`, `providers/google.ts` и хранение медиа без base64 |
| Какие точные схемы и MCP-инструменты | [Контракты](architecture/contracts.md) | Единый источник правды для `schema.ts` и `servers/mcp.ts`; здесь `Source`/`media`, `ContentPart[]`, диапазоны `noul`/`score.confidence`, коды ошибок |
| Как настроить провайдеров, модели и батчинг | [Провайдеры и модели](architecture/providers-and-models.md) | До работы с Google AI Studio, Polza AI, OpenRouter, `gemini2`, `MODEL_REGISTRY`, медиа-токенизатором и батчером |
| Как писать рубрики и воронки | [Рубрики и воронки](guides/ru/rubrics-and-funnels.md) | До составления JSON-рубрики или многоэтапного анализа |
| Как паковать код, скелеты и шарды | [Упаковщик и шардинг](guides/ru/code-packer-and-sharding.md) | AST-нарезка, отсев пустых стабов, лимит `<=270K` символов и MCP vs скрипт |
| Какие паттерны проверены вендорами | [Кукбук](guides/ru/cookbook-use-cases.md) | При выборе примитива, модели и порогов |
| Что входит в MVP и в каком порядке | [План MVP](plans/mvp-scope.md) | До реализации: здесь же список того, что делать не нужно |
| Что фактически проверено на Шаге 0 (Polza AI) | [Отчёт Шага 0](verification/step0-smoke-2026-11-22.md) | Реальные ответы, лимиты, стоимость и расхождения |
| Нативный Google Decisions API и мультимедиа (`gemini-decision-2`) | [Отчёт Шага 0 — Gemini Decision 2](verification/step0-gemini-d2-2026-12-16.md) | Текст, image low/medium, аудио, видео через Files API, ошибка MIME, точная схема медиа-блоков и `usage`; фактические цифры E2E — в [providers-and-models](architecture/providers-and-models.md) §2 |
| Чем различаются инструменты анализа | [Проверка инструментов](verification/tools-check-2026-11-22.md) | decide-mcp и codebase-memory на коде decide-core |
| Что проверено в двух живых аудитах | [Аудит WVM](verification/audit-wvm-2026-11-23.md) и [аудит pi-memory](verification/audit-memory-2026-11-23.md) | Реальные цифры, находки и цена прогонов 2026-11-23 |
| Масштабный аудит Python-кода (`432K` строк) | [Полевой аудит](verification/field-audit-large-python-tests-2026-12-09.md) | Сравнение `gemini`/`luna`/`jev`/`ms`, экономика `71.31 ₽`, уроки по рубрикам и воронке |
| Подтверждённые баги Polza / батчера / API | [Баг-репорт 2026-12-09](verification/bug-report-2026-12-09.md) | Лимит `400K` символов `state`, потеря денег на `return_top=0`, калибровка `ms` |
| Какие правила диагностики | [Политика наблюдаемости](foundation/observability-policy.md) | При определении событий, полей и каналов |
| Как добавить событие или обработчик | [Инструкция по логированию](instructions/logging.md) | Перед правкой `core/`, `servers/` или `cli/` |
| Какие приоритеты у тестов | [Стратегия тестирования](foundation/testing-strategy.md) | При выборе границы доказательства |
| Как выбрать и запустить проверку | [Инструкция по тестированию](instructions/testing.md) | Перед созданием теста, fixture или runner-а |
| Как оформить коммит | [Инструкция по коммитам](instructions/git.md) | Перед подготовкой коммита и разбиением на коммиты |
| Как править правила и инструкции | [Правка инструкций](instructions/instruction-authoring.md) | Перед новым документом в docs/ или правкой правила |
| Готовые JSON-рубрики | [Каталог `rubrics/`](../rubrics/) | Пять пресетов для аудита и воронки |
| Справочный комплект System One (reference kit) | [README комплекта](system-one-decide-reference-kit/README.md) | Паспорт моделей и тарифы, API и примитивы, алгоритм анализа, библиотека рубрик, 12 ловушек и roadmap `decide-mcp`: официальные спецификации decision-моделей |

## Порядок первого чтения

1. [Архитектура](architecture/system.md) — понять границы системы и хранение.
2. [Контракты](architecture/contracts.md) — увидеть точные схемы и три MCP-инструмента.
3. [Провайдеры и модели](architecture/providers-and-models.md) — настроить шлюз, лимиты, `gemini2`, медиа и батчер.
4. [Рубрики и воронки](guides/ru/rubrics-and-funnels.md) — научиться формулировать вопросы.
5. [Кукбук](guides/ru/cookbook-use-cases.md) — свериться с проверенными паттернами.
6. [План MVP](plans/mvp-scope.md) — увидеть объём и критерии готовности.

Правила диагностики и проверок читаются по trigger, а не целиком перед каждой правкой.

## Актуальность

Требование, реализация, план и выполненная проверка различаются. `status: draft` у политик и инструкций означает, что текст ещё не подтверждён полной реализацией. Дата редакции не равна сверке кода. Фактический срез Шага 0 Polza AI — в [отчёте](verification/step0-smoke-2026-11-22.md), нативного Google Decisions API — в [отчёте](verification/step0-gemini-d2-2026-12-16.md). `gemini2`, `media`/`ContentPart[]`, `google`, `files`, Pi v3 JSONL, `compact` filter, TARGET-маркеры и мультипровайдерный MCP реализованы и подтверждены офлайн-тестами 202/202 и живым E2E; OpenRouter-медиа, PDF и высокие `resolution` на живом API остаются NOT RUN.

## Поддержка

При существенном изменении автор обновляет затронутое знание либо обосновывает отсутствие влияния. Новый документ добавляется одним обнаружимым маршрутом в этой таблице. Устаревшее заменяется с указанием причины, а не исчезает незаметно.
