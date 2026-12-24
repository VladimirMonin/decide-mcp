import assert from "node:assert/strict";
import test from "node:test";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  canonicalizeWithAncestor,
  isDirectEntry,
  relativePathInsideRoot,
  resolvePathInsideRoot,
} from "./paths.js";

function makeDir(prefix: string): string {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

function cleanup(target: string): void {
  rmSync(target, { recursive: true, force: true });
}

test("symlinked allowedRoot (macOS /var -> /private/var): относительный путь и смешанные абсолютные пути", (t) => {
  const base = makeDir("decide-paths-");
  const realRoot = path.join(base, "real-root");
  const outside = path.join(base, "outside");
  const symlinkRoot = path.join(base, "link-root");
  mkdirSync(path.join(realRoot, "nested"), { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(path.join(realRoot, "nested", "code.ts"), "export const x = 1;");
  writeFileSync(path.join(outside, "secret.txt"), "secret");

  try {
    try {
      symlinkSync(realRoot, symlinkRoot, "junction");
    } catch {
      t.skip("symlink/junction недоступен в этой среде");
      return;
    }

    const canonicalRoot = realpathSync(realRoot);
    const canonicalFile = path.join(canonicalRoot, "nested", "code.ts");
    const symlinkFile = path.join(symlinkRoot, "nested", "code.ts");

    // 1. Относительный путь внутри symlinked allowedRoot
    const rel = resolvePathInsideRoot("nested/code.ts", symlinkRoot);
    assert.equal(rel.ok, true);
    if (rel.ok) {
      assert.equal(rel.realPath, canonicalFile);
      assert.equal(relativePathInsideRoot(symlinkRoot, rel.realPath), "nested/code.ts");
    }

    // 2. allowedRoot через symlink + абсолютный canonical путь (как /tmp vs /private/tmp)
    const mixedCanonical = resolvePathInsideRoot(canonicalFile, symlinkRoot);
    assert.equal(mixedCanonical.ok, true);
    if (mixedCanonical.ok) {
      assert.equal(mixedCanonical.realPath, canonicalFile);
      assert.equal(
        relativePathInsideRoot(symlinkRoot, mixedCanonical.realPath),
        "nested/code.ts",
      );
    }

    // 3. allowedRoot canonical + абсолютный путь через symlink
    const mixedSymlink = resolvePathInsideRoot(symlinkFile, canonicalRoot);
    assert.equal(mixedSymlink.ok, true);
    if (mixedSymlink.ok) {
      assert.equal(mixedSymlink.realPath, canonicalFile);
      assert.equal(
        relativePathInsideRoot(canonicalRoot, mixedSymlink.realPath),
        "nested/code.ts",
      );
    }

    // 4. Несуществующий файл внутри symlinked корня -> source_not_found
    const missingInside = resolvePathInsideRoot(
      path.join(symlinkRoot, "nested", "missing.ts"),
      canonicalRoot,
    );
    assert.equal(missingInside.ok, false);
    if (!missingInside.ok) {
      assert.equal(missingInside.code, "source_not_found");
    }

    // 5. Несуществующий файл вне корня -> path_outside_root (без раскрытия существования)
    const missingOutside = resolvePathInsideRoot(
      path.join(outside, "missing.txt"),
      symlinkRoot,
    );
    assert.equal(missingOutside.ok, false);
    if (!missingOutside.ok) {
      assert.equal(missingOutside.code, "path_outside_root");
    }

    // 6. Существующий файл вне корня -> path_outside_root
    const existingOutside = resolvePathInsideRoot(
      path.join(outside, "secret.txt"),
      symlinkRoot,
    );
    assert.equal(existingOutside.ok, false);
    if (!existingOutside.ok) {
      assert.equal(existingOutside.code, "path_outside_root");
    }

    // 7. Внутренний symlink, ведущий наружу, даже для несуществующего файла -> path_outside_root
    const escapeLink = path.join(realRoot, "escape");
    symlinkSync(outside, escapeLink, "junction");
    const missingViaEscape = resolvePathInsideRoot("escape/missing.txt", symlinkRoot);
    assert.equal(missingViaEscape.ok, false);
    if (!missingViaEscape.ok) {
      assert.equal(missingViaEscape.code, "path_outside_root");
    }
  } finally {
    cleanup(base);
  }
});

test("resolvePathInsideRoot при отсутствующем allowedRoot сохраняет приоритет path_outside_root", () => {
  const base = makeDir("decide-paths-missing-");
  const missingRoot = path.join(base, "does-not-exist");
  try {
    const inside = resolvePathInsideRoot("ok.ts", missingRoot);
    assert.equal(inside.ok, false);
    if (!inside.ok) {
      assert.equal(inside.code, "source_not_found");
    }

    const outside = resolvePathInsideRoot("../secret.txt", missingRoot);
    assert.equal(outside.ok, false);
    if (!outside.ok) {
      assert.equal(outside.code, "path_outside_root");
    }
  } finally {
    cleanup(base);
  }
});

test("canonicalizeWithAncestor сохраняет несуществующий хвост, isDirectEntry учитывает симлинк", (t) => {
  const base = makeDir("decide-entry-");
  const realDir = path.join(base, "real");
  const linkDir = path.join(base, "link");
  mkdirSync(realDir, { recursive: true });
  const scriptFile = path.join(realDir, "mcp.js");
  writeFileSync(scriptFile, "// entry");

  try {
    try {
      symlinkSync(realDir, linkDir, "junction");
    } catch {
      t.skip("symlink/junction недоступен в этой среде");
      return;
    }

    const canonicalDir = realpathSync(realDir);
    assert.equal(
      canonicalizeWithAncestor(path.join(linkDir, "future", "file.ts")),
      path.join(canonicalDir, "future", "file.ts"),
    );

    const moduleUrl = pathToFileURL(scriptFile).href;
    assert.equal(isDirectEntry(scriptFile, moduleUrl), true);
    assert.equal(isDirectEntry(path.join(linkDir, "mcp.js"), moduleUrl), true);
    assert.equal(isDirectEntry(path.join(realDir, "other.js"), moduleUrl), false);
    assert.equal(isDirectEntry(undefined, moduleUrl), false);
  } finally {
    cleanup(base);
  }
});
