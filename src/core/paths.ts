/**
 * Кроссплатформенная нормализация и изоляция путей внутри `DECIDE_ALLOWED_ROOT`
 * (Windows, macOS с симлинками `/var -> /private/var`, `/tmp -> /private/tmp`, Linux).
 *
 * Единый владелец правил для `sources.ts`, `media.ts`, `engine.ts` (`rubrics/`) и
 * прямого запуска CLI/MCP:
 * - проверяет выход за корень с раскрытием симлинков (`realpathSync`);
 * - допускает смешанные формы одного корня на macOS/POSIX (`/tmp/...` ↔ `/private/tmp/...`);
 * - сохраняет fail-closed семантику: несуществующий путь вне корня (включая симлинк наружу)
 *   возвращает `path_outside_root`, не раскрывая существование внешних файлов.
 */
import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export function isInsidePath(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (!relative.startsWith("..") && !path.isAbsolute(relative))
  );
}

/**
 * Раскрывает существующий префикс пути через `realpathSync` и приклеивает
 * несуществующий хвост. Если корень файловой системы недоступен, возвращает
 * `path.resolve(target)`.
 */
export function canonicalizeWithAncestor(target: string): string {
  const resolved = path.resolve(target);
  const tail: string[] = [];
  let current = resolved;

  while (true) {
    try {
      const realCurrent = realpathSync(current);
      return tail.length === 0 ? realCurrent : path.join(realCurrent, ...tail);
    } catch {
      const parent = path.dirname(current);
      if (parent === current) {
        return resolved;
      }
      tail.unshift(path.basename(current));
      current = parent;
    }
  }
}

export type ResolvePathResult =
  | { ok: true; realRoot: string; realPath: string }
  | { ok: false; code: "path_outside_root" | "source_not_found"; message: string };

/**
 * Проверяет, что `inputPath` (относительно `allowedRoot` или абсолютный)
 * существует и после раскрытия симлинков лежит строго внутри `allowedRoot`.
 */
export function resolvePathInsideRoot(
  inputPath: string,
  allowedRoot: string,
): ResolvePathResult {
  const root = path.resolve(allowedRoot);
  const candidate = path.isAbsolute(inputPath)
    ? path.resolve(inputPath)
    : path.resolve(root, inputPath);

  let realRoot: string;
  try {
    realRoot = realpathSync(root);
  } catch {
    if (!isInsidePath(root, candidate)) {
      return {
        ok: false,
        code: "path_outside_root",
        message: `Путь "${inputPath}" вне DECIDE_ALLOWED_ROOT: ${candidate} (корень ${root})`,
      };
    }
    return {
      ok: false,
      code: "source_not_found",
      message: `DECIDE_ALLOWED_ROOT не найден: ${root}`,
    };
  }

  let realCandidate: string;
  try {
    realCandidate = realpathSync(candidate);
  } catch {
    const canonicalCandidate = canonicalizeWithAncestor(candidate);
    if (!isInsidePath(realRoot, canonicalCandidate)) {
      return {
        ok: false,
        code: "path_outside_root",
        message: `Путь "${inputPath}" вне DECIDE_ALLOWED_ROOT: ${canonicalCandidate} (корень ${realRoot})`,
      };
    }
    return {
      ok: false,
      code: "source_not_found",
      message: `Файл не найден: ${inputPath}`,
    };
  }

  if (!isInsidePath(realRoot, realCandidate)) {
    return {
      ok: false,
      code: "path_outside_root",
      message: `Путь "${inputPath}" вне DECIDE_ALLOWED_ROOT: ${realCandidate} (корень ${realRoot})`,
    };
  }

  return { ok: true, realRoot, realPath: realCandidate };
}

/**
 * Путь относительно `allowedRoot` с прямыми слэшами: годится в `item_id` и `source_ref`.
 * Канонизирует оба пути через `realpathSync` (с сохранением несуществующего хвоста),
 * чтобы симлинк в корне (`/var -> /private/var`, `/tmp -> /private/tmp`) не превращал
 * относительный путь в `../../../../private/...`.
 */
export function relativePathInsideRoot(
  allowedRoot: string,
  targetPath: string,
): string {
  return path
    .relative(
      canonicalizeWithAncestor(allowedRoot),
      canonicalizeWithAncestor(targetPath),
    )
    .split(path.sep)
    .join("/");
}

/**
 * Проверяет, запущен ли текущий ESM-модуль напрямую (`node dist/...`),
 * корректно сопоставляя симлинк-пути к скрипту на macOS/Linux.
 */
export function isDirectEntry(
  argvEntry: string | undefined,
  moduleUrl: string,
): boolean {
  if (argvEntry === undefined) return false;
  return (
    canonicalizeWithAncestor(argvEntry) ===
    canonicalizeWithAncestor(fileURLToPath(moduleUrl))
  );
}
